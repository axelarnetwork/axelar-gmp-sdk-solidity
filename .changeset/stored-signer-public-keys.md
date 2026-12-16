---
'@axelar-network/axelar-gmp-sdk-solidity': minor
---

Signer public keys can be stored by the Amplifier gateway, so that proofs refer to a signer instead of carrying its public key. `AxelarAmplifierGateway` stores keys that Axelar announces in messages to the gateway (`execute`, from the source set with `setPublicKeySource`), lets the operator or the owner store keys directly (`storePublicKeys`), and returns them with `publicKey(signer)`. `AxelarAmplifierGatewayMLDSA65` accepts an ML-DSA-65 entry `0x82 || signer || signature` (algorithm byte with the stored public key flag `0x80`) once the signer's key is stored, next to `0x02 || publicKey || signature`. `BaseWeightedMultisig` gets the key storage and the helpers `_inlinePublicKeySignature` and `_storedPublicKeySignature` for `_recoverSigner` overrides.
