'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

describe('Blink archive day clips HTTP endpoint', function () {
	let source;
	let handlerSource;

	before(function () {
		source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;

		const start = source.indexOf("        if (urlPath === '/archive/clips') {");

		const end = source.indexOf("        if (urlPath === '/archive/calendar') {", start);

		assert.ok(start >= 0);
		assert.ok(end > start);

		handlerSource = '(async function(parsed, res, urlPath) {\n' + source.slice(start, end) + '\n})';
	});

	async function request(query, archive, cameras) {
		let status = 0;
		let body = '';
		/** @type {{readOptions: {all?: boolean} | null}} */
		const captured = { readOptions: null };

		const response = {
			writeHead(code) {
				status = code;
			},
			end(value) {
				body = value;
			},
		};

		const context = {
			URL,
			Date,
			Number,
			String,
			discoverCameras: async () => cameras,
			readArchiveClipsForCamera: async (camera, options) => {
				captured.readOptions = options;
				return archive;
			},
			archiveCalendarDayKey: value => {
				const d = new Date(value);
				if (!Number.isFinite(d.getTime())) return '';

				const f = new Intl.DateTimeFormat('en-CA', {
					timeZone: 'Europe/Berlin',
					year: 'numeric',
					month: '2-digit',
					day: '2-digit',
				});

				const parts = Object.fromEntries(f.formatToParts(d).map(p => [p.type, p.value]));

				return `${parts.year}-${parts.month}-${parts.day}`;
			},
		};

		const handler = vm.runInNewContext(handlerSource, context);

		const url = new URL('http://localhost/archive/clips?' + query);

		await handler(url, response, '/archive/clips');

		return {
			status,
			body: JSON.parse(body),
			readOptions: captured.readOptions,
		};
	}

	it('returns only videos from the selected local day', async function () {
		const archive = [
			{
				file: 'a.mp4',
				url: '/archive/camera/a.mp4',
				timestamp: '2026-11-27T22:03:45+01:00',
			},
			{
				file: 'b.mp4',
				url: '/archive/camera/b.mp4',
				timestamp: '2026-11-27T23:30:00Z',
			},
			{
				file: 'c.mp4',
				url: '/archive/camera/c.mp4',
				timestamp: '2026-11-27T18:00:00+01:00',
			},
		];

		const result = await request('camera=1419627&date=2026-11-27', archive, [{ id: '1419627' }]);

		assert.equal(result.status, 200);
		assert.equal(result.body.total, 2);
		assert.equal(result.body.clips.length, 2);
		assert.equal(result.body.clips[0].file, 'a.mp4');
		assert.equal(result.body.clips[1].file, 'c.mp4');
		assert.ok(result.readOptions);
		assert.equal(result.readOptions.all, true);
	});

	it('supports pagination beyond 50 videos', async function () {
		const archive = Array.from({ length: 125 }, (_, i) => ({
			file: `clip-${i}.mp4`,
			timestamp: '2026-11-27T12:00:00+01:00',
		}));

		const result = await request('camera=1419627&date=2026-11-27&page=2&pageSize=50', archive, [{ id: '1419627' }]);

		assert.equal(result.status, 200);
		assert.equal(result.body.total, 125);
		assert.equal(result.body.pages, 3);
		assert.equal(result.body.clips.length, 50);
		assert.equal(result.body.clips[0].file, 'clip-50.mp4');
		assert.equal(result.body.clips[49].file, 'clip-99.mp4');
	});

	it('rejects invalid dates', async function () {
		const result = await request('camera=1419627&date=2026-02-30', [], [{ id: '1419627' }]);

		assert.equal(result.status, 400);
		assert.equal(result.readOptions, null);
	});

	it('rejects invalid page sizes', async function () {
		const result = await request('camera=1419627&date=2026-11-27&pageSize=5000', [], [{ id: '1419627' }]);

		assert.equal(result.status, 400);
	});

	it('rejects unknown cameras', async function () {
		const result = await request('camera=999999&date=2026-11-27', [], [{ id: '1419627' }]);

		assert.equal(result.status, 404);
	});
});
