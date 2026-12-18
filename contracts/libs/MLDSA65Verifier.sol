// SPDX-License-Identifier: MIT

pragma solidity ^0.8.0;

import { ML_DSA_65_PUBLIC_KEY_LEN, ML_DSA_65_SIGNATURE_LEN } from './MLDSA65.sol';

/**
 * WARNING: NOT PRODUCTION CODE. DON'T SHIP. USE PRECOMPILE!!!
 *
 * @title MLDSA65Verifier
 * @notice ML-DSA-65 signature verification (FIPS 204, ML-DSA.Verify with an empty context string),
 * in plain EVM code. SHAKE128/SHAKE256 are implemented here on top of a Keccak-f[1600] in assembly,
 * since the KECCAK256 opcode cannot squeeze more than one block.
 * @dev This is a straightforward, unoptimized implementation of Algorithm 3 and 8 of FIPS 204:
 * it costs about 35M gas per signature. It is an abstract contract, compiled into the contract that uses it
 * (the `MLDSA65Solidity` signature verifier).
 *
 * This is a prototype: our own implementation, written because no Solidity library of FIPS 204
 * ML-DSA-65 verification was available. It has not been audited and is only tested against test
 * vectors. In production, verify with an ML-DSA precompile (such as EIP-8051 or EIP-8355) instead.
 */
abstract contract MLDSA65Verifier {
    uint256 internal constant N = 256;
    uint256 internal constant Q = 8380417;
    uint256 internal constant ZETA = 1753;
    // 256^-1 mod Q
    uint256 internal constant N_INV = 8347681;

    // ML-DSA-65 parameters
    uint256 internal constant K = 6;
    uint256 internal constant L = 5;
    uint256 internal constant D = 13;
    uint256 internal constant TAU = 49;
    uint256 internal constant GAMMA1 = 1 << 19;
    uint256 internal constant GAMMA2 = (Q - 1) / 32;
    uint256 internal constant BETA = 196;
    uint256 internal constant OMEGA = 55;
    uint256 internal constant C_TILDE_LEN = 48;

    uint256 public constant PUBLIC_KEY_LEN = ML_DSA_65_PUBLIC_KEY_LEN;
    uint256 public constant SIGNATURE_LEN = ML_DSA_65_SIGNATURE_LEN;

    // public key layout: rho (32) || t1 (K polynomials of 256 10-bit coefficients)
    uint256 internal constant T1_OFFSET = 32;
    uint256 internal constant T1_POLY_LEN = 320;
    // signature layout: c~ (48) || z (L polynomials of 256 20-bit coefficients) || h (OMEGA + K)
    uint256 internal constant Z_OFFSET = C_TILDE_LEN;
    uint256 internal constant Z_POLY_LEN = 640;
    uint256 internal constant H_OFFSET = Z_OFFSET + L * Z_POLY_LEN;
    // w1 coefficients are in [0, 15], 4 bits each
    uint256 internal constant W1_POLY_LEN = 128;

    uint256 internal constant SHAKE128_RATE = 168;
    uint256 internal constant SHAKE256_RATE = 136;

    struct Sponge {
        uint256[25] state;
        uint256 rate;
        // the current output block, and the read position in it
        bytes buffer;
        uint256 pos;
    }

    struct Context {
        uint256[N][L] zHat;
        uint256[N] cHat;
        uint256[N] zetas;
        uint256[K] h;
        bytes32 rho;
        // buffers reused for each row
        uint256[N] a;
        uint256[N] t1;
        bytes w1Encoded;
    }

    /**
     * @notice Verifies an ML-DSA-65 signature: pure ML-DSA with an empty context string
     * @param publicKey The encoded public key (pkEncode, 1952 bytes)
     * @param message The signed message
     * @param signature The encoded signature (sigEncode, 3309 bytes)
     * @return True if the signature is valid, false otherwise (including for keys and signatures of the wrong length)
     */
    function _verifyMlDsa65Signature(
        bytes memory publicKey,
        bytes memory message,
        bytes calldata signature
    ) internal pure returns (bool) {
        if (publicKey.length != PUBLIC_KEY_LEN || signature.length != SIGNATURE_LEN) return false;

        Context memory ctx;

        // sigDecode: z, with the norm check of Verify_internal step 13
        if (!_decodeZ(signature, ctx.zHat)) return false;

        // sigDecode: h (HintBitUnpack), one bit mask per polynomial
        bool hintOk;
        (hintOk, ctx.h) = _decodeHint(signature);
        if (!hintOk) return false;

        ctx.zetas = _zetas();
        bytes32 rho;
        // solhint-disable-next-line no-inline-assembly
        assembly {
            rho := mload(add(publicKey, 32))
        }
        ctx.rho = rho;
        ctx.w1Encoded = new bytes(K * W1_POLY_LEN);

        // mu = H(H(pk, 64) || M', 64), with M' = 0 || |ctx| || ctx || M and an empty ctx
        bytes memory mu = _shake(
            abi.encodePacked(_shake(publicKey, SHAKE256_RATE, 64), uint16(0), message),
            SHAKE256_RATE,
            64
        );

        ctx.cHat = _sampleInBall(signature[0:C_TILDE_LEN]);
        _ntt(ctx.cHat, ctx.zetas);

        for (uint256 s; s < L; ++s) {
            _ntt(ctx.zHat[s], ctx.zetas);
        }

        for (uint256 r; r < K; ++r) {
            _w1Row(ctx, publicKey, r);
        }

        bytes memory cTildePrime = _shake(abi.encodePacked(mu, ctx.w1Encoded), SHAKE256_RATE, C_TILDE_LEN);

        return keccak256(cTildePrime) == keccak256(signature[0:C_TILDE_LEN]);
    }

    /**
     * @dev Row r of w'_approx = NTT^-1(A * NTT(z) - NTT(c) * NTT(t1 * 2^d)), then w1' = UseHint(h, w'_approx),
     * written to ctx.w1Encoded with w1Encode
     */
    function _w1Row(
        Context memory ctx,
        bytes memory publicKey,
        uint256 r
    ) private pure {
        uint256[N] memory acc;
        uint256[N] memory a = ctx.a;

        for (uint256 s; s < L; ++s) {
            _rejNttPoly(ctx.rho, s, r, a);
            uint256[N] memory zHat = ctx.zHat[s];

            unchecked {
                for (uint256 j; j < N; ++j) {
                    acc[j] = addmod(acc[j], mulmod(a[j], zHat[j], Q), Q);
                }
            }
        }

        uint256[N] memory t1 = ctx.t1;
        _decodeT1(publicKey, r, t1);
        _ntt(t1, ctx.zetas);

        uint256[N] memory cHat = ctx.cHat;
        unchecked {
            for (uint256 j; j < N; ++j) {
                acc[j] = addmod(acc[j], Q - mulmod(cHat[j], t1[j], Q), Q);
            }
        }

        _invNtt(acc, ctx.zetas);

        bytes memory w1Encoded = ctx.w1Encoded;
        unchecked {
            uint256 hr = ctx.h[r];
            for (uint256 j; j < N; j += 2) {
                uint256 lo = _useHint((hr >> j) & 1, acc[j]);
                uint256 hi = _useHint((hr >> (j + 1)) & 1, acc[j + 1]);
                w1Encoded[r * W1_POLY_LEN + j / 2] = bytes1(uint8(lo | (hi << 4)));
            }
        }
    }

    /*****************\
    |* Decoding      *|
    \*****************/

    /**
     * @dev Reads `n` (at most 32) bytes of calldata at `offset` in `data` as a little-endian integer
     */
    function _readLE(
        bytes calldata data,
        uint256 offset,
        uint256 n
    ) private pure returns (uint256 v) {
        assembly {
            let w := calldataload(add(data.offset, offset))
            for {
                let i := 0
            } lt(i, n) {
                i := add(i, 1)
            } {
                v := or(v, shl(mul(8, i), byte(i, w)))
            }
        }
    }

    /**
     * @dev The same as `_readLE`, for data in memory
     */
    function _readLEMemory(
        bytes memory data,
        uint256 offset,
        uint256 n
    ) private pure returns (uint256 v) {
        assembly {
            let w := mload(add(add(data, 32), offset))
            for {
                let i := 0
            } lt(i, n) {
                i := add(i, 1)
            } {
                v := or(v, shl(mul(8, i), byte(i, w)))
            }
        }
    }

    /**
     * @dev BitUnpack(z, gamma1 - 1, gamma1) for each polynomial of z, as values mod q.
     * Returns false if ||z||_inf >= gamma1 - beta.
     */
    function _decodeZ(bytes calldata signature, uint256[N][L] memory z) private pure returns (bool) {
        unchecked {
            for (uint256 s; s < L; ++s) {
                // 5 bytes hold 2 coefficients of 20 bits
                for (uint256 g; g < N / 2; ++g) {
                    uint256 v = _readLE(signature, Z_OFFSET + s * Z_POLY_LEN + 5 * g, 5);

                    for (uint256 t; t < 2; ++t) {
                        uint256 raw = (v >> (20 * t)) & 0xfffff;
                        // the coefficient is gamma1 - raw, in [-(gamma1 - 1), gamma1]
                        uint256 abs;
                        uint256 coeff;

                        if (raw > GAMMA1) {
                            abs = raw - GAMMA1;
                            coeff = Q - abs;
                        } else {
                            abs = GAMMA1 - raw;
                            coeff = abs;
                        }

                        if (abs >= GAMMA1 - BETA) return false;

                        z[s][2 * g + t] = coeff;
                    }
                }
            }
        }

        return true;
    }

    /**
     * @dev HintBitUnpack (FIPS 204 Algorithm 21). Returns false for a malformed hint.
     */
    function _decodeHint(bytes calldata signature) private pure returns (bool, uint256[K] memory h) {
        bytes calldata y = signature[H_OFFSET:];
        uint256 index;

        for (uint256 i; i < K; ++i) {
            uint256 end = uint8(y[OMEGA + i]);
            if (end < index || end > OMEGA) return (false, h);

            uint256 first = index;

            while (index < end) {
                uint256 pos = uint8(y[index]);
                if (index > first && uint8(y[index - 1]) >= pos) return (false, h);

                h[i] |= 1 << pos;
                ++index;
            }
        }

        for (uint256 i = index; i < OMEGA; ++i) {
            if (y[i] != 0) return (false, h);
        }

        return (true, h);
    }

    /**
     * @dev SimpleBitUnpack of t1[r] (10-bit coefficients), multiplied by 2^d
     */
    function _decodeT1(
        bytes memory publicKey,
        uint256 r,
        uint256[N] memory t1
    ) private pure {
        unchecked {
            // 5 bytes hold 4 coefficients of 10 bits
            for (uint256 g; g < N / 4; ++g) {
                uint256 v = _readLEMemory(publicKey, T1_OFFSET + r * T1_POLY_LEN + 5 * g, 5);

                for (uint256 t; t < 4; ++t) {
                    // < 2^10 * 2^13 < q
                    t1[4 * g + t] = ((v >> (10 * t)) & 0x3ff) << D;
                }
            }
        }
    }

    /*****************\
    |* Sampling      *|
    \*****************/

    /**
     * @dev SampleInBall (FIPS 204 Algorithm 29), with coefficients mod q
     */
    function _sampleInBall(bytes memory cTilde) private pure returns (uint256[N] memory c) {
        Sponge memory sponge = _absorb(cTilde, SHAKE256_RATE);

        uint256 signs;
        for (uint256 i; i < 8; ++i) {
            signs |= _nextByte(sponge) << (8 * i);
        }

        for (uint256 i = N - TAU; i < N; ++i) {
            uint256 j = _nextByte(sponge);
            while (j > i) {
                j = _nextByte(sponge);
            }

            c[i] = c[j];
            c[j] = (signs & 1) == 1 ? Q - 1 : 1;
            signs >>= 1;
        }
    }

    /**
     * @dev RejNTTPoly(rho || s || r) (FIPS 204 Algorithm 30), i.e. A[r][s] of ExpandA (Algorithm 32)
     */
    function _rejNttPoly(
        bytes32 rho,
        uint256 s,
        uint256 r,
        uint256[N] memory a
    ) private pure {
        Sponge memory sponge = _absorb(abi.encodePacked(rho, uint8(s), uint8(r)), SHAKE128_RATE);
        bytes memory buffer = sponge.buffer;

        uint256 j;
        while (j < N) {
            // the rate (168) is a multiple of 3, so a triple never spans two blocks
            if (sponge.pos == SHAKE128_RATE) _squeezeBlock(sponge);

            uint256 pos = sponge.pos;
            uint256 coeff;
            assembly {
                let w := mload(add(add(buffer, 32), pos))
                coeff := or(or(byte(0, w), shl(8, byte(1, w))), shl(16, and(byte(2, w), 0x7f)))
            }
            sponge.pos = pos + 3;

            if (coeff < Q) {
                a[j] = coeff;
                ++j;
            }
        }
    }

    /*****************\
    |* NTT           *|
    \*****************/

    /**
     * @dev zetas[k] = ZETA^BitRev8(k) mod q
     */
    function _zetas() private pure returns (uint256[N] memory zetas) {
        uint256[N] memory powers;
        powers[0] = 1;

        unchecked {
            for (uint256 i = 1; i < N; ++i) {
                powers[i] = mulmod(powers[i - 1], ZETA, Q);
            }

            for (uint256 k; k < N; ++k) {
                uint256 rev;
                for (uint256 b; b < 8; ++b) {
                    rev |= ((k >> b) & 1) << (7 - b);
                }
                zetas[k] = powers[rev];
            }
        }
    }

    /**
     * @dev NTT (FIPS 204 Algorithm 41), in place
     */
    function _ntt(uint256[N] memory w, uint256[N] memory zetas) private pure {
        unchecked {
            uint256 m;
            for (uint256 len = 128; len >= 1; len >>= 1) {
                for (uint256 start; start < N; start += 2 * len) {
                    ++m;
                    uint256 z = zetas[m];

                    for (uint256 j = start; j < start + len; ++j) {
                        uint256 t = mulmod(z, w[j + len], Q);
                        w[j + len] = addmod(w[j], Q - t, Q);
                        w[j] = addmod(w[j], t, Q);
                    }
                }
            }
        }
    }

    /**
     * @dev NTT^-1 (FIPS 204 Algorithm 42), in place
     */
    function _invNtt(uint256[N] memory w, uint256[N] memory zetas) private pure {
        unchecked {
            uint256 m = N;
            for (uint256 len = 1; len < N; len <<= 1) {
                for (uint256 start; start < N; start += 2 * len) {
                    --m;
                    uint256 z = Q - zetas[m];

                    for (uint256 j = start; j < start + len; ++j) {
                        uint256 t = w[j];
                        uint256 u = w[j + len];
                        w[j] = addmod(t, u, Q);
                        w[j + len] = mulmod(z, addmod(t, Q - u, Q), Q);
                    }
                }
            }

            for (uint256 j; j < N; ++j) {
                w[j] = mulmod(w[j], N_INV, Q);
            }
        }
    }

    /**
     * @dev UseHint (FIPS 204 Algorithm 40) with Decompose (Algorithm 36), for gamma2 = (q - 1) / 32
     */
    function _useHint(uint256 hint, uint256 r) private pure returns (uint256) {
        unchecked {
            int256 r0 = int256(r % (2 * GAMMA2));
            if (r0 > int256(GAMMA2)) r0 -= int256(2 * GAMMA2);

            uint256 r1;
            if (int256(r) - r0 == int256(Q - 1)) {
                r1 = 0;
                r0 -= 1;
            } else {
                r1 = uint256(int256(r) - r0) / (2 * GAMMA2);
            }

            if (hint == 0) return r1;
            if (r0 > 0) return (r1 + 1) % 16;
            return (r1 + 15) % 16;
        }
    }

    /*****************\
    |* SHAKE         *|
    \*****************/

    /**
     * @dev SHAKE128 (rate 168) or SHAKE256 (rate 136) of `input`, `outLen` bytes
     */
    function _shake(
        bytes memory input,
        uint256 rate,
        uint256 outLen
    ) private pure returns (bytes memory out) {
        Sponge memory sponge = _absorb(input, rate);
        out = new bytes(outLen);

        for (uint256 i; i < outLen; ++i) {
            out[i] = bytes1(uint8(_nextByte(sponge)));
        }
    }

    /**
     * @dev Absorbs the whole input with the SHAKE padding, and makes the first output block ready
     */
    function _absorb(bytes memory input, uint256 rate) private pure returns (Sponge memory sponge) {
        sponge.rate = rate;
        sponge.buffer = new bytes(rate);

        uint256 len = input.length;
        uint256 total = (len / rate + 1) * rate;
        bytes memory padded = new bytes(total);

        assembly {
            let src := add(input, 32)
            let dst := add(padded, 32)
            for {
                let i := 0
            } lt(i, len) {
                i := add(i, 32)
            } {
                mstore(add(dst, i), mload(add(src, i)))
            }
            // the word copy may have copied bytes past the input: clear them
            for {
                let i := len
            } lt(i, total) {
                i := add(i, 1)
            } {
                mstore8(add(dst, i), 0)
            }
            // SHAKE domain separation and pad10*1
            mstore8(add(dst, len), 0x1f)
            let last := add(dst, sub(total, 1))
            mstore8(last, or(byte(0, mload(last)), 0x80))
        }

        uint256[25] memory state = sponge.state;
        uint256 lanes = rate / 8;

        for (uint256 offset; offset < total; offset += rate) {
            for (uint256 i; i < lanes; ++i) {
                uint256 lane;
                assembly {
                    let w := mload(add(add(padded, 32), add(offset, mul(8, i))))
                    for {
                        let t := 0
                    } lt(t, 8) {
                        t := add(t, 1)
                    } {
                        lane := or(lane, shl(mul(8, t), byte(t, w)))
                    }
                }
                state[i] ^= lane;
            }

            _keccakF(state);
        }

        _fillBuffer(sponge);
    }

    function _nextByte(Sponge memory sponge) private pure returns (uint256 b) {
        if (sponge.pos == sponge.rate) _squeezeBlock(sponge);

        b = uint8(sponge.buffer[sponge.pos]);
        ++sponge.pos;
    }

    function _squeezeBlock(Sponge memory sponge) private pure {
        _keccakF(sponge.state);
        _fillBuffer(sponge);
    }

    /**
     * @dev Writes the first `rate` bytes of the state (little-endian lanes) to the buffer
     */
    function _fillBuffer(Sponge memory sponge) private pure {
        uint256[25] memory state = sponge.state;
        bytes memory buffer = sponge.buffer;
        uint256 lanes = sponge.rate / 8;

        assembly {
            let dst := add(buffer, 32)
            for {
                let i := 0
            } lt(i, lanes) {
                i := add(i, 1)
            } {
                let lane := mload(add(state, mul(32, i)))
                let p := add(dst, mul(8, i))
                for {
                    let t := 0
                } lt(t, 8) {
                    t := add(t, 1)
                } {
                    mstore8(add(p, t), and(shr(mul(8, t), lane), 0xff))
                }
            }
        }

        sponge.pos = 0;
    }

    /**
     * @dev Keccak-f[1600] on 25 lanes, one 64-bit lane per word, lane (x, y) at index x + 5y
     */
    function _keccakF(uint256[25] memory s) private pure {
        assembly {
            function rotl(v, n) -> r {
                r := and(or(shl(n, v), shr(sub(64, n), v)), 0xffffffffffffffff)
            }

            // scratch space past the free memory pointer: the 25 lanes after rho and pi, then the 5 theta parities
            let b := mload(0x40)

            for {
                let round := 0
            } lt(round, 24) {
                round := add(round, 1)
            } {
                let d0, d1, d2, d3, d4
                {
                    mstore(
                        add(b, 800),
                        xor(
                            xor(xor(xor(mload(s), mload(add(s, 160))), mload(add(s, 320))), mload(add(s, 480))),
                            mload(add(s, 640))
                        )
                    )
                    mstore(
                        add(b, 832),
                        xor(
                            xor(
                                xor(xor(mload(add(s, 32)), mload(add(s, 192))), mload(add(s, 352))),
                                mload(add(s, 512))
                            ),
                            mload(add(s, 672))
                        )
                    )
                    mstore(
                        add(b, 864),
                        xor(
                            xor(
                                xor(xor(mload(add(s, 64)), mload(add(s, 224))), mload(add(s, 384))),
                                mload(add(s, 544))
                            ),
                            mload(add(s, 704))
                        )
                    )
                    mstore(
                        add(b, 896),
                        xor(
                            xor(
                                xor(xor(mload(add(s, 96)), mload(add(s, 256))), mload(add(s, 416))),
                                mload(add(s, 576))
                            ),
                            mload(add(s, 736))
                        )
                    )
                    mstore(
                        add(b, 928),
                        xor(
                            xor(
                                xor(xor(mload(add(s, 128)), mload(add(s, 288))), mload(add(s, 448))),
                                mload(add(s, 608))
                            ),
                            mload(add(s, 768))
                        )
                    )
                    d0 := xor(mload(add(b, 928)), rotl(mload(add(b, 832)), 1))
                    d1 := xor(mload(add(b, 800)), rotl(mload(add(b, 864)), 1))
                    d2 := xor(mload(add(b, 832)), rotl(mload(add(b, 896)), 1))
                    d3 := xor(mload(add(b, 864)), rotl(mload(add(b, 928)), 1))
                    d4 := xor(mload(add(b, 896)), rotl(mload(add(b, 800)), 1))
                }
                // theta (xor of d), rho and pi, into b
                mstore(b, xor(mload(s), d0))
                mstore(add(b, 320), rotl(xor(mload(add(s, 32)), d1), 1))
                mstore(add(b, 640), rotl(xor(mload(add(s, 64)), d2), 62))
                mstore(add(b, 160), rotl(xor(mload(add(s, 96)), d3), 28))
                mstore(add(b, 480), rotl(xor(mload(add(s, 128)), d4), 27))
                mstore(add(b, 512), rotl(xor(mload(add(s, 160)), d0), 36))
                mstore(add(b, 32), rotl(xor(mload(add(s, 192)), d1), 44))
                mstore(add(b, 352), rotl(xor(mload(add(s, 224)), d2), 6))
                mstore(add(b, 672), rotl(xor(mload(add(s, 256)), d3), 55))
                mstore(add(b, 192), rotl(xor(mload(add(s, 288)), d4), 20))
                mstore(add(b, 224), rotl(xor(mload(add(s, 320)), d0), 3))
                mstore(add(b, 544), rotl(xor(mload(add(s, 352)), d1), 10))
                mstore(add(b, 64), rotl(xor(mload(add(s, 384)), d2), 43))
                mstore(add(b, 384), rotl(xor(mload(add(s, 416)), d3), 25))
                mstore(add(b, 704), rotl(xor(mload(add(s, 448)), d4), 39))
                mstore(add(b, 736), rotl(xor(mload(add(s, 480)), d0), 41))
                mstore(add(b, 256), rotl(xor(mload(add(s, 512)), d1), 45))
                mstore(add(b, 576), rotl(xor(mload(add(s, 544)), d2), 15))
                mstore(add(b, 96), rotl(xor(mload(add(s, 576)), d3), 21))
                mstore(add(b, 416), rotl(xor(mload(add(s, 608)), d4), 8))
                mstore(add(b, 448), rotl(xor(mload(add(s, 640)), d0), 18))
                mstore(add(b, 768), rotl(xor(mload(add(s, 672)), d1), 2))
                mstore(add(b, 288), rotl(xor(mload(add(s, 704)), d2), 61))
                mstore(add(b, 608), rotl(xor(mload(add(s, 736)), d3), 56))
                mstore(add(b, 128), rotl(xor(mload(add(s, 768)), d4), 14))
                // chi, back into s
                mstore(s, xor(mload(b), and(not(mload(add(b, 32))), mload(add(b, 64)))))
                mstore(add(s, 32), xor(mload(add(b, 32)), and(not(mload(add(b, 64))), mload(add(b, 96)))))
                mstore(add(s, 64), xor(mload(add(b, 64)), and(not(mload(add(b, 96))), mload(add(b, 128)))))
                mstore(add(s, 96), xor(mload(add(b, 96)), and(not(mload(add(b, 128))), mload(b))))
                mstore(add(s, 128), xor(mload(add(b, 128)), and(not(mload(b)), mload(add(b, 32)))))
                mstore(add(s, 160), xor(mload(add(b, 160)), and(not(mload(add(b, 192))), mload(add(b, 224)))))
                mstore(add(s, 192), xor(mload(add(b, 192)), and(not(mload(add(b, 224))), mload(add(b, 256)))))
                mstore(add(s, 224), xor(mload(add(b, 224)), and(not(mload(add(b, 256))), mload(add(b, 288)))))
                mstore(add(s, 256), xor(mload(add(b, 256)), and(not(mload(add(b, 288))), mload(add(b, 160)))))
                mstore(add(s, 288), xor(mload(add(b, 288)), and(not(mload(add(b, 160))), mload(add(b, 192)))))
                mstore(add(s, 320), xor(mload(add(b, 320)), and(not(mload(add(b, 352))), mload(add(b, 384)))))
                mstore(add(s, 352), xor(mload(add(b, 352)), and(not(mload(add(b, 384))), mload(add(b, 416)))))
                mstore(add(s, 384), xor(mload(add(b, 384)), and(not(mload(add(b, 416))), mload(add(b, 448)))))
                mstore(add(s, 416), xor(mload(add(b, 416)), and(not(mload(add(b, 448))), mload(add(b, 320)))))
                mstore(add(s, 448), xor(mload(add(b, 448)), and(not(mload(add(b, 320))), mload(add(b, 352)))))
                mstore(add(s, 480), xor(mload(add(b, 480)), and(not(mload(add(b, 512))), mload(add(b, 544)))))
                mstore(add(s, 512), xor(mload(add(b, 512)), and(not(mload(add(b, 544))), mload(add(b, 576)))))
                mstore(add(s, 544), xor(mload(add(b, 544)), and(not(mload(add(b, 576))), mload(add(b, 608)))))
                mstore(add(s, 576), xor(mload(add(b, 576)), and(not(mload(add(b, 608))), mload(add(b, 480)))))
                mstore(add(s, 608), xor(mload(add(b, 608)), and(not(mload(add(b, 480))), mload(add(b, 512)))))
                mstore(add(s, 640), xor(mload(add(b, 640)), and(not(mload(add(b, 672))), mload(add(b, 704)))))
                mstore(add(s, 672), xor(mload(add(b, 672)), and(not(mload(add(b, 704))), mload(add(b, 736)))))
                mstore(add(s, 704), xor(mload(add(b, 704)), and(not(mload(add(b, 736))), mload(add(b, 768)))))
                mstore(add(s, 736), xor(mload(add(b, 736)), and(not(mload(add(b, 768))), mload(add(b, 640)))))
                mstore(add(s, 768), xor(mload(add(b, 768)), and(not(mload(add(b, 640))), mload(add(b, 672)))))
                // iota: round constants, four 64-bit constants per word
                let rcs
                switch shr(2, round)
                case 0 {
                    rcs := 0x8000000080008000800000000000808a00000000000080820000000000000001
                }
                case 1 {
                    rcs := 0x800000000000800980000000800080810000000080000001000000000000808b
                }
                case 2 {
                    rcs := 0x000000008000000a00000000800080090000000000000088000000000000008a
                }
                case 3 {
                    rcs := 0x80000000000080038000000000008089800000000000008b000000008000808b
                }
                case 4 {
                    rcs := 0x800000008000000a000000000000800a80000000000000808000000000008002
                }
                case 5 {
                    rcs := 0x8000000080008008000000008000000180000000000080808000000080008081
                }
                mstore(s, xor(mload(s), and(shr(shl(6, and(round, 3)), rcs), 0xffffffffffffffff)))
            }
        }
    }
}
