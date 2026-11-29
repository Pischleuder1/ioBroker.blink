'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');

describe('Blink grid short SHA-256 prefix safety', function () {
	function harness() {
		const source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;

		function extract(startMarker, endMarker) {
			const start = source.indexOf(startMarker);
			const end = source.indexOf(endMarker, start);

			assert.ok(start >= 0 && end > start, 'Cannot extract Grid code');

			return source.slice(start, end);
		}

		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-short-hash-grid-'));

		let reads = 0;

		const instrumentedFs = {
			...fs,
			createReadStream(file, options) {
				reads++;
				return fs.createReadStream(file, options);
			},
		};

		const context = {
			fs: instrumentedFs,
			path,
			crypto,
			Map,
			Set,
			WeakMap,
			Date,

			readArchiveConfig: async () => ({
				enabled: true,
				dir: directory,
				createCameraFolders: false,
				maxClipsPerCamera: 50,
			}),

			safeArchiveSegment: value => String(value),
			archiveCandidateDirs: () => [directory],

			archiveUrl: (id, name) => '/archive/' + id + '/' + name,
		};

		vm.createContext(context);

		vm.runInContext(
			extract('function parseArchiveTimestamp(', '\nasync function readArchiveConfig(') +
				'\n' +
				extract('const archiveHashCache = new Map();', '\nasync function readArchiveClipsForCamera(') +
				'\n' +
				extract('async function readArchiveClipsForCamera(', '\n// ---------- Discover cameras automatically') +
				'\nthis.readGrid = readArchiveClipsForCamera;',
			context,
		);

		return {
			directory,

			write(filename, content) {
				fs.writeFileSync(path.join(directory, filename), Buffer.from(content));
			},

			async clips() {
				const result = await context.readGrid({
					id: '12345',
					name: 'Testkamera',
				});

				return Array.from(result);
			},

			get reads() {
				return reads;
			},

			cleanup() {
				fs.rmSync(directory, {
					recursive: true,
					force: true,
				});
			},
		};
	}

	const prefix = '2026-11-28_13-30-00+0100_12345_abcdef12';

	const first = prefix + '_111111.mp4';

	const second = prefix + '_unique-550e8400-e29b-41d4-a716-446655440000' + '_111111.mp4';

	it('keeps different contents sharing an 8-digit prefix', async function () {
		const h = harness();

		try {
			h.write(first, 'VIDEO-A-123456');
			h.write(second, 'VIDEO-B-123456');

			const clips = await h.clips();

			assert.equal(clips.length, 2);
			assert.ok(h.reads >= 2);
		} finally {
			h.cleanup();
		}
	});

	it('groups truly identical short-name recordings', async function () {
		const h = harness();

		try {
			h.write(first, 'IDENTICAL-VIDEO');
			h.write(second, 'IDENTICAL-VIDEO');

			const clips = await h.clips();

			assert.equal(clips.length, 1);
			assert.ok(h.reads >= 2);
		} finally {
			h.cleanup();
		}
	});

	it('groups identical legacy and new recordings', async function () {
		const h = harness();

		try {
			const legacy = '2026-11-28T13-30-00-000+0100_' + '12345_cloud_111111.mp4';

			h.write(legacy, 'LEGACY-SAME-DATA');
			h.write(first, 'LEGACY-SAME-DATA');

			const clips = await h.clips();

			assert.equal(clips.length, 1);
			assert.ok(h.reads >= 1);
		} finally {
			h.cleanup();
		}
	});

	it('hides an MP4 while its reservation marker exists', async function () {
		const h = harness();

		try {
			const filename = '2026-11-28_13-30-00+0100_' + '12345_abcdef12_111111.mp4';

			h.write(filename, 'PARTIAL-VIDEO-CONTENT');

			h.write(
				'.' + filename + '.blink-reservation',
				JSON.stringify({
					format: 'blink-archive-reservation-v1',
					file: filename,
					token: '550e8400-e29b-41d4-a716-' + '446655440000',
				}),
			);

			const clips = await h.clips();

			assert.equal(clips.length, 0, 'An active reservation must hide its MP4');
		} finally {
			h.cleanup();
		}
	});

	it('shows the same MP4 after its marker is removed', async function () {
		const h = harness();

		try {
			const filename = '2026-11-28_13-30-00+0100_' + '12345_abcdef12_111111.mp4';

			h.write(filename, 'COMPLETE-VIDEO-CONTENT');

			const marker = path.join(h.directory, '.' + filename + '.blink-reservation');

			fs.writeFileSync(marker, 'RESERVED');

			assert.equal((await h.clips()).length, 0, 'Reserved file must remain hidden');

			fs.unlinkSync(marker);

			const clips = await h.clips();

			assert.equal(clips.length, 1);
			assert.equal(clips[0].file, filename);
		} finally {
			h.cleanup();
		}
	});
});
