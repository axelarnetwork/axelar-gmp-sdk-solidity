// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

// ML-DSA-65 (FIPS 204), shared by the contracts that verify it

/// @dev The algorithm byte of ML-DSA-65, as ALGORITHM_ML_DSA_65 in tofnd and ampd
uint8 constant ALGORITHM_ML_DSA_65 = 2;

/// @dev The length of an encoded public key (pkEncode)
uint256 constant ML_DSA_65_PUBLIC_KEY_LEN = 1952;

/// @dev The length of an encoded signature (sigEncode)
uint256 constant ML_DSA_65_SIGNATURE_LEN = 3309;
