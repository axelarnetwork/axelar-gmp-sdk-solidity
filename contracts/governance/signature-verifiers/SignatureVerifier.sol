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
 * algorithm byte, so no algorithm may give 65-byte entries.
 *
 * Each mix-in overrides `_recoverSigner` with the branch of its algorithm, and passes every other algorithm on to the
 * next mix-in (`super`), down to this contract, which rejects it. Likewise for `_supportedAlgorithms`. A verifier has no
 * owner, no storage and no constructor arguments: what it accepts is fixed by its code.
 */
abstract contract SignatureVerifier is ISignatureVerifier {
    uint8 internal constant ALGORITHM_ECDSA = 0;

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
            uint8 algorithm;
            address signer;

            if (signature.length == ECDSA_SIGNATURE_LEN) {
                algorithm = ALGORITHM_ECDSA;
                signer = _recoverSigner(messageHash, algorithm, signature);
            } else {
                if (signature.length == 0) revert InvalidSignatureEncoding();

                algorithm = uint8(signature[0]);
                signer = _recoverSigner(messageHash, algorithm, signature[1:]);
            }

            // no mix-in holds the algorithm: a mix-in never returns the zero address for one it holds
            if (signer == address(0)) revert UnsupportedSignatureAlgorithm(algorithm);

            signers[i] = signer;
        }
    }

    /**
     * @notice Returns the algorithms this verifier holds, in increasing order
     */
    function supportedSignatureAlgorithms() external pure returns (uint8[] memory) {
        return _supportedAlgorithms();
    }

    /**
     * @dev Returns the signer of one entry: its algorithm, and its data after the algorithm byte. The mix-ins override it,
     * and revert for an entry of their algorithm that does not verify; this end of the chain returns the zero address for
     * the algorithms none of them holds, which `recoverSigners` rejects.
     */
    function _recoverSigner(
        bytes32, /* messageHash */
        uint8, /* algorithm */
        bytes calldata /* data */
    ) internal view virtual returns (address) {
        return address(0);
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
}
