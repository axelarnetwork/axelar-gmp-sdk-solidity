// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

/**
 * @title ISignatureVerifier
 * @notice Verifies the signature entries of a gateway proof and returns their signers. The gateway sends all the entries
 * of a proof here in one call, so it holds no code of any signature algorithm. Each chain deploys the verifier that holds the algorithms it
 * accepts (see `SignatureVerifier`).
 */
interface ISignatureVerifier {
    error UnsupportedSignatureAlgorithm(uint8 algorithm);
    error InvalidSignatureEncoding();
    error SignatureVerificationFailed(uint8 algorithm);

    /**
     * @notice Verifies the signature entries of a proof and returns their signers
     * @param messageHash The signed 32-byte message
     * @param signatures The entries: an ECDSA signature of 65 bytes, or an algorithm byte, in tofnd's numbering,
     * followed by that algorithm's data
     * @return signers The signer of each entry, in their order
     * @dev Reverts for an algorithm the verifier does not hold, an entry of the wrong length, or a signature that does
     * not verify
     */
    function recoverSigners(bytes32 messageHash, bytes[] calldata signatures)
        external
        view
        returns (address[] memory signers);

    /**
     * @notice Returns the algorithms the verifier holds, in increasing order
     */
    function supportedSignatureAlgorithms() external pure returns (uint8[] memory);
}
