'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

describe('Blink archive calendar HTTP endpoint', function () {
	let source;

	before(function () {
		const data = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8'));

		source = data.common.source;

		assert.ok(source.includes("if (urlPath === '/archive/calendar')"));
	});

	async function request(cameraId, clips, cameras) {
		const start = source.indexOf("        if (urlPath === '/archive/calendar') {");

		const end = source.indexOf("        if (urlPath === '/cameras') {", start);

		assert.ok(start >= 0 && end > start);

		let status = 0;
		let body = '';
		/** @type {{readOptions: {all?: boolean} | null}} */
		const captured = { readOptions: null };

		const res = {
			writeHead(code) {
				status = code;
			},
			end(value) {
				body = value;
			},
		};

		const context = {
			discoverCameras: async () => cameras,
			readArchiveClipsForCamera: async (camera, options) => {
				captured.readOptions = options;
				return clips;
			},
			summarizeArchiveDays: items => {
				const counts = new Map();

				for (const clip of items) {
					const day = clip.timestamp.slice(0, 10);
					counts.set(day, (counts.get(day) || 0) + 1);
				}

				return Array.from(counts, ([date, count]) => ({ date, count })).sort((a, b) =>
					b.date.localeCompare(a.date),
				);
			},
		};

		const handler = vm.runInNewContext(
			'(async function(parsed, res, urlPath) {\n' + source.slice(start, end) + '\n})',
			context,
		);

		const parsed = new URL('http://localhost/archive/calendar?camera=' + encodeURIComponent(cameraId));

		await handler(parsed, res, '/archive/calendar');

		return {
			status,
			body: JSON.parse(body),
			readOptions: captured.readOptions,
		};
	}

	it('returns all available days without the 50-video limit', async function () {
		const clips = Array.from({ length: 60 }, (_, i) => ({
			timestamp: i < 30 ? '2026-11-28T10:00:00Z' : '2026-11-27T10:00:00Z',
		}));

		const result = await request('1419627', clips, [{ id: '1419627', name: 'Carport' }]);

		assert.equal(result.status, 200);
		assert.equal(result.body.camera, '1419627');

		assert.deepEqual(JSON.parse(JSON.stringify(result.body.days)), [
			{ date: '2026-11-28', count: 30 },
			{ date: '2026-11-27', count: 30 },
		]);

		assert.ok(result.readOptions);
		assert.equal(result.readOptions.all, true);
	});

	it('rejects invalid camera IDs', async function () {
		const result = await request('../invalid', [], [{ id: '1419627' }]);

		assert.equal(result.status, 400);
		assert.equal(result.readOptions, null);
	});

	it('rejects unknown cameras', async function () {
		const result = await request('999999', [], [{ id: '1419627' }]);

		assert.equal(result.status, 404);
		assert.equal(result.readOptions, null);
	});
});
