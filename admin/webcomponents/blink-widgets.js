/* global document, HTMLElement, customElements */
/* Native ioBroker web components for Blink. No own connection or cloud requests. */
(function () {
	'use strict';

	/**
	 * @typedef {{val?: unknown, ack?: boolean, ts?: number, lc?: number}} WidgetState
	 * @typedef {Record<string, unknown>} WidgetSettings
	 * @typedef {(id: string, state: WidgetState | null) => void} WidgetCallback
	 * @typedef {{
	 *   getObjectViewSystem: (type: string, start: string, end: string) => Promise<Record<string, unknown>>,
	 *   getState?: (id: string) => Promise<WidgetState | null>,
	 *   setState?: (id: string, value: boolean, ack: boolean) => Promise<void> | void,
	 *   subscribeState: (ids: string[], callback: WidgetCallback) => Promise<void> | void,
	 *   unsubscribeState: (ids: string[], callback: WidgetCallback) => Promise<void> | void,
	 *   readFile?: (namespace: string, path: string, base64: boolean) => Promise<{file: string}>
	 * }} WidgetSocket
	 * @typedef {{
	 *   socket: WidgetSocket,
	 *   settings: WidgetSettings,
	 *   cards: Map<string, ReturnType<typeof makeCard>>,
	 *   ids: string[],
	 *   callback: WidgetCallback | null,
	 *   renderQueued: boolean
	 * }} WidgetContext
	 */

	const CAMERA_ID = /^blink\.\d+\.cameras\.[A-Za-z0-9_-]+$/;
	const MAX_IMAGE_LENGTH = 12 * 1024 * 1024;
	const MAX_CAMERAS = 64;

	const CAMERA_NAME_COLLATOR = new Intl.Collator('de', {
		numeric: true,
		sensitivity: 'base',
	});
	const INITIAL_READ_TIMEOUT = 5000;
	const INITIAL_CAMERA_WORKERS = 4;
	const HISTORY_READ_TIMEOUT = 15000;
	const ARCHIVE_READ_TIMEOUT = 90000;
	const SUFFIXES = [
		'info.name',
		'status.battery_volt',
		'battery.low',
		'live.image_url',
		'live.image_base64',
		'video.snapshot_url',
	];
	const CSS = `
        :host { display:block; width:100%; max-width:100%; min-width:0; height:100%; min-height:0;
          box-sizing:border-box; overflow:hidden; color:inherit; font:inherit; }
        * { box-sizing:border-box; }
        .layout { display:grid; gap:10px; align-content:start; align-items:start;
          grid-auto-rows:max-content; width:100%; max-width:100%; min-width:0; height:100%; min-height:0;
          overflow-x:hidden; overflow-y:auto; overscroll-behavior:contain; padding:2px; margin-inline:auto; }
        .layout.grid .card { width:100%; max-width:360px; justify-self:center; }
        .message { grid-column:1 / -1; align-self:center; padding:14px; opacity:.8; text-align:center; }
        .card { width:100%; min-width:0; min-height:0; align-self:start; border:1px solid var(--iob-divider, #80808066); border-radius:12px;
          overflow:hidden; background:var(--iob-paper, transparent); }
        .picture { position:relative; width:100%; min-width:0; aspect-ratio:16/9; overflow:hidden; background:#16191d; color:#e4e6eb;
          display:grid; place-items:center; }
        .picture img { position:absolute; inset:0; display:block; width:100%; height:100%; object-fit:contain; }
        .picture img[hidden] { display:none; }
        .fullscreen-button { position:absolute; z-index:1; top:7px; right:7px; width:34px; height:34px;
          display:grid; place-items:center; padding:0; border:1px solid #ffffff66; border-radius:7px;
          background:#111a; color:#fff; font:22px/1 system-ui,sans-serif; cursor:pointer; }
        .fullscreen-button[hidden] { display:none; }
        .fullscreen-button:focus-visible { outline:2px solid #5997ef; outline-offset:2px; }
        .placeholder { position:absolute; inset:0; display:grid; place-items:center; font-size:.85em; text-align:center; padding:8px; }
        .placeholder[hidden] { display:none; }
        .details { padding:9px 10px; display:grid; gap:5px; }
        .name { font-weight:600; overflow-wrap:anywhere; }
        .meta { font-size:.78em; opacity:.82; overflow-wrap:anywhere; }
        .actions { display:flex; flex-wrap:wrap; gap:5px; min-width:0; margin-top:3px; }
        .actions button { flex:1 1 auto; min-width:0; border:1px solid var(--iob-divider, #80808066);
          border-radius:7px; padding:7px 8px; background:var(--iob-paper, transparent); color:inherit;
          font:inherit; font-size:.78em; cursor:pointer; }
        .actions button:disabled { opacity:.45; cursor:default; }
        .actions button:focus-visible { outline:2px solid #5997ef; outline-offset:1px; }
        .action-status { font-size:.75em; overflow-wrap:anywhere; }
        .action-status[hidden] { display:none; }
        .picture:fullscreen { width:100%; height:100%; max-width:none; background:#000; }
        .media-dialog { box-sizing:border-box; width:min(92vw,700px); max-width:92vw; max-height:90vh;
          padding:16px; border:1px solid #676e79; border-radius:14px; color:#e4e6eb; background:#1b222d;
          overflow:auto; font:inherit; }
        .media-dialog::backdrop { background:#000a; }
        .media-header,.media-pagination { display:flex; align-items:center; justify-content:space-between; gap:8px; }
        .media-status { padding:9px 0; font-size:.85em; }
        .media-content,.media-list { display:grid; gap:7px; }
        .media-dialog button,.media-dialog select { min-width:0; border:1px solid #637084; border-radius:7px;
          color:inherit; background:#283442; padding:8px; font:inherit; cursor:pointer; }
        .media-dialog button:disabled { opacity:.4; cursor:default; }
        .media-calendar { display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); gap:4px; }
        .media-calendar button { padding:7px 2px; font-size:.78em; }
        .media-weekday { text-align:center; font-size:.75em; padding:3px; }
        .media-video { display:block; width:100%; max-height:48vh; margin-bottom:10px; background:#000; }
        .media-video[hidden] { display:none; }
    `;

	/**
	 * @param {unknown} value - Value from the instance setting.
	 */
	function instanceId(value) {
		const name = typeof value === 'string' ? value.replace(/^system\.adapter\./, '') : '';
		return /^blink\.\d+$/.test(name) ? name : '';
	}

	/**
	 * @param {string} camera - Full camera object ID.
	 * @param {unknown} value - Stored URL, validated against the exact camera file path.
	 * @param {string} kind - live or motion.
	 */
	function snapshotRef(camera, value, kind) {
		if (!CAMERA_ID.test(camera) || typeof value !== 'string') {
			return null;
		}
		const parts = camera.split('.');
		const namespace = `${parts.slice(0, 2).join('.')}.storage`;
		const path = `snapshots/${parts[3]}_${kind}.jpg`;
		const prefix = `/${namespace}/${path}?t=`;
		if (!value.startsWith(prefix)) {
			return null;
		}
		const stamp = value.slice(prefix.length);
		const time = Number(stamp);
		if (!/^\d{1,15}$/.test(stamp) || !Number.isSafeInteger(time) || time <= 0) {
			return null;
		}
		return { namespace, path, time, kind, key: value };
	}

	/**
	 * @param {unknown} value - Base64 JPEG from an authorized ioBroker read.
	 */
	function jpeg(value) {
		if (typeof value !== 'string' || value.length > MAX_IMAGE_LENGTH) {
			return null;
		}
		const raw = value.replace(/^data:image\/jpeg;base64,/, '');
		return raw.startsWith('/9j/') && raw.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(raw)
			? `data:image/jpeg;base64,${raw}`
			: null;
	}

	/**
	 * Bounds the initial state read without retrying a request on a slow host.
	 *
	 * @param {WidgetSocket} socket - Host connection.
	 * @param {string} id - Camera state ID.
	 * @returns {Promise<WidgetState | null | undefined>} State or undefined on failure.
	 */
	async function initialState(socket, id) {
		if (typeof socket.getState !== 'function') {
			return undefined;
		}
		/** @type {ReturnType<typeof setTimeout> | undefined} */
		let timer;
		try {
			/** @type {Promise<undefined>} */
			const timeout = new Promise(resolve => {
				timer = setTimeout(() => resolve(undefined), INITIAL_READ_TIMEOUT);
			});
			return await Promise.race([socket.getState(id), timeout]);
		} catch {
			return undefined;
		} finally {
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		}
	}

	/**
	 * Reads a validated JPEG reference. Hosts with readFile keep their existing
	 * socket path; Aura's socket bridge has no readFile and serves files via /webfs.
	 *
	 * @param {WidgetSocket} socket - Host connection.
	 * @param {NonNullable<ReturnType<typeof snapshotRef>>} ref - Validated snapshot reference.
	 * @returns {Promise<string | null>} JPEG data URI or null.
	 */
	async function readSnapshot(socket, ref) {
		if (typeof socket.readFile === 'function') {
			const result = await socket.readFile(ref.namespace, ref.path, true);
			return jpeg(result?.file);
		}
		// Only a reference generated by snapshotRef() reaches this function.
		// Never follow redirects or request an external origin.
		/** @type {RequestInit} */
		const options = {
			method: 'GET',
			mode: 'same-origin',
			credentials: 'same-origin',
			redirect: 'error',
		};

		let response = await fetch(`/webfs${ref.key}`, options);

		// Some visualization hosts expose ioBroker files directly.
		// Keep the validated same-origin reference and never retry
		// authentication or authorization failures.
		if (response.status === 404) {
			response = await fetch(ref.key, options);
		}
		if (!response.ok) {
			return null;
		}
		const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
		if (mime !== 'image/jpeg' && mime !== 'image/jpg' && mime !== 'application/octet-stream') {
			return null;
		}
		const maxBytes = Math.floor((MAX_IMAGE_LENGTH * 3) / 4);
		const length = Number(response.headers.get('content-length'));
		if (length > maxBytes) {
			return null;
		}
		const blob = await response.blob();
		if (blob.size < 3 || blob.size > maxBytes) {
			return null;
		}
		const bytes = new Uint8Array(await blob.arrayBuffer());
		if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) {
			return null;
		}
		let binary = '';
		for (let i = 0; i < bytes.length; i += 32768) {
			binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
		}
		return jpeg(btoa(binary));
	}

	/**
	 * @param {string} className - CSS class.
	 * @param {string} value - Text, never inserted as HTML.
	 */
	function label(className, value = '') {
		const element = document.createElement('div');
		element.className = className;
		element.textContent = value;
		return element;
	}

	/**
	 * @param {string} title - Visible button text.
	 */
	function actionButton(title) {
		const button = document.createElement('button');
		button.type = 'button';
		button.textContent = title;
		button.disabled = true;
		return button;
	}

	/**
	 * @param {string} camera - Full camera object ID.
	 */
	function makeCard(camera) {
		const element = document.createElement('section');
		element.className = 'card';
		const picture = label('picture');
		const image = document.createElement('img');
		image.alt = '';
		image.hidden = true;
		const placeholder = label('placeholder', 'Kein gespeichertes Bild');
		picture.append(image, placeholder);
		const details = label('details');
		const title = label('name', `Kamera ${camera.split('.').pop()}`);
		const battery = label('meta');
		const timestamp = label('meta');
		const actions = label('actions');
		const fullButton = actionButton('⛶');
		fullButton.className = 'fullscreen-button';
		fullButton.title = 'Vollbild';
		fullButton.setAttribute('aria-label', 'Vollbild');
		fullButton.hidden = true;
		picture.append(fullButton);
		const liveButton = actionButton('LiveView');
		const historyButton = actionButton('Videos');
		const archiveButton = actionButton('Archiv');
		const actionStatus = label('action-status');
		actionStatus.hidden = true;
		actionStatus.setAttribute('role', 'status');
		actions.append(liveButton, historyButton, archiveButton);
		details.append(title, battery, timestamp, actions, actionStatus);
		element.append(picture, details);
		return {
			element,
			picture,
			image,
			placeholder,
			title,
			battery,
			timestamp,
			fullButton,
			liveButton,
			historyButton,
			archiveButton,
			actionStatus,
			/** @type {Map<string, WidgetState | null>} */
			states: new Map(),
			key: '',
			serial: 0,
		};
	}

	/**
	 * @typedef {{id:string, slot?:number, timestamp:number|string}} MediaClip
	 * @typedef {{base:string, cameraId:string, name:string, valid:()=>boolean,
	 *   request:AbortController|null, days:Map<string,number>, month:string, viewSerial:number}} MediaSession
	 */

	/**
	 * Only an explicitly configured origin: same-origin HTTP(S), or a canonical
	 * RFC1918 IPv4 HTTP origin. Never accept arbitrary URLs or filesystem paths.
	 *
	 * @param {unknown} value - Widget setting.
	 */
	function mediaOrigin(value) {
		if (typeof value !== 'string') {
			return '';
		}
		const raw = value.trim().replace(/\/$/, '');
		if (/^https?:\/\//.test(raw) && raw === globalThis.location?.origin) {
			return raw;
		}
		const match = /^http:\/\/((?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3})(?::(\d{1,5}))?$/.exec(raw);
		if (!match) {
			return '';
		}
		const [a, b, c, d] = match[1].split('.').map(Number);
		const port = match[2] === undefined ? 80 : Number(match[2]);
		if (
			[a, b, c, d].some(part => part > 255) ||
			port < 1 ||
			port > 65535 ||
			!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
		) {
			return '';
		}
		return `http://${match[1]}${port === 80 ? '' : `:${port}`}`;
	}

	/**
	 * @param {unknown} value - Archive date key.
	 * @returns {value is string} Whether the date is valid.
	 */
	function validDay(value) {
		if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
			return false;
		}
		const date = new Date(`${value}T00:00:00Z`);
		return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
	}

	/**
	 * @param {unknown} value - Clip timestamp.
	 */
	function clipTime(value) {
		if (typeof value !== 'number' && typeof value !== 'string') {
			return 0;
		}
		const n = new Date(value).getTime();
		return Number.isFinite(n) ? n : 0;
	}

	/**
	 * @param {string} title - Button label.
	 * @param {()=>void} callback - Only fires from a direct user click.
	 */
	function mediaButton(title, callback) {
		const button = actionButton(title);
		button.disabled = false;
		button.addEventListener('click', event => {
			event.stopPropagation();
			if (!button.disabled) {
				callback();
			}
		});
		return button;
	}

	/**
	 * Native modal viewer. Each widget owns one player and at most one
	 * outstanding media-list request. No iframe, no file-path URLs.
	 */
	class MediaPanel {
		/** @param {ShadowRoot} root - Widget shadow root. */
		constructor(root) {
			this.dialog = document.createElement('dialog');
			this.dialog.className = 'media-dialog';
			const header = label('media-header');
			this.title = label('name');
			this.title.id = 'blink-media-title';
			this.dialog.setAttribute('aria-labelledby', this.title.id);
			header.append(
				this.title,
				mediaButton('Schließen', () => this.close()),
			);
			this.status = label('media-status');
			this.status.setAttribute('role', 'status');
			this.body = label('media-content');
			this.video = document.createElement('video');
			this.video.className = 'media-video';
			this.video.controls = true;
			this.video.playsInline = true;
			this.video.crossOrigin = 'anonymous';
			this.video.preload = 'metadata';
			this.video.hidden = true;
			this.dialog.append(header, this.status, this.video, this.body);
			root.append(this.dialog);
			/** @type {MediaSession|null} */
			this.session = null;
			/** @type {LiveView|null} */
			this.live = null;
			this.dialog.addEventListener('cancel', event => {
				event.preventDefault();
				this.close();
			});
			this.dialog.addEventListener('close', () => {
				if (!this.dialog.open) {
					this.reset();
				}
			});
		}

		/** @param {MediaSession} session - Expected active media session. */
		current(session) {
			return this.session === session && session.valid();
		}

		clearVideo() {
			if (this.video.getAttribute('src') !== null) {
				this.video.onerror = null;
				this.video.onloadedmetadata = null;
				this.video.pause();
				this.video.removeAttribute('src');
				this.video.load();
			}
			this.video.hidden = true;
		}

		/** @param {MediaSession} session - Request owner. */
		abort(session) {
			session.request?.abort();
			session.request = null;
		}

		reset() {
			if (this.live) {
				const live = this.live;
				this.live = null;
				live.dispose();
			}
			if (this.session) {
				this.abort(this.session);
			}
			this.session = null;
			this.clearVideo();
			this.body.replaceChildren();
			this.status.textContent = '';
		}

		close() {
			this.reset();
			if (this.dialog.open) {
				this.dialog.close();
			}
		}

		/**
		 * @param {string} base - Validated camera-specific request prefix.
		 * @param {string} cameraId - Numeric camera ID.
		 * @param {string} name - Camera display name.
		 * @param {'history'|'archive'} mode - Media view.
		 * @param {()=>boolean} valid - Context and edit-mode guard.
		 */
		open(base, cameraId, name, mode, valid) {
			this.close();
			/** @type {MediaSession} */
			const session = { base, cameraId, name, valid, request: null, days: new Map(), month: '', viewSerial: 0 };
			this.session = session;
			this.title.textContent = `${mode === 'history' ? 'Videos' : 'Archiv'} · ${name}`;
			try {
				this.dialog.showModal();
			} catch {
				this.reset();
				return false;
			}
			if (mode === 'history') {
				void this.history(session);
			} else {
				void this.calendar(session);
			}
			return true;
		}

		/**
		 * @param {string} base - Validated camera API prefix.
		 * @param {string} cameraId - Numeric camera identifier.
		 * @param {string} name - Display name.
		 * @param {()=>boolean} valid - Context and editor guard.
		 * @param {WidgetSocket} socket - Host connection.
		 * @param {string} camera - Camera object ID.
		 * @param {string} playlist - Validated camera playlist.
		 */
		openLive(base, cameraId, name, valid, socket, camera, playlist) {
			this.close();
			/** @type {MediaSession} */
			const session = { base, cameraId, name, valid, request: null, days: new Map(), month: '', viewSerial: 0 };
			this.session = session;
			this.title.textContent = `LiveView · ${name}`;
			try {
				this.dialog.showModal();
			} catch {
				this.reset();
				return false;
			}
			this.status.textContent = 'LiveView wird geprüft …';
			this.live = new LiveView(this, session, socket, camera, playlist);
			void this.live.poll();
			return true;
		}

		/**
		 * @param {MediaSession} session - Request owner.
		 * @param {string} suffix - Fixed endpoint suffix, constructed locally.
		 * @returns {Promise<Record<string,unknown>|null>} Valid JSON or null if obsolete.
		 */
		async json(session, suffix) {
			if (!this.current(session)) {
				return null;
			}
			this.abort(session);
			const controller = new AbortController();
			session.request = controller;
			// Large or network-mounted archives can take significantly longer
			// than history reads. Keep the two budgets separate.
			const timeout = suffix.startsWith('archive/') ? ARCHIVE_READ_TIMEOUT : HISTORY_READ_TIMEOUT;
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, timeout);
			const active = () => this.current(session) && session.request === controller;
			try {
				const response = await fetch(session.base + suffix, {
					method: 'GET',
					mode: 'cors',
					credentials: new URL(session.base).origin === globalThis.location?.origin ? 'same-origin' : 'omit',
					redirect: 'error',
					cache: 'no-store',
					signal: controller.signal,
					headers: { Accept: 'application/json' },
				});
				if (!active()) {
					return null;
				}
				if (!response.ok) {
					// ARCHIVE_DISABLED and camera-not-found are intentionally
					// indistinguishable here. No alternate/proxy retry.
					throw new Error(
						response.status === 404
							? 'NOT_FOUND'
							: response.status === 503
								? 'MEDIA_SERVER'
								: 'MEDIA_ACCESS',
					);
				}
				if (
					response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
					Number(response.headers.get('content-length')) > 2 * 1024 * 1024
				) {
					throw new Error('MEDIA_RESPONSE');
				}
				const body = await response.text();
				if (!active()) {
					return null;
				}
				if (body.length > 2 * 1024 * 1024) {
					throw new Error('MEDIA_RESPONSE');
				}
				const data = JSON.parse(body);
				if (!data || typeof data !== 'object' || Array.isArray(data)) {
					throw new Error('MEDIA_RESPONSE');
				}
				return data;
			} catch (error) {
				if (!active()) {
					return null;
				}
				if (timedOut) {
					throw new Error('MEDIA_TIMEOUT');
				}
				throw error;
			} finally {
				clearTimeout(timer);
				if (session.request === controller) {
					session.request = null;
				}
			}
		}

		/**
		 * @param {MediaSession} session - Current session.
		 * @param {unknown} error - Error from the media request.
		 */
		failure(session, error) {
			if (this.current(session)) {
				const code = error instanceof Error ? error.message : '';
				/** @type {Record<string,string>} */
				const messages = {
					NOT_FOUND: 'Keine Medien verfügbar. Ist das Archiv aktiviert?',
					MEDIA_TIMEOUT: 'Zeitlimit für die Medienabfrage erreicht. Bitte erneut öffnen.',
					MEDIA_SERVER: 'Abfrage im Blink-Web-Adapter fehlgeschlagen. Bitte Adapter-Log prüfen.',
				};
				this.status.textContent = Object.prototype.hasOwnProperty.call(messages, code)
					? messages[code]
					: 'Medienzugriff nicht möglich. Web-Adresse und Medienfreigabe prüfen.';
			}
		}

		/**
		 * @param {unknown} values - Untrusted API clip list.
		 * @param {boolean} history - History entries require a valid slot.
		 * @returns {MediaClip[]} Validated clip identities.
		 */
		clips(values, history) {
			if (!Array.isArray(values) || values.length > (history ? 10 : 50)) {
				throw new Error('MEDIA_RESPONSE');
			}
			return values
				.filter(
					clip =>
						clip &&
						typeof clip.id === 'string' &&
						/^[a-f0-9]{64}$/.test(clip.id) &&
						(!history || (Number.isInteger(clip.slot) && clip.slot >= 0 && clip.slot <= 9)) &&
						(typeof clip.timestamp === 'string' || typeof clip.timestamp === 'number'),
				)
				.map(clip => ({ id: clip.id, slot: history ? clip.slot : undefined, timestamp: clip.timestamp }));
		}

		/**
		 * @param {MediaSession} session - Current session.
		 * @param {MediaClip[]} clips - Validated clip list.
		 * @param {boolean} history - History or archive.
		 */
		showClips(session, clips, history) {
			if (!clips.length) {
				this.status.textContent = 'Keine gespeicherten Videos gefunden.';
				return;
			}
			this.status.textContent = `${clips.length} Aufnahmen`;
			const serial = session.viewSerial;
			const list = label('media-list');
			for (const clip of clips) {
				const stamp = clipTime(clip.timestamp);
				const button = mediaButton(stamp ? new Date(stamp).toLocaleString('de-DE') : 'Aufnahme', () => {
					if (session.viewSerial === serial) {
						this.selectVideo(session, clip, history);
					}
				});
				list.append(button);
			}
			this.body.append(list);
		}

		/**
		 * @param {MediaSession} session - Current session.
		 * @param {MediaClip} clip - Validated clip.
		 * @param {boolean} history - History or archive.
		 */
		selectVideo(session, clip, history) {
			if (
				!this.current(session) ||
				!/^[a-f0-9]{64}$/.test(clip.id) ||
				(history && (!Number.isInteger(clip.slot) || Number(clip.slot) < 0 || Number(clip.slot) > 9))
			) {
				return;
			}
			this.clearVideo();
			const endpoint = history ? `history/${clip.slot}/${clip.id}` : `archive/video/${clip.id}`;
			const url = session.base + endpoint;
			this.video.onerror = () => {
				if (this.current(session) && this.video.getAttribute('src') === url) {
					this.status.textContent = 'Aufnahme nicht verfügbar oder inzwischen ersetzt. Liste erneut öffnen.';
				}
			};
			this.video.onloadedmetadata = () => {
				if (this.current(session) && this.video.getAttribute('src') === url) {
					this.status.textContent = 'Aufnahme bereit. Wiedergabe im Player starten.';
				}
			};
			this.video.src = url;
			this.video.hidden = false;
			this.status.textContent = history ? 'Video wird geladen …' : 'Archivvideo wird gesucht und geladen …';
		}

		/** @param {MediaSession} session - Current history session. */
		async history(session) {
			const serial = ++session.viewSerial;
			this.body.replaceChildren();
			this.status.textContent = 'Video-Historie wird geladen …';
			try {
				const data = await this.json(session, 'history');
				if (!data || !this.current(session) || session.viewSerial !== serial) {
					return;
				}
				const clips = this.clips(data.clips, true);
				clips.sort((a, b) => clipTime(b.timestamp) - clipTime(a.timestamp) || Number(a.slot) - Number(b.slot));
				this.showClips(session, clips, true);
			} catch (error) {
				if (session.viewSerial === serial) {
					this.failure(session, error);
				}
			}
		}

		/** @param {MediaSession} session - Current archive session. */
		async calendar(session) {
			const serial = ++session.viewSerial;
			this.body.replaceChildren();
			this.status.textContent = 'Archivkalender wird geladen … Bei großen Archiven kann dies länger dauern.';
			try {
				const data = await this.json(session, 'archive/calendar');
				if (!data || !this.current(session) || session.viewSerial !== serial) {
					return;
				}
				if (data.camera !== session.cameraId || !Array.isArray(data.days) || data.days.length > 40000) {
					throw new Error('MEDIA_RESPONSE');
				}
				session.days.clear();
				for (const day of data.days) {
					if (day && validDay(day.date) && Number.isSafeInteger(day.count) && day.count > 0) {
						session.days.set(day.date, day.count);
					}
				}
				session.month = [...session.days.keys()].sort().pop()?.slice(0, 7) || '';
				this.renderCalendar(session);
			} catch (error) {
				if (session.viewSerial === serial) {
					this.failure(session, error);
				}
			}
		}

		/** @param {MediaSession} session - Current archive session. */
		renderCalendar(session) {
			if (!this.current(session)) {
				return;
			}
			session.viewSerial++;
			this.abort(session);
			this.clearVideo();
			this.body.replaceChildren();
			this.title.textContent = `Archiv · ${session.name}`;
			if (!session.month) {
				this.status.textContent = 'Keine Archivaufnahmen vorhanden.';
				return;
			}
			this.status.textContent = 'Tag mit Aufnahme auswählen.';
			const months = [...new Set([...session.days.keys()].map(date => date.slice(0, 7)))].sort().reverse();
			const select = document.createElement('select');
			select.setAttribute('aria-label', 'Archivmonat');
			for (const month of months) {
				const option = document.createElement('option');
				option.value = month;
				option.textContent = new Date(`${month}-01T12:00:00Z`).toLocaleString('de-DE', {
					month: 'long',
					year: 'numeric',
					timeZone: 'UTC',
				});
				select.append(option);
			}
			select.value = session.month;
			select.addEventListener('change', () => {
				if (this.current(session) && months.includes(select.value)) {
					session.month = select.value;
					this.renderCalendar(session);
				}
			});
			const calendar = label('media-calendar');
			for (const day of ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']) {
				calendar.append(label('media-weekday', day));
			}
			const first = new Date(`${session.month}-01T00:00:00Z`);
			const offset = (first.getUTCDay() + 6) % 7;
			const last = new Date(first);
			last.setUTCMonth(last.getUTCMonth() + 1, 0);
			for (let i = 0; i < offset; i++) {
				calendar.append(label('media-weekday'));
			}
			for (let day = 1; day <= last.getUTCDate(); day++) {
				const date = `${session.month}-${String(day).padStart(2, '0')}`;
				const count = session.days.get(date) || 0;
				const button = mediaButton(count ? `${day} · ${count}` : String(day), () => {
					void this.day(session, date, 1);
				});
				button.disabled = count === 0;
				button.setAttribute('aria-label', `${date}: ${count} Aufnahmen`);
				calendar.append(button);
			}
			this.body.append(select, calendar);
		}

		/**
		 * @param {MediaSession} session - Current archive session.
		 * @param {string} date - Selected validated day.
		 * @param {number} page - Requested page number.
		 */
		async day(session, date, page) {
			if (
				!this.current(session) ||
				!validDay(date) ||
				!session.days.has(date) ||
				!Number.isSafeInteger(page) ||
				page < 1 ||
				page > 999999
			) {
				return;
			}
			const serial = ++session.viewSerial;
			this.clearVideo();
			this.title.textContent = `${session.name} · ${date.split('-').reverse().join('.')}`;
			this.body.replaceChildren(mediaButton('Zum Archivkalender', () => this.renderCalendar(session)));
			this.status.textContent = 'Archivaufnahmen werden gesucht … Bitte warten.';
			try {
				const data = await this.json(session, `archive/clips?date=${date}&page=${page}`);
				if (!data || !this.current(session) || session.viewSerial !== serial) {
					return;
				}
				if (
					data.camera !== session.cameraId ||
					data.date !== date ||
					data.page !== page ||
					data.pageSize !== 50 ||
					typeof data.pages !== 'number' ||
					!Number.isSafeInteger(data.pages) ||
					data.pages < 0 ||
					data.pages > 999999
				) {
					throw new Error('MEDIA_RESPONSE');
				}
				const pages = data.pages;
				this.showClips(session, this.clips(data.clips, false), false);
				const pagination = label('media-pagination');
				const prev = mediaButton('Zurück', () => {
					void this.day(session, date, page - 1);
				});
				const next = mediaButton('Weiter', () => {
					void this.day(session, date, page + 1);
				});
				prev.disabled = page <= 1;
				next.disabled = page >= pages;
				pagination.append(prev, label('meta', `Seite ${page} / ${Math.max(1, pages)}`), next);
				this.body.append(pagination);
			} catch (error) {
				if (session.viewSerial === serial) {
					this.failure(session, error);
				}
			}
		}
	}

	/**
	 * @typedef {{active:boolean,mode:string,playable:boolean,unsupported:boolean}} LiveStatus
	 * @typedef {'start'|'stop'} LiveAction
	 * @typedef {{fatal?:boolean,type?:string,details?:string,response?:{code?:number}}} HlsError
	 * @typedef {{
	 *   attachMedia:(video:HTMLVideoElement)=>void,
	 *   loadSource:(url:string)=>void,
	 *   on:(event:string,handler:(event:string,data:HlsError)=>void)=>void,
	 *   destroy:()=>void
	 * }} LiveHls
	 * @typedef {{
	 *   new(config:{enableWorker:boolean,lowLatencyMode:boolean,
	 *     liveSyncDurationCount:number,liveMaxLatencyDurationCount:number,
	 *     maxBufferLength:number,backBufferLength:number,
	 *     xhrSetup:(xhr:XMLHttpRequest,url:string)=>void}):LiveHls,
	 *   isSupported:()=>boolean,
	 *   Events:{MEDIA_ATTACHED:string,MANIFEST_PARSED:string,ERROR:string}
	 * }} HlsConstructor
	 */

	/** @type {Promise<HlsConstructor|null>|null} */
	let hlsModule = null;

	/**
	 * Load only an adapter-owned module served by the visualization's own origin.
	 * The configured media address is never used as a JavaScript source.
	 *
	 * @returns {Promise<HlsConstructor|null>} The bundled player, or null.
	 */
	function bundledHls() {
		if (!hlsModule) {
			hlsModule = (async () => {
				const origin = globalThis.location?.origin;
				if (!origin || !/^https?:\/\//.test(origin)) {
					return null;
				}
				for (const path of [
					'/webfs/blink.admin/webcomponents/blink-hls.js',
					'/blink.admin/webcomponents/blink-hls.js',
				]) {
					try {
						const assetPath = new URL(path, origin).href;
						const loaded = await import(assetPath);
						const Hls = loaded.default;
						if (
							typeof Hls === 'function' &&
							typeof Hls.isSupported === 'function' &&
							typeof Hls.Events?.MEDIA_ATTACHED === 'string' &&
							typeof Hls.Events?.MANIFEST_PARSED === 'string' &&
							typeof Hls.Events?.ERROR === 'string'
						) {
							return /** @type {HlsConstructor} */ (Hls);
						}
						return null;
					} catch {
						// Only the two fixed, same-origin adapter file routes are eligible.
					}
				}
				return null;
			})().then(Hls => {
				if (!Hls) {
					hlsModule = null;
				}
				return Hls;
			});
		}
		return hlsModule;
	}

	/**
	 * @param {string} url - HLS request URL.
	 * @param {string} playlist - Validated camera-specific playlist.
	 */
	function allowedLiveUrl(url, playlist) {
		try {
			const target = new URL(url, playlist);
			const base = new URL(playlist);
			const prefix = base.pathname.slice(0, -'index.m3u8'.length);
			return (
				target.origin === base.origin &&
				!target.username &&
				!target.password &&
				!target.search &&
				!target.hash &&
				target.pathname.startsWith(prefix) &&
				/^(?:index\.m3u8|(?:seg_[0-9]{3,5}|segment[0-9]{5})\.ts)$/.test(target.pathname.slice(prefix.length))
			);
		} catch {
			return false;
		}
	}

	/** @type {Map<string,{pending:boolean,until:number}>} */
	const liveCommandLocks = new Map();

	/**
	 * A single modal owns one LiveView reader. Commands only follow explicit
	 * Start/Stop clicks and the host's acknowledged state-write interface.
	 */
	class LiveView {
		/**
		 * @param {MediaPanel} panel - Shared media dialog.
		 * @param {MediaSession} session - Current dialog session.
		 * @param {WidgetSocket} socket - Host connection.
		 * @param {string} camera - Full camera object ID.
		 * @param {string} playlist - Validated HLS playlist URL.
		 */
		constructor(panel, session, socket, camera, playlist) {
			this.panel = panel;
			this.session = session;
			this.socket = socket;
			this.camera = camera;
			this.playlist = playlist;
			/** @type {LiveStatus|null} */
			this.status = null;
			this.statusAt = 0;
			this.statusFailures = 0;
			/** @type {ReturnType<typeof setTimeout>|null} */
			this.timer = null;
			/** @type {LiveHls|null} */
			this.player = null;
			/** @type {HlsConstructor|null} */
			this.Hls = null;
			this.nativeHls = false;
			this.prepared = false;
			this.preparing = false;
			this.attached = false;
			this.playbackFailed = false;
			this.playbackErrorCode = '';
			this.playbackReady = false;
			this.playbackGeneration = 0;
			this.pending = false;
			/** @type {LiveAction|null} */
			this.requested = null;
			this.waitUntil = 0;
			this.startButton = mediaButton('LiveView starten', () => {
				void this.command('start');
			});
			this.stopButton = mediaButton('LiveView stoppen', () => {
				void this.command('stop');
			});
			this.notice = label('meta');
			this.notice.setAttribute('role', 'status');
			const actions = label('actions');
			actions.append(this.startButton, this.stopButton);
			panel.body.replaceChildren(
				actions,
				this.notice,
				label('meta', 'Schließen beendet die Anzeige. „LiveView stoppen“ beendet den Kamerastream.'),
			);
			this.updateButtons();
		}

		current() {
			return this.panel.live === this && this.panel.current(this.session);
		}

		/** @param {LiveAction} action - Requested operation. */
		allowed(action) {
			const status = this.status;
			if (
				(action !== 'start' && action !== 'stop') ||
				!this.current() ||
				!status ||
				Date.now() - this.statusAt > 6000 ||
				typeof this.socket.getState !== 'function' ||
				typeof this.socket.setState !== 'function'
			) {
				return false;
			}
			if (action === 'start') {
				return (
					this.prepared &&
					Boolean(this.Hls || this.nativeHls) &&
					!this.requested &&
					!status.unsupported &&
					!status.active &&
					['idle', 'error'].includes(status.mode)
				);
			}
			return this.requested !== 'stop' && (status.active || status.mode === 'starting');
		}

		updateButtons() {
			this.startButton.disabled = this.pending || !this.allowed('start');
			this.stopButton.disabled = this.pending || !this.allowed('stop');
		}

		disposePlayback() {
			this.playbackGeneration++;
			this.panel.video.onerror = null;
			this.panel.video.onloadedmetadata = null;
			if (this.player) {
				const player = this.player;
				this.player = null;
				try {
					player.destroy();
				} catch {
					/* Player already disposed. */
				}
			}
			if (this.attached) {
				this.panel.video.pause();
				this.panel.video.removeAttribute('src');
				this.panel.video.load();
			}
			this.attached = false;
			this.playbackReady = false;
			this.panel.video.hidden = true;
			this.panel.video.muted = false;
		}

		dispose() {
			if (this.timer !== null) {
				clearTimeout(this.timer);
				this.timer = null;
			}
			this.disposePlayback();
		}

		async prepare() {
			if (this.preparing || this.prepared || !this.current()) {
				return;
			}
			this.preparing = true;
			try {
				const video = this.panel.video;
				this.nativeHls =
					typeof video.canPlayType === 'function' &&
					Boolean(video.canPlayType('application/vnd.apple.mpegurl'));
				// Match the working Blink dashboard: prefer HLS.js where MSE
				// is available, even if the browser reports native HLS too.
				const Hls = await bundledHls();
				if (!this.current()) {
					return;
				}
				if (Hls && Hls.isSupported()) {
					this.Hls = Hls;
				}
			} catch {
				// An unavailable browser player must never trigger a camera start.
			} finally {
				this.preparing = false;
				this.prepared = true;
				if (this.current()) {
					this.render();
				}
			}
		}

		attach() {
			if (
				!this.current() ||
				this.attached ||
				this.playbackFailed ||
				!this.status?.playable ||
				(!this.Hls && !this.nativeHls)
			) {
				return;
			}
			const video = this.panel.video;
			this.attached = true;
			this.playbackErrorCode = '';
			const generation = ++this.playbackGeneration;
			video.hidden = false;
			video.muted = true;
			const valid = () => this.current() && this.attached && generation === this.playbackGeneration;
			/** @param {string} code - Sanitized playback diagnostic. */
			const fail = code => {
				if (!valid()) {
					return;
				}
				this.playbackFailed = true;
				this.playbackErrorCode = code;
				this.disposePlayback();
				this.render();
			};
			const play = () => {
				if (!valid()) {
					return;
				}
				try {
					// Browser autoplay rules may require pressing Play.
					Promise.resolve(video.play()).catch(() => {});
				} catch {
					/* Manual playback remains available. */
				}
			};
			const ready = () => {
				if (!valid()) {
					return;
				}
				this.playbackReady = true;
				this.render();
				play();
			};
			try {
				video.onerror = () => fail(`MEDIA_${video.error?.code || 0}`);
				video.onloadedmetadata = ready;
				if (!this.Hls) {
					if (!this.nativeHls) {
						fail('PLAYER_UNAVAILABLE');
						return;
					}
					video.src = this.playlist;
					play();
					return;
				}
				const player = new this.Hls({
					enableWorker: false,
					lowLatencyMode: false,
					liveSyncDurationCount: 2,
					liveMaxLatencyDurationCount: 4,
					maxBufferLength: 10,
					backBufferLength: 5,
					xhrSetup: (xhr, url) => {
						if (!allowedLiveUrl(url, this.playlist)) {
							throw new Error('BLINK_LIVE_URL_REJECTED');
						}
						xhr.withCredentials = false;
					},
				});
				this.player = player;
				let sourceLoaded = false;
				player.on(this.Hls.Events.MEDIA_ATTACHED, () => {
					if (!valid() || this.player !== player || sourceLoaded) {
						return;
					}
					sourceLoaded = true;
					try {
						player.loadSource(this.playlist);
					} catch {
						fail('PLAYER_SOURCE');
					}
				});
				player.on(this.Hls.Events.MANIFEST_PARSED, () => {
					if (this.player === player) {
						play();
					}
				});
				player.on(this.Hls.Events.ERROR, (_event, data) => {
					if (this.player !== player || !data?.fatal) {
						return;
					}
					// Use only bounded error categories/codes, never the URL,
					// exception object, response body or access credentials.
					const category = [
						'networkError',
						'mediaError',
						'muxError',
						'keySystemError',
						'otherError',
					].includes(data.type || '')
						? data.type
						: 'HLS';
					const detail =
						typeof data.details === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(data.details)
							? data.details
							: 'fatal';
					const httpCode = data.response?.code;
					const http =
						typeof httpCode === 'number' && Number.isInteger(httpCode) && httpCode >= 100 && httpCode <= 599
							? `/HTTP ${httpCode}`
							: '';
					fail(`${category}/${detail}${http}`);
				});
				// Load the playlist only after the MediaSource attachment,
				// just like the working standalone Blink dashboard.
				player.attachMedia(video);
			} catch {
				fail('PLAYER_INIT');
			}
		}

		render() {
			if (!this.current()) {
				return;
			}
			const status = this.status;
			this.updateButtons();
			if (!status) {
				return;
			}
			if (!status.playable) {
				if (this.attached) {
					this.disposePlayback();
				}
				this.playbackFailed = false;
				this.playbackErrorCode = '';
			}
			if (status.unsupported) {
				this.panel.status.textContent = 'LiveView wird für diese Kamera derzeit nicht unterstützt.';
			} else if (status.playable && this.playbackFailed) {
				this.panel.status.textContent = `Livebild konnte nicht abgespielt werden (${this.playbackErrorCode || 'HLS'}). Stream stoppen oder Fenster erneut öffnen.`;
			} else if (this.prepared && !this.Hls && !this.nativeHls) {
				this.panel.status.textContent = 'LiveView-Player ist in diesem Browser nicht verfügbar.';
			} else if (status.playable) {
				this.panel.status.textContent = this.playbackReady ? 'LiveView aktiv' : 'Livebild wird geladen …';
				this.attach();
			} else if (status.mode === 'starting') {
				this.panel.status.textContent = 'Kamerastream wird gestartet …';
			} else if (status.active) {
				this.panel.status.textContent = 'Kamerastream aktiv; HLS-Wiedergabe noch nicht verfügbar.';
			} else if (this.requested === 'start') {
				this.panel.status.textContent = 'LiveView angefordert …';
			} else if (status.mode === 'error') {
				this.panel.status.textContent = 'Letzter LiveView-Start fehlgeschlagen.';
			} else if (status.mode === 'idle') {
				this.panel.status.textContent = this.prepared ? 'LiveView bereit' : 'LiveView-Player wird geladen …';
			} else {
				this.panel.status.textContent = 'LiveView-Status nicht eindeutig.';
			}
		}

		/** @param {number} delay - Delay before the next read-only status check. */
		schedulePoll(delay) {
			if (!this.current() || this.timer !== null) {
				return;
			}
			this.timer = setTimeout(() => {
				this.timer = null;
				void this.poll();
			}, delay);
		}

		async poll() {
			if (!this.current()) {
				return;
			}
			try {
				const data = await this.panel.json(this.session, 'live');
				if (!data || !this.current()) {
					return;
				}
				const { active, mode, playable, unsupported } = data;
				if (
					typeof active !== 'boolean' ||
					typeof playable !== 'boolean' ||
					typeof unsupported !== 'boolean' ||
					typeof mode !== 'string' ||
					!['idle', 'starting', 'running', 'error', 'unknown'].includes(mode) ||
					(playable && (!active || mode !== 'running'))
				) {
					throw new Error('MEDIA_RESPONSE');
				}
				this.status = { active, mode, playable, unsupported };
				this.statusAt = Date.now();
				this.statusFailures = 0;
				if (this.requested === 'start' && (active || mode === 'starting')) {
					this.requested = null;
					this.notice.textContent = '';
				} else if (this.requested === 'stop' && !active && mode !== 'starting') {
					this.requested = null;
					this.notice.textContent = 'LiveView beendet.';
				} else if (this.requested && Date.now() >= this.waitUntil) {
					this.requested = null;
					this.notice.textContent = 'Kameraauftrag nicht bestätigt. Bitte Status prüfen.';
				}
				this.render();
				if (!unsupported) {
					void this.prepare();
				}
				this.schedulePoll(2000);
			} catch (error) {
				if (this.current()) {
					this.status = null;
					this.disposePlayback();
					this.updateButtons();
					const transient =
						error instanceof TypeError ||
						(error instanceof Error && ['MEDIA_TIMEOUT', 'MEDIA_SERVER'].includes(error.message));
					if (transient && ++this.statusFailures <= 6) {
						this.panel.status.textContent =
							'Verbindung unterbrochen. LiveView-Status wird erneut abgefragt …';
						// Read-only, bounded retries while the modal is open.
						// Never re-send camera start/stop or retry explicit denials.
						this.schedulePoll(5000);
					} else {
						this.panel.status.textContent = transient
							? 'Verbindung unterbrochen. Bitte LiveView-Fenster erneut öffnen.'
							: 'LiveView nicht verfügbar. Kamera-Unterstützung, Web-Adresse und LiveView-Freigabe prüfen.';
					}
				}
			}
		}

		/** @param {LiveAction} action - Explicit user command. */
		async command(action) {
			if (this.pending || !this.allowed(action) || typeof this.socket.setState !== 'function') {
				return;
			}
			const now = Date.now();
			for (const [id, lock] of liveCommandLocks) {
				if (!lock.pending && lock.until <= now) {
					liveCommandLocks.delete(id);
				}
			}
			const key = `${this.camera}.${action}`;
			if (
				liveCommandLocks.has(key) ||
				liveCommandLocks.get(`${this.camera}.start`)?.pending ||
				liveCommandLocks.get(`${this.camera}.stop`)?.pending ||
				liveCommandLocks.size >= 256
			) {
				this.notice.textContent = 'Bitte laufenden Kameraauftrag abwarten.';
				return;
			}
			const lock = { pending: true, until: 0 };
			liveCommandLocks.set(key, lock);
			this.pending = true;
			this.updateButtons();
			this.notice.textContent = 'Kameraauftrag wird geprüft …';
			let sent = false;
			try {
				const id = `${this.camera}.commands.${action === 'start' ? 'start_live' : 'stop_live'}`;
				const state = await initialState(this.socket, id);
				if (!this.allowed(action)) {
					return;
				}
				if (state?.val !== false || state.ack !== true) {
					this.notice.textContent = 'Kameraauftrag nicht verfügbar oder bereits aktiv.';
					return;
				}
				sent = true;
				this.requested = action;
				this.waitUntil = Date.now() + (action === 'start' ? 60000 : 30000);
				this.notice.textContent = 'Kameraauftrag wird gesendet …';
				await this.socket.setState(id, true, false);
				if (this.current() && this.requested === action) {
					this.notice.textContent = action === 'start' ? 'LiveView angefordert.' : 'Stopp angefordert.';
					this.render();
				}
			} catch {
				if (this.current()) {
					this.notice.textContent = 'Kameraauftrag nicht bestätigt.';
				}
			} finally {
				if (sent) {
					lock.pending = false;
					lock.until = Date.now() + 10000;
				} else {
					liveCommandLocks.delete(key);
				}
				this.pending = false;
				if (this.current()) {
					this.updateButtons();
				}
			}
		}
	}

	/**
	 * Blink widget. Uses only the socket supplied by its visualization host.
	 */
	class BlinkWidget extends HTMLElement {
		constructor() {
			super();
			this.root = this.attachShadow({ mode: 'open' });
			const style = document.createElement('style');
			style.textContent = CSS;
			this.layout = label('layout');
			this.root.append(style, this.layout);
			this.mediaPanel = new MediaPanel(this.root);
			/** @type {WidgetSocket | null} */
			this._socket = null;
			/** @type {WidgetSettings} */
			this._settings = {};
			/** @type {WidgetContext | null} */
			this.context = null;
			this.scheduled = false;
			this.signature = '';
			// Fail closed until the host explicitly enters viewing mode.
			this._editMode = true;
		}

		/** @param {WidgetSocket | null} value - Host connection. */
		set socket(value) {
			if (value !== this._socket) {
				this.stop();
				this._socket = value;
				this.schedule();
			}
		}

		get socket() {
			return this._socket;
		}

		/** @param {WidgetSettings} value - Host settings. */
		set settings(value) {
			this._settings = value || {};
			const signature = JSON.stringify([
				this._settings.camera,
				this._settings.instance,
				this._settings.columns,
				this._settings.maxHeight,
				this._settings.showTimestamp,
				this._settings.mediaBaseUrl,
			]);
			if (signature !== this.signature) {
				this.signature = signature;
				this.stop();
				this.schedule();
			}
		}

		get settings() {
			return this._settings;
		}

		/** @param {boolean} value - Host editor state. */
		set editMode(value) {
			this._editMode = value !== false;
			if (this._editMode) {
				this.mediaPanel.close();
			}
			if (this.context) {
				for (const card of this.context.cards.values()) {
					this.updateActions(card);
				}
			}
		}

		get editMode() {
			return this._editMode;
		}

		connectedCallback() {
			this.schedule();
		}

		disconnectedCallback() {
			this.stop();
			this.layout.replaceChildren();
		}

		stop() {
			this.mediaPanel.close();
			const ctx = this.context;
			this.context = null;
			if (ctx?.ids.length && ctx.callback) {
				try {
					const result = ctx.socket.unsubscribeState(ctx.ids, ctx.callback);
					Promise.resolve(result).catch(() => {});
				} catch {
					// Host may already have disposed the connection.
				}
			}
			this.layout.replaceChildren();
		}

		schedule() {
			if (this.scheduled) {
				return;
			}
			this.scheduled = true;
			queueMicrotask(() => {
				this.scheduled = false;
				if (this.isConnected && !this.context) {
					void this.start();
				}
			});
		}

		/** @param {string} message - User-visible status. */
		message(message) {
			this.layout.replaceChildren(label('message', message));
		}

		/**
		 * Keep existing grid cards in natural camera-name order.
		 *
		 * @param {WidgetContext} ctx - Current widget context.
		 */
		sortGridCards(ctx) {
			if (this.localName !== 'iob-blink-grid' || this.context !== ctx || ctx.cards.size < 2) {
				return;
			}

			const sorted = [...ctx.cards.entries()].sort(([idA, cardA], [idB, cardB]) => {
				const nameA = cardA.title.textContent || idA;
				const nameB = cardB.title.textContent || idB;

				return CAMERA_NAME_COLLATOR.compare(nameA, nameB) || (idA < idB ? -1 : idA > idB ? 1 : 0);
			});

			for (let index = 0; index < sorted.length; index++) {
				const card = sorted[index][1];
				const current = this.layout.children[index];

				if (current !== card.element) {
					this.layout.insertBefore(card.element, current || null);
				}
			}
		}

		async start() {
			const socket = this.socket;
			if (!socket) {
				this.message('Warte auf ioBroker-Verbindung …');
				return;
			}
			const grid = this.localName === 'iob-blink-grid';
			const settings = { ...this.settings };
			const columns = grid ? Math.min(6, Math.max(1, Math.trunc(Number(settings.columns) || 3))) : 1;
			this.layout.className = grid ? 'layout grid' : 'layout';

			const configuredHeight = Number(settings.maxHeight);
			const maxHeight =
				grid && Number.isFinite(configuredHeight)
					? Math.min(4000, Math.max(0, Math.trunc(configuredHeight)))
					: 0;

			this.layout.style.maxHeight = maxHeight > 0 ? `${maxHeight}px` : '';
			// Configured columns are an upper limit. Narrow widgets shrink to fewer columns.
			const gap = (columns - 1) * 10;
			this.layout.style.maxWidth = grid ? `${columns * 360 + gap + 4}px` : '100%';
			this.layout.style.gridTemplateColumns = grid
				? `repeat(auto-fit, minmax(min(100%, max(200px, calc((100% - ${gap}px) / ${columns}))), 1fr))`
				: 'minmax(0, 1fr)';
			const ctx = {
				socket,
				settings,
				/** @type {Map<string, ReturnType<typeof makeCard>>} */
				cards: new Map(),
				/** @type {string[]} */
				ids: [],
				/** @type {WidgetCallback | null} */
				callback: null,
				renderQueued: false,
			};
			this.context = ctx;
			this.message('Kameras werden geladen …');
			try {
				let cameras;
				if (grid) {
					const instance = instanceId(settings.instance || 'blink.0');
					if (!instance) {
						this.message('Bitte eine Blink-Instanz wählen.');
						return;
					}
					const prefix = `${instance}.cameras.`;
					const objects = await socket.getObjectViewSystem('device', prefix, `${prefix}\u9999`);
					if (this.context !== ctx) {
						return;
					}
					cameras = Object.keys(objects || {})
						.filter(id => id.startsWith(prefix) && CAMERA_ID.test(id))
						.sort();
				} else {
					cameras =
						typeof settings.camera === 'string' && CAMERA_ID.test(settings.camera) ? [settings.camera] : [];
				}
				if (!cameras.length) {
					this.message(grid ? 'Keine Blink-Kameras gefunden.' : 'Bitte im Widget eine Blink-Kamera wählen.');
					return;
				}
				const omitted = Math.max(0, cameras.length - MAX_CAMERAS);
				cameras = cameras.slice(0, MAX_CAMERAS);
				this.layout.replaceChildren();
				for (const camera of cameras) {
					const card = makeCard(camera);
					ctx.cards.set(camera, card);
					card.fullButton.addEventListener('click', event => {
						event.stopPropagation();
						this.openFullscreen(ctx, camera, card);
					});
					card.liveButton.addEventListener('click', event => {
						event.stopPropagation();
						this.openMedia(ctx, camera, card, 'live');
					});
					card.historyButton.addEventListener('click', event => {
						event.stopPropagation();
						this.openMedia(ctx, camera, card, 'history');
					});
					card.archiveButton.addEventListener('click', event => {
						event.stopPropagation();
						this.openMedia(ctx, camera, card, 'archive');
					});
					this.updateActions(card);
					this.layout.append(card.element);
					for (const suffix of SUFFIXES) {
						ctx.ids.push(`${camera}.${suffix}`);
					}
				}
				if (omitted) {
					this.layout.append(label('message', `${omitted} weitere Kameras werden nicht angezeigt.`));
				}
				const ids = new Set(ctx.ids);
				ctx.callback = (id, state) => {
					if (this.context !== ctx || !ids.has(id)) {
						return;
					}
					const base = id.split('.').slice(0, 4).join('.');
					ctx.cards.get(base)?.states.set(id.slice(base.length + 1), state);
					if (!ctx.renderQueued) {
						ctx.renderQueued = true;
						queueMicrotask(() => {
							ctx.renderQueued = false;
							if (this.context === ctx) {
								for (const [camera, card] of ctx.cards) {
									this.renderCard(ctx, camera, card);
								}
								this.sortGridCards(ctx);
							}
						});
					}
				};
				await socket.subscribeState(ctx.ids, ctx.callback);
				await this.primeInitialStates(ctx);
			} catch {
				if (this.context === ctx) {
					this.stop();
					this.message('Kameradaten konnten nicht geladen werden.');
				}
			}
		}

		/**
		 * @param {WidgetContext} ctx - Current connection.
		 * @param {string} camera - Exact camera ID.
		 * @param {ReturnType<typeof makeCard>} card - Widget card.
		 */
		isCurrentCard(ctx, camera, card) {
			return this.isConnected && this.context === ctx && ctx.cards.get(camera) === card;
		}

		/**
		 * @param {ReturnType<typeof makeCard>} card - Widget card.
		 */
		updateActions(card) {
			card.liveButton.disabled = this.editMode;
			card.historyButton.disabled = this.editMode;
			card.archiveButton.disabled = this.editMode;
			card.fullButton.disabled =
				this.editMode || Boolean(card.image.hidden) || typeof card.picture.requestFullscreen !== 'function';
			card.fullButton.hidden = card.fullButton.disabled;
		}

		/**
		 * @param {ReturnType<typeof makeCard>} card - Widget card.
		 * @param {string} value - Status.
		 */
		actionMessage(card, value) {
			card.actionStatus.textContent = value;
			card.actionStatus.hidden = !value;
		}

		/**
		 * @param {WidgetContext} ctx - Current host connection.
		 * @param {string} camera - Exact camera ID.
		 * @param {ReturnType<typeof makeCard>} card - Widget card.
		 */
		openFullscreen(ctx, camera, card) {
			if (
				!this.isCurrentCard(ctx, camera, card) ||
				this.editMode ||
				card.image.hidden ||
				typeof card.picture.requestFullscreen !== 'function'
			) {
				return;
			}
			const failure = () => {
				if (this.isCurrentCard(ctx, camera, card)) {
					this.actionMessage(card, 'Vollbild in diesem Browser nicht verfügbar.');
				}
			};
			try {
				// Invoke immediately in the click event to preserve user activation.
				const fullscreen =
					this.root.fullscreenElement === card.picture || document.fullscreenElement === card.picture;
				const result =
					fullscreen && typeof document.exitFullscreen === 'function'
						? document.exitFullscreen()
						: card.picture.requestFullscreen();
				Promise.resolve(result).catch(failure);
			} catch {
				failure();
			}
		}

		/**
		 * @param {WidgetContext} ctx - Current host connection.
		 * @param {string} camera - Full camera ID.
		 * @param {ReturnType<typeof makeCard>} card - Widget card.
		 * @param {'history'|'archive'|'live'} mode - Requested media view.
		 */
		openMedia(ctx, camera, card, mode) {
			if (
				!this.isCurrentCard(ctx, camera, card) ||
				this.editMode ||
				!/^blink\.\d+\.cameras\.\d{1,20}$/.test(camera)
			) {
				return;
			}
			const origin = mediaOrigin(ctx.settings.mediaBaseUrl);
			if (!origin) {
				this.actionMessage(card, 'Bitte Web-Adapter-Adresse in den Widget-Einstellungen eintragen.');
				return;
			}
			const [adapter, instance, , cameraId] = camera.split('.');
			const base = `${origin}/${adapter}.${instance}/api/cameras/${cameraId}/`;
			const valid = () => this.isCurrentCard(ctx, camera, card) && !this.editMode;
			this.actionMessage(card, '');
			const name = card.title.textContent || 'Kamera';
			const opened =
				mode === 'live'
					? this.mediaPanel.openLive(
							base,
							cameraId,
							name,
							valid,
							ctx.socket,
							camera,
							`${origin}/${adapter}.${instance}/live/${cameraId}/index.m3u8`,
						)
					: this.mediaPanel.open(base, cameraId, name, mode, valid);
			if (!opened) {
				this.actionMessage(card, 'Medienfenster in diesem Browser nicht verfügbar.');
			}
		}

		/**
		 * Some hosts (including Aura) deliver changes only after subscribeState.
		 * Read existing values immediately, without overwriting newer live events.
		 * Limit concurrency and avoid reading large Base64 states when a valid
		 * stored image path is already available.
		 *
		 * @param {WidgetContext} ctx - Current connection and settings.
		 */
		async primeInitialStates(ctx) {
			if (this.context !== ctx || typeof ctx.socket.getState !== 'function') {
				return;
			}
			const cameras = [...ctx.cards.keys()];
			let next = 0;
			const worker = async () => {
				while (this.context === ctx && next < cameras.length) {
					const camera = cameras[next++];
					const card = ctx.cards.get(camera);
					if (!card) {
						continue;
					}
					const light = SUFFIXES.filter(suffix => suffix !== 'live.image_base64');
					const reads = await Promise.all(
						light.map(async suffix => {
							if (card.states.has(suffix)) {
								return { suffix, state: undefined };
							}
							return { suffix, state: await initialState(ctx.socket, `${camera}.${suffix}`) };
						}),
					);
					if (this.context !== ctx) {
						return;
					}
					// Apply both image URL states in one batch to avoid fetching an older image first.
					for (const { suffix, state } of reads) {
						if (state !== undefined && !card.states.has(suffix)) {
							ctx.callback?.(`${camera}.${suffix}`, state);
						}
					}
					const live = snapshotRef(camera, card.states.get('live.image_url')?.val, 'live');
					const motion = snapshotRef(camera, card.states.get('video.snapshot_url')?.val, 'motion');
					if (!live && !motion && !card.states.has('live.image_base64')) {
						const id = `${camera}.live.image_base64`;
						const state = await initialState(ctx.socket, id);
						if (
							this.context === ctx &&
							state !== undefined &&
							!card.states.has('live.image_base64') &&
							!snapshotRef(camera, card.states.get('live.image_url')?.val, 'live') &&
							!snapshotRef(camera, card.states.get('video.snapshot_url')?.val, 'motion')
						) {
							ctx.callback?.(id, state);
						}
					}
				}
			};
			await Promise.all(Array.from({ length: Math.min(INITIAL_CAMERA_WORKERS, cameras.length) }, worker));
		}

		/**
		 * @param {WidgetContext} ctx - Current connection and settings.
		 * @param {string} camera - Camera object ID.
		 * @param {ReturnType<typeof makeCard>} card - Widget card.
		 */
		renderCard(ctx, camera, card) {
			const val = suffix => card.states.get(suffix)?.val;
			const name = val('info.name');
			card.title.textContent =
				typeof name === 'string' && name.trim() ? name.slice(0, 160) : `Kamera ${camera.split('.').pop()}`;
			const volts = val('status.battery_volt');
			const low = val('battery.low') === true;
			card.battery.textContent = low
				? 'Batterie schwach'
				: typeof volts === 'number' && Number.isFinite(volts) && volts > 0
					? `Batterie: ${volts.toFixed(2)} V`
					: '';
			card.battery.hidden = !card.battery.textContent;
			const live = snapshotRef(camera, val('live.image_url'), 'live');
			const motion = snapshotRef(camera, val('video.snapshot_url'), 'motion');
			const ref = live && motion ? (live.time >= motion.time ? live : motion) : live || motion;
			const base = card.states.get('live.image_base64');
			let time = ref?.time || 0;
			const source = ref?.kind === 'motion' ? 'Bewegungsbild' : 'Snapshot';
			/** @type {string | null} */
			let data = null;
			if (!ref) {
				data = jpeg(base?.val);
				time = data && typeof base?.ts === 'number' && Number.isFinite(base.ts) ? base.ts : 0;
			}
			const key = ref?.key || (data ? `base64:${base?.ts || 0}:${base?.lc || 0}` : '');
			card.timestamp.hidden = ctx.settings.showTimestamp === false || !time;
			card.timestamp.textContent = time
				? `${source} · gespeichert: ${new Date(time).toLocaleString('de-DE')}`
				: '';
			if (key === card.key) {
				return;
			}
			card.key = key;
			const serial = ++card.serial;
			card.image.hidden = true;
			card.image.removeAttribute('src');
			this.updateActions(card);
			card.placeholder.hidden = false;
			card.placeholder.textContent = key ? 'Bild wird geladen …' : 'Kein gespeichertes Bild';
			if (!key) {
				return;
			}
			const show = url => {
				if (this.context !== ctx || card.serial !== serial) {
					return;
				}
				if (!url) {
					card.placeholder.textContent = 'Gespeichertes Bild nicht verfügbar';
					return;
				}
				card.image.onerror = () => {
					if (this.context === ctx && card.serial === serial) {
						card.image.hidden = true;
						card.placeholder.hidden = false;
						card.placeholder.textContent = 'Bild kann nicht angezeigt werden';
						this.updateActions(card);
					}
				};
				card.image.src = url;
				card.image.hidden = false;
				card.placeholder.hidden = true;
				this.updateActions(card);
			};
			if (ref) {
				Promise.resolve()
					.then(() => (this.context === ctx && card.serial === serial ? readSnapshot(ctx.socket, ref) : null))
					.then(show)
					.catch(() => show(null));
			} else {
				show(data);
			}
		}
	}

	if (!customElements.get('iob-blink-camera')) {
		customElements.define('iob-blink-camera', class extends BlinkWidget {});
	}
	if (!customElements.get('iob-blink-grid')) {
		customElements.define('iob-blink-grid', class extends BlinkWidget {});
	}
})();
