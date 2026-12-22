'use strict';

// Generates the signature verifier of each chain from contracts/governance/signature-verifiers/config.json into
// contracts/governance/signature-verifiers/generated/ (not checked in). It runs before every compilation (see
// hardhat.config.js), and on its own with `npm run generate:signature-verifiers`.
//
// config.json maps each chain to the mix-ins its verifier inherits, one per algorithm, with their parameters:
//   {
//     "polygon": {
//       "ECDSARecover": { "_active": "mainnet" },
//       "MLDSA65Precompile": {
//         "_active": "proposal",
//         "precompile": "0x0000000000000000000000000000000000000113",
//         "input": "publicKey,signature,message"
//       }
//     }
//   }
// A mix-in knows its algorithm, so the config has no algorithm numbers. The gateway sends every signature to its
// verifier, ECDSA ones included, so a chain whose signers sign with ECDSA lists ECDSARecover. A chain's verifier is
// `<Chain>SignatureVerifier`, such as `PolygonSignatureVerifier`, with its parameters as constants: it has no
// constructor arguments, and all that it accepts is in its code. "_active" notes how far a mix-in's algorithm is live
// on the chain ("proposal", "testnet" or "mainnet"), for the reader: the generator ignores it. A precompile's "input"
// is the order in which it takes its arguments, as precompiles differ in it: "publicKey,signature,message" (Polygon
// PoS's bor#2516, EIP-8355) or "publicKey,message,signature" (BNB Smart Chain's BEP-736).

const fs = require('fs');
const path = require('path');
const { getAddress } = require('ethers').utils;

const VERIFIERS_DIR = path.join(__dirname, '..', 'contracts', 'governance', 'signature-verifiers');
const CONFIG = path.join(VERIFIERS_DIR, 'config.json');
const GENERATED_DIR = path.join(VERIFIERS_DIR, 'generated');

// The input orders of precompiles, and whether each takes the message before the signature
const INPUTS = {
    'publicKey,signature,message': false,
    'publicKey,message,signature': true,
};

// A precompile's parameters: its address and its input order, which the generated contract returns as constants from
// the internal functions named here
const precompileParameters = (fn) => ({
    precompile: { type: 'address', fn },
    input: { type: 'input', fn: `${fn}MessageFirst` },
});

// The mix-ins, by algorithm number, with their algorithm and parameters
const MIXINS = {
    ECDSARecover: { algorithm: 'ECDSA', parameters: {} },
    MLDSA65Precompile: { algorithm: 'ML-DSA-65', parameters: precompileParameters('_mlDsa65Precompile') },
    MLDSA65Solidity: { algorithm: 'ML-DSA-65', parameters: {} },
    MLDSA44Precompile: { algorithm: 'ML-DSA-44', parameters: precompileParameters('_mlDsa44Precompile') },
};

const CHAIN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

// polygon -> PolygonSignatureVerifier, arbitrum-sepolia -> ArbitrumSepoliaSignatureVerifier
const contractName = (chain) =>
    chain
        .split('-')
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join('') + 'SignatureVerifier';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

// Checks the config and returns the verifiers: [{ chain, name, mixins: [{ mixin, parameters }] }], with the mix-ins by
// algorithm number and their addresses checksummed
const parseConfig = (config) => {
    if (!isObject(config)) throw new Error('config: expected an object of chains');

    const names = new Map();

    return Object.entries(config).map(([chain, entry]) => {
        if (!CHAIN.test(chain)) {
            throw new Error(`${chain}: a chain is lower case letters and digits, with dashes, such as "polygon"`);
        }

        const name = contractName(chain);

        if (names.has(name)) throw new Error(`${chain}: its contract name ${name} is the one of ${names.get(name)}`);
        names.set(name, chain);

        if (!isObject(entry) || Object.keys(entry).length === 0) {
            throw new Error(`${chain}: expected an object of mix-ins, such as { "ECDSARecover": {} }`);
        }

        const algorithms = new Map();
        const checked = {};

        for (const [mixin, parameters] of Object.entries(entry)) {
            if (!Object.prototype.hasOwnProperty.call(MIXINS, mixin)) {
                throw new Error(`${chain}: unknown mix-in ${mixin}, expected one of ${Object.keys(MIXINS).join(', ')}`);
            }

            const { algorithm, parameters: expected } = MIXINS[mixin];

            if (algorithms.has(algorithm)) {
                throw new Error(`${chain}: ${algorithms.get(algorithm)} and ${mixin} both verify ${algorithm}`);
            }

            algorithms.set(algorithm, mixin);

            if (!isObject(parameters)) throw new Error(`${chain}: the parameters of ${mixin} must be an object`);

            for (const parameter of Object.keys(parameters).filter((key) => key !== '_active')) {
                if (!Object.prototype.hasOwnProperty.call(expected, parameter)) {
                    throw new Error(`${chain}: ${mixin} has no parameter ${parameter}`);
                }
            }

            for (const [parameter, { type }] of Object.entries(expected)) {
                const value = parameters[parameter];

                if (type === 'input') {
                    if (!Object.prototype.hasOwnProperty.call(INPUTS, value)) {
                        throw new Error(
                            `${chain}: ${mixin}.${parameter} must be one of ${Object.keys(INPUTS).join(' or ')}`,
                        );
                    }

                    checked[mixin] = { ...checked[mixin], [parameter]: value };
                    continue;
                }

                let address;

                try {
                    address = getAddress(value);
                } catch {
                    throw new Error(`${chain}: ${mixin}.${parameter} must be an address`);
                }

                if (BigInt(address) === 0n) throw new Error(`${chain}: ${mixin}.${parameter} must not be zero`);

                checked[mixin] = { ...checked[mixin], [parameter]: address };
            }

            checked[mixin] = checked[mixin] || {};
        }

        const mixins = Object.keys(MIXINS)
            .filter((mixin) => Object.prototype.hasOwnProperty.call(entry, mixin))
            .map((mixin) => ({ mixin, parameters: checked[mixin] }));

        return { chain, name, mixins };
    });
};

// A verifier inherits its mix-ins in decreasing algorithm order, so that the most derived one, which an entry reaches
// first, is ECDSA, the most common. Each mix-in passes the algorithms it does not hold on to the next one (super), so a
// verifier with several mix-ins overrides the functions they all override, to chain them.
const generateContract = ({ chain, name, mixins }) => {
    const bases = mixins.map(({ mixin }) => mixin).reverse();
    const imports = mixins.map(({ mixin }) => `import { ${mixin} } from '../${mixin}.sol';`).join('\n');
    const description = mixins
        .map(({ mixin, parameters }) => {
            const values = Object.entries(parameters).map(([key, value]) => `${key} ${value}`);
            return `${MIXINS[mixin].algorithm} (${[mixin, ...values].join(', ')})`;
        })
        .join('; ');

    const constants = mixins.flatMap(({ mixin, parameters }) =>
        Object.entries(MIXINS[mixin].parameters).map(([parameter, { type, fn }]) =>
            type === 'input'
                ? `
    // ${parameters[parameter]}
    function ${fn}() internal pure override returns (bool) {
        return ${INPUTS[parameters[parameter]]};
    }`
                : `
    function ${fn}() internal pure override returns (address) {
        return ${parameters[parameter]};
    }`,
        ),
    );

    const overrides =
        bases.length < 2
            ? []
            : [
                  `
    function _recoverSigner(
        bytes32 messageHash,
        uint8 algorithm,
        bytes calldata data
    ) internal view override(${bases.join(', ')}) returns (address) {
        return super._recoverSigner(messageHash, algorithm, data);
    }`,
                  `
    function _supportedAlgorithms() internal pure override(${bases.join(', ')}) returns (uint8[] memory) {
        return super._supportedAlgorithms();
    }`,
              ];

    const body = [...constants, ...overrides].join('\n');

    return `// SPDX-License-Identifier: MIT

// Generated by scripts/generateSignatureVerifiers.js from config.json: do not edit.

pragma solidity ^0.8.0;

${imports}

/**
 * @title ${name}
 * @notice The signature verifier of ${chain}: ${description}.
 */
contract ${name} is ${bases.join(', ')} {${body}${body ? '\n' : ''}}
`;
};

// Writes the generated contracts, and removes those no longer in the config. Returns the verifiers.
const generateSignatureVerifiers = (
    config = JSON.parse(fs.readFileSync(CONFIG, 'utf8')),
    outputDir = GENERATED_DIR,
) => {
    const verifiers = parseConfig(config);

    fs.mkdirSync(outputDir, { recursive: true });

    const files = new Set(verifiers.map(({ name }) => `${name}.sol`));

    for (const file of fs.readdirSync(outputDir)) {
        if (file.endsWith('.sol') && !files.has(file)) fs.rmSync(path.join(outputDir, file));
    }

    for (const verifier of verifiers) {
        const file = path.join(outputDir, `${verifier.name}.sol`);
        const contract = generateContract(verifier);

        // only write what changed, so that hardhat does not recompile it
        if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== contract) fs.writeFileSync(file, contract);
    }

    return verifiers;
};

module.exports = { generateSignatureVerifiers, parseConfig, generateContract, contractName, MIXINS };

if (require.main === module) {
    for (const { chain, name, mixins } of generateSignatureVerifiers()) {
        console.log(`${chain}: ${name} (${mixins.map(({ mixin }) => mixin).join(', ')})`);
    }
}
