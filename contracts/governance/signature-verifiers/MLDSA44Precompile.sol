// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { SignatureVerifier } from './SignatureVerifier.sol';

/**
 * @title MLDSA44Precompile
 * @notice Verifies ML-DSA-44 signatures with the chain's precompile, which takes publicKey || signature || message and
 * returns a 32-byte 1 for a valid signature, such as EIP-8355's VERIFY_MLDSA44. An entry is
 * 0x04 || publicKey (1312 bytes) || signature (2420 bytes).
 * @dev The chain's verifier, generated from its config, overrides `_mlDsa44Precompile` with the precompile's
 * address as a constant.
 */
abstract contract MLDSA44Precompile is SignatureVerifier {
    /// @dev The algorithm byte of ML-DSA-44, as ALGORITHM_ML_DSA_44 in tofnd and ampd
    uint8 internal constant ALGORITHM_ML_DSA_44 = 4;
    uint256 internal constant ML_DSA_44_PUBLIC_KEY_LEN = 1312;
    uint256 internal constant ML_DSA_44_SIGNATURE_LEN = 2420;

    /**
     * @notice Returns the address of the chain's ML-DSA-44 precompile
     */
    function mlDsa44Precompile() external view returns (address) {
        return _mlDsa44Precompile();
    }

    function _mlDsa44Precompile() internal view virtual returns (address);

    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bytes calldata data
    ) internal view virtual override returns (address) {
        if (algorithm != ALGORITHM_ML_DSA_44) {
            return super._recoverSigner(messageHash, algorithm, data);
        }

        if (data.length != ML_DSA_44_PUBLIC_KEY_LEN + ML_DSA_44_SIGNATURE_LEN) revert InvalidSignatureEncoding();

        // the signer address is the last 20 bytes of keccak256 of the public key
        bytes memory publicKey = data[:ML_DSA_44_PUBLIC_KEY_LEN];
        address signer = address(uint160(uint256(keccak256(publicKey))));
        bytes calldata signature = data[ML_DSA_44_PUBLIC_KEY_LEN:];

        if (!_verifyWithPrecompile(_mlDsa44Precompile(), publicKey, signature, messageHash)) {
            revert SignatureVerificationFailed(algorithm);
        }

        return signer;
    }

    function _supportedAlgorithms() internal pure virtual override returns (uint8[] memory) {
        return _prependAlgorithm(ALGORITHM_ML_DSA_44, super._supportedAlgorithms());
    }
}
