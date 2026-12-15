'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

describe('Blink archive calendar grouping', function () {
	let dayKey;
	let summarize;
	let originalTimezone;

	before(function () {
		originalTimezone = process.env.TZ;
		process.env.TZ = 'Europe/Berlin';

		const data = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8'));

		const source = data.common.source;

		const start = source.indexOf('function archiveCalendarDayKey(');

		const end = source.indexOf('function archiveCandidateDirs(', start);

		assert.ok(start >= 0);
		assert.ok(end > start);

		const context = vm.createContext({
			Date,
			Map,
			String,
			Array,
			Number,
		});

		vm.runInContext(source.slice(start, end), context);

		dayKey = context.archiveCalendarDayKey;
		summarize = context.summarizeArchiveDays;

		assert.equal(typeof dayKey, 'function');
		assert.equal(typeof summarize, 'function');
	});

	after(function () {
		if (originalTimezone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTimezone;
		}
	});

	it('groups UTC recordings by local calendar day', function () {
		assert.equal(dayKey('2026-11-27T23:30:00.000Z'), '2026-11-28');
	});

	it('handles the daylight-saving transition', function () {
		const first = '2026-10-25T02:30:00+02:00';
		const second = '2026-10-25T02:30:00+01:00';

		assert.equal(dayKey(first), '2026-10-25');
		assert.equal(dayKey(second), '2026-10-25');

		assert.notEqual(new Date(first).getTime(), new Date(second).getTime());
	});

	it('counts and sorts archived videos by date', function () {
		const result = summarize([
			{ timestamp: '2026-11-27T22:03:45+01:00' },
			{ timestamp: '2026-11-27T18:00:00+01:00' },
			{ timestamp: '2026-11-28T10:00:00+01:00' },
			{ timestamp: 'invalid' },
		]);

		assert.equal(
			JSON.stringify(result),
			JSON.stringify([
				{ date: '2026-11-28', count: 1 },
				{ date: '2026-11-27', count: 2 },
			]),
		);
	});

	it('ignores invalid and missing timestamps', function () {
		assert.equal(dayKey('invalid'), '');
		assert.equal(dayKey(''), '');
		assert.equal(JSON.stringify(summarize([{}, { timestamp: 'invalid' }])), '[]');
	});
});
