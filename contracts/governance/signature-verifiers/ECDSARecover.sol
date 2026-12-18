// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { ECDSA } from '../../libs/ECDSA.sol';

import { SignatureVerifier } from './SignatureVerifier.sol';

/**
 * @title ECDSARecover
 * @notice Verifies ECDSA (secp256k1) signatures by recovering their signer, as the gateway did before it had signature
 * verifiers. An entry is the 65-byte signature (r || s || v), or 0x00 || signature.
 */
abstract contract ECDSARecover is SignatureVerifier {
    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bool storedPublicKey,
        bytes calldata signature
    ) internal view virtual override returns (address) {
        if (algorithm != ALGORITHM_ECDSA) {
            return super._recoverSigner(messageHash, algorithm, storedPublicKey, signature);
        }

        // an ECDSA signer is recovered from its signature, so an entry never refers to a stored public key
        if (storedPublicKey || signature.length != ECDSA_SIGNATURE_LEN) revert InvalidSignatureEncoding();

        return ECDSA.recover(messageHash, signature);
    }

    function _supportedAlgorithms() internal pure virtual override returns (uint8[] memory) {
        return _prependAlgorithm(ALGORITHM_ECDSA, super._supportedAlgorithms());
    }
}
