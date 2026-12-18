---
'@axelar-network/axelar-gmp-sdk-solidity': minor
---

Signer public keys can be stored by the Amplifier gateway, so that proofs can refer to a signer instead of carrying its public key. `AxelarAmplifierGateway` stores keys signed by the Axelar signers with `storePublicKeys(publicKeys, proof)` (new command type `StorePublicKeys`), and `BaseWeightedMultisig` keeps them and returns them with `publicKey(signer)`. A proof entry `(algorithm | 0x80) || signer || signature`, such as `0x82` for ML-DSA-65, refers to the signer's stored key: the gateway turns it back into `algorithm || publicKey || signature` before the signature verifier sees it.
