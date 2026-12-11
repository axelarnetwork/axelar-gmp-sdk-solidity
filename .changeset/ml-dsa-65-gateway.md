---
'@axelar-network/axelar-gmp-sdk-solidity': minor
---

Added `AxelarAmplifierGatewayMLDSA65`, an Amplifier gateway that accepts ML-DSA-65 (FIPS 204) signatures from its signers next to ECDSA ones, verified by the new `MLDSA65Verifier` contract. `BaseWeightedMultisig` gets a virtual `_recoverSigner` hook for this.
