# Axelar Amplifier Gateway

Axelar Amplifier Gateway is a smart contract that lives on the external chain that is connecting to the Axelar Network. It faciliates sending and receiving of cross-chain messages to other chains via the Axelar Network. `AxelarAmplifierGateway` is the EVM reference implementation of the external gateway.

Please see the [INTEGRATION.md](INTEGRATION.md) for more details on how to implement and integrate the external gateway contract for a given chain.

## Signature algorithms

`AxelarAmplifierGateway`'s signers can sign with ECDSA, ML-DSA-65 or ML-DSA-44 (FIPS 204), as the chain's signature verifier allows.

- **Proofs:** an entry of `Proof.signatures` is a 65-byte ECDSA signature, or an algorithm byte in tofnd's numbering followed by that algorithm's data: `0x00` + 65-byte ECDSA signature, `0x02` + ML-DSA-65 public key (1952) + signature (3309), `0x04` + ML-DSA-44 public key (1312) + signature (2420). Amplifier's `chain-codec-evm` encodes proofs the same way for every chain; which algorithms a chain accepts, and how it verifies them, is the chain's choice. Any 65-byte entry is ECDSA, so no algorithm may give 65-byte entries. Once every gateway is upgraded, Amplifier can send ECDSA with its algorithm byte too, and a later gateway can drop the 65-byte form.
- **The gateway** holds no code of any signature algorithm. Its weighted multisig (`BaseWeightedMultisig`) sends all the entries of a proof to its signature verifier, an immutable constructor argument (`signatureVerifier()`), in one call: `recoverSigners(messageHash, signatures)` returns the signer of each entry, which the multisig matches against the signer set as before. A new algorithm, or a chain moving from one verifier to another, is a new verifier and a gateway upgrade that only changes the verifier's address. Signer addresses do not depend on the verifier, so no rotation is needed. An existing gateway proxy upgrades as usual, with a verifier that holds ECDSA: its storage does not change.
- **Signers:** the signer address of an ML-DSA key is the last 20 bytes of `keccak256` of its encoded public key, so `WeightedSigners` and the signers hash are unchanged. The signers sign the 32-byte `messageHashToSign` with pure ML-DSA and an empty context. A signer set can mix algorithms.
- **Stored public keys:** once an ML-DSA signer's public key is stored by the gateway, its entry can be the algorithm byte with the stored public key flag `0x80` (`0x82` for ML-DSA-65, `0x84` for ML-DSA-44), the 20-byte signer address and the signature, instead of carrying the key: 1 + 20 + 3309 = 3330 bytes for ML-DSA-65, 1932 fewer. The verifier reads a stored key from the gateway that calls it (`publicKey(signer)`), so it keeps no state of its own. An entry whose key is not stored reverts with `PublicKeyNotStored`; the entry with the key keeps working.
- **Storing keys:** keys reach the gateway as messages: when a verifier registers an ML-DSA-65 key on Axelar, Axelar sends the key in a message from the configured source (`setPublicKeySource`, owner only) to the gateway. It is approved and relayed like any other message, to the gateway's `execute`, which stores the key under the signer address derived from it. So the key is already there when the verifier enters a signer set, and only keys Axelar announced are stored. The operator or the owner can also store keys directly with `storePublicKeys`, e.g. keys registered before the gateway listened to the source. A key is kept, once, as the code of a data contract and is never removed; `publicKey(signer)` returns it.

### Signature verifiers

A chain's verifier (`ISignatureVerifier`: `recoverSigners(messageHash, signatures)` and `supportedSignatureAlgorithms()`) is one contract per chain, `<Chain>SignatureVerifier`, that holds only the code of the algorithms the chain accepts, with the chain's precompile addresses as constants. It has no owner, no storage and no constructor arguments: all that it accepts is in its code. It is built from [`governance/signature-verifiers/`](../governance/signature-verifiers):

- `SignatureVerifier`: the base. It reads each entry (65 bytes is ECDSA, anything else starts with its algorithm byte), hands it to its mix-ins, and rejects an algorithm none of them holds with `UnsupportedSignatureAlgorithm`. The mix-ins revert with `InvalidSignatureEncoding` for data of the wrong length and `SignatureVerificationFailed` for a signature that does not verify.
- One mix-in per algorithm and way of verifying it. Each overrides `_recoverSigner` with the branch of its algorithm and passes the others on to the next mix-in (`super`), so a verifier holds only the branches of its algorithms:
  - `ECDSARecover`: ECDSA, by recovering the signer, as the gateway did before.
  - `MLDSA65Precompile`, `MLDSA44Precompile`: the chain's precompile, at the address the config gives, taking `publicKey || signature || message` and returning a 32-byte 1 for a valid signature, as Polygon PoS's ML-DSA-65 (0xPolygon/bor#2516, proposed at `0x0113`) and EIP-8355's ML-DSA precompiles. Any other result, such as the empty output of an address without a precompile, rejects the signature, so a verifier deployed with the wrong address, or before the precompile is activated, rejects every ML-DSA signature rather than accepting one.
  - `MLDSA65Solidity`: `MLDSA65Verifier` compiled in, about 35M gas per signature, for devnets and chains with a high gas limit.
- [`config.json`](../governance/signature-verifiers/config.json) maps each chain to the mix-ins of its verifier, with their parameters (`default` for the chains that only use ECDSA). `scripts/generateSignatureVerifiers.js` generates `<Chain>SignatureVerifier` for each chain, such as `PolygonSignatureVerifier`, into `governance/signature-verifiers/generated/` (not checked in), before every compilation, or with `npm run generate:signature-verifiers`. It writes the precompile addresses as constants, inherits the mix-ins in decreasing algorithm order, so that an entry reaches ECDSA, the most common, first, and adds the override that chains them. It rejects a config with an unknown mix-in, two mix-ins of the same algorithm, or a missing, malformed or zero address.

```json
{
    "polygon": {
        "ECDSARecover": {},
        "MLDSA65Precompile": { "precompile": "0x0000000000000000000000000000000000000113" }
    }
}
```

The chains in `config.json` other than `default` and `devnet` are examples until their precompiles are activated: Polygon's ML-DSA-65 precompile is proposed in 0xPolygon/bor#2516, and Ethereum's are EIP-8355's draft addresses.

**Gas:** the call to the verifier costs about 5.2k gas once per proof and 0.9k per ECDSA signature: with a signer set of 15, approving one message costs 59.3k instead of 54.1k with one signature, and 139.6k instead of 121.1k with 15. That is still less than the legacy (CGP) gateway, which also calls a separate auth contract once per proof: 92.5k and 162.4k. An ML-DSA signature verified by a precompile costs about 3.7k gas more than a gateway that calls the precompile itself, on top of the precompile (bor#2516 prices ML-DSA-65 at 17,000). The calldata of an ML-DSA signature costs more than that: under EIP-7623's calldata floor, a proof with 2 ML-DSA-65 signatures costs about 460k gas for the whole transaction either way.

**WARNING: `MLDSA65Verifier` (and so `MLDSA65Solidity`) is NOT PRODUCTION CODE. DON'T SHIP IT. USE A PRECOMPILE!!!** It is a prototype. It has not been audited.

## Documentation & Build

Please refer to [README.md](../../README.md) for documentation and build instructions.

## Deployment

The official `AxelarAmplifierGateway` contract deployment scripts are located in this [repo](https://github.com/axelarnetwork/axelar-contract-deployments/tree/main/evm#evm-deployment-scripts).
