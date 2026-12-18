// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { ISignatureVerifier } from '../../interfaces/ISignatureVerifier.sol';

/**
 * @title SignatureVerifier
 * @notice The base of a chain's signature verifier: it reads the signature entries of a proof that the gateway sends
 * it, ECDSA ones included, and returns their signers. How each algorithm is verified is up to the mix-ins the chain's
 * verifier inherits, one per algorithm (such as `ECDSARecover` or `MLDSA65Precompile`); an algorithm without a mix-in
 * is rejected. A chain's verifier is generated from `config.json` by `scripts/generateSignatureVerifiers.js`, with the
 * chain's precompile addresses as constants, so that it holds only the code of its algorithms.
 * @dev An entry is an ECDSA signature of 65 bytes (r || s || v), or an algorithm byte, in the numbering of tofnd and
 * ampd, followed by that algorithm's data, as its mix-in describes. Any entry of 65 bytes is read as ECDSA without its
 * algorithm byte, so no algorithm may give 65-byte entries. With the stored public key flag 0x80 in the algorithm byte,
 * an entry carries the 20-byte signer address instead of the public key; the verifier reads the key, which the
 * multisig stored under that address, from the multisig that calls it.
 *
 * Each mix-in overrides `_recoverSigner` with the branch of its algorithm, and passes every other algorithm on to the
 * next mix-in (`super`), down to this contract, which rejects it. Likewise for `_supportedAlgorithms`. A verifier has no
 * owner, no storage and no constructor arguments: what it accepts is fixed by its code.
 */
abstract contract SignatureVerifier is ISignatureVerifier {
    uint8 internal constant ALGORITHM_ECDSA = 0;

    /// @dev Set in the algorithm byte of an entry that carries the signer address instead of its public key
    uint8 internal constant STORED_PUBLIC_KEY_FLAG = 0x80;

    uint256 internal constant ECDSA_SIGNATURE_LEN = 65;

    /**
     * @notice Verifies the signature entries of a proof and returns their signers, in their order
     * @dev Reverts for an algorithm this verifier does not hold, an entry of the wrong length, or a signature that
     * does not verify
     */
    function recoverSigners(bytes32 messageHash, bytes[] calldata signatures)
        external
        view
        returns (address[] memory signers)
    {
        uint256 signaturesLength = signatures.length;
        signers = new address[](signaturesLength);

        for (uint256 i; i < signaturesLength; ++i) {
            bytes calldata signature = signatures[i];

            if (signature.length == ECDSA_SIGNATURE_LEN) {
                signers[i] = _recoverSigner(messageHash, ALGORITHM_ECDSA, false, signature);
            } else {
                if (signature.length == 0) revert InvalidSignatureEncoding();

                // the first byte is the algorithm, with the stored public key flag in its top bit
                uint8 algorithmByte = uint8(signature[0]);

                signers[i] = _recoverSigner(
                    messageHash,
                    algorithmByte & ~STORED_PUBLIC_KEY_FLAG,
                    algorithmByte & STORED_PUBLIC_KEY_FLAG != 0,
                    signature[1:]
                );
            }
        }
    }

    /**
     * @notice Returns the algorithms this verifier holds, in increasing order
     */
    function supportedSignatureAlgorithms() external pure returns (uint8[] memory) {
        return _supportedAlgorithms();
    }

    /**
     * @dev Returns the signer of one entry: its algorithm, whether it refers to a stored public key (the top bit of its
     * algorithm byte), and its data after the algorithm byte. The mix-ins override it; this end of the chain rejects the
     * algorithms none of them holds.
     */
    function _recoverSigner(
        bytes32, /* messageHash */
        uint8 algorithm,
        bool, /* storedPublicKey */
        bytes calldata /* data */
    ) internal view virtual returns (address) {
        revert UnsupportedSignatureAlgorithm(algorithm);
    }

    /**
     * @dev Returns the algorithms of the mix-ins. Each mix-in puts its algorithm in front of those of the next ones.
     */
    function _supportedAlgorithms() internal pure virtual returns (uint8[] memory) {
        return new uint8[](0);
    }

    /***********\
    |* Helpers *|
    \***********/

    function _prependAlgorithm(uint8 algorithm, uint8[] memory algorithms)
        internal
        pure
        returns (uint8[] memory result)
    {
        uint256 length = algorithms.length;
        result = new uint8[](length + 1);
        result[0] = algorithm;

        for (uint256 i; i < length; ++i) {
            result[i + 1] = algorithms[i];
        }
    }

    /**
     * @dev Verifies with a precompile that takes publicKey || signature || message and returns 32 bytes: 1 for a valid
     * signature, 0 otherwise. That is the interface of Polygon PoS's ML-DSA-65 precompile (0xPolygon/bor#2516) and of
     * EIP-8355's ML-DSA precompiles. Any other result, such as the empty output of an address without a precompile,
     * counts as invalid, so a verifier deployed with a wrong address, or on a chain before the precompile is activated,
     * rejects every signature rather than accepting one.
     */
    function _verifyWithPrecompile(
        address precompile,
        bytes memory publicKey,
        bytes calldata signature,
        bytes32 messageHash
    ) internal view returns (bool) {
        (bool success, bytes memory result) = precompile.staticcall(
            abi.encodePacked(publicKey, signature, messageHash)
        );

        return success && result.length == 32 && abi.decode(result, (uint256)) == 1;
    }
}
