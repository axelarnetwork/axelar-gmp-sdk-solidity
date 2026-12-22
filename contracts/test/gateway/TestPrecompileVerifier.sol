// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { ECDSARecover } from '../../governance/signature-verifiers/ECDSARecover.sol';
import { MLDSA44Precompile } from '../../governance/signature-verifiers/MLDSA44Precompile.sol';
import { MLDSA65Precompile } from '../../governance/signature-verifiers/MLDSA65Precompile.sol';

/**
 * @title TestPrecompileVerifier
 * @notice A verifier of ECDSA, ML-DSA-65 and ML-DSA-44 by precompiles, as the generator builds it, but with the precompile
 * addresses given at deployment so that tests can put stand-ins anywhere
 */
contract TestPrecompileVerifier is MLDSA44Precompile, MLDSA65Precompile, ECDSARecover {
    address internal immutable mlDsa65;
    address internal immutable mlDsa44;

    constructor(address mlDsa65_, address mlDsa44_) {
        mlDsa65 = mlDsa65_;
        mlDsa44 = mlDsa44_;
    }

    function _mlDsa65Precompile() internal view override returns (address) {
        return mlDsa65;
    }

    function _mlDsa65PrecompileMessageFirst() internal pure override returns (bool) {
        return false;
    }

    function _mlDsa44Precompile() internal view override returns (address) {
        return mlDsa44;
    }

    function _mlDsa44PrecompileMessageFirst() internal pure override returns (bool) {
        return false;
    }

    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bytes calldata data
    ) internal view override(MLDSA44Precompile, MLDSA65Precompile, ECDSARecover) returns (address) {
        return super._recoverSigner(messageHash, algorithm, data);
    }

    function _supportedAlgorithms()
        internal
        pure
        override(MLDSA44Precompile, MLDSA65Precompile, ECDSARecover)
        returns (uint8[] memory)
    {
        return super._supportedAlgorithms();
    }
}
