// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { MLDSA65Precompile } from '../../governance/signature-verifiers/MLDSA65Precompile.sol';

/**
 * @title TestMLDSA65OnlyVerifier
 * @notice A verifier without ECDSA, as the generator builds for a config without `ECDSARecover`, with the precompile
 * address given at deployment so that tests can put a stand-in anywhere
 */
contract TestMLDSA65OnlyVerifier is MLDSA65Precompile {
    address internal immutable precompile;

    constructor(address precompile_) {
        precompile = precompile_;
    }

    function _mlDsa65Precompile() internal view override returns (address) {
        return precompile;
    }

    function _mlDsa65PrecompileMessageFirst() internal pure override returns (bool) {
        return false;
    }
}
