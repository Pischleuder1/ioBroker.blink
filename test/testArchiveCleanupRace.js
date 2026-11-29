'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

describe('Blink archive cleanup race safety', function () {
	it('must not delete a reservation that becomes a video', async function () {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-cleanup-race-'));

		const cameraDir = path.join(root, '12345_Testkamera');
		fs.mkdirSync(cameraDir);

		const name = '2026-11-28_13-30-00+0100_12345_abcdef12_111111.mp4';

		const video = path.join(cameraDir, name);
		const marker = path.join(cameraDir, '.' + name + '.blink-reservation');

		const content = Buffer.from('RECOVERED-VIDEO-CONTENT');

		try {
			fs.writeFileSync(video, '');

			fs.writeFileSync(
				marker,
				JSON.stringify({
					format: 'blink-archive-reservation-v1',
					file: name,
					token: '550e8400-e29b-41d4-a716-446655440000',
				}),
			);

			const old = new Date(Date.now() - 72 * 3600000);
			fs.utimesSync(video, old, old);
			fs.utimesSync(marker, old, old);

			let intercepted = false;

			const fakePromises = new Proxy(fs.promises, {
				get(target, prop) {
					if (prop === 'unlink') {
						return async file => {
							if (file === video) {
								intercepted = true;

								// A different writer finishes the
								// video immediately before deletion.
								fs.writeFileSync(video, content);
							}

							return fs.promises.unlink(file);
						};
					}

					return Reflect.get(target, prop);
				},
			});

			const fakeFs = {
				...fs,
				promises: fakePromises,
			};

			const source = fs.readFileSync('main.js', 'utf8');

			const start = source.indexOf('\tasync cleanupOrphanedArchiveFiles() {');

			const end = source.indexOf('\n\tasync archiveExistingVideoFiles() {', start);

			assert.ok(start >= 0 && end > start);

			const methods = vm.runInNewContext('({' + source.slice(start, end) + '})', { fs: fakeFs, path, Date });

			const adapter = {
				...methods,
				cfg: {
					archiveEnabled: true,
					archiveDir: root,
					archiveCreateCameraFolders: true,
				},
				camerasById: new Map([['12345', { name: 'Testkamera' }]]),
				safeArchiveSegment: value => String(value),
				log: {
					debug() {},
					info() {},
					warn() {},
				},
			};

			await adapter.cleanupOrphanedArchiveFiles();

			assert.equal(intercepted, false, 'Cleanup attempted to unlink the MP4');

			assert.equal(fs.existsSync(video), true, 'Completed video must survive cleanup');
		} finally {
			fs.rmSync(root, {
				recursive: true,
				force: true,
			});
		}
	});
});
