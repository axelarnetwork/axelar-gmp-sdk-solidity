---
'@axelar-network/axelar-gmp-sdk-solidity': minor
---

The signature verifiers accept ML-DSA entries that refer to a stored public key: with the stored public key flag `0x80` in the algorithm byte, such as `0x82 || signer || signature`, next to `0x02 || publicKey || signature`. The verifier reads the key from the multisig that calls it (`publicKey(signer)`).
