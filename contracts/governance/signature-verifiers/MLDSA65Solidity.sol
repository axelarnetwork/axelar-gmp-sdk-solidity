// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { MLDSA65Verifier } from '../../libs/MLDSA65Verifier.sol';

import { ALGORITHM_ML_DSA_65, ML_DSA_65_PUBLIC_KEY_LEN, ML_DSA_65_SIGNATURE_LEN } from '../../libs/MLDSA65.sol';

import { SignatureVerifier } from './SignatureVerifier.sol';

/**
 * WARNING: NOT PRODUCTION CODE. DON'T SHIP. USE PRECOMPILE!!!
 *
 * @title MLDSA65Solidity
 * @notice Verifies ML-DSA-65 signatures in Solidity, with `MLDSA65Verifier` compiled in: about 35M gas per signature,
 * for devnets and chains with a high gas limit. `MLDSA65Verifier` is an unaudited prototype. An entry is
 * 0x02 || publicKey (1952 bytes) || signature (3309 bytes).
 */
abstract contract MLDSA65Solidity is SignatureVerifier, MLDSA65Verifier {
    // slither-disable-next-line dead-code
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

        if (!_verifyMlDsa65Signature(publicKey, abi.encodePacked(messageHash), signature)) {
            revert SignatureVerificationFailed(algorithm);
        }

        return signer;
    }

    // slither-disable-next-line dead-code
    function _supportedAlgorithms() internal pure virtual override returns (uint8[] memory) {
        return _prependAlgorithm(ALGORITHM_ML_DSA_65, super._supportedAlgorithms());
    }
}
