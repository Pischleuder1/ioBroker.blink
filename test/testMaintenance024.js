'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { describe, it } = require('mocha');
const { workerEnvironment } = require('../lib/liveview-worker-env');
const { readSessionDuration } = require('../lib/dunlin/dunlin-session-policy');

describe('Release metadata', () => {
	it('keeps at most seven news entries including the package version', () => {
		const pkg = require('../package.json');
		const { common } = require('../io-package.json');
		assert.equal(common.version, pkg.version);
		assert.ok(Object.keys(common.news).length <= 7);
		assert.equal(Object.keys(common.news)[0], pkg.version);
		for (const language of Object.keys(common.titleLang)) {
			assert.ok(common.news[pkg.version][language]?.trim(), language);
		}
	});

	it('packages the shared worker environment module', () => {
		assert.ok(require('../package.json').files.includes('lib/liveview-worker-env.js'));
	});
});

describe('LiveView worker isolation', () => {
	for (const kind of /** @type {const} */ (['immi', 'dunlin'])) {
		it('passes runtime paths without credentials or stale session settings to ' + kind, () => {
			const source = Object.freeze({
				PATH: 'bin',
				GST_PLUGIN_PATH: 'plugins',
				NODE_OPTIONS: 'ignored',
				NODE_TLS_REJECT_UNAUTHORIZED: '0',
				IMMI_SESSION_JSON: 'old',
				DUNLIN_HLS_DIR: 'old',
				IMMI_SERIAL: 'old',
				BLINK_PASSWORD: 'dummy',
				IMMI_HLS_TIME: '2',
			});
			assert.deepEqual(workerEnvironment(kind, source), {
				PATH: 'bin',
				GST_PLUGIN_PATH: 'plugins',
				...(kind === 'immi' ? { IMMI_HLS_TIME: '2' } : {}),
			});
		});
	}

	it('validates Dunlin duration limits and rejects malformed overrides', () => {
		assert.equal(readSessionDuration({}), 60000);
		for (const value of ['1000', '120000']) {
			assert.equal(readSessionDuration({ DUNLIN_MAX_SESSION_MS: value }), Number(value));
		}
		for (const value of ['999', '120001', '-3', '1000ms', '']) {
			assert.throws(() => readSessionDuration({ DUNLIN_MAX_SESSION_MS: value }), /INVALID_SESSION_DURATION/);
		}
	});

	for (const integrated of [false, true]) {
		it('rejects ' + (integrated ? 'missing paths' : 'standalone startup') + ' before opening a stream', () => {
			const child = spawnSync(process.execPath, [path.join(__dirname, '../lib/immi-adapter-bridge.js')], {
				env: { ...workerEnvironment('immi', {}), IMMI_DISABLE_HTTP_SERVER: integrated ? '1' : '0' },
				encoding: 'utf8',
				timeout: 5000,
			});
			assert.equal(child.status, 1);
			assert.match(child.stderr, integrated ? /IMMI_EXPLICIT_PATHS_REQUIRED/ : /IMMI_INTEGRATED_MODE_REQUIRED/);
		});
	}
});
