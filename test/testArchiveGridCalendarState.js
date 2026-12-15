'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

describe('Blink archive grid calendar state', function () {
	let source;
	let code;

	before(function () {
		source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;

		const start = source.indexOf('function archiveMonthLabel(');

		const end = source.indexOf('function buildCard(cam) {', start);

		assert.ok(start >= 0);
		assert.ok(end > start);

		code = source.slice(start, end);
	});

	function environment(calendarLoader, clipLoader) {
		const camId = '1419627';

		/**
		 * @type {{
		 *     archiveMode: 'calendar' | 'calendar-loading' | 'calendar-error' | 'day-loading' | 'day-error' | null,
		 *     archiveRequestId: number,
		 *     archiveMonth: string | null,
		 *     archiveDays: {date: string, count: number}[],
		 *     archiveDate: string | null,
		 *     archiveIdx: number | null,
		 *     pickIdx: number | null,
		 *     archiveBtn: {textContent: string}
		 * }}
		 */
		const camera = {
			archiveMode: null,
			archiveRequestId: 0,
			archiveMonth: null,
			archiveDays: [],
			archiveDate: null,
			archiveIdx: null,
			pickIdx: null,
			archiveBtn: { textContent: 'Archiv' },
		};

		const renders = [];
		const messages = [];

		const context = vm.createContext({
			cards: {
				[camId]: camera,
			},
			Date,
			Number,
			String,
			Map,
			UI_LANG: 'de',
			t: key => (key === 'Archive' ? 'Archiv' : key),
			loadArchiveCalendar: calendarLoader,
			loadArchiveDayClips:
				clipLoader ||
				(async () => ({
					page: 1,
					pages: 1,
					total: 0,
					clips: [],
				})),
			setEmpty: (c, message, error) => {
				messages.push({
					message,
					error,
				});
			},
			renderCard: id => {
				renders.push({
					type: 'video',
					id,
				});
			},
			updateNav() {},
			document: {
				createElement() {
					return {};
				},
			},
		});

		vm.runInContext(code, context);

		// Only the asynchronous state transitions are tested here.
		// A separate browser test will cover real DOM rendering.
		context.renderArchiveCalendar = id => {
			renders.push({
				type: 'calendar',
				id,
				month: camera.archiveMonth,
			});
		};

		return {
			camId,
			camera,
			context,
			renders,
			messages,
		};
	}

	async function flush() {
		await new Promise(resolve => setImmediate(resolve));
	}

	it('moves correctly between months and years', function () {
		const env = environment(async () => []);

		assert.equal(env.context.shiftArchiveMonth('2026-12', 1), '2027-01');

		assert.equal(env.context.shiftArchiveMonth('2026-01', -1), '2025-12');

		assert.equal(env.context.shiftArchiveMonth('2026-11', -12), '2025-11');
	});

	it('opens the newest available archive month', async function () {
		const env = environment(async () => [
			{ date: '2026-11-27', count: 10 },
			{ date: '2026-10-25', count: 20 },
		]);

		await env.context.openArchiveCalendar(env.camId);

		assert.equal(env.camera.archiveMode, 'calendar');
		assert.equal(env.camera.archiveMonth, '2026-11');
		assert.equal(env.camera.archiveDays.length, 2);
		assert.equal(env.renders.length, 1);
	});

	it('supports an empty archive', async function () {
		const env = environment(async () => []);

		await env.context.openArchiveCalendar(env.camId);

		assert.equal(env.camera.archiveMode, 'calendar');
		assert.deepEqual(JSON.parse(JSON.stringify(env.camera.archiveDays)), []);
		assert.ok(typeof env.camera.archiveMonth === 'string');
		assert.match(env.camera.archiveMonth, /^\d{4}-\d{2}$/);
		assert.equal(env.renders.length, 1);
	});

	it('ignores a stale response after returning to current', async function () {
		const { promise: deferred, resolve: finish } = Promise.withResolvers();
		let requestStarted = false;

		const env = environment(() => {
			assert.equal(requestStarted, false);
			requestStarted = true;
			return deferred;
		});

		const pending = env.context.openArchiveCalendar(env.camId);

		assert.equal(env.camera.archiveMode, 'calendar-loading');

		// Simulate clicking "Current" while the request is pending.
		env.camera.archiveRequestId++;
		env.camera.archiveMode = null;

		assert.equal(requestStarted, true);
		finish([{ date: '2026-11-27', count: 10 }]);

		await pending;

		assert.equal(env.camera.archiveMode, null);
		assert.equal(env.renders.length, 0);
	});

	it('ignores an older calendar request', async function () {
		const { promise: firstResponse, resolve: finishFirst } = Promise.withResolvers();
		let calls = 0;

		const env = environment(() => {
			calls++;

			if (calls === 1) {
				return firstResponse;
			}

			return Promise.resolve([{ date: '2026-11-28', count: 5 }]);
		});

		const first = env.context.openArchiveCalendar(env.camId);
		await env.context.openArchiveCalendar(env.camId);

		assert.equal(calls, 2);
		finishFirst([{ date: '2026-09-01', count: 3 }]);

		await first;

		assert.equal(env.camera.archiveMonth, '2026-11');
		assert.equal(env.camera.archiveDays[0].count, 5);
		assert.equal(env.renders.length, 1);
	});

	it('handles calendar HTTP failures', async function () {
		const env = environment(async () => {
			throw new Error('HTTP 503');
		});

		await env.context.openArchiveCalendar(env.camId);

		assert.equal(env.messages.length, 2);
		assert.match(env.messages[1].error, /HTTP 503/);
	});

	it('retains the selected month when returning from a video', function () {
		const env = environment(async () => []);

		env.camera.archiveMonth = '2026-09';
		env.camera.archiveDate = '2026-09-15';
		env.camera.archiveIdx = 5;

		env.context.returnToArchiveCalendar(env.camId);

		assert.equal(env.camera.archiveMonth, '2026-09');
		assert.equal(env.camera.archiveMode, 'calendar');
		assert.equal(env.camera.archiveDate, null);
		assert.equal(env.camera.archiveIdx, null);
		assert.equal(env.renders.length, 1);
	});
});
