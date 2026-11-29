'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const jsdom = require('jsdom');

describe('Blink archive grid camera card integration', function () {
	let code;

	before(function () {
		const source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;

		const a = source.indexOf('const GRID_HTML = ');
		const b = source.indexOf('\nfunction buildHTML(', a);

		assert.ok(a >= 0 && b > a);

		const html = vm.runInNewContext(source.slice(a, b) + '\nGRID_HTML;', {});

		const doc = jsdom.jsdom(html);

		try {
			const inline = Array.from(doc.querySelectorAll('script')).filter(el => !el.src && el.textContent.trim());

			assert.equal(inline.length, 1);

			const browser = inline[0].textContent;

			function extract(start, end) {
				const x = browser.indexOf(start);
				const y = browser.indexOf(end, x + start.length);

				assert.ok(x >= 0, 'Start fehlt: ' + start);
				assert.ok(y > x, 'Ende fehlt: ' + end);

				return browser.slice(x, y);
			}

			code = [
				extract('async function loadArchiveCalendar(', 'function buildCard(cam) {'),
				extract('function buildCard(cam) {', 'function updateLiveButtons() {'),
				extract('function renderCard(camId) {', 'function updateNav(c) {'),
				extract('function updateNav(c) {', 'function renderAllCards() {'),
			].join('\n');

			new vm.Script(code);
		} finally {
			if (doc.defaultView) doc.defaultView.close();
		}
	});

	function environment() {
		const document = jsdom.jsdom('<!DOCTYPE html><html><body>' + '<div id="grid"></div>' + '</body></html>');

		// jsdom 6.5.1 does not implement HTMLElement.dataset.
		// Add a minimal compatible implementation for this test.
		const originalCreateElement = document.createElement.bind(document);

		document.createElement = function (tagName) {
			const element = originalCreateElement(tagName);

			if (typeof element.dataset === 'undefined') {
				Object.defineProperty(element, 'dataset', {
					configurable: true,
					value: new Proxy(
						{},
						{
							get(target, property) {
								if (typeof property !== 'string') {
									return undefined;
								}

								const name = 'data-' + property.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());

								return element.getAttribute(name) || undefined;
							},
							set(target, property, value) {
								if (typeof property !== 'string') {
									return false;
								}

								const name = 'data-' + property.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());

								element.setAttribute(name, String(value));
								return true;
							},
						},
					),
				});
			}

			return element;
		};

		const cards = {};
		const requests = [];

		const grid = document.getElementById('grid');

		const calendarResponse = {
			days: [
				{ date: '2026-11-27', count: 2 },
				{ date: '2026-11-28', count: 1 },
			],
		};

		const clipsResponse = {
			page: 1,
			pages: 1,
			total: 2,
			clips: [
				{
					file: '/archive/test-video-1.mp4',
					timestamp: '2026-11-27T21:03:45.000Z',
				},
				{
					file: '/archive/test-video-2.mp4',
					timestamp: '2026-11-27T20:03:45.000Z',
				},
			],
		};

		const context = vm.createContext({
			document,
			window: document.defaultView,
			cards,
			$grid: grid,
			UI_LANG: 'de',
			HISTORY_SIZE: 50,
			Date,
			Map,
			Number,
			String,
			encodeURIComponent,
			console,
			t: key => key,
			updateLiveButtons() {},
			clearContent(c) {
				while (c.contentHost.firstChild) {
					c.contentHost.removeChild(c.contentHost.firstChild);
				}
			},
			setEmpty(c, message, error) {
				while (c.contentHost.firstChild) {
					c.contentHost.removeChild(c.contentHost.firstChild);
				}

				const item = document.createElement('div');
				item.className = 'cam-empty';
				item.textContent = message + (error ? ': ' + error : '');

				c.contentHost.appendChild(item);
				c.currentMode = 'empty';
				c.clipUrl = null;
			},
			buildUrl(file) {
				return file || null;
			},
			formatArchiveTs() {
				return '';
			},
			formatTs() {
				return '27.11.2026';
			},
			relativeTime() {
				return '';
			},
			isVideoValid(value) {
				return Boolean(value);
			},
			fetch: async url => {
				requests.push(url);

				if (url.startsWith('/archive/calendar?')) {
					return {
						ok: true,
						json: async () => calendarResponse,
					};
				}

				if (url.startsWith('/archive/clips?')) {
					return {
						ok: true,
						json: async () => clipsResponse,
					};
				}

				throw new Error('Unbekannte URL: ' + url);
			},
		});

		if (document.defaultView && document.defaultView.HTMLMediaElement) {
			document.defaultView.HTMLMediaElement.prototype.load = function () {};
		}

		vm.runInContext(code, context);

		context.buildCard({
			id: '1419627',
			name: 'Carport',
			archive: [],
			liveCapable: false,
		});

		const camera = cards['1419627'];

		assert.ok(camera, 'Kamerakarte wurde nicht erstellt');

		function close() {
			if (document.defaultView && typeof document.defaultView.close === 'function') {
				document.defaultView.close();
			}
		}

		return {
			document,
			camera,
			context,
			requests,
			close,
		};
	}

	async function flush() {
		await new Promise(resolve => setImmediate(resolve));
	}

	it('opens the calendar through the real Archive button', async function () {
		const env = environment();

		try {
			env.camera.archiveBtn.click();
			await flush();

			assert.equal(env.requests.length, 1);
			assert.match(env.requests[0], /\/archive\/calendar\?camera=1419627/);

			assert.equal(env.camera.archiveMode, 'calendar');

			const calendar = env.camera.contentHost.querySelector('.archive-calendar');

			assert.ok(calendar, 'Kalender fehlt in Kamerakarte');

			assert.match(calendar.textContent, /November 2026/i);

			assert.equal(env.camera.archiveDays.length, 2);
		} finally {
			env.close();
		}
	});

	it('loads a day and renders its first archived video', async function () {
		const env = environment();

		try {
			env.camera.archiveBtn.click();
			await flush();

			const buttons = Array.from(env.camera.contentHost.querySelectorAll('.archive-calendar button'));

			const day27 = buttons.find(
				button => button.firstChild && button.firstChild.nodeType === 3 && button.firstChild.nodeValue === '27',
			);

			assert.ok(day27, '27. November nicht gefunden');

			day27.click();
			await flush();

			assert.equal(env.requests.length, 2);
			assert.match(env.requests[1], /date=2026-11-27/);

			assert.equal(env.camera.archiveDate, '2026-11-27');
			assert.equal(env.camera.archiveIdx, 0);
			assert.equal(env.camera.archiveBtn.textContent, 'Kalender');

			const video = env.camera.contentHost.querySelector('video');
			assert.ok(video, 'Videoplayer fehlt');

			const videoSource = video.querySelector('source');
			assert.ok(videoSource);
			assert.match(videoSource.getAttribute('src'), /test-video-1\.mp4/);
		} finally {
			env.close();
		}
	});

	it('returns to calendar and then to Current', async function () {
		const env = environment();

		try {
			env.camera.archiveBtn.click();
			await flush();

			const buttons = Array.from(env.camera.contentHost.querySelectorAll('.archive-calendar button'));

			const day27 = buttons.find(
				button => button.firstChild && button.firstChild.nodeType === 3 && button.firstChild.nodeValue === '27',
			);

			day27.click();
			await flush();

			env.camera.archiveBtn.click();

			assert.equal(env.camera.archiveMode, 'calendar');
			assert.equal(env.camera.archiveDate, null);

			assert.ok(env.camera.contentHost.querySelector('.archive-calendar'));

			assert.equal(env.requests.length, 2, 'Rueckkehr zum Kalender darf keine neue HTTP-Anfrage ausloesen');

			env.camera.currentBtn.click();

			assert.equal(env.camera.archiveMode, null);
			assert.equal(env.camera.archiveIdx, null);
			assert.equal(env.camera.archiveBtn.textContent, 'Archive');
		} finally {
			env.close();
		}
	});
});
