'use strict';

const { expect } = require('chai');
const { ethers, network } = require('hardhat');
const { ml_dsa65: mlDsa65 } = require('@noble/post-quantum/ml-dsa.js');
const vector = require('./mldsa65_vector.json');

const {
    utils: { arrayify, keccak256, toUtf8Bytes },
} = ethers;

// one ML-DSA-65 verification costs tens of millions of gas: raise the block gas limit of the test network
const BLOCK_GAS_LIMIT = 1000000000;
const callOptions = { gasLimit: 900000000 };

// ML-DSA-65 in Solidity runs out of memory under coverage's instrumentation (tens of millions of gas per signature)
describe('MLDSA65Verifier [ @skip-on-coverage ]', () => {
    let verifier;

    const verify = (publicKey, message, signature) => verifier.verify(publicKey, message, signature, callOptions);

    before(async () => {
        // only raise it: coverage runs with a higher limit, which the later test files need
        if ((await ethers.provider.getBlock('latest')).gasLimit.lt(BLOCK_GAS_LIMIT)) {
            await network.provider.send('evm_setBlockGasLimit', [ethers.utils.hexlify(BLOCK_GAS_LIMIT)]);
        }

        const factory = await ethers.getContractFactory('TestMLDSA65Verifier');
        verifier = await factory.deploy();
        await verifier.deployTransaction.wait();
    });

    const flip = (bytes, index) => {
        const copy = Uint8Array.from(bytes);
        copy[index] ^= 1;
        return copy;
    };

    describe('Go crypto/mldsa vector (as signed by tofnd and verified by axelar-core)', () => {
        const pubKey = arrayify('0x' + vector.public_key);
        const message = arrayify('0x' + vector.payload_hash);
        const signature = arrayify('0x' + vector.signature);

        it('verifies', async () => {
            expect(await verify(pubKey, message, signature)).to.be.true;

            const gas = await verifier.estimateGas.verify(pubKey, message, signature, callOptions);
            console.log(`        gas for one ML-DSA-65 verification: ${gas.toString()}`);
        });

        it('rejects another message', async () => {
            expect(await verify(pubKey, flip(message, 0), signature)).to.be.false;
        });

        it('rejects a tampered signature', async () => {
            // c~, z and h
            for (const index of [0, 47, 48, 1000, 3247, 3300]) {
                expect(await verify(pubKey, message, flip(signature, index))).to.be.false;
            }
        });

        it('rejects a tampered public key', async () => {
            for (const index of [0, 31, 32, 1951]) {
                expect(await verify(flip(pubKey, index), message, signature)).to.be.false;
            }
        });

        it('rejects keys and signatures of the wrong length', async () => {
            expect(await verify(pubKey.slice(1), message, signature)).to.be.false;
            expect(await verify(pubKey, message, signature.slice(1))).to.be.false;
            expect(await verify(pubKey, message, [...signature, 0])).to.be.false;
        });

        it('rejects a malformed hint', async () => {
            // the last 6 bytes are the running hint counts per polynomial: an out of range count
            const bad = Uint8Array.from(signature);
            bad[3308] = 56;
            expect(await verify(pubKey, message, bad)).to.be.false;
        });

        // The hint is omega (55) indices then the running count per polynomial (FIPS 204 HintBitUnpack). These encode
        // the same hint as the valid signature, so only the encoding checks reject them: without them, a signature
        // would have more than one valid encoding.
        it('rejects a hint encoding with a nonzero unused byte', async () => {
            const hint = 3248;
            const total = signature[hint + 55 + 5];
            expect(total).to.be.below(55);

            const bad = Uint8Array.from(signature);
            bad[hint + 54] = 7;
            expect(mlDsa65.verify(bad, message, pubKey)).to.be.false;
            expect(await verify(pubKey, message, bad)).to.be.false;
        });

        it('rejects a hint encoding with indices out of order or repeated', async () => {
            // the first polynomial has more than one hint index: swap its first two, then repeat its first one
            const hint = 3248;
            expect(signature[hint + 55]).to.be.above(1);

            const swapped = Uint8Array.from(signature);
            [swapped[hint], swapped[hint + 1]] = [swapped[hint + 1], swapped[hint]];
            expect(mlDsa65.verify(swapped, message, pubKey)).to.be.false;
            expect(await verify(pubKey, message, swapped)).to.be.false;

            const repeated = Uint8Array.from(signature);
            repeated[hint + 1] = repeated[hint];
            expect(await verify(pubKey, message, repeated)).to.be.false;
        });
    });

    describe('signatures made with @noble/post-quantum', () => {
        for (let i = 0; i < 5; ++i) {
            it(`verifies random key and message ${i}`, async () => {
                const seed = arrayify(keccak256(toUtf8Bytes(`seed ${i}`)));
                const { publicKey, secretKey } = mlDsa65.keygen(seed);
                const message = arrayify(keccak256(toUtf8Bytes(`message ${i}`)));
                const signature = mlDsa65.sign(message, secretKey);

                expect(mlDsa65.verify(signature, message, publicKey)).to.be.true;
                expect(await verify(publicKey, message, signature)).to.be.true;
                expect(await verify(publicKey, flip(message, 31), signature)).to.be.false;
                expect(await verify(publicKey, message, flip(signature, 2000 + i))).to.be.false;
            });
        }

        it('verifies a message of any length', async () => {
            const { publicKey, secretKey } = mlDsa65.keygen(new Uint8Array(32).fill(9));

            // mu absorbs 64 + 2 + length bytes: 69 and 70 put the padding at the end of a block, and past it
            for (const length of [0, 1, 69, 70, 136, 500]) {
                const message = new Uint8Array(length).fill(0xab);
                const signature = mlDsa65.sign(message, secretKey);

                expect(await verify(publicKey, message, signature), `length ${length}`).to.be.true;
            }
        });
    });
});
