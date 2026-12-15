// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { AxelarAmplifierGateway } from '../../gateway/AxelarAmplifierGateway.sol';
import { ECDSA } from '../../libs/ECDSA.sol';

/**
 * @dev Gateway with a mock signature scheme whose signer is not recovered from the signature, to test public keys
 * stored by the gateway. Mock scheme: the public key is the 64-byte uncompressed secp256k1 key (so its signer address is
 * the Ethereum address) and the signature a 65-byte ECDSA signature. Proof entries are
 * `MOCK_ALGORITHM || publicKey || signature` or, with the key stored, `MOCK_ALGORITHM | 0x80 || signer || signature`;
 * plain 65-byte entries stay ECDSA.
 */
contract TestAxelarAmplifierGatewayStoredKeys is AxelarAmplifierGateway {
    uint8 internal constant MOCK_ALGORITHM = 0x7f;
    uint256 internal constant MOCK_PUBLIC_KEY_LENGTH = 64;
    uint256 internal constant MOCK_SIGNATURE_LENGTH = 65;

    constructor(
        uint256 previousSignersRetention_,
        bytes32 domainSeparator_,
        uint256 minimumRotationDelay_
    ) AxelarAmplifierGateway(previousSignersRetention_, domainSeparator_, minimumRotationDelay_) {}

    function _recoverSigner(bytes32 messageHash, bytes calldata signature) internal view override returns (address) {
        if (signature.length == 65) return super._recoverSigner(messageHash, signature);
        if (signature.length == 0) revert MalformedSignatures();

        uint8 algorithm = uint8(signature[0]);
        address signer;
        bytes calldata mockSignature;

        if (algorithm == MOCK_ALGORITHM) {
            if (signature.length != 1 + MOCK_PUBLIC_KEY_LENGTH + MOCK_SIGNATURE_LENGTH) revert MalformedSignatures();
            (signer, , mockSignature) = _inlinePublicKeySignature(signature[1:], MOCK_PUBLIC_KEY_LENGTH);
        } else if (algorithm == MOCK_ALGORITHM | STORED_PUBLIC_KEY_FLAG) {
            if (signature.length != 1 + 20 + MOCK_SIGNATURE_LENGTH) revert MalformedSignatures();
            (signer, , mockSignature) = _storedPublicKeySignature(signature[1:], MOCK_PUBLIC_KEY_LENGTH);
        } else {
            revert MalformedSignatures();
        }

        if (ECDSA.recover(messageHash, mockSignature) != signer) revert MalformedSignatures();

        return signer;
    }
}
