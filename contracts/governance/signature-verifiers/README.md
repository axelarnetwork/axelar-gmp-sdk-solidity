# Signature verifiers

The gateway's weighted multisig (`BaseWeightedMultisig`) holds no code of any signature algorithm. It sends all the entries of a proof to a signature verifier (`ISignatureVerifier.recoverSigners`), set in its constructor, which returns the signer of each entry. Each chain deploys the verifier with the algorithms it accepts, verified the way the chain can (in Solidity or by a precompile), so different chains can accept different sets of algorithms with the same proof format.

## Proof entries

An entry is a 65-byte ECDSA signature, or an algorithm byte (in tofnd's numbering: `0x00` ECDSA, `0x02` ML-DSA-65, `0x04` ML-DSA-44) followed by that algorithm's data, such as `publicKey || signature` for ML-DSA. The signer address of an ML-DSA key is the last 20 bytes of `keccak256` of its public key. An algorithm the verifier does not hold is rejected.

An entry `(algorithm | 0x80) || signer (20 bytes) || signature` refers to a public key the gateway stored (`storePublicKeys`): the multisig turns it back into `algorithm || publicKey || signature` before it calls the verifier, so verifiers need nothing for stored keys.

## How a verifier is built

- `SignatureVerifier` is the base: it reads the algorithm byte of each entry and rejects the algorithms none of its mix-ins holds.
- A mix-in verifies one algorithm in one way, such as `ECDSARecover`, `MLDSA65Solidity`, or `MLDSA65Precompile` for a precompile at a given address that takes its input in a given order (`publicKey,signature,message` or `publicKey,message,signature`, as chains differ). Each handles its algorithm and passes the others on to the next mix-in (`super`).
- [`config.json`](config.json) lists the mix-ins of each chain, with their parameters (`_active` is a note for the reader). `scripts/generateSignatureVerifiers.js` generates a `<Chain>SignatureVerifier` from it for each chain, into `generated/`, before every compilation. A verifier has no owner and no storage: to change what a chain accepts, deploy a new verifier and upgrade the gateway.

**`MLDSA65Verifier` (and so `MLDSA65Solidity`) is an unaudited prototype: use a precompile in production.**
