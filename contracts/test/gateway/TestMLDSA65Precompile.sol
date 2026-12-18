// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { MLDSA65Verifier } from '../../libs/MLDSA65Verifier.sol';

/**
 * @title TestMLDSA65Precompile
 * @notice Stands in for an ML-DSA-65 verification precompile in tests, with the interface of Polygon PoS's:
 * the input is publicKey (1952 bytes) || signature (3309 bytes) || message, and the output is always 32 bytes,
 * 1 for a valid signature and 0 for anything else, including input that is too short. It never reverts.
 * @dev The tests put its runtime code at the precompile's address (hardhat_setCode). It verifies with
 * `MLDSA65Verifier`, through a call to itself.
 */
contract TestMLDSA65Precompile is MLDSA65Verifier {
    function verify(
        bytes calldata publicKey,
        bytes calldata message,
        bytes calldata signature
    ) external pure returns (bool) {
        return _verifyMlDsa65Signature(publicKey, message, signature);
    }

    // solhint-disable-next-line payable-fallback
    fallback(bytes calldata input) external returns (bytes memory) {
        bool valid;

        if (input.length >= PUBLIC_KEY_LEN + SIGNATURE_LEN) {
            try
                this.verify(
                    input[:PUBLIC_KEY_LEN],
                    input[PUBLIC_KEY_LEN + SIGNATURE_LEN:],
                    input[PUBLIC_KEY_LEN:PUBLIC_KEY_LEN + SIGNATURE_LEN]
                )
            returns (bool result) {
                valid = result;
            } catch {}
        }

        return abi.encode(valid ? uint256(1) : uint256(0));
    }
}
