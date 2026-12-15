'use strict';

const { sortBy } = require('lodash');
const { expect } = require('chai');
const { ethers, network } = require('hardhat');
const { ml_dsa65: mlDsa65 } = require('@noble/post-quantum/ml-dsa.js');
const {
    utils: { id, keccak256, defaultAbiCoder, toUtf8Bytes, arrayify, hexlify, hexConcat, getAddress },
} = ethers;

const { encodeWeightedSigners, getWeightedSignersProof, WEIGHTED_SIGNERS_TYPE } = require('../../scripts/utils');
const { expectRevert } = require('../utils');

const APPROVE_MESSAGES = 0;
const ROTATE_SIGNERS = 1;

// ML-DSA-65 verification costs tens of millions of gas: raise the block gas limit of the test network
const BLOCK_GAS_LIMIT = 1000000000;
const gasOptions = { gasLimit: 900000000 };

const MESSAGE_TYPE =
    'tuple(string sourceChain, string messageId, string sourceAddress, address contractAddress, bytes32 payloadHash)[]';

describe('AxelarAmplifierGatewayMLDSA65', () => {
    const domainSeparator = keccak256(toUtf8Bytes('chain' + 'router' + 'axelar-1'));
    const previousSignersRetention = 15;
    const minimumRotationDelay = 0;

    let owner;
    let operator;
    let ecdsaWallets;
    let verifier;
    let gatewayFactory;
    let mlDsaGatewayFactory;
    let gatewayProxyFactory;

    // an ML-DSA-65 signer: its key pair, and its address keccak256(publicKey)[12:]
    const mlDsaSigner = (seed) => {
        const { publicKey, secretKey } = mlDsa65.keygen(arrayify(keccak256(toUtf8Bytes(seed))));
        const address = getAddress(hexlify(arrayify(keccak256(publicKey)).slice(12)));

        return { publicKey, secretKey, address };
    };

    const weightedSignersOf = (signers, threshold, nonce) => ({
        signers: sortBy(signers, (signer) => signer.address.toLowerCase()).map((signer) => ({
            signer: signer.address,
            weight: 1,
        })),
        threshold,
        nonce: id(nonce),
    });

    const approveMessagesData = (messages) =>
        defaultAbiCoder.encode(['uint8', MESSAGE_TYPE], [APPROVE_MESSAGES, messages]);
    const rotateSignersData = (newSigners) =>
        defaultAbiCoder.encode(['uint8', WEIGHTED_SIGNERS_TYPE], [ROTATE_SIGNERS, newSigners]);

    // the algorithm byte of an ML-DSA-65 entry (ALGORITHM_ML_DSA_65 of tofnd and ampd)
    const ALGORITHM_ML_DSA_65 = '0x02';
    // the same with the stored public key flag (0x80): the entry carries the signer address instead of the key
    const ALGORITHM_ML_DSA_65_STORED_KEY = '0x82';

    // proof signed by ML-DSA-65 signers: each entry is 0x02 || publicKey || signature over messageHashToSign
    const mlDsaProof = async (gateway, data, weightedSigners, signers) => {
        const signersHash = keccak256(encodeWeightedSigners(weightedSigners));
        const messageHash = arrayify(await gateway.messageHashToSign(signersHash, keccak256(data)));

        const signatures = sortBy(signers, (signer) => signer.address.toLowerCase()).map((signer) =>
            hexConcat([ALGORITHM_ML_DSA_65, signer.publicKey, mlDsa65.sign(messageHash, signer.secretKey)]),
        );

        return { signers: weightedSigners, signatures };
    };

    const message = (i) => ({
        sourceChain: 'Source',
        messageId: `${i}`,
        sourceAddress: 'address0x123',
        contractAddress: owner.address,
        payloadHash: keccak256(toUtf8Bytes(`payload ${i}`)),
    });

    const isApproved = (gateway, msg) =>
        gateway.isMessageApproved(
            msg.sourceChain,
            msg.messageId,
            msg.sourceAddress,
            msg.contractAddress,
            msg.payloadHash,
        );

    const deployProxy = async (implementation, weightedSigners) => {
        const params = defaultAbiCoder.encode(
            ['address', `${WEIGHTED_SIGNERS_TYPE}[]`],
            [operator.address, [weightedSigners]],
        );
        const proxy = await gatewayProxyFactory.deploy(implementation.address, owner.address, params);
        await proxy.deployTransaction.wait(network.config.confirmations);

        return proxy.address;
    };

    const deployMlDsaImplementation = async () => {
        const implementation = await mlDsaGatewayFactory.deploy(
            previousSignersRetention,
            domainSeparator,
            minimumRotationDelay,
            verifier.address,
        );
        await implementation.deployTransaction.wait(network.config.confirmations);

        return implementation;
    };

    const signersA = ['a0', 'a1', 'a2'].map(mlDsaSigner);
    const signersB = ['b0', 'b1', 'b2'].map(mlDsaSigner);
    const setA = weightedSignersOf(signersA, 2, 'A');
    const setB = weightedSignersOf(signersB, 2, 'B');

    before(async () => {
        await network.provider.send('evm_setBlockGasLimit', [hexlify(BLOCK_GAS_LIMIT)]);

        [owner, operator, ...ecdsaWallets] = await ethers.getSigners();

        verifier = await (await ethers.getContractFactory('MLDSA65Verifier', owner)).deploy();
        await verifier.deployTransaction.wait(network.config.confirmations);

        gatewayFactory = await ethers.getContractFactory('AxelarAmplifierGateway', owner);
        mlDsaGatewayFactory = await ethers.getContractFactory('AxelarAmplifierGatewayMLDSA65', owner);
        gatewayProxyFactory = await ethers.getContractFactory('AxelarAmplifierGatewayProxy', owner);
    });

    it('should reject a verifier address without code', async () => {
        await expectRevert(
            (gasOptions) =>
                mlDsaGatewayFactory.deploy(
                    previousSignersRetention,
                    domainSeparator,
                    minimumRotationDelay,
                    owner.address,
                    gasOptions,
                ),
            mlDsaGatewayFactory,
            'InvalidMLDSA65Verifier',
        );
    });

    describe('with ML-DSA-65 signers', () => {
        let gateway;

        before(async () => {
            const implementation = await deployMlDsaImplementation();
            gateway = mlDsaGatewayFactory.attach(await deployProxy(implementation, setA));
        });

        it('should approve messages with a proof of ML-DSA-65 signatures', async () => {
            const messages = [message(1)];
            const proof = await mlDsaProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));

            const tx = await gateway.approveMessages(messages, proof, gasOptions);
            const receipt = await tx.wait();
            console.log(`        approveMessages with 2 ML-DSA-65 signatures: ${receipt.gasUsed.toString()} gas`);

            await expect(tx).to.emit(gateway, 'MessageApproved');
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should reject a proof with a tampered ML-DSA-65 signature', async () => {
            const messages = [message(2)];
            const proof = await mlDsaProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));
            const signature = arrayify(proof.signatures[1]);
            signature[1 + 1952 + 100] ^= 1;
            proof.signatures[1] = signature;

            await expectRevert(
                (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                gateway,
                'InvalidMLDSA65Signature',
            );
        });

        it('should reject an entry with an unknown algorithm byte', async () => {
            const messages = [message(20)];
            const proof = await mlDsaProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));
            const signature = arrayify(proof.signatures[0]);
            signature[0] = 3;
            proof.signatures[0] = signature;

            await expectRevert(
                (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                gateway,
                'UnsupportedSignatureAlgorithm',
                [3],
            );
        });

        it('should reject an ML-DSA-65 entry without its algorithm byte', async () => {
            const messages = [message(21)];
            const proof = await mlDsaProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));
            proof.signatures[0] = arrayify(proof.signatures[0]).slice(1);

            await expect(gateway.approveMessages(messages, proof, gasOptions)).to.be.reverted;
        });

        it('should reject ML-DSA-65 entries of the wrong length', async () => {
            const messages = [message(22)];
            const proof = await mlDsaProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));
            const signature = arrayify(proof.signatures[0]);

            for (const bad of [signature.slice(0, -1), [...signature, 0], signature.slice(0, 1), []]) {
                proof.signatures[0] = bad;

                await expectRevert(
                    (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                    gateway,
                    'InvalidSignatureEncoding',
                );
            }
        });

        it('should reject a proof signed for other data', async () => {
            const messages = [message(3)];
            const proof = await mlDsaProof(gateway, approveMessagesData([message(4)]), setA, signersA.slice(0, 2));

            await expectRevert(
                (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                gateway,
                'InvalidMLDSA65Signature',
            );
        });

        it('should reject a valid ML-DSA-65 signature of a key that is not a signer', async () => {
            const messages = [message(5)];
            const outsider = mlDsaSigner('outsider');
            const proof = await mlDsaProof(gateway, approveMessagesData(messages), setA, [signersA[0], outsider]);

            await expectRevert(
                (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                gateway,
                'MalformedSignatures',
            );
        });

        it('should reject a proof below the threshold', async () => {
            const messages = [message(6)];
            const proof = await mlDsaProof(gateway, approveMessagesData(messages), setA, [signersA[0]]);

            await expectRevert(
                (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                gateway,
                'LowSignaturesWeight',
            );
        });

        it('should rotate to new ML-DSA-65 signers, which can then approve messages', async () => {
            const proof = await mlDsaProof(gateway, rotateSignersData(setB), setA, signersA.slice(1, 3));

            await expect(gateway.rotateSigners(setB, proof, gasOptions))
                .to.emit(gateway, 'SignersRotated')
                .withArgs(2, keccak256(encodeWeightedSigners(setB)), encodeWeightedSigners(setB));

            const messages = [message(7)];
            const approval = await mlDsaProof(gateway, approveMessagesData(messages), setB, [signersB[0], signersB[2]]);
            await gateway.approveMessages(messages, approval, gasOptions);

            expect(await isApproved(gateway, messages[0])).to.be.true;
        });
    });

    describe('with ML-DSA-65 public keys stored after rotation', () => {
        const signersC = ['c0', 'c1', 'c2'].map(mlDsaSigner);
        const setC = weightedSignersOf(signersC, 2, 'C');
        let gateway;

        // short entry once the key is stored: 0x82 || signer address || signature
        const storedKeyProof = async (data, weightedSigners, signers) => {
            const signersHash = keccak256(encodeWeightedSigners(weightedSigners));
            const messageHash = arrayify(await gateway.messageHashToSign(signersHash, keccak256(data)));

            const signatures = sortBy(signers, (signer) => signer.address.toLowerCase()).map((signer) =>
                hexConcat([
                    ALGORITHM_ML_DSA_65_STORED_KEY,
                    signer.address,
                    mlDsa65.sign(messageHash, signer.secretKey),
                ]),
            );

            return { signers: weightedSigners, signatures };
        };

        before(async () => {
            const implementation = await deployMlDsaImplementation();
            gateway = mlDsaGatewayFactory.attach(await deployProxy(implementation, setA));
        });

        it('should reject a short entry before the key is stored', async () => {
            const messages = [message(30)];
            const proof = await storedKeyProof(approveMessagesData(messages), setA, signersA.slice(0, 2));

            await expectRevert(
                (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                gateway,
                'PublicKeyNotStored',
                [sortBy(signersA.slice(0, 2), (signer) => signer.address.toLowerCase())[0].address],
            );
        });

        it('should store the new signers keys after rotation, then accept proofs that only carry signatures', async () => {
            const rotation = await mlDsaProof(gateway, rotateSignersData(setC), setA, signersA.slice(0, 2));
            const publicKeys = sortBy(signersC, (signer) => signer.address.toLowerCase()).map((signer) =>
                hexlify(signer.publicKey),
            );

            await expect(gateway.rotateSigners(setC, rotation, gasOptions))
                .to.emit(gateway, 'SignersRotated')
                .withArgs(2, keccak256(encodeWeightedSigners(setC)), encodeWeightedSigners(setC));

            // the keys are stored once the new signers are rotated in
            await gateway.storePublicKeys(setC, publicKeys, gasOptions).then((tx) => tx.wait());

            for (const signer of signersC) {
                expect(await gateway.publicKey(signer.address)).to.equal(hexlify(signer.publicKey));
            }

            const messages = [message(31)];
            const proof = await storedKeyProof(approveMessagesData(messages), setC, signersC.slice(0, 2));
            const inline = await mlDsaProof(gateway, approveMessagesData(messages), setC, signersC.slice(0, 2));

            for (const entry of proof.signatures) expect(arrayify(entry).length).to.equal(1 + 20 + 3309);
            const size = ({ signatures }) => signatures.reduce((sum, entry) => sum + arrayify(entry).length, 0);
            expect(size(inline) - size(proof)).to.equal(2 * (1952 - 20));

            const receipt = await (await gateway.approveMessages(messages, proof, gasOptions)).wait();
            console.log(
                `        approveMessages with 2 ML-DSA-65 signatures, keys stored: ${receipt.gasUsed.toString()} gas`,
            );

            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should still accept entries that carry the public key', async () => {
            const messages = [message(32)];
            const proof = await mlDsaProof(gateway, approveMessagesData(messages), setC, signersC.slice(1, 3));

            await gateway.approveMessages(messages, proof, gasOptions);

            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should reject a short entry with the signature of another signer', async () => {
            const messages = [message(33)];
            const [first, second] = sortBy(signersC.slice(0, 2), (signer) => signer.address.toLowerCase());
            const proof = await storedKeyProof(approveMessagesData(messages), setC, [first, second]);
            // put the second signer's address in front of the first signer's signature
            proof.signatures[0] = hexConcat([
                ALGORITHM_ML_DSA_65_STORED_KEY,
                second.address,
                arrayify(proof.signatures[0]).slice(21),
            ]);

            await expectRevert(
                (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                gateway,
                'InvalidMLDSA65Signature',
            );
        });
    });

    describe('with ECDSA signers', () => {
        // the algorithm byte of an ECDSA entry (ALGORITHM_ECDSA of tofnd and ampd)
        const ALGORITHM_ECDSA = '0x00';

        let gateway;
        let ecdsaSigners;
        let ecdsaSet;

        before(async () => {
            ecdsaSigners = sortBy(ecdsaWallets.slice(0, 3), (wallet) => wallet.address.toLowerCase());
            ecdsaSet = {
                signers: ecdsaSigners.map((wallet) => ({ signer: wallet.address, weight: 1 })),
                threshold: 2,
                nonce: id('ecdsa tagged'),
            };

            const implementation = await deployMlDsaImplementation();
            gateway = mlDsaGatewayFactory.attach(await deployProxy(implementation, ecdsaSet));
        });

        it('should approve messages with ECDSA entries with and without the algorithm byte', async () => {
            const messages = [message(30)];
            const proof = await getWeightedSignersProof(
                approveMessagesData(messages),
                domainSeparator,
                ecdsaSet,
                ecdsaSigners.slice(0, 2),
            );
            proof.signatures = [hexConcat([ALGORITHM_ECDSA, proof.signatures[0]]), proof.signatures[1]];

            await gateway.approveMessages(messages, proof, gasOptions);
            expect(await isApproved(gateway, messages[0])).to.be.true;

            const messages2 = [message(31)];
            const proof2 = await getWeightedSignersProof(
                approveMessagesData(messages2),
                domainSeparator,
                ecdsaSet,
                ecdsaSigners.slice(1, 3),
            );
            proof2.signatures = proof2.signatures.map((signature) => hexConcat([ALGORITHM_ECDSA, signature]));

            await gateway.approveMessages(messages2, proof2, gasOptions);
            expect(await isApproved(gateway, messages2[0])).to.be.true;
        });

        // 0x00 followed by 64 bytes is 65 bytes long, which is read as an ECDSA signature without the byte
        it('should reject ECDSA entries with the algorithm byte of the wrong length', async () => {
            const messages = [message(32)];
            const proof = await getWeightedSignersProof(
                approveMessagesData(messages),
                domainSeparator,
                ecdsaSet,
                ecdsaSigners.slice(0, 2),
            );
            const signature = arrayify(proof.signatures[0]);

            for (const bad of [
                hexConcat([ALGORITHM_ECDSA, signature.slice(0, 63)]),
                hexConcat([ALGORITHM_ECDSA, signature, '0x00']),
            ]) {
                proof.signatures[0] = bad;

                await expectRevert(
                    (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                    gateway,
                    'InvalidSignatureEncoding',
                );
            }
        });
    });

    describe('switching from ECDSA to ML-DSA-65 and back', () => {
        it('should upgrade an ECDSA gateway, rotate to ML-DSA-65 signers and back to ECDSA', async () => {
            const ecdsaSigners = sortBy(ecdsaWallets.slice(0, 3), (wallet) => wallet.address.toLowerCase());
            const ecdsaSet = {
                signers: ecdsaSigners.map((wallet) => ({ signer: wallet.address, weight: 1 })),
                threshold: 2,
                nonce: id('ecdsa'),
            };

            // an existing ECDSA gateway
            const ecdsaImplementation = await gatewayFactory.deploy(
                previousSignersRetention,
                domainSeparator,
                minimumRotationDelay,
            );
            await ecdsaImplementation.deployTransaction.wait(network.config.confirmations);
            const gateway = mlDsaGatewayFactory.attach(await deployProxy(ecdsaImplementation, ecdsaSet));

            const rotationToA = rotateSignersData(setA);

            // upgrade to the ML-DSA-65 implementation: ECDSA proofs still work
            const implementation = await deployMlDsaImplementation();
            const codehash = keccak256(await ethers.provider.getCode(implementation.address));
            await gateway.upgrade(implementation.address, codehash, '0x');
            expect(await gateway.mlDsa65Verifier()).to.equal(verifier.address);

            // the ECDSA signers rotate to the ML-DSA-65 signers
            const ecdsaProof = await getWeightedSignersProof(
                rotationToA,
                domainSeparator,
                ecdsaSet,
                ecdsaSigners.slice(0, 2),
            );
            await expect(gateway.rotateSigners(setA, ecdsaProof, gasOptions)).to.emit(gateway, 'SignersRotated');

            const messages = [message(10)];
            await gateway.approveMessages(
                messages,
                await mlDsaProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2)),
                gasOptions,
            );
            expect(await isApproved(gateway, messages[0])).to.be.true;

            // ECDSA signatures from the old set no longer count for the new set
            const ecdsaForA = await getWeightedSignersProof(
                approveMessagesData([message(11)]),
                domainSeparator,
                setA,
                ecdsaSigners.slice(0, 2),
            );
            await expectRevert(
                (opts) => gateway.approveMessages([message(11)], ecdsaForA, { ...gasOptions, ...opts }),
                gateway,
                'MalformedSignatures',
            );

            // and back to ECDSA signers
            const ecdsaSet2 = { ...ecdsaSet, nonce: id('ecdsa 2') };
            const backProof = await mlDsaProof(gateway, rotateSignersData(ecdsaSet2), setA, signersA.slice(1, 3));
            await expect(gateway.rotateSigners(ecdsaSet2, backProof, gasOptions)).to.emit(gateway, 'SignersRotated');

            const messages2 = [message(12)];
            const ecdsaApproval = await getWeightedSignersProof(
                approveMessagesData(messages2),
                domainSeparator,
                ecdsaSet2,
                ecdsaSigners.slice(1, 3),
            );
            await gateway.approveMessages(messages2, ecdsaApproval, gasOptions);
            expect(await isApproved(gateway, messages2[0])).to.be.true;
        });
    });
});
