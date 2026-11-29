'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cp = require('node:child_process');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const template = require('../lib/blink-video-url-server.json');

const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const start = source.indexOf('\tasync installBlinkVideoUrlServerScript() {');
const end = source.indexOf('\n\t/**', start);

assert.ok(start >= 0 && end > start);

const method = source.slice(start, end).trim();

const installer = vm.runInNewContext(`({${method}})`, {
	fs,
	path,
	crypto,
	__dirname: root,
}).installBlinkVideoUrlServerScript;

function hash(value) {
	return crypto.createHash('sha256').update(value).digest('hex');
}

function previousSource(tag) {
	const raw = cp.execFileSync('git', ['show', `${tag}:lib/blink-video-url-server.json`], {
		cwd: root,
		encoding: 'utf8',
	});
	return JSON.parse(raw).common.source;
}

function harness(existing) {
	const writes = [];
	const warnings = [];
	const logs = [];

	const adapter = {
		log: {
			warn: message => warnings.push(message),
			info: message => logs.push(message),
			debug: () => {},
		},
		compareVersions(a, b) {
			const aa = a.split('.').map(Number);
			const bb = b.split('.').map(Number);
			for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
				const d = (aa[i] || 0) - (bb[i] || 0);
				if (d) return Math.sign(d);
			}
			return 0;
		},
		async getForeignObjectAsync() {
			return existing;
		},
		async setForeignObjectAsync(id, obj) {
			writes.push({ id, obj });
		},
	};

	return {
		writes,
		warnings,
		logs,
		run: () => installer.call(adapter),
	};
}

function oldObject(scriptSource, native = { scriptVersion: '0.0.33' }) {
	return {
		_id: 'script.js.common.blink-video-url-server',
		type: 'script',
		common: {
			name: 'Existing Grid',
			enabled: true,
			engine: 'system.adapter.javascript.0',
			source: scriptSource,
		},
		native: { ...native, customSetting: 'preserve-me' },
	};
}

describe('Blink grid automatic update safety', function () {
	for (const tag of ['v0.0.42', 'v0.0.43', 'v0.0.44']) {
		it(`updates the unchanged original from ${tag}`, async function () {
			const h = harness(oldObject(previousSource(tag)));
			await h.run();

			assert.equal(h.writes.length, 1);
			const updated = h.writes[0].obj;

			assert.equal(updated.common.source, template.common.source);
			assert.equal(updated.common.enabled, true);
			assert.equal(updated.common.name, 'Existing Grid');
			assert.equal(updated.native.customSetting, 'preserve-me');
			assert.equal(updated.native.scriptVersion, '0.0.45');
			assert.equal(updated.native.sourceSha256, hash(template.common.source));
		});
	}

	it('does not overwrite a manually modified legacy script', async function () {
		const h = harness(oldObject(previousSource('v0.0.43') + '\n// custom'));
		await h.run();

		assert.equal(h.writes.length, 0);
		assert.ok(h.warnings.some(w => w.includes('manual changes')));
	});

	it('does not overwrite a script without a version marker', async function () {
		const h = harness(oldObject(previousSource('v0.0.43'), {}));
		await h.run();

		assert.equal(h.writes.length, 0);
	});

	it('does not overwrite a modified managed script', async function () {
		const original = previousSource('v0.0.43');
		const h = harness(
			oldObject(original + '\n// custom', {
				scriptVersion: '0.0.34',
				sourceSha256: hash(original),
			}),
		);

		await h.run();
		assert.equal(h.writes.length, 0);
	});

	it('does not downgrade a newer script', async function () {
		const h = harness(
			oldObject(previousSource('v0.0.44'), {
				scriptVersion: '0.0.99',
			}),
		);

		await h.run();
		assert.equal(h.writes.length, 0);
	});

	it('creates a new script with its version and SHA-256', async function () {
		const h = harness(null);
		await h.run();

		assert.equal(h.writes.length, 1);
		assert.equal(h.writes[0].id, 'script.js.common.blink-video-url-server');

		const created = h.writes[0].obj;
		assert.equal(created.common.source, template.common.source);
		assert.equal(created.native.scriptVersion, '0.0.45');
		assert.equal(created.native.sourceSha256, hash(template.common.source));
		assert.equal(created.common.enabled, template.common.enabled === true);
	});
});
