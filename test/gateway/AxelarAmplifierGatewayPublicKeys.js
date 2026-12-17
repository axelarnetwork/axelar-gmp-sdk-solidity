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
const ROTATE_SIGNERS = 1;

// mock scheme of TestMockSchemeVerifier: algorithm byte, with 0x80 set when the key is stored
const MOCK_ALGORITHM = '0x7f';
const MOCK_ALGORITHM_STORED_KEY = '0xff';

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
    let mockVerifier;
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
        mockVerifier = await (await ethers.getContractFactory('TestMockSchemeVerifier', owner)).deploy();
        await mockVerifier.deployTransaction.wait(network.config.confirmations);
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

    const messages = (n) =>
        Array.from({ length: n }, (_, i) => ({
            sourceChain: 'source',
            messageId: `${i}`,
            sourceAddress: 'sourceAddress',
            contractAddress: owner.address,
            payloadHash: keccak256(toUtf8Bytes(`${i}`)),
        }));

    const approveData = (msgs) => defaultAbiCoder.encode(['uint8', MESSAGE_TYPE], [APPROVE_MESSAGES, msgs]);
    const rotateData = (signers) => defaultAbiCoder.encode(['uint8', WEIGHTED_SIGNERS_TYPE], [ROTATE_SIGNERS, signers]);

    const digest = async (gateway, signers, data) =>
        gateway.messageHashToSign(keccak256(encodeWeightedSigners(signers)), keccak256(data));

    // entry kinds: 'ecdsa' (65 bytes), 'inline' (0x7f || publicKey || signature), 'stored' (0xff || signer || signature)
    const proofWith = async (gateway, signers, data, signingWallets, kinds) => {
        const hash = arrayify(await digest(gateway, signers, data));
        const signatures = signingWallets.map((wallet, i) => {
            const signature = ethers.utils.joinSignature(wallet._signingKey().signDigest(hash));

            switch (kinds[i]) {
                case 'ecdsa':
                    return signature;
                case 'inline':
                    return hexConcat([MOCK_ALGORITHM, mockPublicKey(wallet), signature]);
                case 'stored':
                    return hexConcat([MOCK_ALGORITHM_STORED_KEY, wallet.address, signature]);
                default:
                    throw new Error(kinds[i]);
            }
        });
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
            const proof = await proofWith(gateway, weightedSigners, approveData([message]), wallets.slice(0, 3), [
                'ecdsa',
                'ecdsa',
                'ecdsa',
            ]);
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

    describe('proofs referring to stored keys (mock scheme)', () => {
        let gateway;

        beforeEach(async () => {
            gateway = await deploy(mockVerifier);
        });

        it('should accept ECDSA, inline-key and stored-key entries in one proof', async () => {
            await gateway.storePublicKeys([mockPublicKey(wallets[2])]).then((tx) => tx.wait());
            const msgs = messages(1);
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3), [
                'ecdsa',
                'inline',
                'stored',
            ]);

            expect(arrayify(proof.signatures[1]).length).to.equal(130);
            expect(arrayify(proof.signatures[2]).length).to.equal(86);

            await expect(gateway.approveMessages(msgs, proof)).to.emit(gateway, 'MessageApproved');
        });

        it('should accept proofs of new signers whose keys were stored before their rotation', async () => {
            const newSigners = { ...weightedSigners, nonce: id('1') };
            let proof = await proofWith(gateway, weightedSigners, rotateData(newSigners), wallets.slice(0, 3), [
                'inline',
                'inline',
                'inline',
            ]);
            // keys are stored as the verifiers register them, before they are in a signer set
            await gateway.storePublicKeys(wallets.map(mockPublicKey)).then((tx) => tx.wait());
            await gateway.rotateSigners(newSigners, proof).then((tx) => tx.wait());

            const msgs = messages(2);
            proof = await proofWith(gateway, newSigners, approveData(msgs), wallets.slice(2, 5), [
                'stored',
                'stored',
                'stored',
            ]);

            expect(await gateway.validateProof(keccak256(approveData(msgs)), proof)).to.equal(true);
            await expect(gateway.approveMessages(msgs, proof)).to.emit(gateway, 'MessageApproved');
        });

        it('should make stored-key proofs cheaper in calldata than inline-key proofs', async () => {
            await gateway.storePublicKeys(wallets.map(mockPublicKey)).then((tx) => tx.wait());
            const data = approveData(messages(1));
            const inline = await proofWith(gateway, weightedSigners, data, wallets.slice(0, 3), [
                'inline',
                'inline',
                'inline',
            ]);
            const stored = await proofWith(gateway, weightedSigners, data, wallets.slice(0, 3), [
                'stored',
                'stored',
                'stored',
            ]);

            const size = (proof) => proof.signatures.reduce((sum, s) => sum + arrayify(s).length, 0);
            expect(size(inline) - size(stored)).to.equal(3 * (64 - 20));
        });

        it('should reject a stored-key entry whose key is not stored', async () => {
            const msgs = messages(1);
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3), [
                'ecdsa',
                'ecdsa',
                'stored',
            ]);

            await expectRevert(
                (gasOptions) => gateway.approveMessages(msgs, proof, gasOptions),
                mockVerifier,
                'PublicKeyNotStored',
                [wallets[2].address],
            );
        });

        it('should reject a stored-key entry with a signature of another signer', async () => {
            await gateway.storePublicKeys(wallets.map(mockPublicKey)).then((tx) => tx.wait());
            const msgs = messages(1);
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3), [
                'ecdsa',
                'ecdsa',
                'stored',
            ]);
            // claim wallet 3's slot with wallet 2's signature
            proof.signatures[2] = hexConcat([
                MOCK_ALGORITHM_STORED_KEY,
                wallets[3].address,
                hexDataSlice(proof.signatures[2], 21),
            ]);

            await expect(gateway.approveMessages(msgs, proof))
                .to.be.revertedWithCustomError(mockVerifier, 'SignatureVerificationFailed')
                .withArgs(0x7f);
        });

        it('should reject an inline key that is not one of the signers', async () => {
            const outsider = ethers.Wallet.createRandom();
            const msgs = messages(1);
            const proof = await proofWith(
                gateway,
                weightedSigners,
                approveData(msgs),
                [...wallets.slice(0, 2), outsider],
                ['ecdsa', 'ecdsa', 'inline'],
            );

            await expectRevert(
                (gasOptions) => gateway.approveMessages(msgs, proof, gasOptions),
                gateway,
                'MalformedSignatures',
            );
        });

        it('should reject entries of the wrong length', async () => {
            await gateway.storePublicKeys(wallets.map(mockPublicKey)).then((tx) => tx.wait());
            const msgs = messages(1);
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3), [
                'ecdsa',
                'inline',
                'stored',
            ]);

            for (const index of [1, 2]) {
                const bad = { ...proof, signatures: [...proof.signatures] };
                bad.signatures[index] = hexDataSlice(
                    proof.signatures[index],
                    0,
                    arrayify(proof.signatures[index]).length - 1,
                );

                await expectRevert(
                    (gasOptions) => gateway.approveMessages(msgs, bad, gasOptions),
                    mockVerifier,
                    'InvalidSignatureEncoding',
                );
            }
        });
    });

    describe('default gateway', () => {
        it('should reject the mock scheme with the ECDSA verifier', async () => {
            const gateway = await deploy(ecdsaVerifier);
            await gateway.storePublicKeys(wallets.map(mockPublicKey)).then((tx) => tx.wait());
            const msgs = messages(1);
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3), [
                'ecdsa',
                'ecdsa',
                'stored',
            ]);

            await expect(gateway.approveMessages(msgs, proof))
                .to.be.revertedWithCustomError(ecdsaVerifier, 'UnsupportedSignatureAlgorithm')
                .withArgs(0x7f);
        });
    });
});
