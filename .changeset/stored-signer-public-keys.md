---
'@axelar-network/axelar-gmp-sdk-solidity': minor
---

Signer public keys can be stored by the Amplifier gateway, so that proofs refer to a signer instead of carrying its public key. `AxelarAmplifierGateway` gets `storePublicKeys(signers, publicKeys)`, which stores the keys of a current or retained signer set (only keys of its signers, sorted by signer address; anyone may call it, typically after a rotation), and `publicKey(signer)`. `AxelarAmplifierGatewayMLDSA65` accepts an ML-DSA-65 entry `0x82 || signer || signature` (algorithm byte with the stored public key flag `0x80`) once the signer's key is stored, next to `0x02 || publicKey || signature`. `BaseWeightedMultisig` gets the key storage and the helpers `_inlinePublicKeySignature` and `_storedPublicKeySignature` for `_recoverSigner` overrides.
