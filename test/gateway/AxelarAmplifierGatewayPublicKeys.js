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

// mock scheme of TestAxelarAmplifierGatewayStoredKeys: algorithm byte, with 0x80 set when the key is stored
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

    let realFactory;
    let mockFactory;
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

        realFactory = await ethers.getContractFactory('AxelarAmplifierGateway', owner);
        mockFactory = await ethers.getContractFactory('TestAxelarAmplifierGatewayStoredKeys', owner);
        proxyFactory = await ethers.getContractFactory('AxelarAmplifierGatewayProxy', owner);
    });

    const deploy = async (factory) => {
        const setupParams = defaultAbiCoder.encode(
            ['address', `${WEIGHTED_SIGNERS_TYPE}[]`],
            [operator.address, [weightedSigners]],
        );
        const implementation = await factory.deploy(previousSignersRetention, domainSeparator, 0);
        await implementation.deployTransaction.wait(network.config.confirmations);
        const proxy = await proxyFactory.deploy(implementation.address, owner.address, setupParams, getGasOptions());
        await proxy.deployTransaction.wait(network.config.confirmations);
        return factory.attach(proxy.address);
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
            gateway = await deploy(realFactory);
        });

        it('should store keys of signers of the current set, for anyone', async () => {
            const keys = wallets.slice(0, 2).map(mockPublicKey);

            await expect(gateway.connect(user).storePublicKeys(weightedSigners, keys))
                .to.emit(gateway, 'PublicKeyStored')
                .withArgs(wallets[0].address)
                .and.to.emit(gateway, 'PublicKeyStored')
                .withArgs(wallets[1].address);

            expect(signerOfKey(keys[0])).to.equal(wallets[0].address);
            expect(await gateway.publicKey(wallets[0].address)).to.equal(keys[0]);
            expect(await gateway.publicKey(wallets[1].address)).to.equal(keys[1]);
            expect(await gateway.publicKey(wallets[2].address)).to.equal('0x');
        });

        it('should store a key only once', async () => {
            const key = mockPublicKey(wallets[0]);
            await gateway.storePublicKeys(weightedSigners, [key]).then((tx) => tx.wait());

            await expect(gateway.storePublicKeys(weightedSigners, [key])).to.not.emit(gateway, 'PublicKeyStored');
            expect(await gateway.publicKey(wallets[0].address)).to.equal(key);
        });

        it('should reject a key that is not of a signer of the set', async () => {
            const outsider = ethers.Wallet.createRandom();

            await expectRevert(
                (gasOptions) => gateway.storePublicKeys(weightedSigners, [mockPublicKey(outsider)], gasOptions),
                gateway,
                'PublicKeyNotASigner',
                [outsider.address],
            );
        });

        it('should reject keys that are not sorted by signer address', async () => {
            const keys = [mockPublicKey(wallets[1]), mockPublicKey(wallets[0])];

            await expectRevert(
                (gasOptions) => gateway.storePublicKeys(weightedSigners, keys, gasOptions),
                gateway,
                'PublicKeyNotASigner',
                [wallets[0].address],
            );
        });

        it('should reject keys for a signer set that is not valid', async () => {
            const unknownSigners = { ...weightedSigners, nonce: id('unknown') };

            await expectRevert(
                (gasOptions) => gateway.storePublicKeys(unknownSigners, [mockPublicKey(wallets[0])], gasOptions),
                gateway,
                'InvalidSigners',
            );
        });

        it('should store keys of a retained previous signer set', async () => {
            const newSigners = { ...weightedSigners, nonce: id('1') };
            const proof = await proofWith(gateway, weightedSigners, rotateData(newSigners), wallets.slice(0, 3), [
                'ecdsa',
                'ecdsa',
                'ecdsa',
            ]);
            await gateway.rotateSigners(newSigners, proof).then((tx) => tx.wait());

            await expect(gateway.storePublicKeys(weightedSigners, [mockPublicKey(wallets[3])]))
                .to.emit(gateway, 'PublicKeyStored')
                .withArgs(wallets[3].address);
        });

        it('should reject empty and oversized keys', async () => {
            await expectRevert(
                (gasOptions) => gateway.storePublicKeys(weightedSigners, ['0x'], gasOptions),
                gateway,
                'InvalidPublicKeyLength',
            );
            await expectRevert(
                (gasOptions) =>
                    gateway.storePublicKeys(
                        weightedSigners,
                        ['0x' + 'ab'.repeat(24576)],
                        gasOptions || { gasLimit: 5000000 },
                    ),
                gateway,
                'InvalidPublicKeyLength',
            );
        });
    });

    describe('storing keys after a rotation', () => {
        let gateway;
        let newSigners;

        beforeEach(async () => {
            gateway = await deploy(realFactory);
            newSigners = { ...weightedSigners, nonce: id('1') };
        });

        it('should reject keys of a signer set before it is rotated in', async () => {
            await expectRevert(
                (gasOptions) => gateway.storePublicKeys(newSigners, [mockPublicKey(wallets[0])], gasOptions),
                gateway,
                'InvalidSigners',
            );
        });

        it('should store keys of the new signers once rotated in, in several transactions', async () => {
            const proof = await proofWith(gateway, weightedSigners, rotateData(newSigners), wallets.slice(0, 3), [
                'ecdsa',
                'ecdsa',
                'ecdsa',
            ]);
            await gateway.rotateSigners(newSigners, proof).then((tx) => tx.wait());

            const keys = wallets.map(mockPublicKey);
            await gateway.storePublicKeys(newSigners, keys.slice(0, 2)).then((tx) => tx.wait());
            await expect(gateway.storePublicKeys(newSigners, keys.slice(2)))
                .to.emit(gateway, 'PublicKeyStored')
                .withArgs(wallets[4].address);

            for (const wallet of wallets) {
                expect(await gateway.publicKey(wallet.address)).to.equal(mockPublicKey(wallet));
            }
        });
    });

    describe('proofs referring to stored keys (mock scheme)', () => {
        let gateway;

        beforeEach(async () => {
            gateway = await deploy(mockFactory);
        });

        it('should accept ECDSA, inline-key and stored-key entries in one proof', async () => {
            await gateway.storePublicKeys(weightedSigners, [mockPublicKey(wallets[2])]).then((tx) => tx.wait());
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

        it('should accept proofs using the keys stored after a rotation', async () => {
            const newSigners = { ...weightedSigners, nonce: id('1') };
            let proof = await proofWith(gateway, weightedSigners, rotateData(newSigners), wallets.slice(0, 3), [
                'inline',
                'inline',
                'inline',
            ]);
            await gateway.rotateSigners(newSigners, proof).then((tx) => tx.wait());
            await gateway.storePublicKeys(newSigners, wallets.map(mockPublicKey)).then((tx) => tx.wait());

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
            await gateway.storePublicKeys(weightedSigners, wallets.map(mockPublicKey)).then((tx) => tx.wait());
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
                gateway,
                'PublicKeyNotStored',
                [wallets[2].address],
            );
        });

        it('should reject a stored-key entry with a signature of another signer', async () => {
            await gateway.storePublicKeys(weightedSigners, wallets.map(mockPublicKey)).then((tx) => tx.wait());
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

            await expectRevert(
                (gasOptions) => gateway.approveMessages(msgs, proof, gasOptions),
                gateway,
                'MalformedSignatures',
            );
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

        it('should reject entries of an unknown length', async () => {
            const msgs = messages(1);
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3), [
                'ecdsa',
                'ecdsa',
                'ecdsa',
            ]);
            proof.signatures[2] = hexConcat(['0x00', proof.signatures[2]]);

            await expectRevert(
                (gasOptions) => gateway.approveMessages(msgs, proof, gasOptions),
                gateway,
                'MalformedSignatures',
            );
        });
    });

    describe('default gateway', () => {
        it('should still only accept 65-byte ECDSA entries', async () => {
            const gateway = await deploy(realFactory);
            await gateway.storePublicKeys(weightedSigners, wallets.map(mockPublicKey)).then((tx) => tx.wait());
            const msgs = messages(1);
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3), [
                'ecdsa',
                'ecdsa',
                'stored',
            ]);

            await expectRevert(
                (gasOptions) => gateway.approveMessages(msgs, proof, gasOptions),
                gateway,
                'InvalidSignatureLength',
            );
        });
    });
});
