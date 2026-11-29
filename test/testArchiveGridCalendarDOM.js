'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const jsdom = require('jsdom');

describe('Blink archive grid calendar DOM', function () {
	let code;

	before(function () {
		const source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;

		const start = source.indexOf('function archiveMonthLabel(');

		const end = source.indexOf('function returnToArchiveCalendar(', start);

		assert.ok(start >= 0, 'Kalenderanfang fehlt');
		assert.ok(end > start, 'Kalenderende fehlt');

		code = source.slice(start, end);
		new vm.Script(code);
	});

	function environment(days, month = '2026-11') {
		const document = jsdom.jsdom('<!DOCTYPE html><html><body></body></html>');

		const calls = [];

		function camera(id, name, archiveDays) {
			const contentHost = document.createElement('div');
			document.body.appendChild(contentHost);

			return {
				name,
				archiveMode: 'calendar',
				archiveMonth: month,
				archiveDays,
				contentHost,
				label: document.createElement('div'),
				archiveIdx: null,
				pickIdx: null,
			};
		}

		const cards = {
			1419627: camera('1419627', 'Carport', days),
			1419628: camera('1419628', 'Eingang', [{ date: '2026-11-15', count: 7 }]),
		};

		const context = vm.createContext({
			document,
			cards,
			UI_LANG: 'de',
			Date,
			Map,
			Number,
			String,
			t: value => value,
			clearContent(c) {
				while (c.contentHost.firstChild) {
					c.contentHost.removeChild(c.contentHost.firstChild);
				}
			},
			updateNav() {},
			openArchiveDay(id, date) {
				calls.push({ id, date });
			},
		});

		vm.runInContext(code, context);

		function calendar(id = '1419627') {
			return cards[id].contentHost.querySelector('.archive-calendar');
		}

		function buttons(id = '1419627') {
			const root = calendar(id);
			assert.ok(root, 'Kalender nicht gerendert');

			return Array.from(root.querySelectorAll('button'));
		}

		function dayButton(day, id = '1419627') {
			// The first two buttons control the month.
			const candidates = buttons(id).slice(2);

			const button = candidates.find(
				item => item.firstChild && item.firstChild.nodeType === 3 && item.firstChild.nodeValue === String(day),
			);

			assert.ok(button, 'Kalendertag fehlt: ' + day);
			return button;
		}

		function close() {
			if (document.defaultView && typeof document.defaultView.close === 'function') {
				document.defaultView.close();
			}
		}

		return {
			document,
			cards,
			calls,
			context,
			calendar,
			buttons,
			dayButton,
			close,
		};
	}

	it('renders November 2026 with 30 days', function () {
		const env = environment([{ date: '2026-11-27', count: 12 }]);

		try {
			env.context.renderArchiveCalendar('1419627');

			assert.ok(env.calendar());
			assert.equal(env.buttons().length, 32);

			assert.match(env.calendar().textContent, /November 2026/i);

			assert.equal(env.cards['1419627'].label.textContent, 'Archive · Carport');
		} finally {
			env.close();
		}
	});

	it('enables recorded days and disables empty days', function () {
		const env = environment([
			{ date: '2026-11-27', count: 12 },
			{ date: '2026-11-28', count: 3 },
		]);

		try {
			env.context.renderArchiveCalendar('1419627');

			assert.equal(env.dayButton(26).disabled, true);
			assert.equal(env.dayButton(27).disabled, false);
			assert.equal(env.dayButton(28).disabled, false);

			assert.match(env.dayButton(27).textContent, /12/);
		} finally {
			env.close();
		}
	});

	it('navigates between months and across years', function () {
		const env = environment([], '2026-12');

		try {
			env.context.renderArchiveCalendar('1419627');

			env.buttons()[1].click();

			assert.equal(env.cards['1419627'].archiveMonth, '2027-01');

			assert.match(env.calendar().textContent, /Januar 2027/i);

			env.buttons()[0].click();

			assert.equal(env.cards['1419627'].archiveMonth, '2026-12');
		} finally {
			env.close();
		}
	});

	it('opens the selected recorded day', function () {
		const env = environment([{ date: '2026-11-27', count: 12 }]);

		try {
			env.context.renderArchiveCalendar('1419627');

			env.dayButton(27).click();
			env.dayButton(26).click();

			assert.equal(env.calls.length, 1);

			assert.equal(env.calls[0].id, '1419627');

			assert.equal(env.calls[0].date, '2026-11-27');
		} finally {
			env.close();
		}
	});

	it('supports empty months and leap years', function () {
		const env = environment([], '2028-02');

		try {
			env.context.renderArchiveCalendar('1419627');

			assert.equal(env.buttons().length, 31);
			assert.equal(env.dayButton(29).disabled, true);

			env.cards['1419627'].archiveMonth = '2027-02';
			env.context.renderArchiveCalendar('1419627');

			assert.equal(env.buttons().length, 30);
		} finally {
			env.close();
		}
	});

	it('keeps archive dates separate for each camera', function () {
		const env = environment([{ date: '2026-11-27', count: 12 }]);

		try {
			env.context.renderArchiveCalendar('1419627');
			env.context.renderArchiveCalendar('1419628');

			assert.equal(env.dayButton(27, '1419627').disabled, false);

			assert.equal(env.dayButton(27, '1419628').disabled, true);

			assert.equal(env.dayButton(15, '1419628').disabled, false);

			env.dayButton(15, '1419628').click();

			assert.equal(env.calls.length, 1);
			assert.equal(env.calls[0].id, '1419628');
			assert.equal(env.calls[0].date, '2026-11-15');
		} finally {
			env.close();
		}
	});
});
