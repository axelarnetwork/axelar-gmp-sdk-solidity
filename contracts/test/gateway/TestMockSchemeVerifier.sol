// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { ISignerPublicKeys } from '../../interfaces/ISignatureVerifier.sol';
import { ECDSA } from '../../libs/ECDSA.sol';
import { ECDSARecover } from '../../governance/signature-verifiers/ECDSARecover.sol';
import { SignatureVerifier } from '../../governance/signature-verifiers/SignatureVerifier.sol';

/**
 * @dev A mix-in of a mock signature scheme whose signer is not recovered from the signature, to test public keys stored
 * by the gateway cheaply. The public key is the 64-byte uncompressed secp256k1 key (so its signer address is the
 * Ethereum address) and the signature a 65-byte ECDSA signature. Entries are `MOCK_ALGORITHM || publicKey || signature`
 * or, with the key stored, `MOCK_ALGORITHM | 0x80 || signer || signature`.
 */
abstract contract TestMockScheme is SignatureVerifier {
    uint8 internal constant MOCK_ALGORITHM = 0x7f;
    uint256 internal constant MOCK_PUBLIC_KEY_LENGTH = 64;
    uint256 internal constant MOCK_SIGNATURE_LENGTH = 65;

    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bool storedPublicKey,
        bytes calldata data
    ) internal view virtual override returns (address) {
        if (algorithm != MOCK_ALGORITHM) {
            return super._recoverSigner(messageHash, algorithm, storedPublicKey, data);
        }

        address signer;
        bytes memory publicKey;
        bytes calldata signature;

        if (!storedPublicKey) {
            // publicKey || signature: the signer address is the last 20 bytes of keccak256 of the public key
            if (data.length != MOCK_PUBLIC_KEY_LENGTH + MOCK_SIGNATURE_LENGTH) revert InvalidSignatureEncoding();

            publicKey = data[:MOCK_PUBLIC_KEY_LENGTH];
            signer = address(uint160(uint256(keccak256(publicKey))));
            signature = data[MOCK_PUBLIC_KEY_LENGTH:];
        } else {
            // signer || signature: the public key is the one the multisig stored under the signer address
            if (data.length != 20 + MOCK_SIGNATURE_LENGTH) revert InvalidSignatureEncoding();

            signer = address(bytes20(data[:20]));
            publicKey = ISignerPublicKeys(msg.sender).publicKey(signer);
            if (publicKey.length != MOCK_PUBLIC_KEY_LENGTH) revert PublicKeyNotStored(signer);
            signature = data[20:];
        }

        if (ECDSA.recover(messageHash, signature) != signer) revert SignatureVerificationFailed(algorithm);

        return signer;
    }

    function _supportedAlgorithms() internal pure virtual override returns (uint8[] memory) {
        return _prependAlgorithm(MOCK_ALGORITHM, super._supportedAlgorithms());
    }
}

/**
 * @dev A verifier of ECDSA and the mock scheme, as the generator would build it
 */
contract TestMockSchemeVerifier is TestMockScheme, ECDSARecover {
    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bool storedPublicKey,
        bytes calldata data
    ) internal view override(TestMockScheme, ECDSARecover) returns (address) {
        return super._recoverSigner(messageHash, algorithm, storedPublicKey, data);
    }

    function _supportedAlgorithms() internal pure override(TestMockScheme, ECDSARecover) returns (uint8[] memory) {
        return super._supportedAlgorithms();
    }
}
