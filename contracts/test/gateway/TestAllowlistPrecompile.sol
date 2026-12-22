// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

/**
 * @title TestAllowlistPrecompile
 * @notice Stands in for a signature verification precompile of any input layout in tests: it returns a 32-byte 1
 * for an input whose keccak256 the test allowed, after checking the signature off chain, and a 32-byte 0 for any
 * other input. It never reverts.
 * @dev The tests put its runtime code at the precompile's address (hardhat_setCode) and call `allow` there. It stands
 * in for verifiers that have no Solidity implementation (ML-DSA-44), and costs little gas, so that gas measurements
 * show the gateway's and the adapter's own cost.
 */
contract TestAllowlistPrecompile {
    mapping(bytes32 => bool) public allowed;

    function allow(bytes32 inputHash) external {
        allowed[inputHash] = true;
    }

    // solhint-disable-next-line payable-fallback
    fallback(bytes calldata input) external returns (bytes memory) {
        return abi.encode(allowed[keccak256(input)] ? uint256(1) : uint256(0));
    }
}
