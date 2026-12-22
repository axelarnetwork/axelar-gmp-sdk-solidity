// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { ALGORITHM_ML_DSA_65, ML_DSA_65_PUBLIC_KEY_LEN, ML_DSA_65_SIGNATURE_LEN } from '../../libs/MLDSA65.sol';

import { SignatureVerifier } from './SignatureVerifier.sol';

/**
 * @title MLDSA65Precompile
 * @notice Verifies ML-DSA-65 signatures with the chain's precompile, which returns a 32-byte 1 for a valid signature
 * and takes publicKey || signature || message (Polygon PoS's 0xPolygon/bor#2516, EIP-8355's VERIFY_MLDSA65) or
 * publicKey || message || signature (BNB Smart Chain's BEP-736). An entry is 0x02 || publicKey (1952 bytes) ||
 * signature (3309 bytes).
 * @dev The chain's verifier, generated from its config, overrides `_mlDsa65Precompile` and
 * `_mlDsa65PrecompileMessageFirst` with the precompile's address and input order as constants.
 */
abstract contract MLDSA65Precompile is SignatureVerifier {
    /**
     * @notice Returns the address of the chain's ML-DSA-65 precompile
     */
    function mlDsa65Precompile() external view returns (address) {
        return _mlDsa65Precompile();
    }

    /**
     * @notice Returns whether the chain's ML-DSA-65 precompile takes the message before the signature
     */
    function mlDsa65PrecompileMessageFirst() external view returns (bool) {
        return _mlDsa65PrecompileMessageFirst();
    }

    function _mlDsa65Precompile() internal view virtual returns (address);

    function _mlDsa65PrecompileMessageFirst() internal view virtual returns (bool);

    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bytes calldata data
    ) internal view virtual override returns (address) {
        if (algorithm != ALGORITHM_ML_DSA_65) {
            return super._recoverSigner(messageHash, algorithm, data);
        }

        if (data.length != ML_DSA_65_PUBLIC_KEY_LEN + ML_DSA_65_SIGNATURE_LEN) revert InvalidSignatureEncoding();

        // the signer address is the last 20 bytes of keccak256 of the public key
        bytes memory publicKey = data[:ML_DSA_65_PUBLIC_KEY_LEN];
        address signer = address(uint160(uint256(keccak256(publicKey))));
        bytes calldata signature = data[ML_DSA_65_PUBLIC_KEY_LEN:];

        // the precompile returns a 32-byte 1 for a valid signature. Any other result, such as the empty output of an
        // address without a precompile, rejects the signature, so a verifier with a wrong address or input order, or on
        // a chain before the precompile is activated, rejects every signature rather than accepting one.
        bytes memory input = _mlDsa65PrecompileMessageFirst()
            ? abi.encodePacked(publicKey, messageHash, signature)
            : abi.encodePacked(publicKey, signature, messageHash);

        (bool success, bytes memory result) = _mlDsa65Precompile().staticcall(input);

        if (!success || result.length != 32 || abi.decode(result, (uint256)) != 1) {
            revert SignatureVerificationFailed(algorithm);
        }

        return signer;
    }

    function _supportedAlgorithms() internal pure virtual override returns (uint8[] memory) {
        return _prependAlgorithm(ALGORITHM_ML_DSA_65, super._supportedAlgorithms());
    }
}
