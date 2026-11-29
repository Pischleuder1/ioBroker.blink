'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

describe('Blink archive grid client', function () {
	let code;

	before(function () {
		const source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;

		const start = source.indexOf('async function loadArchiveCalendar(');

		const end = source.indexOf('function buildCard(cam) {', start);

		assert.ok(start >= 0);
		assert.ok(end > start);

		code = source.slice(start, end);
	});

	function createClient(fetchMock) {
		const context = vm.createContext({
			fetch: fetchMock,
			encodeURIComponent,
			Number,
			String,
			Error,
		});

		vm.runInContext(code, context);

		return {
			calendar: context.loadArchiveCalendar,
			clips: context.loadArchiveDayClips,
		};
	}

	it('loads all calendar days for the selected camera', async function () {
		let requestedUrl = '';

		const client = createClient(async url => {
			requestedUrl = url;

			return {
				ok: true,
				json: async () => ({
					days: [
						{ date: '2026-11-28', count: 15 },
						{ date: '2026-11-27', count: 30 },
					],
				}),
			};
		});

		const days = await client.calendar('1419627');

		assert.equal(requestedUrl, '/archive/calendar?camera=1419627');

		assert.equal(days.length, 2);
		assert.equal(days[0].count, 15);
	});

	it('loads the selected day with pagination', async function () {
		let requestedUrl = '';

		const client = createClient(async url => {
			requestedUrl = url;

			return {
				ok: true,
				json: async () => ({
					page: 2,
					pages: 3,
					total: 125,
					clips: [{ file: 'video.mp4' }],
				}),
			};
		});

		const result = await client.clips('1419627', '2026-11-27', 2);

		assert.equal(requestedUrl, '/archive/clips?camera=1419627' + '&date=2026-11-27&page=2&pageSize=50');

		assert.equal(result.page, 2);
		assert.equal(result.pages, 3);
		assert.equal(result.total, 125);
	});

	it('rejects invalid page numbers', async function () {
		const client = createClient(async () => {
			throw new Error('Fetch must not be called');
		});

		await assert.rejects(client.clips('1419627', '2026-11-27', 0), /Invalid archive page/);
	});

	it('handles HTTP errors', async function () {
		const client = createClient(async () => ({
			ok: false,
			status: 500,
		}));

		await assert.rejects(client.calendar('1419627'), /Archive calendar HTTP 500/);
	});

	it('rejects malformed server responses', async function () {
		const client = createClient(async () => ({
			ok: true,
			json: async () => ({ invalid: true }),
		}));

		await assert.rejects(client.calendar('1419627'), /Invalid archive calendar response/);

		await assert.rejects(client.clips('1419627', '2026-11-27', 1), /Invalid archive clips response/);
	});
});
