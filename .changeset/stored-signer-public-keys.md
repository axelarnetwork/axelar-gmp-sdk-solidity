---
'@axelar-network/axelar-gmp-sdk-solidity': minor
---

Signer public keys can be stored by the Amplifier gateway, so that proofs can refer to a signer instead of carrying its public key. `AxelarAmplifierGateway` stores keys that Axelar announces in messages to the gateway (`execute`, from the source set with `setPublicKeySource`), and lets the operator or the owner store keys directly (`storePublicKeys`). `BaseWeightedMultisig` keeps the keys and returns them with `publicKey(signer)`.
