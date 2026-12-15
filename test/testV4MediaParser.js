'use strict';

// @ts-nocheck

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('mocha');

const source = fs.readFileSync(path.join(__dirname, '../lib/blink-api.js'), 'utf8');

const ts = require('typescript');

new vm.Script(source);

const tree = ts.createSourceFile('blink-api.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const matches = [];

const visit = node => {
	if (ts.isFunctionDeclaration(node) && node.name?.text === 'parseV4MediaResponse') {
		matches.push(node);
	}

	ts.forEachChild(node, visit);
};

visit(tree);

assert.equal(matches.length, 1);
assert.ok(matches[0].body);

const functionSource = matches[0].getText(tree);

const parse = vm.runInNewContext(`(${functionSource})`);

describe('Blink v4 media response parser', () => {
	it('preserves a 19-digit pagination key', () => {
		const raw = '{"pagination_key":1234567890123456789,' + '"media":[{"id":1}]}';

		const result = parse(raw);

		assert.equal(result.pagination_key, '1234567890123456789');
		assert.equal(result.media.length, 1);
	});

	it('preserves a zero pagination key', () => {
		const result = parse('{"pagination_key":0,"media":[]}');

		assert.equal(result.pagination_key, '0');
	});

	it('accepts a null pagination key', () => {
		const result = parse('{"pagination_key":null,"media":[]}');

		assert.equal(result.pagination_key, null);
	});

	it('accepts an existing string key', () => {
		const result = parse('{"pagination_key":"abc123","media":[]}');

		assert.equal(result.pagination_key, 'abc123');
	});

	it('rejects invalid media lists', () => {
		assert.throws(() => parse('{"pagination_key":123,"media":null}'), /Invalid Blink v4 media list/);
	});

	it('rejects ambiguous numeric keys', () => {
		assert.throws(
			() => parse('{"pagination_key":123,' + '"media":[],"pagination_key":456}'),
			/Ambiguous Blink v4 pagination key/,
		);
	});
});
