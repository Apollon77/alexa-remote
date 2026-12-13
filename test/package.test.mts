import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import * as esm from 'alexa-remote2';

const require = createRequire(import.meta.url);

describe('package entry points', () => {
    it('returns the class with require()', () => {
        const AlexaRemote = require('alexa-remote2');
        assert.equal(typeof AlexaRemote, 'function');
        assert.equal(AlexaRemote.name, 'AlexaRemote');
        assert.equal(typeof new AlexaRemote().init, 'function');
    });

    it('exports the class as default and by name with import', () => {
        assert.equal(esm.default, esm.AlexaRemote);
        assert.equal(typeof new esm.AlexaRemote().init, 'function');
    });

    it('provides all public types in the CommonJS namespace', () => {
        const read = (file: string): string => readFileSync(new URL(`../build/cjs/${file}`, import.meta.url), 'utf8');
        const names = (text: string): string[] =>
            [...text.matchAll(/^ *(?:export )?(?:interface|type) (\w+)/gm)].map(match => match[1]);
        const namespace = names(read('index.d.cts').split('namespace AlexaRemote')[1]);
        const expected = [...names(read('types.d.ts')), ...names(read('responses.d.ts'))];
        assert.ok(expected.length > 50);
        assert.deepEqual(
            expected.filter(name => !namespace.includes(name)),
            [],
        );
    });

    it('loads different builds with require() and import', () => {
        assert.match(require.resolve('alexa-remote2'), /build.cjs.index\.cjs$/);
        assert.match(import.meta.resolve('alexa-remote2'), /build\/esm\/alexa-remote\.js$/);
    });
});
