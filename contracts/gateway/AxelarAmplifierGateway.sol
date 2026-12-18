// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { IAxelarAmplifierGateway } from '../interfaces/IAxelarAmplifierGateway.sol';

import { CommandType, Message } from '../types/AmplifierGatewayTypes.sol';
import { WeightedSigners, Proof } from '../types/WeightedMultisigTypes.sol';

import { BaseWeightedMultisig } from '../governance/BaseWeightedMultisig.sol';
import { BaseAmplifierGateway } from './BaseAmplifierGateway.sol';
import { Upgradable } from '../upgradable/Upgradable.sol';

/**
 * @title AxelarAmplifierGateway
 * @notice AxelarAmplifierGateway is the contract that allows apps on EVM chains
 * to send and receive cross-chain messages via the Axelar Amplifier protocol.
 * It handles cross-chain message passing (implemented by BaseAmplifierGateway),
 * and signer rotation (implemented by BaseWeightedMultisig).
 * The signatures are verified by the chain's signature verifier, see `BaseWeightedMultisig` and `SignatureVerifier`.
 */
contract AxelarAmplifierGateway is BaseAmplifierGateway, BaseWeightedMultisig, Upgradable, IAxelarAmplifierGateway {
    /// @dev This slot contains the storage for this contract in an upgrade-compatible manner
    /// keccak256('AxelarAmplifierGateway.Slot') - 1;
    bytes32 internal constant AXELAR_AMPLIFIER_GATEWAY_SLOT =
        0xca458dc12368669a3b8c292bc21c1b887ab1aa386fa3fcc1ed972afd74a330ca;

    struct AxelarAmplifierGatewayStorage {
        address operator;
        // appended: keccak256(abi.encode(sourceChain, sourceAddress)) of the Axelar contract that announces signer
        // public keys in messages to this gateway (see `execute`)
        bytes32 publicKeySourceHash;
    }

    /**
     * @dev Initializes the contract.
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
    ) BaseWeightedMultisig(previousSignersRetention_, domainSeparator_, minimumRotationDelay_, signatureVerifier_) {}

    modifier onlyOperatorOrOwner() {
        address sender = msg.sender;
        if (sender != _axelarAmplifierGatewayStorage().operator && sender != owner()) revert InvalidSender(sender);

        _;
    }

    /// @dev Owner (EOA today, governance contract once `transferOwnership` is called) bypasses
    /// `whenNotPausedExceptForBypass` so it can keep consuming messages while the gateway is paused.
    function _pauseBypassSender() internal view override returns (address) {
        return owner();
    }

    /*****************\
    |* Upgradability *|
    \*****************/

    /**
     * @notice Internal function to set up the contract with initial data. This function is also called during upgrades.
     * @dev The setup data consists of an optional new operator, and a list of signers to rotate too.
     * @param data Initialization data for the contract
     * @dev This function should be implemented in derived contracts.
     */
    function _setup(bytes calldata data) internal override {
        (address operator_, WeightedSigners[] memory signers) = abi.decode(data, (address, WeightedSigners[]));

        // operator is an optional parameter. The gateway owner can set it later via `transferOperatorship` if needed.
        // This also simplifies setup for upgrades so if the current operator doesn't need to be changed, then it can be skipped, instead of having to specify the current operator again.
        if (operator_ != address(0)) {
            _transferOperatorship(operator_);
        }

        for (uint256 i = 0; i < signers.length; i++) {
            _rotateSigners(signers[i], false);
        }
    }

    /**********************\
    |* External Functions *|
    \**********************/

    function contractId() external pure returns (bytes32) {
        return keccak256('axelar-amplifier-gateway');
    }

    /**
     * @notice Approves an array of messages, signed by the Axelar signers.
     * @param messages The array of messages to verify.
     * @param proof The proof signed by the Axelar signers for this command.
     */
    function approveMessages(Message[] calldata messages, Proof calldata proof) external {
        bytes32 dataHash = keccak256(abi.encode(CommandType.ApproveMessages, messages));

        _validateProof(dataHash, proof);

        _approveMessages(messages);
    }

    /**
     * @notice Rotate the weighted signers, signed off by the latest Axelar signers.
     * @dev The minimum rotation delay is enforced by default, unless the caller is the gateway operator.
     * The gateway operator allows recovery in case of an incorrect/malicious rotation, while still requiring a valid proof from a recent signer set.
     * Rotation to duplicate signers is rejected.
     * @param newSigners The data for the new signers.
     * @param proof The proof signed by the Axelar verifiers for this command.
     */
    function rotateSigners(WeightedSigners memory newSigners, Proof calldata proof) external {
        bytes32 dataHash = keccak256(abi.encode(CommandType.RotateSigners, newSigners));

        bool enforceRotationDelay = msg.sender != _axelarAmplifierGatewayStorage().operator;
        bool isLatestSigners = _validateProof(dataHash, proof);
        if (enforceRotationDelay && !isLatestSigners) {
            revert NotLatestSigners();
        }

        // If newSigners is a repeat signer set, this will revert
        _rotateSigners(newSigners, enforceRotationDelay);
    }

    /**
     * @notice Stores the public key of a signer, announced by Axelar in a message to this gateway.
     * @dev When a verifier registers a public key of a type whose keys gateways store, Axelar sends the key in a
     * message from the configured source (see `setPublicKeySource`) to this gateway. It is approved like any other
     * message and relayed to this function, the standard `execute` of an Axelar executable. The payload is the public
     * key; it is stored under the signer address derived from it, so proofs can refer to the signer by address.
     * @param commandId The commandId of the message
     * @param sourceChain The source chain of the message
     * @param sourceAddress The source address of the message
     * @param payload The public key
     */
    function execute(
        bytes32 commandId,
        string calldata sourceChain,
        string calldata sourceAddress,
        bytes calldata payload
    ) external whenNotPausedExceptForBypass {
        bytes32 sourceHash = _axelarAmplifierGatewayStorage().publicKeySourceHash;
        if (sourceHash == bytes32(0) || keccak256(abi.encode(sourceChain, sourceAddress)) != sourceHash)
            revert InvalidPublicKeySource();

        if (!_validateMessage(commandId, sourceChain, sourceAddress, address(this), keccak256(payload)))
            revert NotApprovedByGateway();

        _storePublicKey(payload);
    }

    /**
     * @notice Sets the Axelar contract whose messages to this gateway announce signer public keys (see `execute`).
     * @param sourceChain The source chain, e.g. `axelar`
     * @param sourceAddress The address of the announcing contract on the source chain
     */
    function setPublicKeySource(string calldata sourceChain, string calldata sourceAddress) external onlyOwner {
        _axelarAmplifierGatewayStorage().publicKeySourceHash = keccak256(abi.encode(sourceChain, sourceAddress));

        emit PublicKeySourceSet(sourceChain, sourceAddress);
    }

    /**
     * @notice Returns keccak256(abi.encode(sourceChain, sourceAddress)) of the public key source, see
     * `setPublicKeySource`
     */
    function publicKeySourceHash() external view returns (bytes32) {
        return _axelarAmplifierGatewayStorage().publicKeySourceHash;
    }

    /**
     * @notice Stores public keys directly, e.g. those of signers that registered their key before this gateway listened
     * to the public key source. Keys are content addressed: each is only ever stored under the signer address derived
     * from it.
     * @param publicKeys The public keys to store
     */
    function storePublicKeys(bytes[] calldata publicKeys) external onlyOperatorOrOwner {
        _storePublicKeys(publicKeys);
    }

    /**
     * @notice Pauses or unpauses the gateway. Callable by the operator (emergency EOA)
     * or the owner (governance contract or EOA).
     * @dev Pause freezes `callContract` and gates `validateMessage` / `validateContractCall`
     * to the owner only; `approveMessages` and `rotateSigners` stay open. Admin functions
     * remain callable so governance can always recover.
     * @param isPaused True to pause, false to unpause.
     */
    function setPauseStatus(bool isPaused) external onlyOperatorOrOwner {
        if (isPaused) {
            _pause();
        } else {
            _unpause();
        }
    }

    /**
     * @notice This function takes dataHash and proof and reverts if proof is invalid
     * @param dataHash The hash of the data being signed
     * @param proof The proof from Axelar signers
     * @return isLatestSigners True if provided signers are the current ones
     */
    function validateProof(bytes32 dataHash, Proof calldata proof) external view returns (bool isLatestSigners) {
        isLatestSigners = _validateProof(dataHash, proof);
    }

    /**
     * @notice Returns the address of the gateway operator.
     * @return The address of the operator.
     */
    function operator() external view returns (address) {
        return _axelarAmplifierGatewayStorage().operator;
    }

    /**
     * @notice Transfer the operatorship to a new address.
     * @dev The owner or current operator can set the operator to address 0.
     * @param newOperator The address of the new operator.
     */
    function transferOperatorship(address newOperator) external onlyOperatorOrOwner {
        _transferOperatorship(newOperator);
    }

    /**********************\
    |* Internal Functions *|
    \**********************/

    function _transferOperatorship(address newOperator) internal {
        _axelarAmplifierGatewayStorage().operator = newOperator;

        emit OperatorshipTransferred(newOperator);
    }

    /**
     * @notice Gets the specific storage location for preventing upgrade collisions
     * @return slot containing the storage struct
     */
    function _axelarAmplifierGatewayStorage() private pure returns (AxelarAmplifierGatewayStorage storage slot) {
        assembly {
            slot.slot := AXELAR_AMPLIFIER_GATEWAY_SLOT
        }
    }
}
