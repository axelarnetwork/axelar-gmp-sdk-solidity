# Axelar Amplifier Gateway

Axelar Amplifier Gateway is a smart contract that lives on the external chain that is connecting to the Axelar Network. It faciliates sending and receiving of cross-chain messages to other chains via the Axelar Network. `AxelarAmplifierGateway` is the EVM reference implementation of the external gateway.

Please see the [INTEGRATION.md](INTEGRATION.md) for more details on how to implement and integrate the external gateway contract for a given chain.

## ML-DSA-65 signers

`AxelarAmplifierGatewayMLDSA65` is an `AxelarAmplifierGateway` that also accepts ML-DSA-65 (FIPS 204) signatures, verified by a separately deployed, stateless `MLDSA65Verifier`.

- The signer address of an ML-DSA-65 key is the last 20 bytes of `keccak256` of its encoded public key (1952 bytes), so `WeightedSigners` and the signers hash are unchanged.
- An ML-DSA-65 entry in `Proof.signatures` starts with an algorithm byte, `0x02` (`ALGORITHM_ML_DSA_65` in tofnd and ampd), followed by the public key and the signature (1 + 1952 + 3309 = 5262 bytes): the signer cannot be recovered from the signature. An unknown algorithm byte reverts with `UnsupportedSignatureAlgorithm`, a wrong length with `InvalidSignatureEncoding`.
- An ECDSA entry is the 65-byte signature, either as before without an algorithm byte, so existing provers keep working when a gateway is upgraded, or after the algorithm byte `0x00` (`ALGORITHM_ECDSA`), 66 bytes. A signer set can be ECDSA, ML-DSA-65 or both. Any 65-byte entry is read as ECDSA without the byte, so an algorithm added later must not give 65-byte entries.
- The signers sign the 32-byte `messageHashToSign` with pure ML-DSA and an empty context, as Amplifier's multisig contract and `chain-codec-evm` expect.
- An existing gateway proxy can upgrade to this implementation and then rotate to ML-DSA-65 signers.
- The verification is not optimized: it costs about 35M gas per signature, more than a transaction can use on Ethereum mainnet. It is meant for prototypes and chains with a high gas limit.

**WARNING: `MLDSA65Verifier` is NOT PRODUCTION CODE. DON'T SHIP IT. USE A PRECOMPILE!!!** It is a prototype. It has not been audited. In production, verify with an ML-DSA precompile (such as EIP-8051 or EIP-8355) instead.

## Documentation & Build

Please refer to [README.md](../../README.md) for documentation and build instructions.

## Deployment

The official `AxelarAmplifierGateway` contract deployment scripts are located in this [repo](https://github.com/axelarnetwork/axelar-contract-deployments/tree/main/evm#evm-deployment-scripts).
