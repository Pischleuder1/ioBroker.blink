'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

describe('Blink archive grid navigation', function () {
	let source;

	before(function () {
		source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;
	});

	function extract(startMarker, endMarker) {
		const start = source.indexOf(startMarker);
		const end = source.indexOf(endMarker, start);

		assert.ok(start >= 0, 'Startmarker fehlt: ' + startMarker);
		assert.ok(end > start, 'Endmarker fehlt: ' + endMarker);

		return source.slice(start, end);
	}

	function createEnvironment(loader) {
		const cameraId = '1419627';

		const clips = Array.from({ length: 50 }, (_, i) => ({
			file: 'clip-' + (i + 1) + '.mp4',
		}));

		const camera = {
			archive: clips,
			archiveIdx: 49,
			archiveDate: '2026-11-27',
			archiveMonth: '2026-11',
			archivePage: 1,
			archivePages: 3,
			archiveTotal: 125,
			archiveRequestId: 0,
			archiveMode: null,
			archiveDays: [{ date: '2026-11-27', count: 125 }],
			archiveBtn: { textContent: 'Kalender', disabled: false },
			olderBtn: { disabled: false },
			newerBtn: { disabled: false },
			currentBtn: { disabled: false },
			label: { textContent: '' },
			pickIdx: null,
			hist: [],
		};

		const cards = {
			[cameraId]: camera,
		};

		const rendered = [];
		const calendars = [];
		const requests = [];

		const context = vm.createContext({
			cards,
			UI_LANG: 'de',
			t: value => value,
			console: {
				error() {},
			},
			HISTORY_SIZE: 50,
			renderCard(id) {
				rendered.push(id);
			},
			renderArchiveCalendar(id) {
				calendars.push(id);
			},
			loadArchiveDayClips: async (id, date, page) => {
				requests.push({ id, date, page });
				return loader(id, date, page);
			},
		});

		const code = [
			extract('function returnToArchiveCalendar(', 'async function openArchiveCalendar('),
			extract('async function navigateArchivePage(', 'function setEmpty(c, text, errMsg) {'),
			extract('function updateNav(c) {', 'function renderAllCards() {'),
		].join('\n');

		vm.runInContext(code, context);

		return {
			cameraId,
			camera,
			context,
			rendered,
			calendars,
			requests,
		};
	}

	function response(page, count = 50) {
		return {
			page,
			pages: 3,
			total: 125,
			clips: Array.from({ length: count }, (_, i) => ({
				file: 'page-' + page + '-clip-' + i + '.mp4',
			})),
		};
	}

	async function flush() {
		await new Promise(resolve => setImmediate(resolve));
	}

	it('loads page 2 after video 50', async function () {
		const env = createEnvironment(async () => response(2));

		env.context.navigate(env.cameraId, 1);
		await flush();

		assert.equal(env.requests.length, 1);
		assert.equal(env.requests[0].page, 2);
		assert.equal(env.camera.archivePage, 2);
		assert.equal(env.camera.archiveIdx, 0);
		assert.equal(env.camera.archive[0].file, 'page-2-clip-0.mp4');
		assert.equal(env.rendered.length, 1);
	});

	it('loads the last video of the previous page', async function () {
		const env = createEnvironment(async () => response(1));

		env.camera.archivePage = 2;
		env.camera.archiveIdx = 0;

		env.context.navigate(env.cameraId, -1);
		await flush();

		assert.equal(env.requests[0].page, 1);
		assert.equal(env.camera.archivePage, 1);
		assert.equal(env.camera.archiveIdx, 49);
	});

	it('returns to the calendar from the first video', function () {
		const env = createEnvironment(async () => response(2));

		env.camera.archiveIdx = 0;

		env.context.navigate(env.cameraId, -1);

		assert.equal(env.camera.archiveMode, 'calendar');
		assert.equal(env.camera.archiveIdx, null);
		assert.equal(env.camera.archiveDate, null);
		assert.equal(env.camera.archiveMonth, '2026-11');
		assert.equal(env.camera.archiveBtn.textContent, 'Archive');
		assert.equal(env.calendars.length, 1);
		assert.equal(env.requests.length, 0);
	});

	it('ignores a page response after returning to calendar', async function () {
		const { promise: deferred, resolve: finishRequest } = Promise.withResolvers();
		let requestStarted = false;

		const env = createEnvironment(() => {
			assert.equal(requestStarted, false);
			requestStarted = true;
			return deferred;
		});

		env.context.navigate(env.cameraId, 1);

		assert.equal(env.camera.archiveMode, 'day-loading');
		assert.equal(env.requests.length, 1);

		env.context.returnToArchiveCalendar(env.cameraId);

		assert.equal(requestStarted, true);
		finishRequest(response(2));
		await flush();

		assert.equal(env.camera.archiveMode, 'calendar');
		assert.equal(env.camera.archiveIdx, null);
		assert.equal(env.camera.archiveDate, null);
		assert.equal(env.calendars.length, 1);
		assert.equal(env.rendered.length, 0);
	});

	it('preserves the current video when page loading fails', async function () {
		const env = createEnvironment(async () => {
			throw new Error('HTTP 503');
		});

		env.context.navigate(env.cameraId, 1);
		await flush();

		assert.equal(env.camera.archiveMode, null);
		assert.equal(env.camera.archivePage, 1);
		assert.equal(env.camera.archiveIdx, 49);
		assert.match(env.camera.label.textContent, /HTTP 503/);
	});

	it('disables navigation during page loading', async function () {
		const { promise: deferred, resolve: finishRequest } = Promise.withResolvers();
		let requestStarted = false;

		const env = createEnvironment(() => {
			assert.equal(requestStarted, false);
			requestStarted = true;
			return deferred;
		});

		env.context.navigate(env.cameraId, 1);

		assert.equal(env.camera.archiveMode, 'day-loading');
		assert.equal(env.camera.olderBtn.disabled, true);
		assert.equal(env.camera.newerBtn.disabled, true);

		env.context.navigate(env.cameraId, 1);

		assert.equal(env.requests.length, 1);

		assert.equal(requestStarted, true);
		finishRequest(response(2));
		await flush();

		assert.equal(env.camera.archiveMode, null);
	});

	it('stops at the last video of the last page', function () {
		const env = createEnvironment(async () => response(3, 25));

		env.camera.archivePage = 3;
		env.camera.archiveIdx = 24;
		env.camera.archive = response(3, 25).clips;

		env.context.navigate(env.cameraId, 1);

		assert.equal(env.requests.length, 0);
		assert.equal(env.camera.archivePage, 3);
		assert.equal(env.camera.archiveIdx, 24);

		env.context.updateNav(env.camera);

		assert.equal(env.camera.olderBtn.disabled, true);
	});
});
