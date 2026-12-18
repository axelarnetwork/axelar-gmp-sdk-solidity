// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { IBaseWeightedMultisig } from '../interfaces/IBaseWeightedMultisig.sol';
import { ISignatureVerifier } from '../interfaces/ISignatureVerifier.sol';
import { WeightedSigner, WeightedSigners, Proof } from '../types/WeightedMultisigTypes.sol';

/**
    @title BaseWeightedMultisig Contract
    @notice Base contract to build a weighted multisig verification. The signatures of a proof are verified by a separate
    signature verifier (`ISignatureVerifier`), set in the constructor, which holds the signature algorithms the chain
    accepts (see `signature-verifiers/`): this contract holds no code of any signature algorithm. It also stores signer
    public keys (`publicKey`).
*/
abstract contract BaseWeightedMultisig is IBaseWeightedMultisig {
    // keccak256('BaseWeightedMultisig.Slot') - 1;
    bytes32 internal constant BASE_WEIGHTED_MULTISIG_SLOT =
        0x457f3fc26bf430b020fe76358b1bfaba57e1657ace718da6437cda9934eabfe8;

    struct BaseWeightedMultisigStorage {
        uint256 epoch;
        uint256 lastRotationTimestamp;
        mapping(uint256 => bytes32) signersHashByEpoch;
        mapping(bytes32 => uint256) epochBySignersHash;
        mapping(address => address) publicKeyPointers;
    }

    /// @dev Upper bound for a stored public key: the code of its data contract is `0x00 || publicKey` (EIP-170)
    uint256 internal constant MAX_PUBLIC_KEY_LENGTH = 24575;

    /// @dev Set in the algorithm byte of a proof entry that carries the signer address instead of its public key,
    /// which the gateway stored before: `(algorithm | 0x80) || signer (20 bytes) || rest` stands for
    /// `algorithm || publicKey || rest` (see `_recoverSigners`)
    uint8 internal constant STORED_PUBLIC_KEY_FLAG = 0x80;

    /// @dev A proof entry of this length is an ECDSA signature without algorithm byte (see `SignatureVerifier`), so its
    /// first byte is not an algorithm byte
    uint256 internal constant ECDSA_SIGNATURE_LENGTH = 65;

    /// @dev Previous signers retention. 0 means only the current signers are valid
    uint256 public immutable previousSignersRetention;

    /// @dev The domain separator for the signer proof
    bytes32 public immutable domainSeparator;

    /// @dev The minimum delay required between rotations
    uint256 public immutable minimumRotationDelay;

    /// @dev The contract that verifies the signatures of the signers
    ISignatureVerifier internal immutable signatureVerifierContract;

    /**
     * @dev Initializes the contract.
     * @dev Ownership of this contract should be transferred to the Gateway contract after deployment.
     * @param previousSignersRetention_ The number of previous signers to retain
     * @param domainSeparator_ The domain separator for the signer proof
     * @param minimumRotationDelay_ The minimum delay required between rotations
     * @param signatureVerifier_ The contract that verifies the signatures of the signers
     */
    constructor(
        uint256 previousSignersRetention_,
        bytes32 domainSeparator_,
        uint256 minimumRotationDelay_,
        address signatureVerifier_
    ) {
        if (signatureVerifier_.code.length == 0) revert InvalidSignatureVerifier();

        previousSignersRetention = previousSignersRetention_;
        domainSeparator = domainSeparator_;
        minimumRotationDelay = minimumRotationDelay_;
        signatureVerifierContract = ISignatureVerifier(signatureVerifier_);
    }

    /**********************\
    |* External Functions *|
    \**********************/

    /**
     * @notice Returns the contract that verifies the signatures of the signers
     */
    function signatureVerifier() external view returns (address) {
        return address(signatureVerifierContract);
    }

    /**
     * @notice Returns the stored public key of a signer, empty if none is stored
     * @param signer The signer address
     */
    function publicKey(address signer) external view returns (bytes memory) {
        return _publicKey(signer);
    }

    /**
     * @notice This function returns the current signers epoch
     * @return uint256 The current signers epoch
     */
    function epoch() external view returns (uint256) {
        return _baseWeightedMultisigStorage().epoch;
    }

    /**
     * @notice This function returns the signers hash for a given epoch
     * @param signerEpoch The given epoch
     * @return bytes32 The signers hash for the given epoch
     */
    function signersHashByEpoch(uint256 signerEpoch) external view returns (bytes32) {
        return _baseWeightedMultisigStorage().signersHashByEpoch[signerEpoch];
    }

    /**
     * @notice This function returns the epoch for a given signers hash
     * @param signersHash The signers hash
     * @return uint256 The epoch for the given signers hash
     */
    function epochBySignersHash(bytes32 signersHash) external view returns (uint256) {
        return _baseWeightedMultisigStorage().epochBySignersHash[signersHash];
    }

    /**
     * @notice This function returns the timestamp for the last signer rotation
     * @return uint256 The last rotation timestamp
     */
    function lastRotationTimestamp() external view returns (uint256) {
        return _baseWeightedMultisigStorage().lastRotationTimestamp;
    }

    /**
     * @notice This function returns the time elapsed (in secs) since the last rotation
     * @return uint256 The time since the last rotation
     */
    function timeSinceRotation() external view returns (uint256) {
        return block.timestamp - _baseWeightedMultisigStorage().lastRotationTimestamp;
    }

    /*************************\
    |* Integration Functions *|
    \*************************/

    /**
     * @notice This function takes dataHash and proof data and reverts if proof is invalid
     * @param dataHash The hash of the message that was signed
     * @param proof The multisig proof data
     * @return isLatestSigners True if the proof is from the latest signer set
     * @dev The proof data should have signers, weights, threshold and signatures encoded
     *      The proof is only valid if the signers weight crosses the threshold and there are no redundant signatures
     *      The signers and signatures should be sorted by signer address in ascending order
     *      Example: abi.encode([0x11..., 0x22..., 0x33...], [1, 1, 1], 2, [signature1, signature3])
     */
    function _validateProof(bytes32 dataHash, Proof calldata proof) internal view returns (bool isLatestSigners) {
        BaseWeightedMultisigStorage storage slot = _baseWeightedMultisigStorage();

        WeightedSigners calldata signers = proof.signers;

        bytes32 signersHash = keccak256(abi.encode(signers));
        uint256 signerEpoch = slot.epochBySignersHash[signersHash];
        uint256 currentEpoch = slot.epoch;

        isLatestSigners = signerEpoch == currentEpoch;

        if (signerEpoch == 0 || currentEpoch - signerEpoch > previousSignersRetention) revert InvalidSigners();

        bytes32 messageHash = messageHashToSign(signersHash, dataHash);

        _validateSignatures(messageHash, signers, proof.signatures);
    }

    /**
     * @notice This function rotates the current signers with a new set of signers
     * @dev Rotation to repeated signers is not allowed.
     * While the individual signer addresses and weights can be repeated, the nonce must be different.
     * @param newSigners The new weighted signers data
     * @param enforceRotationDelay If true, the minimum rotation delay will be enforced
     * @dev The signers should be sorted by signer address in ascending order
     */
    function _rotateSigners(WeightedSigners memory newSigners, bool enforceRotationDelay) internal {
        BaseWeightedMultisigStorage storage slot = _baseWeightedMultisigStorage();

        _validateSigners(newSigners);

        _updateRotationTimestamp(enforceRotationDelay);

        bytes memory newSignersData = abi.encode(newSigners);
        bytes32 newSignersHash = keccak256(newSignersData);

        // assign the next epoch to the new signers
        uint256 newEpoch = slot.epoch + 1;
        slot.epoch = newEpoch;
        slot.signersHashByEpoch[newEpoch] = newSignersHash;

        // signers must be distinct, since nonce should guarantee uniqueness even if signers are repeated
        if (slot.epochBySignersHash[newSignersHash] != 0) revert DuplicateSigners(newSignersHash);

        slot.epochBySignersHash[newSignersHash] = newEpoch;

        emit SignersRotated(newEpoch, newSignersHash, newSignersData);
    }

    /**********************\
    |* Internal Functions *|
    \**********************/

    /**
     * @dev Updates the last rotation timestamp, and enforces the minimum rotation delay if specified
     */
    function _updateRotationTimestamp(bool enforceRotationDelay) internal {
        uint256 lastRotationTimestamp_ = _baseWeightedMultisigStorage().lastRotationTimestamp;
        uint256 currentTimestamp = block.timestamp;

        if (enforceRotationDelay && (currentTimestamp - lastRotationTimestamp_) < minimumRotationDelay) {
            revert InsufficientRotationDelay(
                minimumRotationDelay,
                lastRotationTimestamp_,
                currentTimestamp - lastRotationTimestamp_
            );
        }

        _baseWeightedMultisigStorage().lastRotationTimestamp = currentTimestamp;
    }

    /**
     * @notice This function takes messageHash and proof data and reverts if proof is invalid
     * @param messageHash The hash of the message that was signed
     * @param weightedSigners The weighted signers data
     * @param signatures The sorted signatures data
     * @dev The signers and signatures should be sorted by signer address in ascending order
     */
    function _validateSignatures(
        bytes32 messageHash,
        WeightedSigners calldata weightedSigners,
        bytes[] calldata signatures
    ) internal view {
        WeightedSigner[] calldata signers = weightedSigners.signers;
        uint256 signersLength = signers.length;
        uint256 signaturesLength = signatures.length;
        uint256 signerIndex;
        uint256 totalWeight;
        address[] memory recoveredSigners = _recoverSigners(messageHash, signatures);

        // looking for signers within signers
        // this requires both signers and signatures to be sorted
        // having it sorted allows us to avoid the full inner loop to find a match
        for (uint256 i; i < signaturesLength; ++i) {
            address recoveredSigner = recoveredSigners[i];

            // looping through remaining signers to find a match
            for (; signerIndex < signersLength && recoveredSigner != signers[signerIndex].signer; ++signerIndex) {}

            // checking if we are out of signers
            if (signerIndex == signersLength) revert MalformedSignatures();

            // accumulating signatures weight
            totalWeight = totalWeight + signers[signerIndex].weight;

            // weight needs to reach threshold
            if (totalWeight >= weightedSigners.threshold) {
                // validate the proof if there are no redundant signatures
                if (i + 1 == signaturesLength) return;

                revert RedundantSignaturesProvided(i + 1, signaturesLength);
            }

            // increasing signers index if match was found
            ++signerIndex;
        }

        // if weight sum below threshold
        revert LowSignaturesWeight();
    }

    /**
     * @notice Returns the signers of the signatures over messageHash, in their order, to match against the signer
     * addresses: the signature verifier verifies them, in one call for the whole proof, and reverts for a signature
     * that does not verify
     * @dev An entry that refers to a stored public key (`STORED_PUBLIC_KEY_FLAG`) is first turned back into the entry
     * that carries the key, so the verifier only sees entries it knows. Its signer is then the address of the stored
     * key, which is the address the entry names, since keys are stored under the address derived from them.
     * @param messageHash The hash of the message that was signed
     * @param signatures The signatures
     * @return The signer address of each signature
     */
    function _recoverSigners(bytes32 messageHash, bytes[] calldata signatures) private view returns (address[] memory) {
        uint256 signaturesLength = signatures.length;

        for (uint256 i; i < signaturesLength; ++i) {
            if (_refersToStoredPublicKey(signatures[i])) {
                return signatureVerifierContract.recoverSigners(messageHash, _withStoredPublicKeys(signatures));
            }
        }

        return signatureVerifierContract.recoverSigners(messageHash, signatures);
    }

    /**
     * @notice Returns the entries with each entry that refers to a stored public key replaced by the entry that carries
     * the key: `(algorithm | 0x80) || signer || rest` becomes `algorithm || publicKey || rest`
     * @dev Reverts with `PublicKeyNotStored` if no key is stored for the signer
     */
    function _withStoredPublicKeys(bytes[] calldata signatures) private view returns (bytes[] memory entries) {
        uint256 signaturesLength = signatures.length;
        entries = new bytes[](signaturesLength);

        for (uint256 i; i < signaturesLength; ++i) {
            bytes calldata signature = signatures[i];

            if (!_refersToStoredPublicKey(signature)) {
                entries[i] = signature;
                continue;
            }

            if (signature.length < 21) revert MalformedSignatures();

            address signer = address(bytes20(signature[1:21]));
            bytes memory storedKey = _publicKey(signer);
            if (storedKey.length == 0) revert PublicKeyNotStored(signer);

            entries[i] = abi.encodePacked(uint8(signature[0]) ^ STORED_PUBLIC_KEY_FLAG, storedKey, signature[21:]);
        }
    }

    function _refersToStoredPublicKey(bytes calldata signature) private pure returns (bool) {
        return
            signature.length != ECDSA_SIGNATURE_LENGTH &&
            signature.length != 0 &&
            uint8(signature[0]) & STORED_PUBLIC_KEY_FLAG != 0;
    }

    /**
     * @notice Stores public keys, so that proofs can refer to their signers by address instead of carrying the keys.
     * @dev Keys can be stored at any time, before or after their signers are in a signer set.
     * A key is content addressed: it is only ever stored under the signer address derived from it, so a key can't take
     * another signer's place, and a key whose address is in no signer set is never used. Nothing iterates over stored
     * keys. Storing a key that is already stored is a no-op. A key is kept as the code of a data contract
     * (`0x00 || publicKey`). The contract that inherits this decides who may store keys.
     * @param publicKeys The public keys
     */
    function _storePublicKeys(bytes[] calldata publicKeys) internal {
        BaseWeightedMultisigStorage storage slot = _baseWeightedMultisigStorage();
        uint256 keysLength = publicKeys.length;

        for (uint256 i; i < keysLength; ++i) {
            _storePublicKey(slot, publicKeys[i]);
        }
    }

    function _storePublicKey(BaseWeightedMultisigStorage storage slot, bytes memory key) private {
        uint256 length = key.length;
        if (length == 0 || length > MAX_PUBLIC_KEY_LENGTH) revert InvalidPublicKeyLength();

        _storePublicKey(slot, _publicKeyToSigner(key), key);
    }

    /**
     * @notice Stores the public key of a signer, if not stored yet
     */
    function _storePublicKey(
        BaseWeightedMultisigStorage storage slot,
        address signer,
        bytes memory key
    ) private {
        if (slot.publicKeyPointers[signer] != address(0)) return;

        // creation code that returns everything after itself as the runtime code (0x00 || key):
        // PUSH1 0x0B, MSIZE, DUP2, CODESIZE, SUB, DUP1, SWAP3, MSIZE, CODECOPY, RETURN
        bytes memory creationCode = abi.encodePacked(hex'600B5981380380925939F3', hex'00', key);
        address pointer;
        assembly {
            pointer := create(0, add(creationCode, 32), mload(creationCode))
        }
        if (pointer == address(0)) revert PublicKeyStoreFailed();

        slot.publicKeyPointers[signer] = pointer;
        emit PublicKeyStored(signer);
    }

    /**
     * @notice Returns the stored public key of a signer, empty if none is stored
     */
    function _publicKey(address signer) internal view returns (bytes memory key) {
        address pointer = _baseWeightedMultisigStorage().publicKeyPointers[signer];
        if (pointer == address(0)) return key;

        assembly {
            // skip the 0x00 prefix
            let length := sub(extcodesize(pointer), 1)
            key := mload(0x40)
            mstore(key, length)
            extcodecopy(pointer, add(key, 0x20), 1, length)
            mstore(0x40, and(add(add(key, 0x3f), length), not(0x1f)))
        }
    }

    /**
     * @notice The signer address of a public key whose signer cannot be recovered from signatures
     */
    function _publicKeyToSigner(bytes memory key) internal pure returns (address) {
        return address(uint160(uint256(keccak256(key))));
    }

    /**
     * @notice Compute the message hash that is signed by the weighted signers
     * @dev Returns an Ethereum Signed Message, created from `domainSeparator`, `signersHash`, and `dataHash`.
     * This replicates the behavior of the
     * https://github.com/ethereum/wiki/wiki/JSON-RPC#eth_sign[`eth_sign`]
     * JSON-RPC method.
     *
     * See {recover}.
     *
     * @param signersHash The hash of the weighted signers that sign off on the data
     * @param dataHash The hash of the data
     * @return The message hash to be signed
     */
    function messageHashToSign(bytes32 signersHash, bytes32 dataHash) public view returns (bytes32) {
        // 96 is the length of the trailing bytes
        return keccak256(bytes.concat('\x19Ethereum Signed Message:\n96', domainSeparator, signersHash, dataHash));
    }

    /**
     * @notice This function checks if the provided signers are valid, i.e sorted and contain no duplicates, with valid weights and threshold
     * @dev If signers are invalid, the method will revert
     * @param weightedSigners The weighted signers
     */
    function _validateSigners(WeightedSigners memory weightedSigners) internal pure {
        WeightedSigner[] memory signers = weightedSigners.signers;
        uint256 length = signers.length;
        uint256 totalWeight;

        if (length == 0) revert InvalidSigners();

        // since signers need to be in strictly increasing order,
        // this prevents address(0) from being a valid signer
        address prevSigner = address(0);

        for (uint256 i = 0; i < length; ++i) {
            WeightedSigner memory weightedSigner = signers[i];
            address currSigner = weightedSigner.signer;

            if (prevSigner >= currSigner) {
                revert InvalidSigners();
            }

            prevSigner = currSigner;

            uint256 weight = weightedSigner.weight;

            if (weight == 0) revert InvalidWeights();

            totalWeight = totalWeight + weight;
        }

        uint128 threshold = weightedSigners.threshold;
        if (threshold == 0 || totalWeight < threshold) revert InvalidThreshold();
    }

    /**
     * @notice Gets the specific storage location for preventing upgrade collisions
     * @return slot containing the BaseWeightedMultisigStorage struct
     */
    function _baseWeightedMultisigStorage() internal pure returns (BaseWeightedMultisigStorage storage slot) {
        assembly {
            slot.slot := BASE_WEIGHTED_MULTISIG_SLOT
        }
    }
}
