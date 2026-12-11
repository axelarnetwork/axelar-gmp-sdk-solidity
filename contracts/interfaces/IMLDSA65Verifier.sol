// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

/**
 * @title IMLDSA65Verifier
 * @notice Verifies ML-DSA-65 signatures (FIPS 204): pure ML-DSA with an empty context string.
 */
interface IMLDSA65Verifier {
    /**
     * @notice Verifies an ML-DSA-65 signature
     * @param publicKey The encoded public key (pkEncode, 1952 bytes)
     * @param message The signed message
     * @param signature The encoded signature (sigEncode, 3309 bytes)
     * @return True if the signature is valid, false otherwise (including for keys and signatures of the wrong length)
     */
    function verify(
        bytes calldata publicKey,
        bytes calldata message,
        bytes calldata signature
    ) external view returns (bool);
}
