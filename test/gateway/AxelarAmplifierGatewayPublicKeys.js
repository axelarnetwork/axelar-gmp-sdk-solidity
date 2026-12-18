const { sortBy } = require('lodash');
const chai = require('chai');
const { ethers, network } = require('hardhat');
const {
    utils: { id, keccak256, defaultAbiCoder, toUtf8Bytes, hexConcat, hexDataSlice, arrayify, getAddress },
} = ethers;
const { expect } = chai;

const { encodeWeightedSigners, WEIGHTED_SIGNERS_TYPE } = require('../../scripts/utils');
const { expectRevert, getGasOptions } = require('../utils');

const APPROVE_MESSAGES = 0;

const MESSAGE_TYPE =
    'tuple(string sourceChain, string messageId, string sourceAddress, address contractAddress, bytes32 payloadHash)[]';

// 64-byte uncompressed secp256k1 key: its signer address (keccak256(key)[12..]) is the wallet's Ethereum address
const mockPublicKey = (wallet) => hexDataSlice(wallet._signingKey().publicKey, 1);
const signerOfKey = (publicKey) => getAddress(hexDataSlice(keccak256(publicKey), 12));

describe('AxelarAmplifierGateway stored public keys', () => {
    const chainName = 'chain';
    const router = 'router';
    const domainSeparator = keccak256(toUtf8Bytes(chainName + router + 'axelar-1'));
    const previousSignersRetention = 15;

    let owner;
    let operator;
    let user;
    let wallets;
    let weightedSigners;

    let gatewayFactory;
    let ecdsaVerifier;
    let proxyFactory;

    before(async () => {
        const accounts = await ethers.getSigners();
        [owner, operator, user] = accounts;

        // offline signers: they only sign digests, transactions are sent by hardhat accounts
        wallets = sortBy(
            Array.from({ length: 5 }, (_, i) => new ethers.Wallet(keccak256(toUtf8Bytes(`signer ${i}`)))),
            (wallet) => wallet.address.toLowerCase(),
        );
        weightedSigners = {
            signers: wallets.map((wallet) => ({ signer: wallet.address, weight: 1 })),
            threshold: 3,
            nonce: id('0'),
        };

        gatewayFactory = await ethers.getContractFactory('AxelarAmplifierGateway', owner);
        ecdsaVerifier = await (await ethers.getContractFactory('DefaultSignatureVerifier', owner)).deploy();
        proxyFactory = await ethers.getContractFactory('AxelarAmplifierGatewayProxy', owner);
    });

    const deploy = async (verifier) => {
        const setupParams = defaultAbiCoder.encode(
            ['address', `${WEIGHTED_SIGNERS_TYPE}[]`],
            [operator.address, [weightedSigners]],
        );
        const implementation = await gatewayFactory.deploy(
            previousSignersRetention,
            domainSeparator,
            0,
            verifier.address,
        );
        await implementation.deployTransaction.wait(network.config.confirmations);
        const proxy = await proxyFactory.deploy(implementation.address, owner.address, setupParams, getGasOptions());
        await proxy.deployTransaction.wait(network.config.confirmations);
        return gatewayFactory.attach(proxy.address);
    };

    const approveData = (msgs) => defaultAbiCoder.encode(['uint8', MESSAGE_TYPE], [APPROVE_MESSAGES, msgs]);

    const digest = async (gateway, signers, data) =>
        gateway.messageHashToSign(keccak256(encodeWeightedSigners(signers)), keccak256(data));

    // ECDSA proof of the signing wallets
    const proofWith = async (gateway, signers, data, signingWallets) => {
        const hash = arrayify(await digest(gateway, signers, data));
        const signatures = signingWallets.map((wallet) =>
            ethers.utils.joinSignature(wallet._signingKey().signDigest(hash)),
        );
        return { signers, signatures };
    };

    describe('key store', () => {
        let gateway;

        beforeEach(async () => {
            gateway = await deploy(ecdsaVerifier);
        });

        it('should store keys under the signer address derived from them, for the operator', async () => {
            const keys = wallets.slice(0, 2).map(mockPublicKey);

            await expect(gateway.connect(operator).storePublicKeys(keys))
                .to.emit(gateway, 'PublicKeyStored')
                .withArgs(wallets[0].address)
                .and.to.emit(gateway, 'PublicKeyStored')
                .withArgs(wallets[1].address);

            expect(signerOfKey(keys[0])).to.equal(wallets[0].address);
            expect(await gateway.publicKey(wallets[0].address)).to.equal(keys[0]);
            expect(await gateway.publicKey(wallets[1].address)).to.equal(keys[1]);
            expect(await gateway.publicKey(wallets[2].address)).to.equal('0x');
        });

        it('should store a key that is not of a signer yet, under its own address', async () => {
            const outsider = ethers.Wallet.createRandom();

            await expect(gateway.connect(operator).storePublicKeys([mockPublicKey(outsider)]))
                .to.emit(gateway, 'PublicKeyStored')
                .withArgs(outsider.address);
            expect(await gateway.publicKey(outsider.address)).to.equal(mockPublicKey(outsider));
        });

        it('should store a key only once', async () => {
            const key = mockPublicKey(wallets[0]);
            await gateway.storePublicKeys([key]).then((tx) => tx.wait());

            await expect(gateway.storePublicKeys([key, key])).to.not.emit(gateway, 'PublicKeyStored');
            expect(await gateway.publicKey(wallets[0].address)).to.equal(key);
        });

        it('should store a key of the maximum length', async () => {
            const key = hexConcat([keccak256('0x01'), '0x' + 'ab'.repeat(24575 - 32)]);
            await gateway.storePublicKeys([key], { gasLimit: 10000000 }).then((tx) => tx.wait());
            expect(await gateway.publicKey(signerOfKey(key))).to.equal(key);
        });

        it('should reject empty and oversized keys', async () => {
            await expectRevert(
                (gasOptions) => gateway.storePublicKeys(['0x'], gasOptions),
                gateway,
                'InvalidPublicKeyLength',
            );
            await expectRevert(
                (gasOptions) =>
                    gateway.storePublicKeys(['0x' + 'ab'.repeat(24576)], gasOptions || { gasLimit: 5000000 }),
                gateway,
                'InvalidPublicKeyLength',
            );
        });
    });

    describe('keys announced by Axelar in messages', () => {
        const SOURCE_CHAIN = 'axelar';
        const SOURCE_ADDRESS = 'axelar1multisigcontractaddress';
        let gateway;
        let messageNonce = 0;

        // approves a message from the key source to the gateway itself carrying `key`, returns its commandId
        const approveKeyMessage = async (key, sourceChain = SOURCE_CHAIN, sourceAddress = SOURCE_ADDRESS) => {
            const message = {
                sourceChain,
                messageId: `key-${messageNonce++}`,
                sourceAddress,
                contractAddress: gateway.address,
                payloadHash: keccak256(key),
            };
            const proof = await proofWith(gateway, weightedSigners, approveData([message]), wallets.slice(0, 3));
            await gateway.approveMessages([message], proof).then((tx) => tx.wait());

            return gateway.messageToCommandId(sourceChain, message.messageId);
        };

        beforeEach(async () => {
            gateway = await deploy(ecdsaVerifier);
            await gateway.setPublicKeySource(SOURCE_CHAIN, SOURCE_ADDRESS).then((tx) => tx.wait());
        });

        it('should let only the owner set the key source', async () => {
            expect(await gateway.publicKeySourceHash()).to.equal(
                keccak256(defaultAbiCoder.encode(['string', 'string'], [SOURCE_CHAIN, SOURCE_ADDRESS])),
            );
            await expectRevert(
                (gasOptions) => gateway.connect(user).setPublicKeySource(SOURCE_CHAIN, 'other', gasOptions),
                gateway,
                'NotOwner',
            );
        });

        it('should store a key from an approved message of the key source, for any relayer', async () => {
            const key = mockPublicKey(wallets[0]);
            const commandId = await approveKeyMessage(key);

            await expect(gateway.connect(user).execute(commandId, SOURCE_CHAIN, SOURCE_ADDRESS, key))
                .to.emit(gateway, 'PublicKeyStored')
                .withArgs(wallets[0].address)
                .and.to.emit(gateway, 'MessageExecuted')
                .withArgs(commandId);
            expect(await gateway.publicKey(wallets[0].address)).to.equal(key);
        });

        it('should not execute the same message twice', async () => {
            const key = mockPublicKey(wallets[0]);
            const commandId = await approveKeyMessage(key);
            await gateway.execute(commandId, SOURCE_CHAIN, SOURCE_ADDRESS, key).then((tx) => tx.wait());

            await expectRevert(
                (gasOptions) => gateway.execute(commandId, SOURCE_CHAIN, SOURCE_ADDRESS, key, gasOptions),
                gateway,
                'NotApprovedByGateway',
            );
        });

        it('should reject a key that was not in the approved message', async () => {
            const commandId = await approveKeyMessage(mockPublicKey(wallets[0]));

            await expectRevert(
                (gasOptions) =>
                    gateway.execute(commandId, SOURCE_CHAIN, SOURCE_ADDRESS, mockPublicKey(wallets[1]), gasOptions),
                gateway,
                'NotApprovedByGateway',
            );
        });

        it('should reject messages from another source', async () => {
            const key = mockPublicKey(wallets[0]);
            const commandId = await approveKeyMessage(key, SOURCE_CHAIN, 'axelar1someoneelse');

            await expectRevert(
                (gasOptions) => gateway.execute(commandId, SOURCE_CHAIN, 'axelar1someoneelse', key, gasOptions),
                gateway,
                'InvalidPublicKeySource',
            );
        });

        it('should reject all messages while no key source is set', async () => {
            const unset = await deploy(ecdsaVerifier);
            const key = mockPublicKey(wallets[0]);

            await expectRevert(
                (gasOptions) => unset.execute(id('any'), SOURCE_CHAIN, SOURCE_ADDRESS, key, gasOptions),
                unset,
                'InvalidPublicKeySource',
            );
        });

        it('should let only the operator or the owner store keys directly', async () => {
            await expectRevert(
                (gasOptions) => gateway.connect(user).storePublicKeys([mockPublicKey(wallets[0])], gasOptions),
                gateway,
                'InvalidSender',
                [user.address],
            );
        });
    });
});
