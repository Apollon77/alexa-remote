import { mkdirSync, rmSync, writeFileSync } from 'node:fs';

rmSync('build', { recursive: true, force: true });
mkdirSync('build/cjs', { recursive: true });
mkdirSync('build/esm');

// The package itself is CommonJS, so Node.js needs this marker to load the .js files in build/esm as ES modules
writeFileSync('build/esm/package.json', '{ "type": "module" }\n');

// TypeScript can not compile a JSON import to both module formats
writeFileSync('build/cjs/version.js', "exports.version = require('../../package.json').version;\n");
writeFileSync(
    'build/esm/version.js',
    "import packageJson from '../../package.json' with { type: 'json' };\n\nexport const version = packageJson.version;\n",
);
