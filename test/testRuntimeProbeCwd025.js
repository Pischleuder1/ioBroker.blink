'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { describe, it } = require('mocha');

const runtimePath = require.resolve('../lib/runtime-dependencies');

describe('Runtime diagnostics after package directory replacement', () => {
	it('runs all media probes after the parent working directory has been deleted', function () {
		if (process.platform === 'win32') {
			// Windows prevents removal of another process current directory.
			this.skip();
		}
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-runtime-test-'));
		try {
			const removed = path.join(root, 'old-package');
			fs.mkdirSync(removed);
			const stub = path.join(root, 'probe.cjs');
			fs.writeFileSync(stub, `
const path = require('node:path');
const assert = require('node:assert/strict');
assert.equal(process.cwd(), path.dirname(process.execPath));
const name = path.basename(process.argv[2]);
if (name === 'python3') {
    if (process.argv[3] === '--version') console.log('Python 3.13.5');
    else console.log(JSON.stringify({pythonVersion: '3.13.5', pygobject: true, gstreamer: true,
        gstreamerVersion: 'GStreamer 1.26.2', elements: Object.fromEntries(JSON.parse(process.argv[6]).map(x => [x, true]))}));
} else console.log(name + ' version 7.1.6');
`);
			for (const name of ['python3', 'ffmpeg', 'ffprobe']) {
				fs.writeFileSync(path.join(root, name), '#!/bin/sh\nexec "$BLINK_TEST_NODE" "$BLINK_TEST_STUB" "$0" "$@"\n', {
					mode: 0o700,
				});
			}
			const child = spawnSync(process.execPath, ['-e', `
const fs = require('node:fs');
const { checkRuntimeDependencies } = require(process.argv[1]);
process.chdir(process.argv[2]);
fs.rmdirSync(process.argv[2]);
checkRuntimeDependencies().then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error); process.exitCode = 1;
});
`, runtimePath, removed], {
				cwd: root,
				env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, BLINK_TEST_NODE: process.execPath, BLINK_TEST_STUB: stub },
				encoding: 'utf8',
				timeout: 15000,
			});
			assert.equal(child.status, 0, child.stderr);
			const result = JSON.parse(child.stdout);
			assert.equal(result.dunlinReady, true, child.stdout);
			assert.deepEqual(result.missingDunlinDependencies, []);
			assert.equal(result.ffmpegAvailable, true);
			assert.equal(result.ffprobeAvailable, true);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
