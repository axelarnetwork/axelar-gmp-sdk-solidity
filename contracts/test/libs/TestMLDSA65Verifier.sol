// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { MLDSA65Verifier } from '../../libs/MLDSA65Verifier.sol';

/**
 * @title TestMLDSA65Verifier
 * @notice Exposes `MLDSA65Verifier` for its tests against the Go and @noble/post-quantum vectors.
 */
contract TestMLDSA65Verifier is MLDSA65Verifier {
    function verify(
        bytes calldata publicKey,
        bytes calldata message,
        bytes calldata signature
    ) external pure returns (bool) {
        return _verifyMlDsa65Signature(publicKey, message, signature);
    }
}
