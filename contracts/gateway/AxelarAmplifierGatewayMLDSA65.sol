// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { IMLDSA65Verifier } from '../interfaces/IMLDSA65Verifier.sol';

import { AxelarAmplifierGateway } from './AxelarAmplifierGateway.sol';

/**
 * @title AxelarAmplifierGatewayMLDSA65
 * @notice An AxelarAmplifierGateway that accepts ML-DSA-65 (FIPS 204) signatures from its signers, next to ECDSA ones.
 * @dev An entry of `Proof.signatures` is either:
 * - an ECDSA signature, 65 bytes (r || s || v), as before, so that an existing gateway can be upgraded to this
 *   implementation while its ECDSA signers keep signing, and then rotate to ML-DSA-65 signers;
 * - or an algorithm byte followed by that algorithm's data. The byte uses the numbering of tofnd and ampd:
 *   - ALGORITHM_ECDSA = 0: the 65-byte ECDSA signature, 66 bytes in all;
 *   - ALGORITHM_ML_DSA_65 = 2: the public key (pkEncode, 1952 bytes) followed by the signature (3309 bytes),
 *     since a signer cannot be recovered from an ML-DSA-65 signature: 5262 bytes in all;
 *   - ALGORITHM_ML_DSA_65 | STORED_PUBLIC_KEY_FLAG = 0x82: once the public key is stored by the gateway
 *     (`storePublicKeys`, after the signers are rotated in), the 20-byte signer address followed by the signature:
 *     3330 bytes in all.
 * The signer address of an ML-DSA-65 key is the last 20 bytes of keccak256 of its encoded public key.
 * The signed message is the 32-byte `messageHashToSign`, signed with pure ML-DSA and an empty context.
 * An algorithm added later must not give 65-byte entries, which are ECDSA.
 */
contract AxelarAmplifierGatewayMLDSA65 is AxelarAmplifierGateway {
    uint256 internal constant ECDSA_SIGNATURE_LEN = 65;

    /// @dev The algorithm byte of an ECDSA entry, as ALGORITHM_ECDSA in tofnd and ampd
    uint8 internal constant ALGORITHM_ECDSA = 0;

    /// @dev The algorithm byte of an ML-DSA-65 entry, as ALGORITHM_ML_DSA_65 in tofnd and ampd
    uint8 internal constant ALGORITHM_ML_DSA_65 = 2;
    uint256 internal constant ML_DSA_65_PUBLIC_KEY_LEN = 1952;
    uint256 internal constant ML_DSA_65_SIGNATURE_LEN = 3309;

    /// @dev The stateless contract that verifies ML-DSA-65 signatures
    IMLDSA65Verifier public immutable mlDsa65Verifier;

    error InvalidMLDSA65Verifier();
    error InvalidMLDSA65Signature();
    error UnsupportedSignatureAlgorithm(uint8 algorithm);
    error InvalidSignatureEncoding();

    /**
     * @dev Initializes the contract.
     * @param previousSignersRetention_ The number of previous signers to retain
     * @param domainSeparator_ The domain separator for the signer proof
     * @param minimumRotationDelay_ The minimum delay required between rotations
     * @param mlDsa65Verifier_ The contract that verifies ML-DSA-65 signatures
     */
    constructor(
        uint256 previousSignersRetention_,
        bytes32 domainSeparator_,
        uint256 minimumRotationDelay_,
        address mlDsa65Verifier_
    ) AxelarAmplifierGateway(previousSignersRetention_, domainSeparator_, minimumRotationDelay_) {
        if (mlDsa65Verifier_.code.length == 0) revert InvalidMLDSA65Verifier();

        mlDsa65Verifier = IMLDSA65Verifier(mlDsa65Verifier_);
    }

    /**
     * @notice Returns the signer address of an ECDSA or an ML-DSA-65 signature entry, see the contract notes
     * @dev Reverts for an unknown algorithm byte, an entry of the wrong length, or an ML-DSA-65 signature that
     * does not verify
     */
    function _recoverSigner(bytes32 messageHash, bytes calldata signature) internal view override returns (address) {
        if (signature.length == ECDSA_SIGNATURE_LEN) return super._recoverSigner(messageHash, signature);

        if (signature.length == 0) revert InvalidSignatureEncoding();

        uint8 algorithm = uint8(signature[0]);

        if (algorithm == ALGORITHM_ECDSA) {
            if (signature.length != 1 + ECDSA_SIGNATURE_LEN) revert InvalidSignatureEncoding();

            return super._recoverSigner(messageHash, signature[1:]);
        }

        if (algorithm == ALGORITHM_ML_DSA_65) {
            if (signature.length != 1 + ML_DSA_65_PUBLIC_KEY_LEN + ML_DSA_65_SIGNATURE_LEN) {
                revert InvalidSignatureEncoding();
            }

            (address signer, bytes memory publicKey, bytes calldata mlDsaSignature) = _inlinePublicKeySignature(
                signature[1:],
                ML_DSA_65_PUBLIC_KEY_LEN
            );

            return _verifyMlDsa65(messageHash, signer, publicKey, mlDsaSignature);
        }

        if (algorithm == ALGORITHM_ML_DSA_65 | STORED_PUBLIC_KEY_FLAG) {
            if (signature.length != 1 + 20 + ML_DSA_65_SIGNATURE_LEN) revert InvalidSignatureEncoding();

            (address signer, bytes memory publicKey, bytes calldata mlDsaSignature) = _storedPublicKeySignature(
                signature[1:],
                ML_DSA_65_PUBLIC_KEY_LEN
            );

            return _verifyMlDsa65(messageHash, signer, publicKey, mlDsaSignature);
        }

        revert UnsupportedSignatureAlgorithm(algorithm);
    }

    /**
     * @dev Verifies an ML-DSA-65 signature of `signer` with its public key, and returns the signer
     */
    function _verifyMlDsa65(
        bytes32 messageHash,
        address signer,
        bytes memory publicKey,
        bytes calldata signature
    ) internal view returns (address) {
        if (!mlDsa65Verifier.verify(publicKey, abi.encodePacked(messageHash), signature)) {
            revert InvalidMLDSA65Signature();
        }

        return signer;
    }
}
