// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { IBaseAmplifierGateway } from './IBaseAmplifierGateway.sol';
import { IBaseWeightedMultisig } from './IBaseWeightedMultisig.sol';
import { IPausable } from './IPausable.sol';
import { IUpgradable } from './IUpgradable.sol';

import { WeightedSigners, Proof } from '../types/WeightedMultisigTypes.sol';
import { Message } from '../types/AmplifierGatewayTypes.sol';

/**
 * @title IAxelarAmplifierGateway
 * @dev Interface for the Axelar Gateway that supports general message passing.
 */
interface IAxelarAmplifierGateway is IPausable, IBaseAmplifierGateway, IBaseWeightedMultisig, IUpgradable {
    error NotLatestSigners();
    error InvalidSender(address sender);
    error InvalidPublicKeySource();
    error NotApprovedByGateway();

    event OperatorshipTransferred(address newOperator);
    event PublicKeySourceSet(string sourceChain, string sourceAddress);

    /**
     * @notice Approves an array of messages, signed by the Axelar signers.
     * @param  messages The array of messages to verify.
     * @param  proof The proof signed by the Axelar signers for this command.
     */
    function approveMessages(Message[] calldata messages, Proof calldata proof) external;

    /**
     * @notice Update the signer data for the auth module, signed by the Axelar signers.
     * @param  newSigners The data for the new signers.
     * @param  proof The proof signed by the Axelar signers for this command.
     */
    function rotateSigners(WeightedSigners memory newSigners, Proof calldata proof) external;

    /**
     * @notice Stores the public key of a signer, announced by Axelar in a message to this gateway.
     * @param  commandId The commandId of the message.
     * @param  sourceChain The source chain of the message.
     * @param  sourceAddress The source address of the message.
     * @param  payload The public key.
     */
    function execute(
        bytes32 commandId,
        string calldata sourceChain,
        string calldata sourceAddress,
        bytes calldata payload
    ) external;

    /**
     * @notice Sets the Axelar contract whose messages announce signer public keys. Only the owner.
     * @param  sourceChain The source chain.
     * @param  sourceAddress The source address.
     */
    function setPublicKeySource(string calldata sourceChain, string calldata sourceAddress) external;

    /**
     * @notice Returns keccak256(abi.encode(sourceChain, sourceAddress)) of the public key source.
     */
    function publicKeySourceHash() external view returns (bytes32);

    /**
     * @notice Stores public keys directly. Only the operator or the owner.
     * @param  publicKeys The public keys to store.
     */
    function storePublicKeys(bytes[] calldata publicKeys) external;

    /**
     * @notice Returns the stored public key of a signer, empty if none is stored.
     * @param  signer The signer address.
     */
    function publicKey(address signer) external view returns (bytes memory);

    /**
     * @notice This function takes dataHash and proof and reverts if proof is invalid
     * @param dataHash The hash of the data being signed
     * @param proof The proof from Axelar signers
     * @return isLatestSigners True if provided signers are the current ones
     */
    function validateProof(bytes32 dataHash, Proof calldata proof) external view returns (bool isLatestSigners);

    /**
     * @notice Returns the address of the gateway operator.
     * @return The address of the operator.
     */
    function operator() external view returns (address);

    /**
     * @notice Transfer the operatorship to a new address.
     * @param newOperator The address of the new operator.
     */
    function transferOperatorship(address newOperator) external;

    /**
     * @notice Pauses or unpauses the gateway. Callable by the operator (emergency EOA)
     * or the owner. Owner-controlled functions remain callable while paused so governance
     * proposals can always go through.
     * @param isPaused True to pause, false to unpause.
     */
    function setPauseStatus(bool isPaused) external;
}
