'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

describe('Blink archive grid loading protection', function () {
	let source;

	before(function () {
		source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;
	});

	it('keeps archive loading and error states separate', function () {
		const start = source.indexOf('async function openArchiveCalendar(');

		const end = source.indexOf('async function openArchiveDay(', start);

		assert.ok(start >= 0 && end > start);

		const code = source.slice(start, end);

		assert.match(code, /calendar-loading/);
		assert.match(code, /calendar-error/);
		assert.match(code, /c\.archiveMode = 'calendar';/);
	});

	it('does not replace loading or error messages during rendering', function () {
		const start = source.indexOf('function renderCard(camId) {');

		const end = source.indexOf('function updateNav(c) {', start);

		assert.ok(start >= 0 && end > start);

		const code = source.slice(start, end);

		for (const state of ['calendar-loading', 'calendar-error', 'day-loading', 'day-error']) {
			assert.ok(code.includes("c.archiveMode === '" + state + "'"), 'Fehlender Schutz: ' + state);
		}
	});

	it('disables previous and next during loading', function () {
		const start = source.indexOf('function updateNav(c) {');

		const end = source.indexOf('function renderAllCards() {', start);

		assert.ok(start >= 0 && end > start);

		const code = source.slice(start, end);

		const context = vm.createContext({});
		vm.runInContext(code, context);

		for (const mode of ['calendar-loading', 'calendar-error', 'day-loading', 'day-error']) {
			const c = {
				archiveMode: mode,
				archiveBtn: { disabled: false },
				olderBtn: { disabled: false },
				newerBtn: { disabled: false },
				currentBtn: { disabled: true },
			};

			context.updateNav(c);

			assert.equal(c.olderBtn.disabled, true);
			assert.equal(c.newerBtn.disabled, true);
			assert.equal(c.currentBtn.disabled, false);
		}
	});
});
