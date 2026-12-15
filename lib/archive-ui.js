'use strict';

const { validateNamespace } = require('./instance-paths');

function escapeHtml(value) {
	return String(value ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * Moves a calendar month by the supplied month offset.
 *
 * @param month Calendar month in YYYY-MM format.
 * @param delta Relative month offset.
 * @returns Resulting calendar month.
 */
function shiftMonth(month, delta) {
	const [year, number] = month.split('-').map(Number);

	const date = new Date(year, number - 1 + delta, 1);

	return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

/**
 * Calculates the layout of a Monday-first calendar month.
 *
 * @param month Calendar month in YYYY-MM format.
 * @returns First-day offset and number of days in the month.
 */
function monthGrid(month) {
	const [year, number] = month.split('-').map(Number);

	const first = new Date(year, number - 1, 1);
	const offset = (first.getDay() + 6) % 7;

	const count = new Date(year, number, 0).getDate();

	return {
		offset,
		count,
	};
}

/**
 * Renders the archive panel for the adapter instance.
 * Camera identifiers are validated and duplicate entries omitted.
 *
 * @param cameras Camera collection.
 * @param enabled Whether the archive panel is enabled.
 * @param namespace Adapter instance namespace; defaults to blink.0.
 * @returns Archive panel markup, or an empty string when unavailable.
 */
function renderArchivePanel(cameras, enabled, namespace = 'blink.0') {
	const basePath = `/${validateNamespace(namespace)}`;
	if (!enabled || !Array.isArray(cameras)) {
		return '';
	}

	const seen = new Set();

	const buttons = cameras
		.filter(camera => {
			const id = String(camera?.id ?? '');

			if (!/^[0-9]{1,20}$/.test(id) || seen.has(id)) {
				return false;
			}

			seen.add(id);
			return true;
		})
		.map(camera => {
			const id = String(camera.id);

			const name = escapeHtml(camera.name || id);

			return `<button type="button" ` + `data-blink-archive-camera="${id}">${name}</button>`;
		})
		.join('');

	if (!buttons) {
		return '';
	}

	return `
<section id="blink-archive-panel">
    <style>
        #blink-archive-panel {
            margin: 0;
            padding: 0;
        }

        #blink-archive-panel .ba-camera-buttons {
            padding: 12px;
        }

        #blink-archive-panel dialog {
            width: min(720px, calc(100% - 32px));
            max-width: 720px;
            max-height: calc(100vh - 40px);
            max-height: calc(100dvh - 40px);
            padding: 20px;
            box-sizing: border-box;
            overflow: auto;
            border: 1px solid #8886;
            border-radius: 14px;
            background: Canvas;
            color: CanvasText;
            color-scheme: light dark;
            box-shadow: 0 16px 70px #0005;
        }

        #blink-archive-panel dialog::backdrop {
            background: rgba(0, 0, 0, .68);
        }

        .blink-archive-tile-button {
            cursor: pointer;
            font: inherit;
            color: inherit;
            background: transparent;
            border: 1px solid #8887;
            border-radius: 7px;
            padding: 8px 12px;
            margin: 4px;
        }

        .blink-archive-tile-button:hover {
            background: #647ab520;
        }

        #blink-archive-panel #ba-title {
            flex: 1;
        }

        #blink-archive-panel #ba-close-x {
            font-size: 22px;
            line-height: 1;
            padding: 5px 10px;
        }

        #blink-archive-panel [hidden] {
            display: none !important;
        }

        #blink-archive-panel button {
            cursor: pointer;
            font: inherit;
            color: inherit;
            background: transparent;
            border: 1px solid #8887;
            border-radius: 7px;
            padding: 8px 12px;
        }

        #blink-archive-panel button:disabled {
            cursor: default;
            opacity: .35;
        }

        #blink-archive-panel .ba-camera-buttons,
        #blink-archive-panel .ba-toolbar {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 8px;
            margin: 10px 0;
        }

        #blink-archive-panel .ba-month {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 10px;
            margin: 12px 0;
        }

        #blink-archive-panel .ba-grid {
            display: grid;
            grid-template-columns:
                repeat(7, minmax(0, 1fr));
            gap: 5px;
        }

        #blink-archive-panel .ba-weekday {
            text-align: center;
            padding: 5px;
            opacity: .7;
            font-size: .85em;
        }

        #blink-archive-panel .ba-day {
            min-width: 0;
            min-height: 48px;
            padding: 4px 1px;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 3px;
        }

        #blink-archive-panel .ba-recorded {
            border-color: #647ab5;
            background: #647ab51c;
            font-weight: bold;
        }

        #blink-archive-panel .ba-count {
            font-size: .75em;
            opacity: .8;
        }

        #blink-archive-panel video {
            display: block;
            width: 100%;
            max-height: 55vh;
            background: #111;
            border-radius: 8px;
        }

        #blink-archive-panel .ba-status {
            margin: 12px 0;
            min-height: 1.4em;
        }

        #blink-archive-panel .ba-position {
            flex: 1;
            text-align: center;
        }
    </style>

    <h2 id="ba-fallback-heading">Archiv</h2>

    <div id="ba-camera-buttons" class="ba-camera-buttons">
        ${buttons}
    </div>


    <dialog id="ba-dialog" aria-labelledby="ba-title">
    <div id="ba-view" hidden>
        <div class="ba-toolbar">

            <strong id="ba-title"></strong>

            <button type="button"
                    id="ba-close-x"
                    aria-label="Archiv schließen"
                    title="Archiv schließen">
                ×
            </button>

            <button type="button"
                    id="ba-back"
                    hidden>
                Kalender
            </button>

            <button type="button" id="ba-close">
                Schließen
            </button>
        </div>

        <div id="ba-status"
             class="ba-status"
             role="status"
             aria-live="polite"></div>

        <div id="ba-calendar" hidden>
            <div class="ba-month">
                <button type="button"
                        id="ba-month-prev"
                        aria-label="Vorheriger Monat">
                    ◀
                </button>

                <strong id="ba-month-label"></strong>

                <button type="button"
                        id="ba-month-next"
                        aria-label="Nächster Monat">
                    ▶
                </button>
            </div>

            <div id="ba-grid" class="ba-grid"></div>
        </div>

        <div id="ba-player" hidden>
            <video id="ba-video"
                   controls
                   playsinline
                   preload="metadata"></video>

            <div class="ba-toolbar">
                <button type="button"
                        id="ba-previous"
                        aria-label="Vorherige Aufnahme">
                    ◀
                </button>

                <span id="ba-position"
                      class="ba-position"></span>

                <button type="button"
                        id="ba-next"
                        aria-label="Nächste Aufnahme">
                    ▶
                </button>
            </div>

            <div id="ba-timestamp"></div>
        </div>
    </div>
</dialog>
</section>
<script src="${basePath}/archive.js" defer></script>
`;
}

function archiveClient(basePath) {
	'use strict';

	const rootElement = globalThis.document.getElementById('blink-archive-panel');

	if (!rootElement) {
		return;
	}

	const root = rootElement;

	/**
	 * Resolve a required element of the archive interface.
	 *
	 * @param {string} id Element ID.
	 * @returns {HTMLElement} Required archive element.
	 */
	function el(id) {
		const element = globalThis.document.getElementById(id);

		if (!element) {
			throw new Error('ARCHIVE_ELEMENT_MISSING');
		}

		return element;
	}

	/**
	 * Resolve and validate a required HTML element type.
	 *
	 * @template {keyof HTMLElementTagNameMap} K
	 * @param {string} id Element ID.
	 * @param {K} tag Required HTML tag name.
	 * @returns {HTMLElementTagNameMap[K]} Validated archive element.
	 */
	function taggedEl(id, tag) {
		const element = el(id);

		if (element.tagName.toLowerCase() !== tag) {
			throw new Error('ARCHIVE_ELEMENT_TYPE_INVALID');
		}

		return /** @type {HTMLElementTagNameMap[K]} */ (element);
	}

	const dialog = taggedEl('ba-dialog', 'dialog');
	const view = el('ba-view');
	const calendar = el('ba-calendar');
	const player = el('ba-player');
	const video = taggedEl('ba-video', 'video');

	const state = {
		camera: '',
		cameraName: '',
		month: '',
		days: /** @type {{date: string, count: number}[]} */ ([]),
		date: '',
		page: 1,
		pages: 0,
		total: 0,
		clips: [],
		index: 0,
		generation: 0,
		controller: /** @type {AbortController | null} */ (null),
		busy: false,
	};

	function status(message) {
		el('ba-status').textContent = message;
	}

	function endpoint(suffix) {
		return `${basePath}/api/cameras/${encodeURIComponent(state.camera)}/archive/${suffix}`;
	}

	function invalidate() {
		state.generation++;

		if (state.controller) {
			state.controller.abort();
			state.controller = null;
		}

		state.busy = false;
	}

	function beginRequest() {
		invalidate();

		state.controller = new AbortController();
		state.busy = true;

		return {
			generation: state.generation,
			signal: state.controller.signal,
		};
	}

	function current(request) {
		return request.generation === state.generation;
	}

	async function getJson(url, request) {
		const response = await fetch(url, {
			credentials: 'same-origin',
			cache: 'no-store',
			signal: request.signal,
		});

		if (!response.ok) {
			throw new Error('ARCHIVE_REQUEST_FAILED');
		}

		return response.json();
	}

	function clearVideo() {
		video.pause();
		video.removeAttribute('src');
		video.load();

		el('ba-position').textContent = '';
		el('ba-timestamp').textContent = '';
	}

	function showCalendar() {
		clearVideo();

		player.hidden = true;
		calendar.hidden = false;
		el('ba-back').hidden = true;

		el('ba-title').textContent = `Archiv · ${state.cameraName}`;

		renderCalendar();
	}

	function renderCalendar() {
		const grid = el('ba-grid');
		grid.replaceChildren();

		const [year, month] = state.month.split('-').map(Number);

		el('ba-month-label').textContent = new Date(year, month - 1, 1).toLocaleDateString('de-DE', {
			month: 'long',
			year: 'numeric',
		});

		const weekdays = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

		for (const day of weekdays) {
			const heading = globalThis.document.createElement('div');

			heading.className = 'ba-weekday';
			heading.textContent = day;

			grid.appendChild(heading);
		}

		const layout = monthGrid(state.month);

		for (let i = 0; i < layout.offset; i++) {
			grid.appendChild(globalThis.document.createElement('div'));
		}

		const counts = new Map(state.days.map(item => [item.date, item.count]));

		for (let day = 1; day <= layout.count; day++) {
			const date = `${state.month}-${String(day).padStart(2, '0')}`;

			const count = counts.get(date) || 0;

			const button = globalThis.document.createElement('button');

			button.type = 'button';
			button.className = 'ba-day';
			button.disabled = count === 0;
			button.textContent = String(day);

			if (count > 0) {
				button.classList.add('ba-recorded');

				button.title = `${count} Aufnahmen`;

				const number = globalThis.document.createElement('span');

				number.className = 'ba-count';
				number.textContent = String(count);

				button.appendChild(number);

				button.addEventListener('click', () => loadDay(date, 1, 0));
			}

			grid.appendChild(button);
		}
	}

	async function openArchive(cameraId, name) {
		invalidate();
		clearVideo();

		state.camera = cameraId;
		state.cameraName = name;
		state.days = [];
		state.date = '';
		state.clips = [];

		view.hidden = false;
		calendar.hidden = true;
		player.hidden = true;
		el('ba-back').hidden = true;

		el('ba-title').textContent = `Archiv · ${name}`;

		status('Archivkalender wird geladen …');

		const request = beginRequest();

		try {
			const data = await getJson(endpoint('calendar'), request);

			if (!current(request)) {
				return;
			}

			if (!Array.isArray(data.days)) {
				throw new Error('INVALID_CALENDAR');
			}

			state.days = data.days.filter(
				item =>
					typeof item.date === 'string' &&
					/^\d{4}-\d{2}-\d{2}$/.test(item.date) &&
					Number.isSafeInteger(item.count) &&
					item.count > 0,
			);

			state.days.sort((a, b) => b.date.localeCompare(a.date));

			const now = new Date();

			state.month = state.days.length
				? state.days[0].date.slice(0, 7)
				: `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, '0')}`;

			showCalendar();

			status(state.days.length ? '' : 'Keine Archivaufnahmen vorhanden.');
		} catch {
			if (current(request)) {
				status('Archivkalender konnte nicht geladen werden.');
			}
		} finally {
			if (current(request)) {
				state.busy = false;
			}
		}
	}

	function updateNavigation() {
		const position = (state.page - 1) * 50 + state.index + 1;

		el('ba-position').textContent = `Aufnahme ${position} / ${state.total}`;

		taggedEl('ba-previous', 'button').disabled = state.busy || position <= 1;

		taggedEl('ba-next', 'button').disabled = state.busy || position >= state.total;
	}

	function showClip(index) {
		const clip = state.clips[index];

		if (!clip) {
			return;
		}

		if (typeof clip.id !== 'string' || !/^[0-9a-f]{64}$/.test(clip.id)) {
			status('Ungültige Aufnahme.');
			return;
		}

		clearVideo();

		state.index = index;

		video.src = endpoint(`video/${encodeURIComponent(clip.id)}`);

		video.load();

		const timestamp = new Date(clip.timestamp);

		el('ba-timestamp').textContent = Number.isFinite(timestamp.getTime()) ? timestamp.toLocaleString('de-DE') : '';

		calendar.hidden = true;
		player.hidden = false;
		el('ba-back').hidden = false;

		updateNavigation();
		status('');
	}

	async function loadDay(date, page, target) {
		if (state.busy) {
			return;
		}

		clearVideo();

		const request = beginRequest();

		calendar.hidden = true;
		player.hidden = true;
		el('ba-back').hidden = false;

		status('Tagesaufnahmen werden geladen …');

		try {
			const data = await getJson(endpoint(`clips?date=${encodeURIComponent(date)}&page=${page}`), request);

			if (!current(request)) {
				return;
			}

			if (
				!Array.isArray(data.clips) ||
				!Number.isSafeInteger(data.total) ||
				!Number.isSafeInteger(data.pages) ||
				data.page !== page ||
				data.pageSize !== 50
			) {
				throw new Error('INVALID_ARCHIVE_PAGE');
			}

			state.date = date;
			state.page = page;
			state.pages = data.pages;
			state.total = data.total;
			state.clips = data.clips;
			state.busy = false;

			if (!state.clips.length) {
				status('Keine Aufnahmen an diesem Tag.');
				return;
			}

			el('ba-title').textContent = `${state.cameraName} · ${date.split('-').reverse().join('.')}`;

			showClip(target < 0 ? state.clips.length - 1 : target);
		} catch {
			if (current(request)) {
				status('Tagesaufnahmen konnten nicht geladen werden.');
			}
		} finally {
			if (current(request)) {
				state.busy = false;

				if (!player.hidden) {
					updateNavigation();
				}
			}
		}
	}

	function navigate(direction) {
		if (state.busy) {
			return;
		}

		const index = state.index + direction;

		if (index >= 0 && index < state.clips.length) {
			showClip(index);
			return;
		}

		const page = state.page + direction;

		if (page >= 1 && page <= state.pages) {
			loadDay(state.date, page, direction < 0 ? -1 : 0);
		}
	}

	function findCameraCard(cameraId) {
		const matches = new Set();

		const cardSelector = 'article.card, .camera-card, .card, article';

		const previewPath = `${basePath}/preview/${cameraId}.jpg`;

		function addCard(element) {
			const card = element.closest(cardSelector);

			if (card && !root.contains(card)) {
				matches.add(card);
			}
		}

		for (const image of globalThis.document.querySelectorAll('img[src], img[data-src]')) {
			for (const attribute of ['src', 'data-src']) {
				const value = image.getAttribute(attribute);

				if (!value) {
					continue;
				}

				try {
					const url = new URL(value, globalThis.window.location.href);

					if (url.pathname === previewPath) {
						addCard(image);
					}
				} catch {
					// Ungueltige Bildadresse ignorieren.
				}
			}
		}

		if (matches.size === 0) {
			for (const element of globalThis.document.querySelectorAll('[data-camera-id], [data-camera], [data-id]')) {
				if (
					[
						element.getAttribute('data-camera-id'),
						element.getAttribute('data-camera'),
						element.getAttribute('data-id'),
					].includes(cameraId)
				) {
					addCard(element);
				}
			}
		}

		return matches.size === 1 ? matches.values().next().value : null;
	}

	const cameraButtons = root.querySelectorAll('[data-blink-archive-camera]');

	let movedButtons = 0;

	cameraButtons.forEach(element => {
		if (element.tagName !== 'BUTTON') {
			return;
		}

		const button = /** @type {HTMLButtonElement} */ (element);

		const cameraId = button.dataset.blinkArchiveCamera;
		const cameraName = button.textContent.trim();

		const card = findCameraCard(cameraId);

		if (card) {
			button.textContent = 'Archiv';
			button.classList.add('blink-archive-tile-button');

			button.setAttribute('aria-label', `Archiv · ${cameraName}`);

			button.title = `Archiv · ${cameraName}`;

			const start = card.querySelector('.live-start');
			const stop = card.querySelector('.live-stop');

			if (start && stop && start.parentElement === stop.parentElement) {
				stop.insertAdjacentElement('afterend', button);
			} else {
				card.appendChild(button);
			}

			movedButtons++;
		}

		button.addEventListener('click', event => {
			event.stopPropagation();

			if (!dialog.open) {
				dialog.showModal();
			}

			void openArchive(cameraId, cameraName);
		});
	});

	if (movedButtons === cameraButtons.length) {
		el('ba-fallback-heading').hidden = true;
		el('ba-camera-buttons').hidden = true;
	}

	el('ba-month-prev').addEventListener('click', () => {
		state.month = shiftMonth(state.month, -1);

		renderCalendar();
	});

	el('ba-month-next').addEventListener('click', () => {
		state.month = shiftMonth(state.month, 1);

		renderCalendar();
	});

	el('ba-previous').addEventListener('click', () => navigate(-1));

	el('ba-next').addEventListener('click', () => navigate(1));

	el('ba-back').addEventListener('click', () => {
		invalidate();
		status('');
		showCalendar();
	});

	function closeArchive() {
		invalidate();
		clearVideo();

		view.hidden = true;
		calendar.hidden = true;
		player.hidden = true;
		status('');

		if (dialog.open) {
			dialog.close();
		}
	}

	el('ba-close').addEventListener('click', closeArchive);

	el('ba-close-x').addEventListener('click', closeArchive);

	dialog.addEventListener('cancel', event => {
		event.preventDefault();
		closeArchive();
	});

	dialog.addEventListener('close', () => {
		if (!dialog.open && !view.hidden) {
			closeArchive();
		}
	});

	video.addEventListener('error', () => {
		if (video.hasAttribute('src')) {
			status('Aufnahme konnte nicht abgespielt werden.');
		}
	});

	globalThis.window.addEventListener('pagehide', () => {
		invalidate();
		video.pause();
	});
}

/**
 * Builds the browser script for archive calendar interaction.
 *
 * @param namespace Adapter instance namespace; defaults to blink.0.
 * @returns Browser JavaScript using the validated instance path.
 */
function archiveScript(namespace = 'blink.0') {
	return [
		"'use strict';",
		shiftMonth.toString(),
		monthGrid.toString(),
		`(${archiveClient.toString()})(${JSON.stringify(`/${validateNamespace(namespace)}`)});`,
	].join('\n');
}

module.exports = {
	shiftMonth,
	monthGrid,
	renderArchivePanel,
	archiveScript,
};
