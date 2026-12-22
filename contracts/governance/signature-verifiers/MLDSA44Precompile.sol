// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { SignatureVerifier } from './SignatureVerifier.sol';

/// @dev The algorithm byte of ML-DSA-44, as ALGORITHM_ML_DSA_44 in tofnd and ampd
uint8 constant ALGORITHM_ML_DSA_44 = 4;
uint256 constant ML_DSA_44_PUBLIC_KEY_LEN = 1312;
uint256 constant ML_DSA_44_SIGNATURE_LEN = 2420;

/**
 * @title MLDSA44Precompile
 * @notice Verifies ML-DSA-44 signatures with the chain's precompile, which returns a 32-byte 1 for a valid signature
 * and takes publicKey || signature || message (EIP-8355's VERIFY_MLDSA44) or publicKey || message || signature. An
 * entry is 0x04 || publicKey (1312 bytes) || signature (2420 bytes).
 * @dev The chain's verifier, generated from its config, overrides `_mlDsa44Precompile` and
 * `_mlDsa44PrecompileMessageFirst` with the precompile's address and input order as constants.
 */
abstract contract MLDSA44Precompile is SignatureVerifier {
    /**
     * @notice Returns the address of the chain's ML-DSA-44 precompile
     */
    function mlDsa44Precompile() external view returns (address) {
        return _mlDsa44Precompile();
    }

    /**
     * @notice Returns whether the chain's ML-DSA-44 precompile takes the message before the signature
     */
    function mlDsa44PrecompileMessageFirst() external view returns (bool) {
        return _mlDsa44PrecompileMessageFirst();
    }

    function _mlDsa44Precompile() internal view virtual returns (address);

    function _mlDsa44PrecompileMessageFirst() internal view virtual returns (bool);

    // slither-disable-next-line dead-code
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

        // the precompile returns a 32-byte 1 for a valid signature. Any other result, such as the empty output of an
        // address without a precompile, rejects the signature, so a verifier with a wrong address or input order, or on
        // a chain before the precompile is activated, rejects every signature rather than accepting one.
        bytes memory input = _mlDsa44PrecompileMessageFirst()
            ? bytes.concat(publicKey, messageHash, signature)
            : bytes.concat(publicKey, signature, messageHash);

        (bool success, bytes memory result) = _mlDsa44Precompile().staticcall(input);

        if (!success || result.length != 32 || abi.decode(result, (uint256)) != 1) {
            revert SignatureVerificationFailed(algorithm);
        }

        return signer;
    }

    // slither-disable-next-line dead-code
    function _supportedAlgorithms() internal pure virtual override returns (uint8[] memory) {
        return _prependAlgorithm(ALGORITHM_ML_DSA_44, super._supportedAlgorithms());
    }
}
