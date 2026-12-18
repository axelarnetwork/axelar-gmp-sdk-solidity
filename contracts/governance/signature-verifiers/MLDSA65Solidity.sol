// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { ISignerPublicKeys } from '../../interfaces/ISignatureVerifier.sol';
import { MLDSA65Verifier } from '../../libs/MLDSA65Verifier.sol';

import { ALGORITHM_ML_DSA_65, ML_DSA_65_PUBLIC_KEY_LEN, ML_DSA_65_SIGNATURE_LEN } from '../../libs/MLDSA65.sol';

import { SignatureVerifier } from './SignatureVerifier.sol';

/**
 * WARNING: NOT PRODUCTION CODE. DON'T SHIP. USE PRECOMPILE!!!
 *
 * @title MLDSA65Solidity
 * @notice Verifies ML-DSA-65 signatures in Solidity, with `MLDSA65Verifier` compiled in: about 35M gas per signature,
 * for devnets and chains with a high gas limit. `MLDSA65Verifier` is an unaudited prototype. An entry is
 * 0x02 || publicKey (1952 bytes) || signature (3309 bytes), or, with a stored public key, 0x82 || signer (20 bytes) ||
 * signature.
 */
abstract contract MLDSA65Solidity is SignatureVerifier, MLDSA65Verifier {
    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bool storedPublicKey,
        bytes calldata data
    ) internal view virtual override returns (address) {
        if (algorithm != ALGORITHM_ML_DSA_65) {
            return super._recoverSigner(messageHash, algorithm, storedPublicKey, data);
        }

        address signer;
        bytes memory publicKey;
        bytes calldata signature;

        if (!storedPublicKey) {
            // publicKey || signature: the signer address is the last 20 bytes of keccak256 of the public key
            if (data.length != ML_DSA_65_PUBLIC_KEY_LEN + ML_DSA_65_SIGNATURE_LEN) revert InvalidSignatureEncoding();

            publicKey = data[:ML_DSA_65_PUBLIC_KEY_LEN];
            signer = address(uint160(uint256(keccak256(publicKey))));
            signature = data[ML_DSA_65_PUBLIC_KEY_LEN:];
        } else {
            // signer || signature: the public key is the one the multisig stored under the signer address
            if (data.length != 20 + ML_DSA_65_SIGNATURE_LEN) revert InvalidSignatureEncoding();

            signer = address(bytes20(data[:20]));
            publicKey = ISignerPublicKeys(msg.sender).publicKey(signer);
            if (publicKey.length != ML_DSA_65_PUBLIC_KEY_LEN) revert PublicKeyNotStored(signer);
            signature = data[20:];
        }

        if (!_verifyMlDsa65Signature(publicKey, abi.encodePacked(messageHash), signature)) {
            revert SignatureVerificationFailed(algorithm);
        }

        return signer;
    }

    function _supportedAlgorithms() internal pure virtual override returns (uint8[] memory) {
        return _prependAlgorithm(ALGORITHM_ML_DSA_65, super._supportedAlgorithms());
    }
}
