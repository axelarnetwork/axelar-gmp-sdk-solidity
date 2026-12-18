'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');

const {
    generateSignatureVerifiers,
    parseConfig,
    generateContract,
    contractName,
} = require('../../scripts/generateSignatureVerifiers');

const POLYGON = '0x0000000000000000000000000000000000000113';

describe('generateSignatureVerifiers', () => {
    it('should name a verifier after its chain', () => {
        expect(contractName('polygon')).to.equal('PolygonSignatureVerifier');
        expect(contractName('arbitrum-sepolia')).to.equal('ArbitrumSepoliaSignatureVerifier');
    });

    it('should build one verifier per chain, with the mix-ins by algorithm and checksummed addresses', () => {
        const config = {
            polygon: { MLDSA65Precompile: { precompile: POLYGON }, ECDSARecover: {} },
            'arc-testnet': { ECDSARecover: {} },
        };

        expect(parseConfig(config)).to.deep.equal([
            {
                chain: 'polygon',
                name: 'PolygonSignatureVerifier',
                mixins: [
                    { mixin: 'ECDSARecover', parameters: {} },
                    { mixin: 'MLDSA65Precompile', parameters: { precompile: POLYGON } },
                ],
            },
            {
                chain: 'arc-testnet',
                name: 'ArcTestnetSignatureVerifier',
                mixins: [{ mixin: 'ECDSARecover', parameters: {} }],
            },
        ]);

        // the config itself is left as it is
        expect(Object.keys(config.polygon)).to.deep.equal(['MLDSA65Precompile', 'ECDSARecover']);
    });

    it('should write the addresses as constants, and chain the mix-ins in decreasing algorithm order', () => {
        const [polygon] = parseConfig({ polygon: { ECDSARecover: {}, MLDSA65Precompile: { precompile: POLYGON } } });
        const contract = generateContract(polygon);

        expect(contract).to.contain('contract PolygonSignatureVerifier is MLDSA65Precompile, ECDSARecover {');
        expect(contract).to.contain(`function _mlDsa65Precompile() internal pure override returns (address) {
        return ${POLYGON};`);
        expect(contract).to.contain('internal view override(MLDSA65Precompile, ECDSARecover) returns (address)');
        expect(contract).not.to.contain('constructor');

        const [ecdsa] = parseConfig({ default: { ECDSARecover: {} } });
        expect(generateContract(ecdsa)).to.contain('contract DefaultSignatureVerifier is ECDSARecover {}');
    });

    it('should reject configs that are not consistent', () => {
        const cases = [
            [{ a: { MLDSA65Precompile: { precompile: POLYGON }, MLDSA65Solidity: {} } }, 'both verify ML-DSA-65'],
            [{ a: { ECDSA: {} } }, 'unknown mix-in ECDSA'],
            [{ a: {} }, 'expected an object of mix-ins'],
            [{ a: ['ECDSARecover'] }, 'expected an object of mix-ins'],
            [{ Polygon: { ECDSARecover: {} } }, 'a chain is lower case'],
            [{ a: { MLDSA65Precompile: {} } }, 'MLDSA65Precompile.precompile must be an address'],
            [{ a: { MLDSA65Precompile: { precompile: '0x1234' } } }, 'MLDSA65Precompile.precompile must be an address'],
            [
                { a: { MLDSA44Precompile: { precompile: '0x0000000000000000000000000000000000000000' } } },
                'must not be zero',
            ],
            [{ a: { ECDSARecover: { precompile: POLYGON } } }, 'ECDSARecover has no parameter precompile'],
            [{ a: { ECDSARecover: true } }, 'the parameters of ECDSARecover must be an object'],
            [{ 'a-1': { ECDSARecover: {} }, a1: { ECDSARecover: {} } }, 'is the one of a-1'],
        ];

        for (const [config, error] of cases) {
            expect(() => parseConfig(config)).to.throw(error);
        }
    });

    it('should write the contracts, and remove those no longer in the config', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verifiers-'));
        fs.writeFileSync(path.join(dir, 'Old.sol'), '');

        generateSignatureVerifiers({ arc: { ECDSARecover: {} } }, dir);

        expect(fs.readdirSync(dir)).to.deep.equal(['ArcSignatureVerifier.sol']);
        fs.rmSync(dir, { recursive: true });
    });

    it('should generate the verifiers of the repo config', () => {
        const names = generateSignatureVerifiers().map(({ name }) => name);

        expect(names).to.include.members([
            'DefaultSignatureVerifier',
            'PolygonSignatureVerifier',
            'EthereumSignatureVerifier',
            'DevnetSignatureVerifier',
        ]);
    });
});
