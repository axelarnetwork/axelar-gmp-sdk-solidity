// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { IBaseWeightedMultisig } from '../interfaces/IBaseWeightedMultisig.sol';
import { ECDSA } from '../libs/ECDSA.sol';
import { WeightedSigner, WeightedSigners, Proof } from '../types/WeightedMultisigTypes.sol';

/**
    @title BaseWeightedMultisig Contract
    @notice Base contract to build a weighted multisig verification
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
    /// which the gateway stored before (see `_storePublicKeys` and `_storedPublicKeySignature`)
    uint8 internal constant STORED_PUBLIC_KEY_FLAG = 0x80;

    /// @dev Previous signers retention. 0 means only the current signers are valid
    uint256 public immutable previousSignersRetention;

    /// @dev The domain separator for the signer proof
    bytes32 public immutable domainSeparator;

    /// @dev The minimum delay required between rotations
    uint256 public immutable minimumRotationDelay;

    /**
     * @dev Initializes the contract.
     * @dev Ownership of this contract should be transferred to the Gateway contract after deployment.
     * @param previousSignersRetention_ The number of previous signers to retain
     * @param domainSeparator_ The domain separator for the signer proof
     * @param minimumRotationDelay_ The minimum delay required between rotations
     */
    constructor(
        uint256 previousSignersRetention_,
        bytes32 domainSeparator_,
        uint256 minimumRotationDelay_
    ) {
        previousSignersRetention = previousSignersRetention_;
        domainSeparator = domainSeparator_;
        minimumRotationDelay = minimumRotationDelay_;
    }

    /**********************\
    |* External Functions *|
    \**********************/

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

        // looking for signers within signers
        // this requires both signers and signatures to be sorted
        // having it sorted allows us to avoid the full inner loop to find a match
        for (uint256 i; i < signaturesLength; ++i) {
            address recoveredSigner = _recoverSigner(messageHash, signatures[i]);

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
     * @notice Returns the signer of a signature over messageHash, to match against the signer addresses
     * @dev The default is ECDSA: the address of the key that signed. Derived contracts can override this
     *      to support other signature schemes. An invalid signature must revert or return an address
     *      that is not a signer.
     * @param messageHash The hash of the message that was signed
     * @param signature The signature
     * @return The signer address
     */
    function _recoverSigner(bytes32 messageHash, bytes calldata signature) internal view virtual returns (address) {
        return ECDSA.recover(messageHash, signature);
    }

    /**
     * @notice Reads the data of a signature entry that carries the signer's public key: `publicKey || signature`.
     * @dev For signers whose public key cannot be recovered from their signature. The signer address is
     * `address(uint160(uint256(keccak256(publicKey))))`. The caller checks the entry's length for its scheme.
     * @param data The signature entry data, e.g. what follows its algorithm byte
     * @param publicKeyLength The public key length of the scheme
     * @return signer The signer address
     * @return publicKey The public key
     * @return signature The signature
     */
    function _inlinePublicKeySignature(bytes calldata data, uint256 publicKeyLength)
        internal
        pure
        returns (
            address signer,
            bytes memory publicKey,
            bytes calldata signature
        )
    {
        if (data.length < publicKeyLength) revert MalformedSignatures();

        publicKey = data[:publicKeyLength];
        signer = _publicKeyToSigner(publicKey);
        signature = data[publicKeyLength:];
    }

    /**
     * @notice Reads the data of a signature entry that refers to a stored public key: `signer || signature`, with
     * the 20-byte signer address. The key was stored with `_storePublicKeys`, so it does not
     * have to be sent with every proof.
     * @dev The caller checks the entry's length for its scheme.
     * @param data The signature entry data, e.g. what follows its algorithm byte
     * @param publicKeyLength The public key length of the scheme, which the stored key must have
     * @return signer The signer address
     * @return publicKey The stored public key
     * @return signature The signature
     */
    function _storedPublicKeySignature(bytes calldata data, uint256 publicKeyLength)
        internal
        view
        returns (
            address signer,
            bytes memory publicKey,
            bytes calldata signature
        )
    {
        if (data.length < 20) revert MalformedSignatures();

        signer = address(bytes20(data[:20]));
        publicKey = _publicKey(signer);
        if (publicKey.length != publicKeyLength) revert PublicKeyNotStored(signer);
        signature = data[20:];
    }

    /**
     * @notice Stores public keys of signers of a signer set that is still valid (the current one or a retained
     * previous one), so that proofs can refer to them by signer address instead of carrying them.
     * @dev Called after the set is rotated in (or for the initial signers), in as many transactions as the chain
     * needs. Content addressed: a key is only ever stored under the signer address derived from it, and only for a
     * signer of the set, so anyone may store keys. Storing a key that is already stored is a no-op. A key is kept as
     * the code of a data contract (`0x00 || publicKey`).
     * @param weightedSigners The signer set the keys belong to
     * @param publicKeys The public keys, sorted by signer address
     */
    function _storePublicKeys(WeightedSigners memory weightedSigners, bytes[] calldata publicKeys) internal {
        BaseWeightedMultisigStorage storage slot = _baseWeightedMultisigStorage();
        uint256 signerEpoch = slot.epochBySignersHash[keccak256(abi.encode(weightedSigners))];

        if (signerEpoch == 0 || slot.epoch - signerEpoch > previousSignersRetention) revert InvalidSigners();

        WeightedSigner[] memory signers = weightedSigners.signers;
        uint256 signersLength = signers.length;
        uint256 keysLength = publicKeys.length;
        uint256 signerIndex;

        for (uint256 i; i < keysLength; ++i) {
            bytes memory publicKey = publicKeys[i];
            uint256 length = publicKey.length;
            if (length == 0 || length > MAX_PUBLIC_KEY_LENGTH) revert InvalidPublicKeyLength();

            address signer = _publicKeyToSigner(publicKey);

            // signers are sorted, so look for the key's signer after the previous key's one
            for (; signerIndex < signersLength && signers[signerIndex].signer < signer; ++signerIndex) {}

            if (signerIndex == signersLength || signers[signerIndex].signer != signer)
                revert PublicKeyNotASigner(signer);

            ++signerIndex;

            _storePublicKey(slot, signer, publicKey);
        }
    }

    /**
     * @notice Stores the public key of a signer, if not stored yet
     */
    function _storePublicKey(
        BaseWeightedMultisigStorage storage slot,
        address signer,
        bytes memory publicKey
    ) private {
        if (slot.publicKeyPointers[signer] != address(0)) return;

        // creation code that returns everything after itself as the runtime code (0x00 || publicKey):
        // PUSH1 0x0B, MSIZE, DUP2, CODESIZE, SUB, DUP1, SWAP3, MSIZE, CODECOPY, RETURN
        bytes memory creationCode = abi.encodePacked(hex'600B5981380380925939F3', hex'00', publicKey);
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
    function _publicKey(address signer) internal view returns (bytes memory publicKey) {
        address pointer = _baseWeightedMultisigStorage().publicKeyPointers[signer];
        if (pointer == address(0)) return publicKey;

        assembly {
            // skip the 0x00 prefix
            let length := sub(extcodesize(pointer), 1)
            publicKey := mload(0x40)
            mstore(publicKey, length)
            extcodecopy(pointer, add(publicKey, 0x20), 1, length)
            mstore(0x40, and(add(add(publicKey, 0x3f), length), not(0x1f)))
        }
    }

    /**
     * @notice The signer address of a public key whose signer cannot be recovered from signatures
     */
    function _publicKeyToSigner(bytes memory publicKey) internal pure returns (address) {
        return address(uint160(uint256(keccak256(publicKey))));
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
