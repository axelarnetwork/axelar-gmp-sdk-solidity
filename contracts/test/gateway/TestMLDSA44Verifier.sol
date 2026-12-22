// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { ECDSARecover } from '../../governance/signature-verifiers/ECDSARecover.sol';
import { MLDSA44Precompile } from '../../governance/signature-verifiers/MLDSA44Precompile.sol';

/**
 * @title TestMLDSA44Verifier
 * @notice A verifier of ECDSA and ML-DSA-44 by a precompile, as the generator builds it, but with the precompile address
 * given at deployment so that tests can put a stand-in anywhere
 */
contract TestMLDSA44Verifier is MLDSA44Precompile, ECDSARecover {
    address internal immutable precompile;

    constructor(address precompile_) {
        precompile = precompile_;
    }

    function _mlDsa44Precompile() internal view override returns (address) {
        return precompile;
    }

    function _mlDsa44PrecompileMessageFirst() internal pure override returns (bool) {
        return false;
    }

    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bytes calldata data
    ) internal view override(MLDSA44Precompile, ECDSARecover) returns (address) {
        return super._recoverSigner(messageHash, algorithm, data);
    }

    function _supportedAlgorithms() internal pure override(MLDSA44Precompile, ECDSARecover) returns (uint8[] memory) {
        return super._supportedAlgorithms();
    }
}
