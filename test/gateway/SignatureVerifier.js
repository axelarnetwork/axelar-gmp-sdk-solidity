'use strict';

const { sortBy } = require('lodash');
const { expect } = require('chai');
const { ethers, network } = require('hardhat');
const { ml_dsa65: mlDsa65, ml_dsa44: mlDsa44 } = require('@noble/post-quantum/ml-dsa.js');
const {
    constants: { AddressZero },
    utils: { id, keccak256, defaultAbiCoder, toUtf8Bytes, arrayify, hexlify, hexConcat, getAddress },
} = ethers;

const { encodeWeightedSigners, getWeightedSignersProof, WEIGHTED_SIGNERS_TYPE } = require('../../scripts/utils');
const { expectRevert } = require('../utils');

const APPROVE_MESSAGES = 0;
const ROTATE_SIGNERS = 1;

// ML-DSA-65 verification in Solidity costs tens of millions of gas: raise the block gas limit of the test network
const BLOCK_GAS_LIMIT = 1000000000;
const gasOptions = { gasLimit: 900000000 };

const MESSAGE_TYPE =
    'tuple(string sourceChain, string messageId, string sourceAddress, address contractAddress, bytes32 payloadHash)[]';

// the algorithm bytes of tofnd's Algorithm enum
const ALGORITHM_ECDSA = 0;
const ALGORITHM_ED25519 = 1;
const ALGORITHM_ML_DSA_65 = 2;
const ALGORITHM_ML_DSA_44 = 4;

const ML_DSA_65 = { algorithm: ALGORITHM_ML_DSA_65, scheme: mlDsa65, publicKeyLen: 1952 };
const ML_DSA_44 = { algorithm: ALGORITHM_ML_DSA_44, scheme: mlDsa44, publicKeyLen: 1312 };

// Polygon PoS's proposed ML-DSA-65 precompile (0xPolygon/bor#2516): a stand-in that verifies with MLDSA65Verifier
const POLYGON_ML_DSA_65 = '0x0000000000000000000000000000000000000113';
// EIP-8355's ML-DSA-44 and ML-DSA-65 precompiles: stand-ins that accept the inputs the test allows
const EIP8355_ML_DSA_44 = '0x0000000000000000000000000000000000000012';
const EIP8355_ML_DSA_65 = '0x0000000000000000000000000000000000000013';

describe('AxelarAmplifierGateway with signature verifiers', () => {
    const domainSeparator = keccak256(toUtf8Bytes('chain' + 'router' + 'axelar-1'));
    const previousSignersRetention = 15;
    const minimumRotationDelay = 0;

    let owner;
    let operator;
    let other;
    let ecdsaWallets;

    let gatewayFactory;
    let gatewayProxyFactory;
    let allowlist;

    // the generated verifiers (see contracts/governance/signature-verifiers/config.json)
    let polygonVerifier; // PolygonSignatureVerifier: ECDSA, ML-DSA-65 at Polygon's precompile
    let eip8355Verifier44; // TestMLDSA44Verifier: ECDSA, ML-DSA-44 at EIP-8355's precompile
    let eip8355Verifier; // EthereumSignatureVerifier: ECDSA, ML-DSA-65 and ML-DSA-44 at EIP-8355's precompiles
    let solidityVerifier; // DevnetSignatureVerifier: ECDSA, ML-DSA-65 in Solidity
    let ecdsaVerifier; // DefaultSignatureVerifier: ECDSA
    let mlDsa65OnlyVerifier; // TestMLDSA65OnlyVerifier: no ECDSA

    // an ML-DSA signer: its key pair, and its address keccak256(publicKey)[12:]
    const mlDsaSigner = (scheme, seed) => {
        const { publicKey, secretKey } = scheme.scheme.keygen(arrayify(keccak256(toUtf8Bytes(seed))));
        const address = getAddress(hexlify(arrayify(keccak256(publicKey)).slice(12)));

        return { scheme, publicKey, secretKey, address };
    };

    const sortedByAddress = (signers) => sortBy(signers, (signer) => signer.address.toLowerCase());

    const weightedSignersOf = (signers, threshold, nonce) => ({
        signers: sortedByAddress(signers).map((signer) => ({ signer: signer.address, weight: 1 })),
        threshold,
        nonce: id(nonce),
    });

    const approveMessagesData = (messages) =>
        defaultAbiCoder.encode(['uint8', MESSAGE_TYPE], [APPROVE_MESSAGES, messages]);
    const rotateSignersData = (newSigners) =>
        defaultAbiCoder.encode(['uint8', WEIGHTED_SIGNERS_TYPE], [ROTATE_SIGNERS, newSigners]);

    // what a signer signs: ECDSA wallets sign the preimage as an Ethereum Signed Message, whose hash is the
    // messageHashToSign that ML-DSA signers sign
    const signingOf = async (gateway, data, weightedSigners) => {
        const signersHash = keccak256(encodeWeightedSigners(weightedSigners));

        return {
            preimage: arrayify(domainSeparator + signersHash.slice(2) + keccak256(data).slice(2)),
            messageHash: arrayify(await gateway.messageHashToSign(signersHash, keccak256(data))),
        };
    };

    // the proof entry of a signer, as chain-codec-evm encodes it: 65-byte ECDSA, or algorithm || publicKey || signature
    const entryOf = async (signer, signing) => {
        if (signer.scheme === undefined) {
            return signer.signMessage(signing.preimage);
        }

        const signature = signer.scheme.scheme.sign(signing.messageHash, signer.secretKey);

        return hexConcat([hexlify(signer.scheme.algorithm), signer.publicKey, signature]);
    };

    // proof signed by ECDSA wallets and/or ML-DSA signers
    const proofOf = async (gateway, data, weightedSigners, signers) => {
        const signing = await signingOf(gateway, data, weightedSigners);
        const signatures = await Promise.all(sortedByAddress(signers).map((signer) => entryOf(signer, signing)));

        return { signers: weightedSigners, signatures };
    };

    // allows the inputs (publicKey || signature || message) that an allowlist stand-in gets for these ML-DSA entries,
    // after checking each signature off chain
    const allowEntries = async (precompile, messageHash, entries) => {
        const standIn = allowlist.attach(precompile);

        for (const entry of entries) {
            const bytes = arrayify(entry);
            const scheme = { [ALGORITHM_ML_DSA_65]: ML_DSA_65, [ALGORITHM_ML_DSA_44]: ML_DSA_44 }[bytes[0]];

            if (scheme === undefined) continue;

            const publicKey = bytes.slice(1, 1 + scheme.publicKeyLen);
            const signature = bytes.slice(1 + scheme.publicKeyLen);

            if (!scheme.scheme.verify(signature, messageHash, publicKey)) continue;

            await (await standIn.allow(keccak256(hexConcat([publicKey, signature, messageHash])))).wait();
        }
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

    const deployImplementation = async (verifier) => {
        const implementation = await gatewayFactory.deploy(
            previousSignersRetention,
            domainSeparator,
            minimumRotationDelay,
            verifier.address,
        );
        await implementation.deployTransaction.wait(network.config.confirmations);

        return implementation;
    };

    const deployProxy = async (implementation, weightedSigners) => {
        const params = defaultAbiCoder.encode(
            ['address', `${WEIGHTED_SIGNERS_TYPE}[]`],
            [operator.address, [weightedSigners]],
        );
        const proxy = await gatewayProxyFactory.deploy(implementation.address, owner.address, params);
        await proxy.deployTransaction.wait(network.config.confirmations);

        return gatewayFactory.attach(proxy.address);
    };

    const deployGateway = async (verifier, weightedSigners) =>
        deployProxy(await deployImplementation(verifier), weightedSigners);

    const upgrade = async (gateway, implementation) => {
        const codehash = keccak256(await ethers.provider.getCode(implementation.address));
        await (await gateway.upgrade(implementation.address, codehash, '0x')).wait();
    };

    const deployVerifier = async (name, ...args) => {
        const verifier = await (await ethers.getContractFactory(name, owner)).deploy(...args);
        await verifier.deployTransaction.wait(network.config.confirmations);

        return verifier;
    };

    const setCode = async (address, contract) =>
        network.provider.send('hardhat_setCode', [address, await ethers.provider.getCode(contract.address)]);

    const signersA = ['a0', 'a1', 'a2'].map((seed) => mlDsaSigner(ML_DSA_65, seed));
    const signersB = ['b0', 'b1', 'b2'].map((seed) => mlDsaSigner(ML_DSA_65, seed));
    const signers44 = ['c0', 'c1', 'c2'].map((seed) => mlDsaSigner(ML_DSA_44, seed));
    const setA = weightedSignersOf(signersA, 2, 'A');
    const setB = weightedSignersOf(signersB, 2, 'B');
    const set44 = weightedSignersOf(signers44, 2, '44');

    let ecdsaSigners;
    let ecdsaSet;

    before(async () => {
        await network.provider.send('evm_setBlockGasLimit', [hexlify(BLOCK_GAS_LIMIT)]);

        [owner, operator, other, ...ecdsaWallets] = await ethers.getSigners();
        ecdsaSigners = sortedByAddress(ecdsaWallets.slice(0, 3));
        ecdsaSet = weightedSignersOf(ecdsaSigners, 2, 'ecdsa');

        gatewayFactory = await ethers.getContractFactory('AxelarAmplifierGateway', owner);
        gatewayProxyFactory = await ethers.getContractFactory('AxelarAmplifierGatewayProxy', owner);

        const polygonStandIn = await (await ethers.getContractFactory('TestMLDSA65Precompile', owner)).deploy();
        await polygonStandIn.deployTransaction.wait(network.config.confirmations);
        await setCode(POLYGON_ML_DSA_65, polygonStandIn);

        allowlist = await (await ethers.getContractFactory('TestAllowlistPrecompile', owner)).deploy();
        await allowlist.deployTransaction.wait(network.config.confirmations);
        await setCode(EIP8355_ML_DSA_44, allowlist);
        await setCode(EIP8355_ML_DSA_65, allowlist);

        // the verifiers generated from config.json, with the precompile addresses of the stand-ins
        polygonVerifier = await deployVerifier('PolygonSignatureVerifier');
        eip8355Verifier = await deployVerifier('EthereumSignatureVerifier');
        solidityVerifier = await deployVerifier('DevnetSignatureVerifier');
        ecdsaVerifier = await deployVerifier('DefaultSignatureVerifier');
        eip8355Verifier44 = await deployVerifier('TestMLDSA44Verifier', EIP8355_ML_DSA_44);
        mlDsa65OnlyVerifier = await deployVerifier('TestMLDSA65OnlyVerifier', EIP8355_ML_DSA_65);
    });

    describe('deployment', () => {
        it('should reject a signature verifier without code, such as a precompile', async () => {
            for (const address of [POLYGON_ML_DSA_65.replace('113', '114'), other.address, AddressZero]) {
                await expectRevert(
                    (opts) =>
                        gatewayFactory.deploy(
                            previousSignersRetention,
                            domainSeparator,
                            minimumRotationDelay,
                            address,
                            { ...opts },
                        ),
                    gatewayFactory,
                    'InvalidSignatureVerifier',
                );
            }
        });

        it('should show the algorithms of each verifier', async () => {
            expect(await ecdsaVerifier.supportedSignatureAlgorithms()).to.deep.equal([ALGORITHM_ECDSA]);
            expect(await polygonVerifier.supportedSignatureAlgorithms()).to.deep.equal([
                ALGORITHM_ECDSA,
                ALGORITHM_ML_DSA_65,
            ]);
            expect(await eip8355Verifier44.supportedSignatureAlgorithms()).to.deep.equal([
                ALGORITHM_ECDSA,
                ALGORITHM_ML_DSA_44,
            ]);
            expect(await eip8355Verifier.supportedSignatureAlgorithms()).to.deep.equal([
                ALGORITHM_ECDSA,
                ALGORITHM_ML_DSA_65,
                ALGORITHM_ML_DSA_44,
            ]);
            expect(await solidityVerifier.supportedSignatureAlgorithms()).to.deep.equal([
                ALGORITHM_ECDSA,
                ALGORITHM_ML_DSA_65,
            ]);
            expect(await mlDsa65OnlyVerifier.supportedSignatureAlgorithms()).to.deep.equal([ALGORITHM_ML_DSA_65]);

            expect(await polygonVerifier.mlDsa65Precompile()).to.equal(POLYGON_ML_DSA_65);
            expect(await eip8355Verifier.mlDsa65Precompile()).to.equal(EIP8355_ML_DSA_65);
            expect(await eip8355Verifier.mlDsa44Precompile()).to.equal(EIP8355_ML_DSA_44);
        });
    });

    describe('ECDSA only (DefaultSignatureVerifier)', () => {
        let gateway;

        before(async () => {
            gateway = await deployGateway(ecdsaVerifier, ecdsaSet);
        });

        it('should have its signature verifier', async () => {
            expect(await gateway.signatureVerifier()).to.equal(ecdsaVerifier.address);
        });

        it('should approve messages with ECDSA entries with and without the algorithm byte', async () => {
            const messages = [message(1)];
            const proof = await getWeightedSignersProof(
                approveMessagesData(messages),
                domainSeparator,
                ecdsaSet,
                ecdsaSigners.slice(0, 2),
            );
            proof.signatures = [hexConcat(['0x00', proof.signatures[0]]), proof.signatures[1]];

            await expect(gateway.approveMessages(messages, proof)).to.emit(gateway, 'MessageApproved');
            expect(await isApproved(gateway, messages[0])).to.be.true;

            const messages2 = [message(2)];
            const proof2 = await proofOf(gateway, approveMessagesData(messages2), ecdsaSet, ecdsaSigners.slice(1, 3));
            proof2.signatures = proof2.signatures.map((signature) => hexConcat(['0x00', signature]));

            await gateway.approveMessages(messages2, proof2);
            expect(await isApproved(gateway, messages2[0])).to.be.true;
        });

        it('should reject ECDSA entries with the algorithm byte of the wrong length, and empty entries', async () => {
            const messages = [message(3)];
            const proof = await proofOf(gateway, approveMessagesData(messages), ecdsaSet, ecdsaSigners.slice(0, 2));
            const signature = arrayify(proof.signatures[0]);

            // 0x00 followed by 64 bytes is 65 bytes long, which is read as an ECDSA signature without the byte
            for (const bad of [
                hexConcat(['0x00', signature.slice(0, 63)]),
                hexConcat(['0x00', signature, '0x00']),
                // ECDSA with the stored public key flag: an ECDSA signer is recovered, never stored
                hexConcat(['0x80', signature]),
                '0x',
            ]) {
                proof.signatures[0] = bad;

                await expectRevert(
                    (opts) => gateway.approveMessages(messages, proof, { ...opts }),
                    ecdsaVerifier,
                    'InvalidSignatureEncoding',
                );
            }
        });

        it('should reject every other algorithm', async () => {
            const messages = [message(4)];
            const data = approveMessagesData(messages);
            const signing = await signingOf(gateway, data, ecdsaSet);
            const [ecdsaEntry] = (await proofOf(gateway, data, ecdsaSet, [ecdsaSigners[0]])).signatures;

            for (const [entry, algorithm] of [
                [await entryOf(signersA[0], signing), ALGORITHM_ML_DSA_65],
                [await entryOf(signers44[0], signing), ALGORITHM_ML_DSA_44],
                [hexConcat(['0x01', '0x' + '11'.repeat(96)]), ALGORITHM_ED25519],
                [hexConcat(['0x03', '0x' + '11'.repeat(100)]), 3],
                // 0xff is algorithm 0x7f, with the stored public key flag
                [hexConcat(['0xff', '0x' + '11'.repeat(100)]), 0x7f],
            ]) {
                await expect(gateway.approveMessages(messages, { signers: ecdsaSet, signatures: [ecdsaEntry, entry] }))
                    .to.be.revertedWithCustomError(ecdsaVerifier, 'UnsupportedSignatureAlgorithm')
                    .withArgs(algorithm);
            }
        });
    });

    describe('ML-DSA-65 verified in Solidity (DevnetSignatureVerifier)', () => {
        let gateway;

        before(async () => {
            gateway = await deployGateway(solidityVerifier, setA);
        });

        it('should have its signature verifier', async () => {
            expect(await gateway.signatureVerifier()).to.equal(solidityVerifier.address);
        });

        it('should approve messages with a proof of ML-DSA-65 signatures', async () => {
            const messages = [message(10)];
            const proof = await proofOf(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));

            await expect(gateway.approveMessages(messages, proof, gasOptions)).to.emit(gateway, 'MessageApproved');
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should reject a tampered ML-DSA-65 signature, or one signed for other data', async () => {
            const messages = [message(11)];
            const proof = await proofOf(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));
            const signature = arrayify(proof.signatures[1]);
            signature[1 + 1952 + 100] ^= 1;
            proof.signatures[1] = signature;

            await expect(gateway.approveMessages(messages, proof, gasOptions))
                .to.be.revertedWithCustomError(solidityVerifier, 'SignatureVerificationFailed')
                .withArgs(ALGORITHM_ML_DSA_65);

            const otherProof = await proofOf(gateway, approveMessagesData([message(12)]), setA, signersA.slice(0, 2));

            await expect(gateway.approveMessages(messages, otherProof, gasOptions))
                .to.be.revertedWithCustomError(solidityVerifier, 'SignatureVerificationFailed')
                .withArgs(ALGORITHM_ML_DSA_65);
        });

        it('should reject ML-DSA-65 entries of the wrong length, or without the algorithm byte', async () => {
            const messages = [message(13)];
            const proof = await proofOf(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));
            const signature = arrayify(proof.signatures[0]);

            for (const bad of [signature.slice(0, -1), [...signature, 0], signature.slice(0, 1)]) {
                proof.signatures[0] = bad;

                await expectRevert(
                    (opts) => gateway.approveMessages(messages, proof, { ...gasOptions, ...opts }),
                    solidityVerifier,
                    'InvalidSignatureEncoding',
                );
            }

            proof.signatures[0] = signature.slice(1);
            await expect(gateway.approveMessages(messages, proof, gasOptions)).to.be.reverted;
        });

        it('should reject the algorithms its verifier does not hold', async () => {
            const messages = [message(14)];
            const data = approveMessagesData(messages);
            const signing = await signingOf(gateway, data, setA);

            for (const [entry, algorithm] of [
                [await entryOf(signers44[0], signing), ALGORITHM_ML_DSA_44],
                [hexConcat(['0x01', '0x' + '11'.repeat(96)]), ALGORITHM_ED25519],
                [hexConcat(['0x03', '0x' + '11'.repeat(100)]), 3],
            ]) {
                await expect(gateway.approveMessages(messages, { signers: setA, signatures: [entry] }, gasOptions))
                    .to.be.revertedWithCustomError(solidityVerifier, 'UnsupportedSignatureAlgorithm')
                    .withArgs(algorithm);
            }
        });

        it('should reject a valid signature of a key that is not a signer, and a proof below the threshold', async () => {
            const messages = [message(15)];
            const data = approveMessagesData(messages);
            const outsider = mlDsaSigner(ML_DSA_65, 'outsider');

            await expectRevert(
                async (opts) =>
                    gateway.approveMessages(messages, await proofOf(gateway, data, setA, [signersA[0], outsider]), {
                        ...gasOptions,
                        ...opts,
                    }),
                gateway,
                'MalformedSignatures',
            );
            await expectRevert(
                async (opts) =>
                    gateway.approveMessages(messages, await proofOf(gateway, data, setA, [signersA[0]]), {
                        ...gasOptions,
                        ...opts,
                    }),
                gateway,
                'LowSignaturesWeight',
            );
        });

        it('should accept a signer set of ECDSA and ML-DSA-65 signers', async () => {
            const mixed = [ecdsaSigners[0], signersB[0], ecdsaSigners[1], signersB[1]];
            const mixedSet = weightedSignersOf(mixed, 3, 'mixed');

            const rotation = await proofOf(gateway, rotateSignersData(mixedSet), setA, signersA.slice(1, 3));
            await expect(gateway.rotateSigners(mixedSet, rotation, gasOptions)).to.emit(gateway, 'SignersRotated');

            const messages = [message(16)];
            const proof = await proofOf(gateway, approveMessagesData(messages), mixedSet, [
                ecdsaSigners[0],
                signersB[0],
                ecdsaSigners[1],
            ]);
            await gateway.approveMessages(messages, proof, gasOptions);
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });
    });

    describe("ML-DSA-65 verified by Polygon's precompile (PolygonSignatureVerifier)", () => {
        let gateway;

        before(async () => {
            gateway = await deployGateway(polygonVerifier, setA);
        });

        it('should approve messages with a proof of ML-DSA-65 signatures', async () => {
            const messages = [message(20)];
            const proof = await proofOf(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));

            await expect(gateway.approveMessages(messages, proof, gasOptions)).to.emit(gateway, 'MessageApproved');
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should reject a tampered ML-DSA-65 signature', async () => {
            const messages = [message(21)];
            const proof = await proofOf(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));
            const signature = arrayify(proof.signatures[0]);
            signature[1 + 1952 + 7] ^= 1;
            proof.signatures[0] = signature;

            await expect(gateway.approveMessages(messages, proof, gasOptions))
                .to.be.revertedWithCustomError(polygonVerifier, 'SignatureVerificationFailed')
                .withArgs(ALGORITHM_ML_DSA_65);
        });

        it('should rotate to new ML-DSA-65 signers, which can then approve messages', async () => {
            const rotation = await proofOf(gateway, rotateSignersData(setB), setA, signersA.slice(1, 3));
            await expect(gateway.rotateSigners(setB, rotation, gasOptions))
                .to.emit(gateway, 'SignersRotated')
                .withArgs(2, keccak256(encodeWeightedSigners(setB)), encodeWeightedSigners(setB));

            const messages = [message(22)];
            await gateway.approveMessages(
                messages,
                await proofOf(gateway, approveMessagesData(messages), setB, [signersB[0], signersB[2]]),
                gasOptions,
            );
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should still accept ECDSA signers', async () => {
            const ecdsaGateway = await deployGateway(polygonVerifier, ecdsaSet);
            const messages = [message(23)];
            const proof = await proofOf(
                ecdsaGateway,
                approveMessagesData(messages),
                ecdsaSet,
                ecdsaSigners.slice(0, 2),
            );

            await ecdsaGateway.approveMessages(messages, proof);
            expect(await isApproved(ecdsaGateway, messages[0])).to.be.true;
        });
    });

    describe('precompile results', () => {
        const messageHash = arrayify(keccak256(toUtf8Bytes('message')));
        const signer = mlDsaSigner(ML_DSA_65, 'precompile');
        const entry = hexConcat(['0x02', signer.publicKey, mlDsa65.sign(messageHash, signer.secretKey)]);

        // runtime code returning a fixed result, or reverting
        const RETURNS_32_BYTE_1 = '0x60016000526020' + '6000f3';
        const RETURNS_32_BYTE_2 = '0x60026000526020' + '6000f3';
        const RETURNS_64_BYTES = '0x6001600052600160205260406000f3';
        const RETURNS_31_BYTES = '0x60016000526000601f' + '52601f6000f3';
        const REVERTS = '0x60006000fd';
        const PRECOMPILE = '0x0000000000000000000000000000000000000bad';

        it('should return the signer when the precompile returns a 32-byte 1', async () => {
            expect(await polygonVerifier.recoverSigners(messageHash, [entry], gasOptions)).to.deep.equal([
                signer.address,
            ]);

            const verifier = await deployVerifier('TestPrecompileVerifier', PRECOMPILE, PRECOMPILE);
            await network.provider.send('hardhat_setCode', [PRECOMPILE, RETURNS_32_BYTE_1]);
            expect(await verifier.recoverSigners(messageHash, [entry])).to.deep.equal([signer.address]);
        });

        it('should return the signers of all entries of a proof, in their order', async () => {
            const wallet = ecdsaWallets[5];
            const ecdsaEntry = await wallet.signMessage(messageHash);
            const prefixed = hexConcat(['0x00', ecdsaEntry]);
            const ethSignedHash = ethers.utils.hashMessage(messageHash);

            // ECDSA entries recover from the hash they sign: here an Ethereum Signed Message of messageHash
            expect(
                await polygonVerifier.recoverSigners(ethSignedHash, [ecdsaEntry, prefixed], gasOptions),
            ).to.deep.equal([wallet.address, wallet.address]);

            await expect(polygonVerifier.recoverSigners(messageHash, ['0x', entry])).to.be.revertedWithCustomError(
                polygonVerifier,
                'InvalidSignatureEncoding',
            );
            expect(await polygonVerifier.recoverSigners(messageHash, [])).to.deep.equal([]);
        });

        it('should reject anything else, and an address without a precompile', async () => {
            const verifier = await deployVerifier(
                'TestPrecompileVerifier',
                PRECOMPILE.replace('bad', 'bae'),
                PRECOMPILE.replace('bad', 'bae'),
            );

            // no code at the address: empty output
            await expect(verifier.recoverSigners(messageHash, [entry]))
                .to.be.revertedWithCustomError(verifier, 'SignatureVerificationFailed')
                .withArgs(ALGORITHM_ML_DSA_65);

            const withCode = await deployVerifier('TestPrecompileVerifier', PRECOMPILE, PRECOMPILE);

            for (const code of [RETURNS_32_BYTE_2, RETURNS_64_BYTES, RETURNS_31_BYTES, REVERTS]) {
                await network.provider.send('hardhat_setCode', [PRECOMPILE, code]);

                await expect(withCode.recoverSigners(messageHash, [entry]))
                    .to.be.revertedWithCustomError(withCode, 'SignatureVerificationFailed')
                    .withArgs(ALGORITHM_ML_DSA_65);
            }
        });
    });

    describe('ML-DSA-44 verified by an EIP-8355 precompile (TestMLDSA44Verifier)', () => {
        let gateway;

        before(async () => {
            gateway = await deployGateway(eip8355Verifier44, set44);
        });

        it('should approve messages with a proof of ML-DSA-44 signatures', async () => {
            const messages = [message(30)];
            const data = approveMessagesData(messages);
            const proof = await proofOf(gateway, data, set44, signers44.slice(0, 2));
            expect(arrayify(proof.signatures[0]).length).to.equal(1 + 1312 + 2420);

            await allowEntries(
                EIP8355_ML_DSA_44,
                (
                    await signingOf(gateway, data, set44)
                ).messageHash,
                proof.signatures,
            );

            await expect(gateway.approveMessages(messages, proof, gasOptions)).to.emit(gateway, 'MessageApproved');
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should reject an ML-DSA-44 signature the precompile does not accept', async () => {
            const messages = [message(31)];
            const proof = await proofOf(gateway, approveMessagesData(messages), set44, signers44.slice(1, 3));

            await expect(gateway.approveMessages(messages, proof, gasOptions))
                .to.be.revertedWithCustomError(eip8355Verifier44, 'SignatureVerificationFailed')
                .withArgs(ALGORITHM_ML_DSA_44);
        });

        it('should reject ML-DSA-65 entries', async () => {
            const messages = [message(32)];
            const signing = await signingOf(gateway, approveMessagesData(messages), set44);
            const entry = await entryOf(signersA[0], signing);

            await expect(gateway.approveMessages(messages, { signers: set44, signatures: [entry] }, gasOptions))
                .to.be.revertedWithCustomError(eip8355Verifier44, 'UnsupportedSignatureAlgorithm')
                .withArgs(ALGORITHM_ML_DSA_65);
        });
    });

    describe('ML-DSA-65 and ML-DSA-44 verified by EIP-8355 precompiles (EthereumSignatureVerifier)', () => {
        it('should approve messages with a proof of ML-DSA-65 and ML-DSA-44 signatures', async () => {
            const mixedSet = weightedSignersOf([signersA[0], signers44[0], signersA[1]], 2, '65 and 44');
            const gateway = await deployGateway(eip8355Verifier, mixedSet);

            const messages = [message(35)];
            const data = approveMessagesData(messages);
            const proof = await proofOf(gateway, data, mixedSet, [signersA[0], signers44[0]]);
            const { messageHash } = await signingOf(gateway, data, mixedSet);

            await allowEntries(EIP8355_ML_DSA_65, messageHash, proof.signatures);

            await expect(gateway.approveMessages(messages, proof, gasOptions))
                .to.be.revertedWithCustomError(eip8355Verifier, 'SignatureVerificationFailed')
                .withArgs(ALGORITHM_ML_DSA_44);

            await allowEntries(EIP8355_ML_DSA_44, messageHash, proof.signatures);

            await gateway.approveMessages(messages, proof, gasOptions);
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });
    });

    describe('without ECDSA (TestMLDSA65OnlyVerifier)', () => {
        it('should reject ECDSA entries, with and without the algorithm byte', async () => {
            const gateway = await deployGateway(mlDsa65OnlyVerifier, ecdsaSet);
            const messages = [message(40)];
            const proof = await proofOf(gateway, approveMessagesData(messages), ecdsaSet, ecdsaSigners.slice(0, 2));

            await expect(gateway.approveMessages(messages, proof))
                .to.be.revertedWithCustomError(mlDsa65OnlyVerifier, 'UnsupportedSignatureAlgorithm')
                .withArgs(ALGORITHM_ECDSA);

            proof.signatures = proof.signatures.map((signature) => hexConcat(['0x00', signature]));

            await expect(gateway.approveMessages(messages, proof))
                .to.be.revertedWithCustomError(mlDsa65OnlyVerifier, 'UnsupportedSignatureAlgorithm')
                .withArgs(ALGORITHM_ECDSA);
        });
    });

    describe('stored public keys', () => {
        const STORED_PUBLIC_KEY_FLAG = 0x80;

        // the entry once the gateway stored the key: (algorithm | 0x80) || signer address || signature
        const storedKeyProof = async (gateway, data, weightedSigners, signers) => {
            const { messageHash } = await signingOf(gateway, data, weightedSigners);
            const signatures = sortedByAddress(signers).map((signer) =>
                hexConcat([
                    hexlify(signer.scheme.algorithm | STORED_PUBLIC_KEY_FLAG),
                    signer.address,
                    signer.scheme.scheme.sign(messageHash, signer.secretKey),
                ]),
            );

            return { signers: weightedSigners, signatures };
        };

        const storeKeys = (gateway, signers) =>
            gateway
                .storePublicKeys(
                    signers.map((signer) => hexlify(signer.publicKey)),
                    gasOptions,
                )
                .then((tx) => tx.wait());

        describe("ML-DSA-65 with Polygon's precompile", () => {
            const signersC = ['sc0', 'sc1', 'sc2'].map((seed) => mlDsaSigner(ML_DSA_65, seed));
            const setC = weightedSignersOf(signersC, 2, 'stored C');
            let gateway;

            before(async () => {
                gateway = await deployGateway(polygonVerifier, setA);
            });

            it('should reject an entry whose key is not stored', async () => {
                const messages = [message(60)];
                const proof = await storedKeyProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));

                await expect(gateway.approveMessages(messages, proof, gasOptions))
                    .to.be.revertedWithCustomError(polygonVerifier, 'PublicKeyNotStored')
                    .withArgs(sortedByAddress(signersA.slice(0, 2))[0].address);
            });

            it('should accept proofs that only carry signatures once the keys of the new signers are stored', async () => {
                const rotation = await proofOf(gateway, rotateSignersData(setC), setA, signersA.slice(0, 2));
                await expect(gateway.rotateSigners(setC, rotation, gasOptions)).to.emit(gateway, 'SignersRotated');

                await storeKeys(gateway, signersC);

                for (const signer of signersC) {
                    expect(await gateway.publicKey(signer.address)).to.equal(hexlify(signer.publicKey));
                }

                const messages = [message(61)];
                const data = approveMessagesData(messages);
                const proof = await storedKeyProof(gateway, data, setC, signersC.slice(0, 2));
                const inline = await proofOf(gateway, data, setC, signersC.slice(0, 2));

                for (const entry of proof.signatures) expect(arrayify(entry).length).to.equal(1 + 20 + 3309);
                const size = ({ signatures }) => signatures.reduce((sum, entry) => sum + arrayify(entry).length, 0);
                expect(size(inline) - size(proof)).to.equal(2 * (1952 - 20));

                await expect(gateway.approveMessages(messages, proof, gasOptions)).to.emit(gateway, 'MessageApproved');
                expect(await isApproved(gateway, messages[0])).to.be.true;
            });

            it('should still accept entries that carry the public key, also mixed with stored-key ones', async () => {
                const messages = [message(62)];
                const data = approveMessagesData(messages);
                const [first, second] = sortedByAddress(signersC.slice(1, 3));
                const stored = await storedKeyProof(gateway, data, setC, [first, second]);
                const inline = await proofOf(gateway, data, setC, [first, second]);

                await gateway.approveMessages(
                    messages,
                    { signers: setC, signatures: [inline.signatures[0], stored.signatures[1]] },
                    gasOptions,
                );
                expect(await isApproved(gateway, messages[0])).to.be.true;
            });

            it('should reject an entry with the signature of another signer', async () => {
                const messages = [message(63)];
                const [first, second] = sortedByAddress(signersC.slice(0, 2));
                const proof = await storedKeyProof(gateway, approveMessagesData(messages), setC, [first, second]);
                // put the second signer's address in front of the first signer's signature
                proof.signatures[0] = hexConcat(['0x82', second.address, arrayify(proof.signatures[0]).slice(21)]);

                await expect(gateway.approveMessages(messages, proof, gasOptions))
                    .to.be.revertedWithCustomError(polygonVerifier, 'SignatureVerificationFailed')
                    .withArgs(ALGORITHM_ML_DSA_65);
            });

            it('should reject stored-key entries of the wrong length', async () => {
                const messages = [message(64)];
                const proof = await storedKeyProof(gateway, approveMessagesData(messages), setC, signersC.slice(0, 2));
                proof.signatures[0] = arrayify(proof.signatures[0]).slice(0, -1);

                await expect(gateway.approveMessages(messages, proof, gasOptions)).to.be.revertedWithCustomError(
                    polygonVerifier,
                    'InvalidSignatureEncoding',
                );
            });
        });

        it('should accept ML-DSA-65 stored-key entries with the Solidity verifier', async () => {
            const gateway = await deployGateway(solidityVerifier, setA);
            await storeKeys(gateway, signersA);

            const messages = [message(65)];
            const proof = await storedKeyProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));

            await gateway.approveMessages(messages, proof, gasOptions);
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should accept ML-DSA-44 stored-key entries with an EIP-8355 precompile', async () => {
            const gateway = await deployGateway(eip8355Verifier44, set44);
            await storeKeys(gateway, signers44);

            const messages = [message(66)];
            const data = approveMessagesData(messages);
            const proof = await storedKeyProof(gateway, data, set44, signers44.slice(1, 3));
            for (const entry of proof.signatures) expect(arrayify(entry)[0]).to.equal(0x84);

            // the stand-in allows the precompile inputs, which carry the stored key and the entries' signatures
            const inline = sortedByAddress(signers44.slice(1, 3)).map((signer, k) =>
                hexConcat(['0x04', signer.publicKey, arrayify(proof.signatures[k]).slice(21)]),
            );
            await allowEntries(EIP8355_ML_DSA_44, (await signingOf(gateway, data, set44)).messageHash, inline);

            await gateway.approveMessages(messages, proof, gasOptions);
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });

        it('should reject stored-key entries of an algorithm the verifier does not hold', async () => {
            const gateway = await deployGateway(ecdsaVerifier, setA);
            await storeKeys(gateway, signersA);

            const messages = [message(67)];
            const proof = await storedKeyProof(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2));

            await expect(gateway.approveMessages(messages, proof, gasOptions))
                .to.be.revertedWithCustomError(ecdsaVerifier, 'UnsupportedSignatureAlgorithm')
                .withArgs(ALGORITHM_ML_DSA_65);
        });
    });

    describe('upgrades', () => {
        it('should upgrade an ECDSA gateway, rotate to ML-DSA-65 signers and back to ECDSA', async () => {
            const gateway = await deployGateway(ecdsaVerifier, ecdsaSet);

            await upgrade(gateway, await deployImplementation(solidityVerifier));
            expect(await gateway.signatureVerifier()).to.equal(solidityVerifier.address);
            expect(await gateway.operator()).to.equal(operator.address);

            const ecdsaProof = await proofOf(gateway, rotateSignersData(setA), ecdsaSet, ecdsaSigners.slice(0, 2));
            await expect(gateway.rotateSigners(setA, ecdsaProof, gasOptions)).to.emit(gateway, 'SignersRotated');

            const messages = [message(50)];
            await gateway.approveMessages(
                messages,
                await proofOf(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2)),
                gasOptions,
            );
            expect(await isApproved(gateway, messages[0])).to.be.true;

            // and back to ECDSA signers
            const ecdsaSet2 = { ...ecdsaSet, nonce: id('ecdsa 2') };
            const backProof = await proofOf(gateway, rotateSignersData(ecdsaSet2), setA, signersA.slice(1, 3));
            await expect(gateway.rotateSigners(ecdsaSet2, backProof, gasOptions)).to.emit(gateway, 'SignersRotated');

            const messages2 = [message(51)];
            await gateway.approveMessages(
                messages2,
                await proofOf(gateway, approveMessagesData(messages2), ecdsaSet2, ecdsaSigners.slice(1, 3)),
                gasOptions,
            );
            expect(await isApproved(gateway, messages2[0])).to.be.true;
        });

        it('should keep the ML-DSA-65 signers through upgrades: Solidity verifier, then precompile', async () => {
            const gateway = await deployGateway(ecdsaVerifier, ecdsaSet);
            const ecdsaProof = await proofOf(gateway, rotateSignersData(setA), ecdsaSet, ecdsaSigners.slice(0, 2));
            await (await gateway.rotateSigners(setA, ecdsaProof)).wait();

            const epoch = await gateway.epoch();
            const signersHash = await gateway.signersHashByEpoch(epoch);
            expect(signersHash).to.equal(keccak256(encodeWeightedSigners(setA)));

            await upgrade(gateway, await deployImplementation(solidityVerifier));

            // the chain gets the precompile: a new implementation with its verifier, no rotation
            await upgrade(gateway, await deployImplementation(polygonVerifier));

            expect(await gateway.epoch()).to.equal(epoch);
            expect(await gateway.signersHashByEpoch(epoch)).to.equal(signersHash);
            expect(await gateway.operator()).to.equal(operator.address);
            expect(await gateway.signatureVerifier()).to.equal(polygonVerifier.address);

            const messages = [message(52)];
            await gateway.approveMessages(
                messages,
                await proofOf(gateway, approveMessagesData(messages), setA, signersA.slice(0, 2)),
                gasOptions,
            );
            expect(await isApproved(gateway, messages[0])).to.be.true;
        });
    });
});
