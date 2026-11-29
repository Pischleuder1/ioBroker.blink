'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

describe('Blink short archive filename parser', function () {
	let parseArchiveTimestamp;

	before(function () {
		const source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;

		const start = source.indexOf('function parseArchiveTimestamp(');

		const end = source.indexOf('\nasync function readArchiveConfig(', start);

		assert.ok(start >= 0);
		assert.ok(end > start);

		const context = vm.createContext({ Date });

		vm.runInContext(source.slice(start, end), context);

		parseArchiveTimestamp = context.parseArchiveTimestamp;

		assert.equal(typeof parseArchiveTimestamp, 'function');
	});

	it('parses the short winter filename', function () {
		const filename = '2026-11-27_22-03-45+0100_' + '1419627_ebf7a64f_1865045258.mp4';

		assert.equal(parseArchiveTimestamp(filename), '2026-11-27T21:03:45.000Z');
	});

	it('parses a short summer filename', function () {
		const filename = '2026-07-27_22-03-45+0200_' + '1419627_ebf7a64f_1865045258.mp4';

		assert.equal(parseArchiveTimestamp(filename), '2026-07-27T20:03:45.000Z');
	});

	it('distinguishes repeated times at DST change', function () {
		const first = '2026-10-25_02-30-00+0200_' + '1419627_aaaaaaaa_111.mp4';

		const second = '2026-10-25_02-30-00+0100_' + '1419627_bbbbbbbb_222.mp4';

		const a = parseArchiveTimestamp(first);
		const b = parseArchiveTimestamp(second);

		assert.equal(a, '2026-10-25T00:30:00.000Z');
		assert.equal(b, '2026-10-25T01:30:00.000Z');

		assert.ok(Date.parse(a) < Date.parse(b));
	});

	it('preserves legacy UTC filenames', function () {
		const filename = '2026-11-27T21-03-45-000_' + '1419627_cloud_1865045258.mp4';

		assert.equal(parseArchiveTimestamp(filename), '2026-11-27T21:03:45.000Z');
	});

	it('preserves existing long local filenames', function () {
		const filename =
			'2026-11-27T22-03-45-000+0100_' +
			'1419627_local_storage_sha256-' +
			'a'.repeat(64) +
			'_archive-550e8400-e29b-41d4-a716-446655440000_' +
			'1865045258.mp4';

		assert.equal(parseArchiveTimestamp(filename), '2026-11-27T21:03:45.000Z');
	});

	it('uses file modification time if no timestamp exists', function () {
		const mtime = new Date('2026-11-25T10:20:30.000Z');

		assert.equal(parseArchiveTimestamp('video_without_timestamp.mp4', { mtime }), '2026-11-25T10:20:30.000Z');
	});
});
