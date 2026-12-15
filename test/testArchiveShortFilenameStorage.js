'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

function harness(options = {}) {
	const source = fs.readFileSync('main.js', 'utf8');

	const start = source.indexOf('\tasync archiveFileHash(file) {');

	const end = source.indexOf('\n\tasync publishMotionSnapshotFromVideo(', start);

	assert.ok(start >= 0 && end > start);

	const methods = vm.runInNewContext('({' + source.slice(start, end).replace(/\n\tasync /g, ',\n\tasync ') + '})', {
		fs: options.fs || fs,
		path,
		crypto,
	});

	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-shortname-test-'));

	const archiveDir = path.join(root, 'archive');
	fs.mkdirSync(archiveDir);

	const inputA = path.join(root, 'a.mp4');
	const inputB = path.join(root, 'b.mp4');

	fs.writeFileSync(inputA, Buffer.from('VIDEO-A-CONTENT'));
	fs.writeFileSync(inputB, Buffer.from('VIDEO-B-CONTENT'));

	const states = {};
	const warnings = [];

	const adapter = {
		...methods,

		cfg: {
			archiveEnabled: true,
			archiveDir,
			archiveCreateCameraFolders: true,
		},

		camerasById: new Map([['12345', { name: 'Testkamera' }]]),

		safeArchiveSegment(value) {
			return String(value || '').replace(/[^a-zA-Z0-9_-]/g, '_');
		},

		archiveTimestamp() {
			return '2026-11-28T13-30-00-000+0100';
		},

		isUsableFile(file) {
			try {
				return fs.statSync(file).isFile() && fs.statSync(file).size > 0;
			} catch {
				return false;
			}
		},

		async updateArchiveAvailabilityState() {
			return true;
		},

		async setStateAsync(key, value) {
			states[key] = value;
		},

		log: {
			debug() {},
			warn(message) {
				warnings.push(message);
			},
		},
	};

	const dir = path.join(archiveDir, '12345_Testkamera');

	return {
		adapter,
		root,
		dir,
		inputA,
		inputB,
		states,
		warnings,

		request(file, id = '111111') {
			return {
				file,
				id,
				video_id: id,
				source: 'cloud',
				created_at: '2026-11-28T12:30:00.000Z',
			};
		},

		files() {
			if (!fs.existsSync(dir)) return [];

			return fs.readdirSync(dir).filter(name => name.endsWith('.mp4'));
		},

		cleanup() {
			fs.rmSync(root, {
				recursive: true,
				force: true,
			});
		},
	};
}

describe('Blink short archive filename storage', function () {
	it('creates a short filename with camera, hash and video ID', async function () {
		const h = harness();

		try {
			assert.equal(await h.adapter.archiveVideo('12345', h.request(h.inputA)), true);

			const files = h.files();
			assert.equal(files.length, 1);

			const hash = crypto.createHash('sha256').update(fs.readFileSync(h.inputA)).digest('hex').slice(0, 8);

			const expected = '2026-11-28_13-30-00+0100_12345_' + hash + '_111111.mp4';

			assert.equal(files[0], expected);

			assert.deepEqual(fs.readFileSync(path.join(h.dir, files[0])), fs.readFileSync(h.inputA));
		} finally {
			h.cleanup();
		}
	});

	it('does not archive identical videos twice', async function () {
		const h = harness();

		try {
			const request = h.request(h.inputA);

			assert.equal(await h.adapter.archiveVideo('12345', request), true);

			assert.equal(await h.adapter.archiveVideo('12345', request), false);

			assert.equal(h.files().length, 1);
		} finally {
			h.cleanup();
		}
	});

	it('preserves different contents with the same video ID', async function () {
		const h = harness();

		try {
			assert.equal(await h.adapter.archiveVideo('12345', h.request(h.inputA)), true);

			assert.equal(await h.adapter.archiveVideo('12345', h.request(h.inputB)), true);

			assert.equal(h.files().length, 2);

			const contents = h.files().map(file => fs.readFileSync(path.join(h.dir, file), 'utf8'));

			assert.ok(contents.includes('VIDEO-A-CONTENT'));
			assert.ok(contents.includes('VIDEO-B-CONTENT'));
		} finally {
			h.cleanup();
		}
	});

	it('preserves a pre-existing colliding target file', async function () {
		const h = harness();

		try {
			fs.mkdirSync(h.dir, { recursive: true });

			const hash = crypto.createHash('sha256').update(fs.readFileSync(h.inputA)).digest('hex').slice(0, 8);

			const name = '2026-11-28_13-30-00+0100_12345_' + hash + '_111111.mp4';

			const target = path.join(h.dir, name);
			const original = Buffer.from('FOREIGN-VIDEO');

			fs.writeFileSync(target, original);

			assert.equal(await h.adapter.archiveVideo('12345', h.request(h.inputA)), true);

			assert.deepEqual(fs.readFileSync(target), original);

			assert.equal(h.files().length, 2);

			const other = h.files().find(file => file !== name);

			assert.ok(other);

			assert.deepEqual(fs.readFileSync(path.join(h.dir, other)), fs.readFileSync(h.inputA));
		} finally {
			h.cleanup();
		}
	});

	it('preserves a partial copy and retries safely', async function () {
		let failCopy = true;
		let interrupted = null;

		const fakePromises = new Proxy(fs.promises, {
			get(target, prop) {
				if (prop === 'copyFile') {
					return async (source, destination, flags) => {
						if (
							failCopy &&
							String(destination).endsWith('.mp4') &&
							String(source).endsWith('.blink-archive.tmp')
						) {
							interrupted = String(destination);
							fs.writeFileSync(interrupted, 'INCOMPLETE-VIDEO');
							const error = Object.assign(new Error('Simulated NAS copy failure'), { code: 'EIO' });
							throw error;
						}

						return fs.promises.copyFile(source, destination, flags);
					};
				}

				return Reflect.get(target, prop);
			},
		});

		const fakeFs = new Proxy(fs, {
			get(target, prop) {
				return prop === 'promises' ? fakePromises : Reflect.get(target, prop);
			},
		});

		const h = harness({ fs: fakeFs });

		try {
			const request = h.request(h.inputA);

			assert.equal(await h.adapter.archiveVideo('12345', request), false);

			assert.ok(interrupted);
			assert.equal(fs.existsSync(interrupted), true);

			const marker = path.join(h.dir, '.' + path.basename(interrupted) + '.blink-reservation');

			assert.equal(fs.existsSync(marker), true);

			// The failed copy must not count as a
			// successfully archived video.
			failCopy = false;

			assert.equal(await h.adapter.archiveVideo('12345', request), true);

			assert.equal(fs.existsSync(marker), true);

			const completed = h.files().filter(file => {
				const full = path.join(h.dir, file);
				const sidecar = path.join(h.dir, '.' + file + '.blink-reservation');
				return !fs.existsSync(sidecar) && fs.statSync(full).size > 0;
			});

			assert.equal(completed.length, 1);
			assert.match(completed[0], /_unique-/);

			assert.deepEqual(fs.readFileSync(path.join(h.dir, completed[0])), fs.readFileSync(h.inputA));

			assert.equal(fs.readdirSync(h.dir).filter(file => file.endsWith('.blink-archive.tmp')).length, 0);
		} finally {
			h.cleanup();
		}
	});

	it('never replaces an occupied short archive filename', async function () {
		const h = harness();

		try {
			fs.mkdirSync(h.dir, { recursive: true });

			const hash = crypto.createHash('sha256').update(fs.readFileSync(h.inputA)).digest('hex').slice(0, 8);

			const occupied = '2026-11-28_13-30-00+0100_12345_' + hash + '_111111.mp4';

			const occupiedPath = path.join(h.dir, occupied);
			const original = Buffer.from('EXISTING-ARCHIVE');

			fs.writeFileSync(occupiedPath, original);

			const result = await h.adapter.archiveVideo('12345', h.request(h.inputA));

			assert.equal(result, true);
			assert.deepEqual(fs.readFileSync(occupiedPath), original);

			const files = h.files();
			assert.equal(files.length, 2);

			const alternative = files.find(name => name !== occupied);

			assert.ok(alternative);
			assert.match(alternative, /_unique-/);

			assert.deepEqual(fs.readFileSync(path.join(h.dir, alternative)), fs.readFileSync(h.inputA));
		} finally {
			h.cleanup();
		}
	});

	it('creates its marker before copying the final MP4', async function () {
		let checked = 0;

		const fakePromises = new Proxy(fs.promises, {
			get(target, prop) {
				if (prop === 'copyFile') {
					return async (source, destination, flags) => {
						if (String(destination).endsWith('.mp4') && String(source).endsWith('.blink-archive.tmp')) {
							const marker = path.join(
								path.dirname(destination),
								'.' + path.basename(destination) + '.blink-reservation',
							);

							assert.equal(fs.existsSync(marker), true);

							const metadata = JSON.parse(fs.readFileSync(marker, 'utf8'));

							assert.equal(metadata.format, 'blink-archive-reservation-v1');
							assert.equal(metadata.file, path.basename(destination));
							assert.match(metadata.token, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
							assert.equal(flags, fs.constants.COPYFILE_EXCL);

							checked++;
						}

						return fs.promises.copyFile(source, destination, flags);
					};
				}

				return Reflect.get(target, prop);
			},
		});

		const fakeFs = new Proxy(fs, {
			get(target, prop) {
				return prop === 'promises' ? fakePromises : Reflect.get(target, prop);
			},
		});

		const h = harness({ fs: fakeFs });

		try {
			assert.equal(await h.adapter.archiveVideo('12345', h.request(h.inputA)), true);

			assert.equal(checked, 1);
			assert.equal(h.files().length, 1);

			assert.deepEqual(
				fs
					.readdirSync(h.dir)
					.filter(name => name.endsWith('.blink-reservation') || name.endsWith('.blink-archive.tmp')),
				[],
			);
		} finally {
			h.cleanup();
		}
	});

	it('preserves marker when final copy is denied', async function () {
		let denyCopy = true;
		let deniedFile;

		const fakePromises = new Proxy(fs.promises, {
			get(target, prop) {
				if (prop === 'copyFile') {
					return async (source, destination, flags) => {
						if (
							denyCopy &&
							String(source).endsWith('.blink-archive.tmp') &&
							String(destination).endsWith('.mp4')
						) {
							deniedFile = String(destination);
							const error = Object.assign(new Error('Simulated NAS access denied'), { code: 'EACCES' });
							throw error;
						}

						return fs.promises.copyFile(source, destination, flags);
					};
				}

				return Reflect.get(target, prop);
			},
		});

		const fakeFs = new Proxy(fs, {
			get(target, prop) {
				return prop === 'promises' ? fakePromises : Reflect.get(target, prop);
			},
		});

		const h = harness({ fs: fakeFs });

		try {
			const request = h.request(h.inputA);

			assert.equal(await h.adapter.archiveVideo('12345', request), false);

			assert.ok(deniedFile);
			assert.equal(fs.existsSync(deniedFile), false);

			const marker = path.join(h.dir, '.' + path.basename(deniedFile) + '.blink-reservation');

			assert.equal(fs.existsSync(marker), true);

			denyCopy = false;

			assert.equal(await h.adapter.archiveVideo('12345', request), true);

			assert.equal(fs.existsSync(marker), true);
			assert.equal(h.files().length, 1);
			assert.match(h.files()[0], /_unique-/);

			assert.deepEqual(fs.readFileSync(path.join(h.dir, h.files()[0])), fs.readFileSync(h.inputA));

			assert.equal(fs.readdirSync(h.dir).filter(name => name.endsWith('.blink-archive.tmp')).length, 0);
		} finally {
			h.cleanup();
		}
	});

	it('cleans incomplete marker after write failure', async function () {
		let fail = true;

		const fakePromises = new Proxy(fs.promises, {
			get(target, prop) {
				if (prop === 'open') {
					return async (file, flags, ...args) => {
						const handle = await fs.promises.open(file, flags, ...args);

						if (fail && String(file).endsWith('.blink-reservation')) {
							return {
								async writeFile() {
									throw new Error('Simulated marker write failure');
								},
								async close() {
									return handle.close();
								},
							};
						}
						return handle;
					};
				}
				return Reflect.get(target, prop);
			},
		});

		const fakeFs = new Proxy(fs, {
			get(target, prop) {
				return prop === 'promises' ? fakePromises : Reflect.get(target, prop);
			},
		});

		const h = harness({ fs: fakeFs });

		try {
			const request = h.request(h.inputA);

			assert.equal(await h.adapter.archiveVideo('12345', request), false);

			assert.deepEqual(fs.readdirSync(h.dir), []);

			fail = false;

			assert.equal(await h.adapter.archiveVideo('12345', request), true);

			assert.equal(h.files().length, 1);

			assert.equal(
				fs.readdirSync(h.dir).filter(n => n.endsWith('.blink-reservation') || n.endsWith('.blink-archive.tmp'))
					.length,
				0,
			);
		} finally {
			h.cleanup();
		}
	});

	it('preserves an active reservation during cleanup', async function () {
		const { promise: entered, resolve: enteredResolve } = Promise.withResolvers();
		const { promise: resume, resolve: resumeResolve } = Promise.withResolvers();

		const fakePromises = new Proxy(fs.promises, {
			get(target, prop) {
				if (prop === 'copyFile') {
					return async (source, destination, flags) => {
						if (String(source).endsWith('.blink-archive.tmp') && String(destination).endsWith('.mp4')) {
							assert.equal(flags, fs.constants.COPYFILE_EXCL);
							enteredResolve(undefined);
							await resume;
						}

						return fs.promises.copyFile(source, destination, flags);
					};
				}
				return Reflect.get(target, prop);
			},
		});

		const fakeFs = new Proxy(fs, {
			get(target, prop) {
				return prop === 'promises' ? fakePromises : Reflect.get(target, prop);
			},
		});

		const h = harness({ fs: fakeFs });
		const source = fs.readFileSync('main.js', 'utf8');
		const start = source.indexOf('\tasync cleanupOrphanedArchiveFiles() {');
		const end = source.indexOf('\n\tasync archiveExistingVideoFiles() {', start);

		assert.ok(start >= 0 && end > start);

		const cleanup = vm.runInNewContext('({' + source.slice(start, end) + '})', { fs, path, Date });

		h.adapter.cleanupOrphanedArchiveFiles = cleanup.cleanupOrphanedArchiveFiles;

		let pending;

		try {
			pending = h.adapter.archiveVideo('12345', h.request(h.inputA));

			await Promise.race([
				entered,
				pending.then(() => {
					throw new Error('Archive ended before copy checkpoint');
				}),
			]);

			const before = fs.readdirSync(h.dir);

			assert.equal(before.filter(n => n.endsWith('.blink-reservation')).length, 1);
			assert.equal(before.filter(n => n.endsWith('.mp4')).length, 0);
			assert.equal(before.filter(n => n.endsWith('.blink-archive.tmp')).length, 1);

			const removed = await h.adapter.cleanupOrphanedArchiveFiles();

			assert.equal(removed, 0);
			assert.equal(fs.readdirSync(h.dir).filter(n => n.endsWith('.blink-reservation')).length, 1);

			resumeResolve(undefined);
			assert.equal(await pending, true);

			assert.equal(h.files().length, 1);
			assert.deepEqual(fs.readFileSync(path.join(h.dir, h.files()[0])), fs.readFileSync(h.inputA));
			assert.deepEqual(
				fs.readdirSync(h.dir).filter(n => n.endsWith('.blink-reservation') || n.endsWith('.blink-archive.tmp')),
				[],
			);
		} finally {
			resumeResolve(undefined);
			if (pending) {
				await pending.catch(() => {});
			}
			h.cleanup();
		}
	});

	it('never deletes a partial MP4 after copy failure', async function () {
		const partial = Buffer.from('PARTIAL-VIDEO-DATA');
		let targetFile;
		let deleteAttempted = false;

		const fakePromises = new Proxy(fs.promises, {
			get(target, prop) {
				if (prop === 'copyFile') {
					return async (source, destination, flags) => {
						if (String(source).endsWith('.blink-archive.tmp') && String(destination).endsWith('.mp4')) {
							assert.equal(flags, fs.constants.COPYFILE_EXCL);

							targetFile = String(destination);
							fs.writeFileSync(targetFile, partial);

							const error = Object.assign(new Error('Simulated interrupted NAS copy'), { code: 'EIO' });
							throw error;
						}

						return fs.promises.copyFile(source, destination, flags);
					};
				}

				if (prop === 'unlink') {
					return async file => {
						if (targetFile && String(file) === targetFile) {
							deleteAttempted = true;
							throw new Error('MP4 deletion is forbidden');
						}

						return fs.promises.unlink(file);
					};
				}

				return Reflect.get(target, prop);
			},
		});

		const fakeFs = new Proxy(fs, {
			get(target, prop) {
				return prop === 'promises' ? fakePromises : Reflect.get(target, prop);
			},
		});

		const h = harness({ fs: fakeFs });

		try {
			const result = await h.adapter.archiveVideo('12345', h.request(h.inputA));

			assert.equal(result, false);
			assert.ok(targetFile);
			assert.equal(deleteAttempted, false);

			assert.deepEqual(fs.readFileSync(targetFile), partial);

			const marker = path.join(path.dirname(targetFile), '.' + path.basename(targetFile) + '.blink-reservation');

			assert.equal(fs.existsSync(marker), true);

			const metadata = JSON.parse(fs.readFileSync(marker, 'utf8'));

			assert.equal(metadata.format, 'blink-archive-reservation-v1');
			assert.equal(metadata.file, path.basename(targetFile));
		} finally {
			h.cleanup();
		}
	});

	it('never overwrites a target created before exclusive copy', async function () {
		const foreign = Buffer.from('FOREIGN-VIDEO-MUST-SURVIVE');

		let intercepted = false;
		let targetFile;

		const fakePromises = new Proxy(fs.promises, {
			get(target, prop) {
				if (prop === 'copyFile') {
					return async (source, destination, flags) => {
						if (
							!intercepted &&
							String(source).endsWith('.blink-archive.tmp') &&
							String(destination).endsWith('.mp4')
						) {
							intercepted = true;
							targetFile = String(destination);

							assert.equal(flags, fs.constants.COPYFILE_EXCL);

							// Another writer wins the race.
							fs.writeFileSync(targetFile, foreign, { flag: 'wx' });
						}

						return fs.promises.copyFile(source, destination, flags);
					};
				}

				return Reflect.get(target, prop);
			},
		});

		const fakeFs = new Proxy(fs, {
			get(target, prop) {
				return prop === 'promises' ? fakePromises : Reflect.get(target, prop);
			},
		});

		const h = harness({ fs: fakeFs });

		try {
			const result = await h.adapter.archiveVideo('12345', h.request(h.inputA));

			assert.equal(result, true);
			assert.equal(intercepted, true);
			assert.ok(targetFile);

			// The other writer's file must survive.
			assert.deepEqual(fs.readFileSync(targetFile), foreign);

			// Our own archive must have another name.
			const ownFiles = h.files().filter(file => path.join(h.dir, file) !== targetFile);

			assert.equal(ownFiles.length, 1);
			assert.match(ownFiles[0], /_unique-/);

			assert.deepEqual(fs.readFileSync(path.join(h.dir, ownFiles[0])), fs.readFileSync(h.inputA));

			// No reservations or temporary copies remain.
			assert.deepEqual(
				fs
					.readdirSync(h.dir)
					.filter(name => name.endsWith('.blink-reservation') || name.endsWith('.blink-archive.tmp')),
				[],
			);
		} finally {
			h.cleanup();
		}
	});

	it('does not deduplicate against a reserved identical MP4', async function () {
		const h = harness();

		try {
			fs.mkdirSync(h.dir, { recursive: true });

			const hash = crypto.createHash('sha256').update(fs.readFileSync(h.inputA)).digest('hex').slice(0, 8);

			const filename = '2026-11-28_13-30-00+0100_12345_' + hash + '_111111.mp4';

			const reserved = path.join(h.dir, filename);
			const marker = path.join(h.dir, '.' + filename + '.blink-reservation');

			fs.copyFileSync(h.inputA, reserved);
			fs.writeFileSync(marker, 'ACTIVE');

			const result = await h.adapter.archiveVideo('12345', h.request(h.inputA));

			assert.equal(result, true);
			assert.equal(fs.existsSync(marker), true);

			const completed = h.files().filter(file => file !== filename);

			assert.equal(completed.length, 1);
			assert.match(completed[0], /_unique-/);

			assert.deepEqual(fs.readFileSync(path.join(h.dir, completed[0])), fs.readFileSync(h.inputA));
		} finally {
			h.cleanup();
		}
	});
});
