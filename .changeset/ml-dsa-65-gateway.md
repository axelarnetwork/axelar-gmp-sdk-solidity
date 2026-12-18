---
'@axelar-network/axelar-gmp-sdk-solidity': major
---

`AxelarAmplifierGateway` accepts ML-DSA (FIPS 204) signatures from its signers, next to ECDSA ones, through a signature verifier: one per chain, holding only the signature algorithms that chain accepts. `BaseWeightedMultisig`, and so `AxelarAmplifierGateway` and `InterchainMultisig`, take the verifier as a new constructor argument and call it once per proof, and hold no signature algorithm code themselves. Each chain's verifier, `<Chain>SignatureVerifier`, is generated from `contracts/governance/signature-verifiers/config.json` out of mix-ins, with the chain's precompile addresses as constants: `ECDSARecover` for ECDSA, `MLDSA65Precompile` and `MLDSA44Precompile` for a chain's precompile, `MLDSA65Solidity` for ML-DSA-65 in Solidity, with the new `MLDSA65Verifier`. A proof entry is a 65-byte ECDSA signature as before, or an algorithm byte followed by that algorithm's data, such as `0x02 || publicKey || signature` for ML-DSA-65.
