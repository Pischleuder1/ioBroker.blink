'use strict';

const { validateNamespace } = require('./instance-paths');

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');

const HISTORY_SIZE = 10;

function validCamera(id) {
	return /^[0-9]{1,20}$/.test(id);
}

function validSlot(slot) {
	return Number.isInteger(slot) && slot >= 0 && slot < HISTORY_SIZE;
}

async function withRoot(root, callback) {
	if (!path.isAbsolute(root)) {
		throw new Error('INVALID_HISTORY_ROOT');
	}

	root = path.resolve(root);

	if (root === '/' || (await fsp.realpath(root)) !== root) {
		throw new Error('INVALID_HISTORY_ROOT');
	}

	const handle = await fsp.open(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);

	try {
		const pinned = `/proc/self/fd/${handle.fd}`;

		if ((await fsp.realpath(pinned)) !== root) {
			throw new Error('HISTORY_ROOT_CHANGED');
		}

		return await callback(pinned);
	} finally {
		await handle.close();
	}
}

async function ensureStable(root, cameraId) {
	const prefix = `.blink-history-backup-${cameraId}-`;

	const entries = await fsp.readdir(root);

	if (entries.some(name => name.startsWith(prefix))) {
		throw new Error('HISTORY_UPDATE_IN_PROGRESS');
	}
}

async function readMetadata(readState, cameraId, slot, namespace) {
	const base = `${validateNamespace(namespace)}.cameras.${cameraId}.video.history.${slot}.`;

	const values = await Promise.all(['file', 'timestamp', 'id', 'source'].map(key => readState(base + key)));

	const [file, timestamp, id, source] = values.map(state => state?.val);

	const expected = `${cameraId}_history_${slot}.mp4`;

	if (
		typeof file !== 'string' ||
		path.basename(file) !== expected ||
		typeof id !== 'string' ||
		!id.trim() ||
		typeof timestamp !== 'string' ||
		!Number.isFinite(Date.parse(timestamp))
	) {
		return null;
	}

	return {
		file: expected,
		timestamp,
		id,
		source: ['cloud', 'local_storage'].includes(source) ? source : '',
	};
}

function clipIdentity(cameraId, slot, metadata, stat) {
	return crypto
		.createHash('sha256')
		.update(JSON.stringify([cameraId, slot, metadata, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]))
		.digest('hex');
}

function sameStat(a, b) {
	return (
		a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
	);
}

async function openSlot(root, cameraId, slot, readState, namespace) {
	if (!validCamera(cameraId) || !validSlot(slot)) {
		throw new Error('INVALID_HISTORY_SLOT');
	}

	await ensureStable(root, cameraId);

	const metadata = await readMetadata(readState, cameraId, slot, namespace);

	if (!metadata) {
		return null;
	}

	// Ausschliesslich der feste, kamerabezogene Dateiname.
	// Der Datenpunkt selbst bestimmt niemals den Zugriffspfad.
	const filename = path.join(root, metadata.file);

	let handle;

	try {
		const before = await fsp.lstat(filename);

		if (!before.isFile() || before.size < 32 || before.size > 256 * 1024 * 1024) {
			return null;
		}

		handle = await fsp.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);

		const stat = await handle.stat();

		const confirmed = await readMetadata(readState, cameraId, slot, namespace);

		await ensureStable(root, cameraId);

		if (
			!stat.isFile() ||
			!sameStat(before, stat) ||
			!sameStat(stat, await handle.stat()) ||
			JSON.stringify(metadata) !== JSON.stringify(confirmed)
		) {
			await handle.close();
			return null;
		}

		return {
			handle,
			size: stat.size,
			id: clipIdentity(cameraId, slot, metadata, stat),
			slot,
			timestamp: metadata.timestamp,
			source: metadata.source,
		};
	} catch (error) {
		if (handle) {
			await handle.close().catch(() => {});
		}

		if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) {
			return null;
		}

		throw error;
	}
}

/**
 * Lists validated history clips for the selected camera.
 *
 * @param root History storage root.
 * @param cameraId Camera identifier.
 * @param readState Callback for reading adapter states.
 * @param namespace Blink instance namespace.
 */
async function listHistory(root, cameraId, readState, namespace = 'blink.0') {
	validateNamespace(namespace);
	if (!validCamera(cameraId)) {
		throw new Error('INVALID_CAMERA_ID');
	}

	return withRoot(root, async pinned => {
		await ensureStable(pinned, cameraId);

		const clips = [];

		for (let slot = 0; slot < HISTORY_SIZE; slot++) {
			const clip = await openSlot(pinned, cameraId, slot, readState, namespace);

			if (!clip) {
				continue;
			}

			try {
				clips.push({
					id: clip.id,
					slot: clip.slot,
					timestamp: clip.timestamp,
					source: clip.source,
				});
			} finally {
				await clip.handle.close();
			}
		}

		await ensureStable(pinned, cameraId);

		return clips;
	});
}

/**
 * Opens a history clip after validating its slot and identity.
 *
 * @param root History storage root.
 * @param cameraId Camera identifier.
 * @param slot History slot index.
 * @param id Expected history clip identifier.
 * @param readState Callback for reading adapter states.
 * @param namespace Blink instance namespace.
 */
async function openHistory(root, cameraId, slot, id, readState, namespace = 'blink.0') {
	validateNamespace(namespace);
	if (!/^[0-9a-f]{64}$/.test(id)) {
		throw new Error('INVALID_HISTORY_ID');
	}

	return withRoot(root, async pinned => {
		const clip = await openSlot(pinned, cameraId, slot, readState, namespace);

		if (!clip) {
			return null;
		}

		if (clip.id !== id) {
			await clip.handle.close();
			return null;
		}

		return clip;
	});
}

function json(res, code, body) {
	if (res.destroyed || res.writableEnded) {
		return;
	}

	res.writeHead(code, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'private, no-store',
		'X-Content-Type-Options': 'nosniff',
	});

	res.end(JSON.stringify(body));
}

/**
 * Handles authorized instance-specific native history requests.
 *
 * @param {object} options History request context.
 * @param options.req Incoming HTTP request.
 * @param options.res HTTP response.
 * @param options.kind Requested history operation.
 * @param options.root History storage root.
 * @param options.authorize Request authorization callback.
 * @param options.isActive Extension availability callback.
 * @param options.isKnownCamera Camera validation callback.
 * @param options.readState Callback for reading adapter states.
 * @param {string} [options.namespace] Blink instance namespace; defaults to blink.0.
 */
async function handleHistory({
	req,
	res,
	kind,
	root,
	authorize,
	isActive,
	isKnownCamera,
	readState,
	namespace = 'blink.0',
}) {
	try {
		if (!authorize()) {
			return;
		}

		if (!isActive()) {
			return json(res, 503, {
				error: 'HISTORY_UNAVAILABLE',
			});
		}

		const cameraId = String(req.params?.cameraId || '');

		if (!validCamera(cameraId)) {
			return json(res, 400, {
				error: 'INVALID_CAMERA_ID',
			});
		}

		if (!(await isKnownCamera(cameraId))) {
			return json(res, 404, {
				error: 'CAMERA_NOT_FOUND',
			});
		}

		if (req.aborted || res.destroyed) {
			return;
		}

		if (kind === 'list') {
			const clips = await listHistory(root, cameraId, readState, namespace);

			if (!isActive()) {
				return json(res, 503, {
					error: 'HISTORY_UNAVAILABLE',
				});
			}

			return json(res, 200, { clips });
		}

		const rawSlot = String(req.params?.slot ?? '');
		const id = String(req.params?.clipId || '');

		if (kind !== 'video' || !/^[0-9]$/.test(rawSlot) || !/^[0-9a-f]{64}$/.test(id)) {
			return json(res, 400, {
				error: 'INVALID_HISTORY_REQUEST',
			});
		}

		const { parseRange } = require('./archive-http');

		const clip = await openHistory(root, cameraId, Number(rawSlot), id, readState, namespace);

		if (!clip) {
			return json(res, 404, {
				error: 'HISTORY_CLIP_CHANGED',
			});
		}

		try {
			if (req.aborted || res.destroyed) {
				return;
			}

			if (!isActive()) {
				return json(res, 503, {
					error: 'HISTORY_UNAVAILABLE',
				});
			}

			const range = parseRange(req.headers.range, clip.size);

			if (!range) {
				res.writeHead(416, {
					'Content-Range': `bytes */${clip.size}`,
					'Cache-Control': 'private, no-store',
				});

				res.end();
				return;
			}

			const headers = {
				'Content-Type': 'video/mp4',
				'Content-Length': range.end - range.start + 1,
				'Accept-Ranges': 'bytes',
				'Cache-Control': 'private, no-store',
				'X-Content-Type-Options': 'nosniff',
			};

			if (range.partial) {
				headers['Content-Range'] = `bytes ${range.start}-${range.end}/${clip.size}`;
			}

			res.writeHead(range.partial ? 206 : 200, headers);

			await pipeline(
				clip.handle.createReadStream({
					start: range.start,
					end: range.end,
					autoClose: false,
				}),
				res,
			);
		} finally {
			await clip.handle.close().catch(() => {});
		}
	} catch {
		if (res.headersSent) {
			res.destroy();
		} else {
			json(res, 503, {
				error: 'HISTORY_UNAVAILABLE',
			});
		}
	}
}

/**
 * Renders native history controls for a validated camera identifier.
 *
 * @param cameraId Camera identifier.
 */
function renderHistoryControls(cameraId) {
	cameraId = String(cameraId);

	if (!validCamera(cameraId)) {
		return '';
	}

	return `
    <section class="blink-history"
             data-history-camera="${cameraId}"
             hidden>

        <div class="bh-media" hidden>
            <video controls playsinline
                   preload="metadata"></video>
        </div>

        <button type="button"
                class="bh-older"
                title="Ältere Aufnahme"
                aria-label="Ältere Aufnahme">
            &#8249;
        </button>

        <button type="button"
                class="bh-newer"
                title="Neuere Aufnahme"
                aria-label="Neuere Aufnahme"
                disabled>
            &#8250;
        </button>

        <div class="bh-information" hidden>
            <span class="bh-position"></span>
            <span class="bh-time"></span>
            <span class="bh-source"></span>
            <span class="bh-relative"></span>
        </div>

        <div class="bh-message"
             role="status"
             aria-live="polite"
             hidden></div>

    </section>`;
}

function historyClient(basePath) {
	'use strict';

	const timestampListeners = new Map();

	function relativeTime(value) {
		const timestamp = Date.parse(value);

		if (!Number.isFinite(timestamp)) {
			return '';
		}

		const seconds = Math.floor((Date.now() - timestamp) / 1000);

		if (seconds < -60) {
			return '';
		}

		if (seconds < 60) {
			return 'gerade eben';
		}

		const minutes = Math.floor(seconds / 60);

		if (minutes < 60) {
			return minutes === 1 ? 'vor 1 Minute' : `vor ${minutes} Minuten`;
		}

		const hours = Math.floor(minutes / 60);

		if (hours < 24) {
			return hours === 1 ? 'vor 1 Stunde' : `vor ${hours} Stunden`;
		}

		const days = Math.floor(hours / 24);

		return days === 1 ? 'vor 1 Tag' : `vor ${days} Tagen`;
	}

	for (const rootElement of globalThis.document.querySelectorAll('.blink-history[data-history-camera]')) {
		if (rootElement.tagName !== 'SECTION') {
			continue;
		}

		const root = /** @type {HTMLElement} */ (rootElement);
		const cameraId = root.dataset.historyCamera;

		if (typeof cameraId !== 'string' || !/^[0-9]{1,20}$/.test(cameraId)) {
			continue;
		}

		const cardElement = root.closest('article.card');

		if (!cardElement) {
			continue;
		}

		const card = cardElement;

		// Eindeutige Zuordnung zur vorhandenen Vorschau.
		const previewPath = `${basePath}/preview/${cameraId}.jpg`;

		const images = Array.from(card.querySelectorAll('img')).filter(image => {
			return ['src', 'data-src'].some(attribute => {
				const value = image.getAttribute(attribute);

				if (!value) {
					return false;
				}

				try {
					return new URL(value, globalThis.window.location.href).pathname === previewPath;
				} catch {
					return false;
				}
			});
		});

		if (images.length !== 1) {
			continue;
		}

		const image = images[0];
		const host = image.parentElement;

		if (!host || host === card) {
			continue;
		}

		// Vorhandenen LiveView-Player nicht verschieben.
		const liveVideos = Array.from(card.querySelectorAll('video')).filter(video => !root.contains(video));

		const start = card.querySelector('.live-start');
		const stop = card.querySelector('.live-stop');

		if (globalThis.getComputedStyle(host).position === 'static') {
			host.classList.add('bh-preview-host');
		}

		host.appendChild(root);

		const get = selector => root.querySelector(selector);

		const media = get('.bh-media');
		const video = get('video');

		const older = get('.bh-older');
		const newer = get('.bh-newer');

		const info = get('.bh-information');
		const message = get('.bh-message');

		const endpoint = `${basePath}/api/cameras/${cameraId}/history`;

		let clips = [];
		let index = -1;
		let controller = null;
		let generation = 0;
		let busy = false;
		let latestTimestamp = null;

		function paintTime(timestamp) {
			const date = new Date(timestamp);

			get('.bh-time').textContent =
				timestamp && Number.isFinite(date.getTime())
					? date.toLocaleString('de-DE', {
							day: '2-digit',
							month: '2-digit',
							year: '2-digit',
							hour: '2-digit',
							minute: '2-digit',
						})
					: '';

			get('.bh-relative').textContent = timestamp ? relativeTime(timestamp) : '';
		}

		function showCurrentTimestamp() {
			if (index >= 0) {
				return;
			}

			get('.bh-position').textContent = 'Aktuell';
			get('.bh-source').textContent = '';

			paintTime(latestTimestamp);

			info.hidden = !latestTimestamp;
		}

		timestampListeners.set(cameraId, timestamp => {
			if (timestamp !== undefined) {
				latestTimestamp = timestamp;
			}

			if (index < 0) {
				showCurrentTimestamp();
			} else {
				paintTime(clips[index]?.timestamp);
			}
		});

		function status(text) {
			message.textContent = text;
			message.hidden = !text;
		}

		function clearVideo() {
			video.pause();
			video.removeAttribute('src');
			video.load();
			media.hidden = true;
		}

		function updateNavigation() {
			older.disabled = busy || (index >= 0 && index >= clips.length - 1);

			newer.disabled = !busy && index < 0;
		}

		function closeHistory() {
			generation++;

			if (controller) {
				controller.abort();
				controller = null;
			}

			busy = false;
			index = -1;
			clips = [];

			clearVideo();

			showCurrentTimestamp();

			status('');
			updateNavigation();
		}

		function liveIsActive() {
			if (stop && stop.tagName === 'BUTTON' && !(/** @type {HTMLButtonElement} */ (stop).disabled)) {
				return true;
			}

			return liveVideos.some(
				element =>
					!element.hidden &&
					element.getClientRects().length > 0 &&
					globalThis.getComputedStyle(element).display !== 'none' &&
					globalThis.getComputedStyle(element).visibility !== 'hidden',
			);
		}

		function synchronizeLive() {
			if (liveIsActive()) {
				if (!root.hidden) {
					closeHistory();
					root.hidden = true;
				}
			} else {
				root.hidden = false;
			}
		}

		function showClip(position) {
			const clip = clips[position];

			if (!clip || liveIsActive()) {
				return;
			}

			if (!Number.isInteger(clip.slot) || clip.slot < 0 || clip.slot > 9 || !/^[0-9a-f]{64}$/.test(clip.id)) {
				status('Ungültige Aufnahme.');
				return;
			}

			clearVideo();

			index = position;

			video.src = `${endpoint}/${clip.slot}/${clip.id}`;

			media.hidden = false;

			get('.bh-position').textContent = `${index + 1} / ${clips.length}`;

			paintTime(clip.timestamp);

			get('.bh-source').textContent =
				clip.source === 'cloud' ? 'Cloud' : clip.source === 'local_storage' ? 'Lokal' : '';

			info.hidden = false;

			video.load();

			status('');
			updateNavigation();
		}

		async function loadHistory() {
			if (busy || liveIsActive()) {
				return;
			}

			generation++;

			const requestId = generation;

			controller = new AbortController();

			busy = true;

			status('Aufnahmen werden geladen …');
			updateNavigation();

			try {
				const response = await fetch(endpoint, {
					credentials: 'same-origin',
					cache: 'no-store',
					signal: controller.signal,
				});

				if (!response.ok) {
					throw new Error('HISTORY_FAILED');
				}

				const data = await response.json();

				if (requestId !== generation || liveIsActive()) {
					return;
				}

				if (!Array.isArray(data.clips)) {
					throw new Error('INVALID_HISTORY');
				}

				clips = data.clips
					.filter(
						clip =>
							Number.isInteger(clip?.slot) &&
							clip.slot >= 0 &&
							clip.slot <= 9 &&
							/^[0-9a-f]{64}$/.test(clip.id),
					)
					.slice(0, 10);

				if (!clips.length) {
					status('Keine Aufnahmen vorhanden.');
					return;
				}

				busy = false;

				showClip(0);
			} catch {
				if (requestId === generation) {
					status('Aufnahmen nicht verfügbar.');
				}
			} finally {
				if (requestId === generation) {
					busy = false;
					controller = null;
					updateNavigation();
				}
			}
		}

		older.addEventListener('click', event => {
			event.stopPropagation();

			if (busy || liveIsActive()) {
				return;
			}

			if (index < 0) {
				void loadHistory();
			} else if (index < clips.length - 1) {
				showClip(index + 1);
			}
		});

		newer.addEventListener('click', event => {
			event.stopPropagation();

			if (busy || index <= 0) {
				closeHistory();
			} else {
				showClip(index - 1);
			}
		});

		video.addEventListener('error', () => {
			if (video.hasAttribute('src')) {
				status('Aufnahme nicht mehr verfügbar.');
			}
		});

		start?.addEventListener('click', closeHistory);

		function synchronizeCaption() {
			for (const element of card.querySelectorAll('div, span, p, small, label')) {
				if (root.contains(element)) {
					continue;
				}

				const obsolete = element.children.length === 0 && element.textContent.trim() === 'Letzte Aufnahme';

				if (element.classList.contains('bh-obsolete-caption') !== obsolete) {
					element.classList.toggle('bh-obsolete-caption', obsolete);
				}
			}
		}

		synchronizeCaption();

		const captionObserver = new globalThis.MutationObserver(synchronizeCaption);

		captionObserver.observe(card, {
			subtree: true,
			childList: true,
			characterData: true,
		});

		const observer = new globalThis.MutationObserver(synchronizeLive);

		for (const element of [...liveVideos, start, stop].filter(element => element !== null)) {
			observer.observe(element, {
				attributes: true,
				attributeFilter: ['hidden', 'style', 'class', 'disabled', 'src'],
			});
		}

		globalThis.window.addEventListener(
			'pagehide',
			() => {
				observer.disconnect();
				captionObserver.disconnect();
				closeHistory();
			},
			{ once: true },
		);

		updateNavigation();
		synchronizeLive();
	}

	let refreshPending = false;
	let refreshController = null;
	let stopped = false;

	async function refreshTimestamps() {
		// Relative Zeit auch bei Netzwerkfehlern aktualisieren.
		for (const listener of timestampListeners.values()) {
			listener(undefined);
		}

		if (stopped || refreshPending || globalThis.document.hidden || !timestampListeners.size) {
			return;
		}

		refreshPending = true;
		refreshController = new AbortController();

		try {
			const response = await fetch(`${basePath}/api/history/latest`, {
				credentials: 'same-origin',
				cache: 'no-store',
				signal: refreshController.signal,
			});

			if (!response.ok) {
				return;
			}

			const data = await response.json();

			if (stopped || !data.timestamps || typeof data.timestamps !== 'object') {
				return;
			}

			for (const [id, listener] of timestampListeners) {
				const value = data.timestamps[id];

				const timestamp = typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;

				listener(timestamp);
			}
		} catch {
			// Bestehende Anzeige bei kurzzeitigem
			// Netzwerkfehler beibehalten.
		} finally {
			refreshPending = false;
			refreshController = null;
		}
	}

	void refreshTimestamps();

	const refreshTimer = globalThis.window.setInterval(refreshTimestamps, 60000);

	function visibilityChanged() {
		if (!globalThis.document.hidden) {
			void refreshTimestamps();
		}
	}

	globalThis.document.addEventListener('visibilitychange', visibilityChanged);

	globalThis.window.addEventListener(
		'pagehide',
		() => {
			stopped = true;

			globalThis.window.clearInterval(refreshTimer);

			if (refreshController) {
				refreshController.abort();
			}

			globalThis.document.removeEventListener('visibilitychange', visibilityChanged);
		},
		{ once: true },
	);
}

function historyScript(namespace = 'blink.0') {
	return `(${historyClient.toString()})(${JSON.stringify(`/${validateNamespace(namespace)}`)});`;
}

/**
 * Renders instance-specific history interface assets.
 *
 * @param namespace Blink instance namespace.
 */
function historyAssets(namespace = 'blink.0') {
	const basePath = `/${validateNamespace(namespace)}`;
	return `
<style>
.bh-preview-host {
    position: relative;
}

.blink-history {
    position: absolute;
    inset: 0;
    z-index: 5;
    padding: 0;
    margin: 0;
    pointer-events: none;
}

.blink-history[hidden],
.blink-history [hidden] {
    display: none !important;
}

.blink-history .bh-media {
    position: absolute;
    inset: 0;
    background: #111;
    pointer-events: auto;
}

.blink-history .bh-media video {
    display: block;
    width: 100%;
    height: 100%;
    max-height: none;
    object-fit: contain;
    background: #111;
}

.blink-history button {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    z-index: 2;
    width: 36px;
    height: 52px;
    padding: 0;
    border: 0;
    border-radius: 7px;
    background: rgba(0,0,0,.48);
    color: #fff;
    font: 36px/1 Arial, sans-serif;
    cursor: pointer;
    pointer-events: auto;
    transition: background .15s, opacity .15s;
}

.blink-history button:hover {
    background: rgba(0,0,0,.8);
}

.blink-history button:disabled {
    opacity: .25;
    cursor: default;
}

.blink-history button:focus-visible {
    outline: 2px solid white;
    outline-offset: -3px;
}

.blink-history .bh-older {
    left: 6px;
}

.blink-history .bh-newer {
    right: 6px;
}

.blink-history .bh-information {
    position: absolute;
    top: 8px;
    left: 50%;
    transform: translateX(-50%);
    max-width: 90%;
    z-index: 3;
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 7px;
    padding: 5px 9px;
    border-radius: 6px;
    background: rgba(0,0,0,.65);
    color: #fff;
    font-size: 11px;
    white-space: normal;
    text-align: center;
}

.blink-history .bh-relative {
    flex-basis: 100%;
    font-size: 10px;
    opacity: .85;
    text-align: center;
}

article.card .bh-obsolete-caption {
    display: none !important;
}

.blink-history .bh-message {
    position: absolute;
    top: 45px;
    left: 50%;
    transform: translateX(-50%);
    max-width: 75%;
    padding: 7px 10px;
    border-radius: 6px;
    color: #fff;
    background: rgba(0,0,0,.8);
    font-size: 12px;
    text-align: center;
    z-index: 3;
}
</style>
<script src="${basePath}/history.js" defer></script>`;
}

// FULLSCREEN_CLIENT_2060_BEGIN

function fullscreenClient2060() {
	'use strict';

	function initialize() {
		const doc =
			/** @type {Document & {webkitExitFullscreen?: () => Promise<void> | void, webkitFullscreenEnabled?: boolean, webkitFullscreenElement?: Element | null}} */ (
				globalThis.document
			);

		const exitFullscreen = doc.exitFullscreen || doc.webkitExitFullscreen;

		if (typeof exitFullscreen !== 'function') {
			return;
		}

		if (doc.fullscreenEnabled === false && !doc.webkitFullscreenEnabled) {
			return;
		}

		const style = doc.createElement('style');

		style.textContent = `
            .bf-fullscreen-host {
                position: relative;
            }

            .bf-fullscreen-toggle {
                position: absolute;
                top: 8px;
                right: 8px;
                width: 32px;
                height: 32px;
                padding: 0;
                display: flex;
                align-items: center;
                justify-content: center;
                border: 1px solid rgba(255,255,255,.25);
                border-radius: 6px;
                background: rgba(15,23,42,.78);
                color: #fff;
                font-size: 23px;
                line-height: 1;
                cursor: pointer;
                z-index: 40;
            }

            .bf-fullscreen-toggle:hover {
                background: rgba(15,23,42,.95);
            }

            .bf-fullscreen-toggle:focus-visible {
                outline: 2px solid #fff;
                outline-offset: 2px;
            }

            .bf-fullscreen-host:fullscreen {
                width: 100%;
                height: 100%;
                max-width: none;
                max-height: none;
                aspect-ratio: auto;
                background: #000;
                overflow: hidden;
            }

            .bf-fullscreen-host:fullscreen img,
            .bf-fullscreen-host:fullscreen video {
                object-fit: contain !important;
            }

            .bf-fullscreen-host:-webkit-full-screen {
                width: 100%;
                height: 100%;
                max-width: none;
                max-height: none;
                aspect-ratio: auto;
                background: #000;
                overflow: hidden;
            }

            .bf-fullscreen-host:-webkit-full-screen img,
            .bf-fullscreen-host:-webkit-full-screen video {
                object-fit: contain !important;
            }
        `;

		doc.head.appendChild(style);

		for (const preview of doc.querySelectorAll('article.card .preview')) {
			const requestFullscreen =
				preview.requestFullscreen ||
				/** @type {Element & {webkitRequestFullscreen?: () => Promise<void> | void}} */ (preview)
					.webkitRequestFullscreen;

			if (typeof requestFullscreen !== 'function') {
				continue;
			}

			if (preview.querySelector('.bf-fullscreen-toggle')) {
				continue;
			}

			preview.classList.add('bf-fullscreen-host');

			const button = doc.createElement('button');

			button.type = 'button';

			button.className = 'bf-fullscreen-toggle';

			function currentFullscreen() {
				return doc.fullscreenElement || doc.webkitFullscreenElement || null;
			}

			function synchronize() {
				const active = currentFullscreen() === preview;

				const title = active ? 'Vollbild verlassen' : 'Vollbild anzeigen';

				button.textContent = active ? '\u00d7' : '\u26f6';

				button.title = title;

				button.setAttribute('aria-label', title);

				button.setAttribute('aria-pressed', String(active));
			}

			button.addEventListener('click', async event => {
				event.preventDefault();
				event.stopPropagation();

				try {
					if (currentFullscreen() === preview) {
						await exitFullscreen.call(doc);
					} else {
						await requestFullscreen.call(preview);
					}

					synchronize();
				} catch {
					button.title = 'Vollbild nicht verfuegbar';
				}
			});

			doc.addEventListener('fullscreenchange', synchronize);

			doc.addEventListener('webkitfullscreenchange', synchronize);

			synchronize();

			preview.appendChild(button);
		}
	}

	if (globalThis.document.readyState === 'loading') {
		globalThis.document.addEventListener('DOMContentLoaded', initialize, { once: true });
	} else {
		initialize();
	}
}

/**
 * Combines the history browser script with fullscreen support.
 *
 * @param namespace Blink instance namespace.
 */
function historyScriptWithFullscreen(namespace = 'blink.0') {
	return `${historyScript(namespace)}\n;(${fullscreenClient2060.toString()})();\n`;
}

module.exports = {
	listHistory,
	openHistory,
	handleHistory,
	renderHistoryControls,
	historyScript: historyScriptWithFullscreen,
	historyAssets,
};

// FULLSCREEN_CLIENT_2060_END
