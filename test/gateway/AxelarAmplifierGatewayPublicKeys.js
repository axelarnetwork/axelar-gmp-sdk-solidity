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
const STORE_PUBLIC_KEYS = 2;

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
    const rotateData = (signers) => defaultAbiCoder.encode(['uint8', WEIGHTED_SIGNERS_TYPE], [ROTATE_SIGNERS, signers]);
    const storeKeysData = (keys) => defaultAbiCoder.encode(['uint8', 'bytes[]'], [STORE_PUBLIC_KEYS, keys]);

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

    // stores `keys` with a proof of the initial signers, sent by `sender`
    const storeKeys = async (gateway, keys, sender = user, gasOptions = {}) => {
        const proof = await proofWith(gateway, weightedSigners, storeKeysData(keys), wallets.slice(0, 3));
        return gateway.connect(sender).storePublicKeys(keys, proof, gasOptions);
    };

    describe('key store', () => {
        let gateway;

        beforeEach(async () => {
            gateway = await deploy(ecdsaVerifier);
        });

        it('should store keys signed by the signers under the signer address derived from them, for anyone', async () => {
            const keys = wallets.slice(0, 2).map(mockPublicKey);

            await expect(storeKeys(gateway, keys))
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

            await expect(storeKeys(gateway, [mockPublicKey(outsider)]))
                .to.emit(gateway, 'PublicKeyStored')
                .withArgs(outsider.address);
            expect(await gateway.publicKey(outsider.address)).to.equal(mockPublicKey(outsider));
        });

        it('should store a key only once', async () => {
            const key = mockPublicKey(wallets[0]);
            await storeKeys(gateway, [key]).then((tx) => tx.wait());

            await expect(storeKeys(gateway, [key, key])).to.not.emit(gateway, 'PublicKeyStored');
            expect(await gateway.publicKey(wallets[0].address)).to.equal(key);
        });

        it('should store a key of the maximum length', async () => {
            const key = hexConcat([keccak256('0x01'), '0x' + 'ab'.repeat(24575 - 32)]);
            await storeKeys(gateway, [key], user, { gasLimit: 10000000 }).then((tx) => tx.wait());
            expect(await gateway.publicKey(signerOfKey(key))).to.equal(key);
        });

        it('should reject empty and oversized keys', async () => {
            await expectRevert(
                (gasOptions) => storeKeys(gateway, ['0x'], user, gasOptions),
                gateway,
                'InvalidPublicKeyLength',
            );
            await expectRevert(
                (gasOptions) =>
                    storeKeys(gateway, ['0x' + 'ab'.repeat(24576)], user, gasOptions || { gasLimit: 5000000 }),
                gateway,
                'InvalidPublicKeyLength',
            );
        });
    });

    describe('proof', () => {
        let gateway;

        beforeEach(async () => {
            gateway = await deploy(ecdsaVerifier);
        });

        it('should reject keys other than the signed ones', async () => {
            const signed = [mockPublicKey(wallets[0])];
            const proof = await proofWith(gateway, weightedSigners, storeKeysData(signed), wallets.slice(0, 3));

            await expectRevert(
                (gasOptions) => gateway.storePublicKeys([mockPublicKey(wallets[1])], proof, gasOptions),
                gateway,
                'MalformedSignatures',
            );
        });

        it('should reject a proof signed for another command', async () => {
            const keys = [mockPublicKey(wallets[0])];
            const otherCommand = defaultAbiCoder.encode(['uint8', 'bytes[]'], [APPROVE_MESSAGES, keys]);
            const proof = await proofWith(gateway, weightedSigners, otherCommand, wallets.slice(0, 3));

            await expectRevert(
                (gasOptions) => gateway.storePublicKeys(keys, proof, gasOptions),
                gateway,
                'MalformedSignatures',
            );
        });

        it('should reject a proof below the threshold', async () => {
            const keys = [mockPublicKey(wallets[0])];
            const proof = await proofWith(gateway, weightedSigners, storeKeysData(keys), wallets.slice(0, 2));

            await expectRevert(
                (gasOptions) => gateway.storePublicKeys(keys, proof, gasOptions),
                gateway,
                'LowSignaturesWeight',
            );
        });

        it('should accept a proof of previous signers still in retention', async () => {
            const newSigners = { ...weightedSigners, nonce: id('1') };
            const rotation = await proofWith(gateway, weightedSigners, rotateData(newSigners), wallets.slice(0, 3));
            await gateway.rotateSigners(newSigners, rotation).then((tx) => tx.wait());

            await expect(storeKeys(gateway, [mockPublicKey(wallets[0])]))
                .to.emit(gateway, 'PublicKeyStored')
                .withArgs(wallets[0].address);
        });

        it('should accept a resubmitted proof without storing again', async () => {
            const keys = [mockPublicKey(wallets[0])];
            const proof = await proofWith(gateway, weightedSigners, storeKeysData(keys), wallets.slice(0, 3));
            await gateway.storePublicKeys(keys, proof).then((tx) => tx.wait());

            await expect(gateway.storePublicKeys(keys, proof)).to.not.emit(gateway, 'PublicKeyStored');
        });
    });

    describe('entries that refer to a stored key', () => {
        let gateway;

        beforeEach(async () => {
            gateway = await deploy(ecdsaVerifier);
        });

        const msgs = [
            {
                sourceChain: 'source',
                messageId: '1',
                sourceAddress: 'sourceAddress',
                contractAddress: '0x0000000000000000000000000000000000000001',
                payloadHash: keccak256(toUtf8Bytes('1')),
            },
        ];

        it('should leave 65-byte ECDSA entries alone, whatever their first byte', async () => {
            // search for signatures whose first byte has the stored key flag set
            let proof;

            for (let nonce = 0; ; ++nonce) {
                const msg = { ...msgs[0], messageId: `${nonce}` };
                proof = await proofWith(gateway, weightedSigners, approveData([msg]), wallets.slice(0, 3));

                if (proof.signatures.some((signature) => arrayify(signature)[0] & 0x80)) {
                    await expect(gateway.approveMessages([msg], proof)).to.emit(gateway, 'MessageApproved');
                    return;
                }
            }
        });

        it('should reject an entry that refers to a key that is not stored', async () => {
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3));
            proof.signatures[2] = hexConcat(['0x82', wallets[2].address, '0x' + '00'.repeat(3309)]);

            await expectRevert(
                (gasOptions) => gateway.approveMessages(msgs, proof, gasOptions),
                gateway,
                'PublicKeyNotStored',
                [wallets[2].address],
            );
        });

        it('should reject an entry that refers to a stored key but is too short to name a signer', async () => {
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3));
            proof.signatures[2] = '0x82' + '00'.repeat(10);

            await expectRevert(
                (gasOptions) => gateway.approveMessages(msgs, proof, gasOptions),
                gateway,
                'MalformedSignatures',
            );
        });

        it('should hand the verifier the entry with the stored key, which it rejects for an algorithm it lacks', async () => {
            await storeKeys(gateway, [mockPublicKey(wallets[2])]).then((tx) => tx.wait());
            const proof = await proofWith(gateway, weightedSigners, approveData(msgs), wallets.slice(0, 3));
            proof.signatures[2] = hexConcat(['0x82', wallets[2].address, '0x' + '00'.repeat(3309)]);

            await expectRevert(
                (gasOptions) => gateway.approveMessages(msgs, proof, gasOptions),
                ecdsaVerifier,
                'UnsupportedSignatureAlgorithm',
                [2],
            );
        });
    });
});
