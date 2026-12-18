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

describe('MLDSA65Verifier', () => {
    let verifier;

    const verify = (publicKey, message, signature) => verifier.verify(publicKey, message, signature, callOptions);

    before(async () => {
        await network.provider.send('evm_setBlockGasLimit', [ethers.utils.hexlify(BLOCK_GAS_LIMIT)]);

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
