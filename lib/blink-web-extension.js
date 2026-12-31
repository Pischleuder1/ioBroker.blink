'use strict';

// These deadlines belong to the directory query and preview child process.
const deadlines = require('node:timers');
const http = require('node:http');
const { resolveInstancePaths, validateNamespace } = require('./instance-paths');
const { checkHostInstanceResources } = require('./instance-directory-conflicts');
const { resolveInstancePorts, matchesHlsInstanceIdentity } = require('./instance-ports');

function respond(res, status) {
	if (res.destroyed || res.writableEnded) {
		return;
	}

	if (res.headersSent) {
		res.destroy();
		return;
	}

	res.writeHead(status, {
		'Content-Type': 'text/plain; charset=utf-8',
		'Cache-Control': 'no-store',
		'X-Content-Type-Options': 'nosniff',
	});

	res.end();
}

function removeCorsHeaders(res) {
	for (const name of [
		'Access-Control-Allow-Origin',
		'Access-Control-Allow-Credentials',
		'Access-Control-Allow-Headers',
		'Access-Control-Allow-Methods',
		'Access-Control-Expose-Headers',
		'Access-Control-Allow-Private-Network',
		'Access-Control-Max-Age',
	]) {
		res.removeHeader(name);
	}
}

function ipv4Number(value) {
	if (typeof value !== 'string') {
		return null;
	}

	// IPv4-Adressen auf Dual-Stack-Sockets.
	if (value.startsWith('::ffff:')) {
		value = value.slice(7);
	}

	if (!/^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/.test(value)) {
		return null;
	}

	const parts = value.split('.').map(Number);

	if (parts.some(part => part > 255)) {
		return null;
	}

	return parts.reduce((result, part) => result * 256 + part, 0) >>> 0;
}

function prefixMask(bits) {
	return (0xffffffff << (32 - bits)) >>> 0;
}

function inNetwork(address, network, mask) {
	return address !== null && (address & mask) >>> 0 === network;
}

function createLanPolicy(native, webSettings) {
	// Ein geschuetzter Web-Server darf nicht
	// versehentlich heruntergestuft werden.
	if (webSettings?.auth !== false || webSettings?.secure !== false) {
		return null;
	}

	if (!/^web\.[0-9]+$/.test(native.webInstance || '')) {
		return null;
	}

	const cidr = String(native.liveWebLanCidr || '').match(/^([0-9.]+)\/([0-9]{1,2})$/);

	if (!cidr) {
		return null;
	}

	const network = ipv4Number(cidr[1]);
	const bits = Number(cidr[2]);

	if (network === null || bits < 8 || bits > 32) {
		return null;
	}

	const mask = prefixMask(bits);

	if ((network & mask) >>> 0 !== network) {
		return null;
	}

	// Nur RFC1918-Netze zulassen.
	/** @type {[string, number][]} */
	const privateRanges = [
		['10.0.0.0', 8],
		['172.16.0.0', 12],
		['192.168.0.0', 16],
	];

	const privateNetwork = privateRanges.some(
		([base, prefix]) => bits >= prefix && inNetwork(network, ipv4Number(base), prefixMask(prefix)),
	);

	if (!privateNetwork) {
		return null;
	}

	const host = String(native.liveWebLanHost || '').match(/^([0-9.]+):([0-9]{1,5})$/);

	if (!host) {
		return null;
	}

	const port = Number(host[2]);

	if (
		port < 1 ||
		port > 65535 ||
		port !== Number(webSettings.port) ||
		!inNetwork(ipv4Number(host[1]), network, mask)
	) {
		return null;
	}

	return {
		network,
		mask,
		host: `${host[1]}:${port}`,
		origin: `http://${host[1]}:${port}`,
		iframeOrigin: resolveLanIframeOrigin(native, network, mask),
		widgetLiveEnabled: native.liveWebLanWidgetLiveEnabled === true,
		widgetMediaOrigin: resolveLanIframeOrigin(
			{
				liveWebLanIframeEnabled: native.liveWebLanWidgetMediaEnabled,
				liveWebLanIframeOrigin: native.liveWebLanWidgetMediaOrigin,
			},
			network,
			mask,
		),
	};
}

/**
 * Resolves an explicitly trusted local visualization origin.
 * Invalid or disabled settings preserve the restrictive default.
 *
 * @param native Blink instance configuration.
 * @param network Allowed IPv4 network.
 * @param mask IPv4 network mask.
 */
function resolveLanIframeOrigin(native, network, mask) {
	if (native.liveWebLanIframeEnabled !== true || typeof native.liveWebLanIframeOrigin !== 'string') {
		return null;
	}

	const match = /^http:\/\/([0-9.]+)(?::([0-9]{1,5}))?\/?$/.exec(native.liveWebLanIframeOrigin.trim());

	if (!match || !inNetwork(ipv4Number(match[1]), network, mask)) {
		return null;
	}

	const port = match[2] === undefined ? 80 : Number(match[2]);

	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		return null;
	}

	return `http://${match[1]}${port === 80 ? '' : `:${port}`}`;
}

/**
 * Identifies a permitted cross-origin iframe document navigation.
 * This exception must never apply to API or media requests.
 *
 * @param req Incoming HTTP request.
 * @param policy Trusted LAN policy.
 */
function isAllowedDashboardFrame(req, policy) {
	if (!policy?.iframeOrigin || req.method !== 'GET') {
		return false;
	}

	const headers = req.headers || {};

	if (
		headers['sec-fetch-mode'] !== 'navigate' ||
		headers['sec-fetch-dest'] !== 'iframe' ||
		typeof headers.referer !== 'string'
	) {
		return false;
	}

	try {
		return new URL(headers.referer).origin === policy.iframeOrigin;
	} catch {
		return false;
	}
}

/**
 * The native widget exception is only for explicitly marked read-only routes.
 * HTTP browsers may omit Fetch Metadata; the exact Origin is still mandatory.
 *
 * @param req Incoming HTTP request.
 * @param policy Trusted LAN policy.
 */
function widgetMediaReadAllowed(req, policy) {
	if (!policy?.widgetMediaOrigin || req.method !== 'GET' || req.headers?.origin !== policy.widgetMediaOrigin) {
		return false;
	}
	const mode = req.headers['sec-fetch-mode'];
	const dest = req.headers['sec-fetch-dest'];
	return (mode === undefined || mode === 'cors') && (dest === undefined || dest === 'empty' || dest === 'video');
}

function lanRequestAllowed(req, policy, widgetRead = false) {
	const headers = req.headers || {};

	// Nur die direkte TCP-Gegenstelle verwenden.
	// Weitergeleitete Client-Adressen nicht vertrauen.
	const peer = ipv4Number(req.socket?.remoteAddress);

	if (!inNetwork(peer, policy.network, policy.mask)) {
		return false;
	}

	if (headers.host !== policy.host) {
		return false;
	}

	// Kein Zugriff ueber erkennbare Reverse-Proxys.
	if (
		Object.keys(headers).some(
			name => name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'x-real-ip',
		)
	) {
		return false;
	}

	if (
		headers.origin !== undefined &&
		headers.origin !== policy.origin &&
		!(widgetRead && headers.origin === policy.widgetMediaOrigin)
	) {
		return false;
	}

	return true;
}

// Only camera types and devices with a confirmed
// LiveView integration are enabled in the dashboard.

// CAMERA_HEALTH_1939:
// Use only validated numeric values from ioBroker.
// No inferred battery percentages or thresholds.

// DASHBOARD_MODEL_RENDERER_1956_BEGIN

function renderCameraModel1956(camera) {
	const models = new Map([
		['white', 'Blink - klassische Baureihe'],
		['xt', 'Blink XT'],
		['xt2', 'Blink XT2'],
		['indoor', 'Blink Indoor'],
		['outdoor', 'Blink Outdoor'],
		['outdoor3', 'Blink Outdoor 3'],
		['outdoor4', 'Blink Outdoor 4'],
		['mini', 'Blink Mini'],
		['mini2', 'Blink Mini 2'],
		['video_doorbell', 'Blink Video Doorbell'],
	]);

	const families = new Map([
		['white', 'Blink - klassische Baureihe'],
		['xt', 'Blink XT'],
		['xt2', 'Blink XT2'],
		['catalina', 'Blink Indoor / Outdoor'],
		['owl', 'Blink Mini'],
		['hawk', 'Blink Mini 2'],
	]);

	const knownProducts = new Set([
		'white',
		'xt',
		'xt2',
		'catalina',
		'default',
		'owl',
		'hawk',
		'lotus',
		'superior',
		'superior_owl',
	]);

	const model = camera?.modelInfo?.model;
	const product = camera?.modelInfo?.product;

	const label =
		(model === 'dunlin' ? 'Blink Dunlin' : '') || models.get(model) || families.get(product) || 'Modell unbekannt';

	const detail = knownProducts.has(product) ? ` (${product})` : '';

	return (
		`<span class="camera-model" ` +
		`style="display:block;font-size:0.72em;` +
		`font-weight:400;opacity:0.8;` +
		`margin-top:4px;line-height:1.4">${label}${detail}</span>`
	);
}

// DASHBOARD_MODEL_RENDERER_1956_END

/**
 * Accept only confirmed Celsius readings, including a real zero or negative value.
 *
 * @param state ioBroker temperature state.
 */
function confirmedTemperature(state) {
	const value = state?.val;
	return state?.ack === true &&
		(state.q == null || state.q === 0) &&
		typeof value === 'number' &&
		Number.isFinite(value) &&
		value >= -100 &&
		value <= 100
		? value
		: null;
}

function renderCameraHealth(camera) {
	const health = camera.health || {};

	const voltage = health.voltage;

	const wifi = health.wifi;

	const powered = camera.type === 'owl' || camera.type === 'mini';

	const validVoltage = typeof voltage === 'number' && Number.isFinite(voltage) && voltage > 0 && voltage <= 20;

	const validWifi = typeof wifi === 'number' && Number.isFinite(wifi) && wifi >= -120 && wifi < 0;

	const voltageText = validVoltage ? `${voltage.toFixed(2).replace('.', ',')} V` : 'Unbekannt';

	const wifiText = validWifi ? `${Math.round(wifi)} dBm` : 'Unbekannt';

	const temperature = health.temperature;
	const temperatureText =
		typeof temperature === 'number' && Number.isFinite(temperature)
			? `${temperature.toLocaleString('de-DE', { maximumFractionDigits: 1 })} °C`
			: '–';
	const temperatureLabel = temperatureText === '–' ? 'Temperatur nicht verfügbar' : `Temperatur: ${temperatureText}`;
	const temperatureIcon = `
        <span class="temperature-indicator" title="${temperatureLabel}">
            <svg viewBox="0 0 24 24" width="17" height="19"
                 fill="none" stroke="currentColor" stroke-width="1.7"
                 stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M9 14.5V5a3 3 0 0 1 6 0v9.5a5 5 0 1 1-6 0z"/>
                <path d="M12 9v9"/>
                <circle cx="12" cy="18" r="1.5" fill="currentColor" stroke="none"/>
            </svg>
            <strong data-temperature-camera="${/^[0-9]{1,20}$/.test(String(camera.id)) ? camera.id : ''}"
                    aria-label="${temperatureLabel}" title="${temperatureLabel}">${temperatureText}</strong>
        </span>`;

	const motion = health.motionEnabled;
	const motionClass = motion === true ? 'motion-on' : motion === false ? 'motion-off' : 'motion-unknown';
	const motionLabel =
		motion === true
			? 'Bewegungserkennung an'
			: motion === false
				? 'Bewegungserkennung aus'
				: 'Bewegungserkennung unbekannt';
	const motionIcon = `
        <span class="motion-indicator ${motionClass}"
              data-motion-camera="${/^[0-9]{1,20}$/.test(String(camera.id)) ? camera.id : ''}"
              role="img" aria-label="${motionLabel}" title="${motionLabel}">
            <svg viewBox="0 0 24 24"
                 width="19" height="19" fill="none"
                 stroke="currentColor" stroke-width="1.8"
                 stroke-linecap="round" stroke-linejoin="round"
                 aria-hidden="true">
                <circle cx="13" cy="4" r="2" fill="currentColor" stroke="none"/>
                <path d="m7 11 4-4 4 5 4 1M11 7l-2 7 5 3 2 5M9 14l-2 5-4 2"/>
                <path class="motion-slash" d="M3 3l18 18"/>
                <path class="motion-question" d="M19 3a2 2 0 0 1 1 4v1M20 10h.01"/>
            </svg>
        </span>`;

	let updated = '';

	if (
		!powered &&
		validVoltage &&
		typeof health.batteryUpdated === 'number' &&
		Number.isFinite(health.batteryUpdated) &&
		health.batteryUpdated > 0 &&
		health.batteryUpdated <= Date.now() + 60000
	) {
		const date = new Date(health.batteryUpdated);

		const formatted = new Intl.DateTimeFormat('de-DE', {
			timeZone: 'Europe/Berlin',
			dateStyle: 'short',
			timeStyle: 'short',
		}).format(date);

		const old = Date.now() - health.batteryUpdated > 24 * 60 * 60 * 1000;

		updated = `
            <div class="health-updated">
                Batteriedatenpunkt: ${formatted}
                ${old ? ' · älter als 24 h' : ''}
            </div>`;
	}

	const batteryIcon = `
        <svg viewBox="0 0 24 24"
             width="19" height="19"
             fill="none" stroke="currentColor"
             stroke-width="1.7"
             aria-hidden="true">
            <rect x="2" y="6"
                  width="18" height="12"
                  rx="2"/>
            <path d="M22 10v4"/>
        </svg>`;

	const powerIcon = `
        <svg viewBox="0 0 24 24"
             width="19" height="19"
             fill="none" stroke="currentColor"
             stroke-width="1.7"
             stroke-linecap="round"
             aria-hidden="true">
            <path d="M9 3v5M15 3v5"/>
            <path d="M7 8h10v4a5 5 0 0 1-10 0z"/>
            <path d="M12 17v4"/>
        </svg>`;

	const wifiIcon = `
        <svg viewBox="0 0 24 24"
             width="19" height="19"
             fill="none" stroke="currentColor"
             stroke-width="1.7"
             stroke-linecap="round"
             aria-hidden="true">
            <path d="M3 9a14 14 0 0 1 18 0"/>
            <path d="M6 13a9 9 0 0 1 12 0"/>
            <path d="M9 17a4 4 0 0 1 6 0"/>
            <circle cx="12" cy="21"
                    r=".8" fill="currentColor"/>
        </svg>`;

	return `
        <div class="camera-health">

            <div class="health-row">

                <div class="health-value">
                    ${powered ? powerIcon : batteryIcon}
                    <div>
                        <span class="health-label">
                            ${powered ? 'Versorgung' : 'Batterie'}
                        </span>
                        <strong>
                            ${powered ? 'Netzbetrieb' : voltageText}
                        </strong>
                    </div>
                </div>

                <div class="health-value health-wireless">
                    ${wifiIcon}
                    <div>
                        <span class="health-label">
                            WLAN
                        </span>
                        <strong>${wifiText}</strong>
                    </div>
                    ${motionIcon}
                    ${temperatureIcon}
                </div>

            </div>

            ${updated}

        </div>`;
}

function dashboardLiveSupported(cameraId, type) {
	return require('./liveview-routing').canAttemptNativeLiveView(cameraId, type);
}

function dashboardClient(basePath) {
	'use strict';

	// One read-only request for all motion indicators, independent of LiveView support.
	const motionIndicators = Array.from(globalThis.document.querySelectorAll('.motion-indicator[data-motion-camera]'));
	if (motionIndicators.length > 0) {
		const temperatureIndicators = Array.from(globalThis.document.querySelectorAll('[data-temperature-camera]'));
		let motionPolling = false;
		let motionStopped = false;

		function updateMotion(states) {
			for (const indicator of motionIndicators) {
				const id = indicator.getAttribute('data-motion-camera');
				const value = id && /^[0-9]{1,20}$/.test(id) ? states?.[id] : null;
				const kind = value === true ? 'motion-on' : value === false ? 'motion-off' : 'motion-unknown';
				const label =
					value === true
						? 'Bewegungserkennung an'
						: value === false
							? 'Bewegungserkennung aus'
							: 'Bewegungserkennung unbekannt';
				indicator.classList.remove('motion-on', 'motion-off', 'motion-unknown');
				indicator.classList.add(kind);
				indicator.setAttribute('aria-label', label);
				indicator.setAttribute('title', label);
			}
			for (const indicator of temperatureIndicators) {
				const id = indicator.getAttribute('data-temperature-camera');
				const value = id && /^[0-9]{1,20}$/.test(id) ? states?.temperature?.[id] : null;
				const valid = typeof value === 'number' && Number.isFinite(value) && value >= -100 && value <= 100;
				const text = valid ? `${value.toLocaleString('de-DE', { maximumFractionDigits: 1 })} °C` : '–';
				const label = valid ? `Temperatur: ${text}` : 'Temperatur nicht verfügbar';
				indicator.textContent = text;
				indicator.setAttribute('aria-label', label);
				indicator.setAttribute('title', label);
				indicator.parentElement?.setAttribute('title', label);
			}
		}

		async function pollMotion() {
			if (motionStopped || motionPolling || globalThis.document.visibilityState === 'hidden') {
				return;
			}
			motionPolling = true;
			const controller = new AbortController();
			const timeout = globalThis.window.setTimeout(() => controller.abort(), 4500);
			try {
				const response = await fetch(`${basePath}/api/cameras/motion`, {
					cache: 'no-store',
					credentials: 'same-origin',
					signal: controller.signal,
				});
				if (!response.ok) {
					throw new Error('MOTION_STATUS_UNAVAILABLE');
				}
				const states = await response.json();
				if (!motionStopped) {
					updateMotion(states);
				}
			} catch {
				if (!motionStopped) {
					updateMotion(null);
				}
			} finally {
				globalThis.window.clearTimeout(timeout);
				motionPolling = false;
			}
		}

		const motionTimer = globalThis.window.setInterval(() => void pollMotion(), 3000);
		globalThis.window.addEventListener(
			'pagehide',
			() => {
				motionStopped = true;
				globalThis.window.clearInterval(motionTimer);
			},
			{ once: true },
		);
		void pollMotion();
	}

	for (const controlsElement of globalThis.document.querySelectorAll('.live-controls[data-camera-id]')) {
		if (controlsElement.tagName !== 'DIV') {
			continue;
		}

		const controls = /** @type {HTMLDivElement} */ (controlsElement);
		const id = controls.dataset.cameraId;

		if (typeof id !== 'string' || !/^[0-9]{1,20}$/.test(id)) {
			continue;
		}

		const card = controls.closest('.card');

		if (!card) {
			continue;
		}

		const previewElement = card.querySelector('.preview');
		const statusElement = card.querySelector('.status');
		const startElement = controls.querySelector('.live-start');
		const stopElement = controls.querySelector('.live-stop');
		const messageElement = controls.querySelector('.live-message');

		if (
			!previewElement ||
			!statusElement ||
			!startElement ||
			!stopElement ||
			!messageElement ||
			startElement.tagName !== 'BUTTON' ||
			stopElement.tagName !== 'BUTTON'
		) {
			continue;
		}

		const preview = previewElement;
		const status = statusElement;
		const start = /** @type {HTMLButtonElement} */ (startElement);
		const stop = /** @type {HTMLButtonElement} */ (stopElement);
		const message = messageElement;

		const api = `${basePath}/api/cameras/${id}/live`;

		const url = `${basePath}/live/${id}/index.m3u8`;

		const video = globalThis.document.createElement('video');

		video.className = 'live-video';
		video.controls = true;
		video.playsInline = true;
		video.preload = 'none';
		video.hidden = true;

		preview.appendChild(video);

		const nativeHls = Boolean(video.canPlayType('application/vnd.apple.mpegurl'));

		/**
		 * @typedef {object} DashboardHlsPlayer
		 * @property {() => void} destroy Releases the HLS player and its associated resources.
		 * @property {() => void} stopLoad Stops loading HLS media data.
		 * @property {(url: string) => void} loadSource Loads the specified HLS playlist URL.
		 * @property {(media: HTMLMediaElement) => void} attachMedia Connects the HLS player to the media element.
		 * @property {(event: string, handler: (event: string, data: {fatal?: boolean}) => void) => void} on Registers a handler for an HLS player event.
		 */
		/**
		 * @typedef {object} DashboardHlsConstructor
		 * @property {() => boolean} isSupported Reports whether the browser supports HLS playback through this library.
		 * @property {{ERROR: string, MANIFEST_PARSED: string, MEDIA_ATTACHED: string}} Events Provides the event identifiers used by the dashboard player.
		 */
		const HlsClass =
			/** @type {Window & {Hls?: DashboardHlsConstructor & (new (config?: object) => DashboardHlsPlayer)}} */ (
				globalThis.window
			).Hls;

		const hlsSupported = Boolean(HlsClass && typeof HlsClass.isSupported === 'function' && HlsClass.isSupported());

		const playbackSupported = hlsSupported || nativeHls;

		/** @type {DashboardHlsPlayer | null} */
		let hls = null;
		let sourceAttached = false;

		let pendingUntil = 0;
		let sending = false;
		let polling = false;
		let stopped = false;
		let previousMode = null;
		let timer = null;
		let playbackError = false;

		function clearVideo() {
			sourceAttached = false;

			if (hls) {
				const previous = hls;

				hls = null;

				previous.destroy();
			}

			video.pause();

			if (video.hasAttribute('src')) {
				video.removeAttribute('src');
				video.load();
			}

			video.hidden = true;
			playbackError = false;
		}

		function requestPlayback() {
			video.play().catch(() => {
				if (sourceAttached && !video.hidden) {
					message.textContent = 'Bitte Wiedergabetaste drücken.';
				}
			});
		}

		function showVideo() {
			if (!playbackSupported) {
				message.textContent = 'HLS-Wiedergabe wird nicht unterstützt.';

				return;
			}

			video.hidden = false;

			// Nicht bei jeder Statusabfrage neu verbinden.
			if (sourceAttached) {
				return;
			}

			sourceAttached = true;
			playbackError = false;

			if (hlsSupported && HlsClass) {
				try {
					const player = new HlsClass({
						enableWorker: false,
						lowLatencyMode: false,

						liveSyncDurationCount: 2,
						liveMaxLatencyDurationCount: 4,

						maxBufferLength: 10,
						backBufferLength: 5,
					});

					hls = player;

					player.on(HlsClass.Events.MEDIA_ATTACHED, () => {
						if (hls === player && sourceAttached) {
							player.loadSource(url);
						}
					});

					player.on(HlsClass.Events.MANIFEST_PARSED, () => {
						if (hls === player && sourceAttached) {
							requestPlayback();
						}
					});

					player.on(HlsClass.Events.ERROR, (_event, data) => {
						if (hls !== player || !sourceAttached || !data.fatal) {
							return;
						}

						playbackError = true;

						message.textContent = 'HLS-Wiedergabefehler.';

						// Kein neuer Kamera-Startbefehl.
						// Keine automatische Verlaengerung.
						player.stopLoad();
					});

					player.attachMedia(video);
				} catch {
					playbackError = true;

					message.textContent = 'HLS-Player konnte nicht starten.';

					if (hls) {
						hls.destroy();
						hls = null;
					}
				}

				return;
			}

			// Native HLS-Wiedergabe als Alternative,
			// wenn MediaSource nicht verfuegbar ist.
			video.src = url;

			requestPlayback();
		}

		video.addEventListener('error', () => {
			if (!video.hidden) {
				playbackError = true;

				message.textContent = 'Video momentan nicht verfügbar.';
			}
		});

		async function poll() {
			if (polling || stopped) {
				return;
			}

			polling = true;

			try {
				const response = await fetch(api, {
					cache: 'no-store',
					credentials: 'same-origin',
				});

				if (!response.ok) {
					throw new Error('STATUS_UNAVAILABLE');
				}

				const state = await response.json();

				if (stopped) {
					return;
				}

				const now = Date.now();

				if (state.mode === 'starting' || state.mode === 'running' || state.mode === 'error') {
					pendingUntil = 0;
				}

				const waiting = pendingUntil > now;

				const busy = waiting || state.mode === 'starting' || state.active;

				start.disabled =
					sending ||
					busy ||
					state.unsupported ||
					!playbackSupported ||
					!['idle', 'error'].includes(state.mode);

				stop.disabled = sending || !busy;

				if (state.playable) {
					status.textContent = '● LiveView aktiv';
					status.classList.add('active');

					if (previousMode !== 'running') {
						message.textContent = 'LiveView läuft.';
					}

					showVideo();
				} else {
					clearVideo();

					status.classList.remove('active');

					if (waiting || state.mode === 'starting') {
						status.textContent = '● LiveView wird gestartet …';

						message.textContent = 'Verbindung zur Kamera wird aufgebaut.';
					} else if (state.mode === 'error') {
						status.textContent = '● LiveView nicht verfügbar';

						message.textContent = 'LiveView konnte nicht gestartet werden.';
					} else {
						status.textContent = '● LiveView inaktiv';

						if (previousMode !== 'idle') {
							message.textContent = playbackSupported
								? 'Letzte Aufnahme'
								: 'HLS-Wiedergabe nicht unterstützt.';
						}
					}
				}

				previousMode = state.mode;

				if (state.playable && playbackError) {
					message.textContent = 'Video momentan nicht verfügbar.';
				}
			} catch {
				clearVideo();

				start.disabled = true;
				stop.disabled = true;

				message.textContent = 'Verbindung zum Adapter unterbrochen.';
			} finally {
				polling = false;
			}
		}

		async function control(action) {
			if (sending || stopped) {
				return;
			}

			sending = true;

			start.disabled = true;
			stop.disabled = true;

			try {
				const response = await fetch(`${api}/${action}`, {
					method: 'POST',
					credentials: 'same-origin',
					headers: {
						'X-Blink-Dashboard': '1',
					},
				});

				if (response.status !== 202) {
					throw new Error('COMMAND_REJECTED');
				}

				if (action === 'start') {
					pendingUntil = Date.now() + 40000;

					message.textContent = 'LiveView wird gestartet …';
				} else {
					pendingUntil = 0;

					clearVideo();

					message.textContent = 'LiveView wird beendet …';
				}
			} catch {
				message.textContent = 'Befehl nicht angenommen.';
			} finally {
				sending = false;

				void poll();
			}
		}

		start.disabled = true;
		stop.disabled = true;

		start.addEventListener('click', () => void control('start'));

		stop.addEventListener('click', () => void control('stop'));

		// Ausschliesslich Statusabfragen.
		// Keine automatischen LiveView-Startbefehle.
		timer = globalThis.window.setInterval(() => void poll(), 1500);

		globalThis.window.addEventListener(
			'pagehide',
			() => {
				stopped = true;

				globalThis.window.clearInterval(timer);

				clearVideo();
			},
			{ once: true },
		);

		void poll();
	}
}

function dashboardScript(namespace = 'blink.0') {
	return `(${dashboardClient.toString()})(${JSON.stringify(`/${validateNamespace(namespace)}`)});`;
}

function selectCameraStates(states, prefix, suffix) {
	return Object.fromEntries(
		Object.entries(states || {}).filter(([id]) => {
			if (!id.startsWith(prefix)) {
				return false;
			}

			const tail = id.slice(prefix.length);
			const separator = tail.indexOf('.');

			return (
				separator > 0 && /^[0-9]{1,20}$/.test(tail.slice(0, separator)) && tail.slice(separator + 1) === suffix
			);
		}),
	);
}

/**
 * Provides instance-specific Blink web routes and dashboard services.
 */
class BlinkWebExtension {
	/**
	 * Initializes web extension state and instance configuration.
	 *
	 * @param server Web server instance.
	 * @param webSettings Web adapter configuration.
	 * @param adapter Associated ioBroker adapter.
	 * @param instanceSettings Blink instance configuration.
	 * @param app Web application.
	 */
	constructor(server, webSettings, adapter, instanceSettings, app) {
		this.supportsHotReload = true;
		this.active = false;
		this.pending = new Map();
		this.adapter = adapter;
		this.dashboardReady = false;

		this.controlPending = new Set();
		this.controlCooldown = new Map();

		this.previewCache = new Map();
		this.previewJobs = new Map();
		this.previewChildren = new Set();

		this.previewLanes = [Promise.resolve(), Promise.resolve()];

		this.previewLane = 0;

		this.lan = null;
		this.widgetMediaRequests = new WeakSet();
		this.widgetLiveRequests = new WeakSet();

		// MULTI_INSTANCE_WEB_GUARD_2315_BEGIN

		const instanceId2315 = instanceSettings?._id;
		const instancePrefix2315 = 'system.adapter.';

		if (typeof instanceId2315 !== 'string' || !instanceId2315.startsWith(instancePrefix2315)) {
			return;
		}

		try {
			validateNamespace(instanceId2315.slice(instancePrefix2315.length));
		} catch {
			return;
		}

		// MULTI_INSTANCE_WEB_GUARD_2315_END

		// MULTIHOST_GUARD_2258_BEGIN
		const blinkHost = instanceSettings?.common?.host;
		const webHost = adapter?.host;

		if (
			typeof blinkHost !== 'string' ||
			!blinkHost.trim() ||
			blinkHost !== blinkHost.trim() ||
			Array.from(blinkHost).some(character => {
				const code = character.charCodeAt(0);
				return code <= 31 || code === 127;
			}) ||
			typeof webHost !== 'string' ||
			blinkHost !== webHost
		) {
			adapter?.log?.warn('Blink web extension disabled: ' + 'local host assignment missing or inconsistent');

			return;
		}
		// MULTIHOST_GUARD_2258_END

		const native = instanceSettings?.native || {};

		// Explicit binding to one canonical web instance.
		const selectedWebInstance = native.webInstance;
		const selectedWebMatch =
			typeof selectedWebInstance === 'string' ? /^web\.(0|[1-9][0-9]*)$/.exec(selectedWebInstance) : null;

		if (
			!selectedWebMatch ||
			selectedWebMatch[0] !== selectedWebInstance ||
			!Number.isSafeInteger(Number(selectedWebMatch[1])) ||
			adapter?.namespace !== selectedWebInstance
		) {
			adapter?.log?.warn('Blink web extension disabled: invalid or mismatched web instance');
			return;
		}

		let instancePaths;

		try {
			instancePaths = resolveInstancePaths(instanceSettings._id.slice('system.adapter.'.length), native);
		} catch {
			adapter?.log?.warn('Blink web extension disabled: ' + 'invalid data directory configuration');

			return;
		}

		this.namespace = instancePaths.namespace;
		this.basePath = `/${this.namespace}`;
		this.cameraStatePrefix = `${this.namespace}.cameras.`;
		this.snapshotRoot = instancePaths.snapshotDir;

		let instancePorts;

		try {
			instancePorts = resolveInstancePorts(this.namespace, native);
		} catch {
			adapter?.log?.warn('Blink web extension disabled: ' + 'invalid streaming port or HLS bind configuration');

			return;
		}

		this.hlsProxyHost = instancePorts.hlsProxyHost;
		this.hlsProxyPort = instancePorts.hlsPort;

		this.archiveConfig = Object.freeze({
			archiveEnabled: native.archiveEnabled === true,
			archiveDir: instancePaths.archiveDir,
			archiveCreateCameraFolders: native.archiveCreateCameraFolders !== false,
		});

		const mode = native.liveWebSecurityMode ?? 'protected';

		if (mode === 'trustedLan') {
			this.lan = createLanPolicy(native, webSettings);

			if (!this.lan) {
				adapter?.log?.warn('Blink HLS LAN mode disabled: ' + 'invalid configuration');

				return;
			}
			if (native.liveWebLanIframeEnabled === true && !this.lan.iframeOrigin) {
				adapter?.log?.warn('Blink LAN iframe integration disabled: invalid visualization origin');
			}
			if (native.liveWebLanWidgetMediaEnabled === true && !this.lan.widgetMediaOrigin) {
				adapter?.log?.warn('Blink LAN widget media disabled: invalid visualization origin');
			}
		} else if (mode === 'protected') {
			if (webSettings?.auth !== true || webSettings?.secure !== true) {
				adapter?.log?.warn('Blink HLS web extension disabled: ' + 'HTTPS and authentication required');

				return;
			}
		} else {
			adapter?.log?.warn('Blink HLS web extension disabled: ' + 'unknown security mode');

			return;
		}

		if (!app || typeof app.use !== 'function') {
			return;
		}

		this.directoryPaths2284 = instancePaths;
		this.directoryPorts2287 = instancePorts;
		this.directoryHost2284 = blinkHost;
		this.directoryCheck2284 = null;

		this.active = true;

		app.use(
			`${this.basePath}/live`,
			this.guardDirectoryRoute2284('GET', (req, res) => this.handle(req, res), false, false, true),
		);

		if (typeof app.get === 'function') {
			app.get(
				`${this.basePath}/`,
				this.guardDirectoryRoute2284('GET', (req, res) => this.dashboard(req, res), true),
			);

			app.get(
				`${this.basePath}/preview/:cameraId.jpg`,
				this.guardDirectoryRoute2284('GET', (req, res) => {
					return this.preview(req, res);
				}),
			);

			app.get(
				`${this.basePath}/hls.min.js`,
				this.guardDirectoryRoute2284('GET', (req, res) => {
					this.serveHlsLibrary(req, res);
				}),
			);

			app.get(
				`${this.basePath}/dashboard.js`,
				this.guardDirectoryRoute2284('GET', (req, res) => {
					this.serveDashboardScript(req, res);
				}),
			);

			app.get(
				`${this.basePath}/api/cameras/motion`,
				this.guardDirectoryRoute2284('GET', (req, res) => this.motionStatus(req, res)),
			);

			app.get(
				`${this.basePath}/api/cameras/:cameraId/live`,
				this.guardDirectoryRoute2284('GET', (req, res) => this.liveStatus(req, res), false, false, true),
			);

			app.get(
				`${this.basePath}/api/cameras/:cameraId/archive/calendar`,
				this.guardDirectoryRoute2284(
					'GET',
					(req, res) => this.archiveRequest(req, res, 'calendar'),
					false,
					true,
				),
			);

			app.get(
				`${this.basePath}/api/cameras/:cameraId/archive/clips`,
				this.guardDirectoryRoute2284('GET', (req, res) => this.archiveRequest(req, res, 'clips'), false, true),
			);

			app.get(
				`${this.basePath}/api/cameras/:cameraId/archive/video/:clipId`,
				this.guardDirectoryRoute2284('GET', (req, res) => this.archiveRequest(req, res, 'video'), false, true),
			);

			app.get(
				`${this.basePath}/archive.js`,
				this.guardDirectoryRoute2284('GET', (req, res) => {
					this.serveArchiveScript(req, res);
				}),
			);

			app.get(
				`${this.basePath}/api/cameras/:cameraId/history`,
				this.guardDirectoryRoute2284('GET', (req, res) => this.historyRequest(req, res, 'list'), false, true),
			);

			app.get(
				`${this.basePath}/api/cameras/:cameraId/history/:slot/:clipId`,
				this.guardDirectoryRoute2284('GET', (req, res) => this.historyRequest(req, res, 'video'), false, true),
			);

			app.get(
				`${this.basePath}/api/history/latest`,
				this.guardDirectoryRoute2284('GET', (req, res) => {
					return this.historyLatestTimestamps2040(req, res);
				}),
			);

			app.get(
				`${this.basePath}/history.js`,
				this.guardDirectoryRoute2284('GET', (req, res) => {
					if (!this.authorize(req, res)) {
						return;
					}

					const { historyScript } = require('./history-native');

					res.writeHead(200, {
						'Content-Type': 'application/javascript; charset=utf-8',
						'Cache-Control': 'private, no-store',
						'X-Content-Type-Options': 'nosniff',
					});

					res.end(historyScript(this.namespace));
				}),
			);

			if (typeof app.post === 'function') {
				app.post(
					`${this.basePath}/api/cameras/:cameraId/live/:action`,
					this.guardDirectoryRoute2284('POST', (req, res) => {
						return this.liveControl(req, res);
					}),
				);
			}

			this.dashboardReady = true;
		}

		adapter?.log?.info('Blink protected HLS web extension registered');
	}

	/**
	 * Delegates archive requests with instance-specific access checks.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 * @param kind Requested archive operation.
	 */
	async archiveRequest(req, res, kind) {
		const { handleArchive } = require('./archive-http');

		await handleArchive({
			req,
			res,
			kind,
			config: this.archiveConfig,
			authorize: () => this.authorize(req, res),
			isActive: () => this.active === true,
			isKnownCamera: async cameraId => {
				const cameras = await this.readCameras();

				return Array.isArray(cameras) && cameras.some(camera => String(camera.id) === cameraId);
			},
		});
	}

	/**
	 * Reads available latest history timestamps for known cameras.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	async historyLatestTimestamps2040(req, res) {
		if (!this.authorize(req, res)) {
			return;
		}

		try {
			const cameras = await this.readCameras();

			if (!Array.isArray(cameras)) {
				throw new Error('CAMERAS_UNAVAILABLE');
			}

			const timestamps = {};

			await Promise.all(
				cameras.map(async camera => {
					const id = String(camera.id);

					if (!/^[0-9]{1,20}$/.test(id)) {
						return;
					}

					const base = `${this.cameraStatePrefix + id}.video.`;

					try {
						const [timestamp, ready] = await Promise.all([
							this.adapter.getForeignStateAsync(`${base}timestamp`),
							this.adapter.getForeignStateAsync(`${base}ready`),
						]);

						const value = timestamp?.val;

						if (
							ready?.val === true &&
							typeof value === 'string' &&
							value.length <= 100 &&
							Number.isFinite(Date.parse(value))
						) {
							timestamps[id] = new Date(value).toISOString();
						}
					} catch {
						// Fehlenden Zeitwert nicht ersetzen.
					}
				}),
			);

			if (res.destroyed || res.writableEnded) {
				return;
			}

			if (!this.active) {
				res.writeHead(503);
				res.end();
				return;
			}

			res.writeHead(200, {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'private, no-store',
				'X-Content-Type-Options': 'nosniff',
			});

			res.end(JSON.stringify({ timestamps }));
		} catch {
			if (res.destroyed || res.writableEnded) {
				return;
			}

			if (res.headersSent) {
				res.destroy();
				return;
			}

			res.writeHead(503, {
				'Cache-Control': 'private, no-store',
			});

			res.end();
		}
	}

	/**
	 * Delegates native history requests with instance-specific access checks.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 * @param kind Requested history operation.
	 */
	async historyRequest(req, res, kind) {
		const { handleHistory } = require('./history-native');

		await handleHistory({
			req,
			res,
			kind,
			namespace: this.namespace,
			root: this.snapshotRoot,
			authorize: () => this.authorize(req, res),
			isActive: () => this.active === true,
			isKnownCamera: async id => {
				const cameras = await this.readCameras();

				return Array.isArray(cameras) && cameras.some(camera => String(camera.id) === id);
			},
			readState: id => this.adapter.getForeignStateAsync(id),
		});
	}

	// WEB_DIRECTORY_ROUTE_GUARD_2284_BEGIN

	/**
	 * Checks current host and instance directory access conditions.
	 */
	checkDirectoryAccess2284() {
		if (
			this.active !== true ||
			!this.directoryPaths2284 ||
			!this.directoryPorts2287 ||
			!this.adapter ||
			this.adapter.host !== this.directoryHost2284 ||
			typeof this.adapter.getObjectViewAsync !== 'function'
		) {
			return Promise.resolve(false);
		}

		// Share only the current check.
		// Completed successful checks are not cached.

		if (this.directoryCheck2284) {
			return this.directoryCheck2284;
		}

		const actual = Promise.resolve()

			.then(async () => {
				if (this.active !== true || this.adapter.host !== this.directoryHost2284) {
					return false;
				}

				// The Web adapter itself has namespace web.N.
				// The directory validator must receive blink.N.

				return checkHostInstanceResources(
					{
						namespace: this.namespace,

						host: this.adapter.host,

						getObjectViewAsync: (...args) => this.adapter.getObjectViewAsync(...args),
					},

					this.directoryPaths2284,

					undefined,

					this.directoryPorts2287,
				);
			})

			.then(
				conflicts => Array.isArray(conflicts) && conflicts.length === 0,

				() => false,
			);

		let timer;

		const deadline = new Promise(resolve => {
			timer = deadlines.setTimeout(() => resolve(false), 5000);
		});

		const gate = Promise.race([actual, deadline]);

		this.directoryCheck2284 = gate;

		// A timed-out query remains reserved until
		// the underlying operation actually settles.
		// This prevents additional hanging queries.

		void actual.then(() => {
			deadlines.clearTimeout(timer);

			if (this.directoryCheck2284 === gate) {
				this.directoryCheck2284 = null;
			}
		});

		return gate;
	}

	/**
	 * Wraps a directory route with authorization and resource checks.
	 *
	 * @param method Expected HTTP method.
	 * @param handler Protected route handler.
	 * @param dashboardFrame Whether this is the dashboard document route.
	 * @param widgetMedia Whether this is an explicit read-only stored-media widget route.
	 * @param widgetLive Whether this is an explicit read-only LiveView widget route.
	 */
	guardDirectoryRoute2284(method, handler, dashboardFrame = false, widgetMedia = false, widgetLive = false) {
		return async (req, res) => {
			if (widgetMedia === true) {
				this.widgetMediaRequests.add(req);
			}
			if (widgetLive === true) {
				this.widgetLiveRequests.add(req);
			}
			try {
				if (res.destroyed || res.writableEnded) {
					return;
				}

				// Preserve authorization before any
				// additional database operations.

				if (!this.authorize(req, res, method, dashboardFrame)) {
					return;
				}

				const allowed = await this.checkDirectoryAccess2284();

				if (res.destroyed || res.writableEnded) {
					return;
				}

				if (!allowed || this.active !== true || this.adapter.host !== this.directoryHost2284) {
					respond(res, 503);

					return;
				}

				// Authorization is checked again
				// after the asynchronous boundary.

				if (!this.authorize(req, res, method, dashboardFrame)) {
					return;
				}

				return await handler(req, res);
			} catch {
				// Never expose internal paths,
				// object contents or database errors.

				respond(res, 503);
			} finally {
				if (widgetMedia === true) {
					this.widgetMediaRequests.delete(req);
				}
				if (widgetLive === true) {
					this.widgetLiveRequests.delete(req);
				}
			}
		};
	}

	// WEB_DIRECTORY_ROUTE_GUARD_2284_END

	/**
	 * Checks extension availability and request authorization.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 * @param method Expected HTTP method; defaults to GET.
	 * @param dashboardFrame Whether dashboard embedding may be considered.
	 */
	authorize(req, res, method = 'GET', dashboardFrame = false) {
		removeCorsHeaders(res);

		if (!this.active) {
			respond(res, 503);
			return false;
		}

		const widgetRead = Boolean(
			method === 'GET' &&
			(this.widgetMediaRequests?.has(req) ||
				(this.lan?.widgetLiveEnabled === true && this.widgetLiveRequests?.has(req))) &&
			widgetMediaReadAllowed(req, this.lan),
		);
		if (this.lan) {
			if (!lanRequestAllowed(req, this.lan, widgetRead)) {
				respond(res, 403);
				return false;
			}
		} else {
			// Nur direkte HTTPS-Verbindungen.
			// Keine ungeprueften Forwarded-Header.
			if (req.socket?.encrypted !== true) {
				respond(res, 403);
				return false;
			}

			let authenticated = false;

			try {
				authenticated = typeof req.isAuthenticated === 'function' && req.isAuthenticated() === true;
			} catch {
				authenticated = false;
			}

			if (!authenticated) {
				respond(res, 401);
				return false;
			}

			// Erster Entwicklungsstand: nur Administrator.
			if (req.user !== 'admin' && req.user !== 'system.user.admin') {
				respond(res, 403);
				return false;
			}
		}

		const fetchSite = req.headers?.['sec-fetch-site'];

		if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
			const allowedFrame =
				dashboardFrame === true &&
				method === 'GET' &&
				(fetchSite === 'same-site' || fetchSite === 'cross-site') &&
				isAllowedDashboardFrame(req, this.lan);

			if (!allowedFrame && !(widgetRead && (fetchSite === 'same-site' || fetchSite === 'cross-site'))) {
				respond(res, 403);
				return false;
			}
		}

		if (req.method !== method) {
			respond(res, 405);
			return false;
		}

		if (widgetRead && this.lan?.widgetMediaOrigin) {
			// No wildcard, credentials or control methods. The underlying handlers
			// continue to validate camera IDs, clip identities and file paths.
			res.setHeader('Access-Control-Allow-Origin', this.lan.widgetMediaOrigin);
			const vary = String(res.getHeader('Vary') || '');
			if (!vary.split(',').some(value => ['*', 'origin'].includes(value.trim().toLowerCase()))) {
				res.setHeader('Vary', vary ? `${vary}, Origin` : 'Origin');
			}
		}

		return true;
	}

	/**
	 * Handles authorized requests for supported HLS media files.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	handle(req, res) {
		if (!this.authorize(req, res)) {
			return;
		}

		// Nur bekannte HLS-Dateitypen.
		// Keine Query-Parameter oder beliebigen Zielpfade.
		const match = String(req.url || '').match(
			/^\/([0-9]{1,20})\/(index\.m3u8|(?:seg_[0-9]{3,5}|segment[0-9]{5})\.ts)$/,
		);

		if (!match) {
			respond(res, 404);
			return;
		}

		const cameraId = match[1];
		const filename = match[2];

		const upstreamPath = `/live/${cameraId}/${filename}`;

		let upstream;

		try {
			upstream = http.request(
				{
					hostname: this.hlsProxyHost,
					port: this.hlsProxyPort,
					path: upstreamPath,
					method: 'GET',
					agent: false,
				},
				incoming => {
					// HLS_INSTANCE_GUARD_2256_BEGIN
					if (!matchesHlsInstanceIdentity(incoming.headers, this.namespace)) {
						incoming.destroy();
						respond(res, 502);
						return;
					}
					// HLS_INSTANCE_GUARD_2256_END

					if (!this.active || res.destroyed || res.writableEnded) {
						incoming.destroy();
						respond(res, 503);
						return;
					}

					if (incoming.statusCode !== 200) {
						const status =
							incoming.statusCode === 403 || incoming.statusCode === 404 ? incoming.statusCode : 502;

						incoming.destroy();

						respond(res, status);
						return;
					}

					const contentType = filename.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';

					incoming.on('error', () => {
						respond(res, 502);
					});

					incoming.on('aborted', () => {
						respond(res, 502);
					});

					// Keine ungeprueften Upstream-Header.
					res.writeHead(200, {
						'Content-Type': contentType,
						'Cache-Control': 'no-store',
						'X-Content-Type-Options': 'nosniff',
						'Cross-Origin-Resource-Policy': 'same-origin',
					});

					incoming.pipe(res);
				},
			);

			this.pending.set(upstream, res);

			res.once('finish', () => {
				this.pending.delete(upstream);
			});

			res.once('close', () => {
				this.pending.delete(upstream);

				if (!res.writableFinished) {
					upstream.destroy();
				}
			});

			upstream.setTimeout(5000, () => {
				upstream.destroy();
			});

			upstream.on('error', () => {
				this.pending.delete(upstream);

				respond(res, 502);
			});

			upstream.end();
		} catch {
			if (upstream) {
				this.pending.delete(upstream);
				upstream.destroy();
			}

			respond(res, 502);
		}
	}

	/**
	 * Builds a video identity from filesystem metadata.
	 *
	 * @param info File status information.
	 */
	videoIdentity(info) {
		return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
	}

	/**
	 * Locates a validated latest video candidate for a camera.
	 *
	 * @param cameraId Camera identifier.
	 */
	async latestVideoCandidate(cameraId) {
		if (!/^[0-9]{1,20}$/.test(String(cameraId))) {
			return null;
		}

		const fs = require('node:fs');
		const path = require('node:path');

		const snapshotRoot = this.snapshotRoot;

		if (typeof snapshotRoot !== 'string' || !path.isAbsolute(snapshotRoot)) {
			return null;
		}

		const root = path.resolve(snapshotRoot);

		try {
			const rootInfo = await fs.promises.lstat(root);

			if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || (await fs.promises.realpath(root)) !== root) {
				return null;
			}

			const file = path.join(root, `${cameraId}_latest.mp4`);

			const info = await fs.promises.lstat(file);

			if (!info.isFile() || info.isSymbolicLink() || info.size < 32 || info.size > 256 * 1024 * 1024) {
				return null;
			}

			return {
				file,
				key: this.videoIdentity(info),
			};
		} catch {
			return null;
		}
	}

	/**
	 * Runs FFmpeg preview extraction using an open file descriptor.
	 *
	 * @param fd Input file descriptor.
	 */
	runPreviewFfmpeg(fd) {
		const { spawn } = require('node:child_process');

		return new Promise(resolve => {
			if (!this.active) {
				resolve(null);
				return;
			}

			let child;

			try {
				child = spawn(
					'/usr/bin/ffmpeg',
					[
						'-nostdin',
						'-hide_banner',
						'-loglevel',
						'error',

						'-protocol_whitelist',
						'file,pipe',
						'-filter_threads',
						'1',

						'-threads',
						'1',
						'-f',
						'mov',
						'-enable_drefs',
						'0',
						'-i',
						'/proc/self/fd/3',

						'-map',
						'0:v:0',
						'-an',
						'-sn',
						'-dn',

						'-frames:v',
						'1',

						'-vf',
						'scale=640:360:force_original_aspect_ratio=decrease',

						'-c:v',
						'mjpeg',
						'-threads',
						'1',
						'-q:v',
						'4',
						'-f',
						'image2pipe',
						'pipe:1',
					],
					{
						stdio: ['ignore', 'pipe', 'ignore', fd],

						shell: false,
					},
				);
			} catch {
				resolve(null);
				return;
			}

			this.previewChildren.add(child);

			const chunks = [];

			let total = 0;
			let failed = false;

			const timer = deadlines.setTimeout(() => {
				failed = true;

				child.kill('SIGKILL');
			}, 8000);

			child.stdout.on('data', chunk => {
				if (failed) {
					return;
				}

				total += chunk.length;

				if (total > 1024 * 1024) {
					failed = true;

					child.kill('SIGKILL');

					return;
				}

				chunks.push(chunk);
			});

			child.stdout.on('error', () => {
				failed = true;
				child.kill('SIGKILL');
			});

			child.on('error', () => {
				failed = true;
			});

			child.once('close', code => {
				deadlines.clearTimeout(timer);

				this.previewChildren.delete(child);

				if (failed || code !== 0 || !this.active) {
					resolve(null);
					return;
				}

				const image = Buffer.concat(chunks);

				if (
					image.length < 4 ||
					image[0] !== 0xff ||
					image[1] !== 0xd8 ||
					image[2] !== 0xff ||
					image[image.length - 2] !== 0xff ||
					image[image.length - 1] !== 0xd9
				) {
					resolve(null);
					return;
				}

				resolve(image);
			});
		});
	}

	/**
	 * Generates a video preview while checking source file identity.
	 *
	 * @param cameraId Camera identifier.
	 * @param candidate Selected video candidate.
	 */
	async generateVideoPreview(cameraId, candidate) {
		const fs = require('node:fs');

		let handle;

		try {
			if (!this.active) {
				return null;
			}

			const current = await this.latestVideoCandidate(cameraId);

			if (!current || current.key !== candidate.key) {
				return null;
			}

			handle = await fs.promises.open(
				candidate.file,
				fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
			);

			const before = await handle.stat();

			if (!before.isFile() || this.videoIdentity(before) !== candidate.key) {
				return null;
			}

			const image = await this.runPreviewFfmpeg(handle.fd);

			if (!image || !this.active) {
				return null;
			}

			const after = await handle.stat();

			if (this.videoIdentity(after) !== candidate.key) {
				return null;
			}

			const latest = await this.latestVideoCandidate(cameraId);

			if (!latest || latest.key !== candidate.key || !this.active) {
				return null;
			}

			// Maximal 16 Eintraege im Arbeitsspeicher.
			this.previewCache.delete(cameraId);

			this.previewCache.set(cameraId, {
				key: candidate.key,
				image,
			});

			while (this.previewCache.size > 16) {
				const oldest = this.previewCache.keys().next().value;

				this.previewCache.delete(oldest);
			}

			return image;
		} catch {
			return null;
		} finally {
			if (handle) {
				await handle.close().catch(() => {});
			}
		}
	}

	/**
	 * Retrieves a cached or newly generated video preview.
	 *
	 * @param cameraId Camera identifier.
	 */
	async readVideoPreview(cameraId) {
		if (!this.active) {
			return null;
		}

		const candidate = await this.latestVideoCandidate(cameraId);

		if (!candidate) {
			this.previewCache.delete(cameraId);

			return null;
		}

		const cached = this.previewCache.get(cameraId);

		if (cached && cached.key === candidate.key) {
			return cached.image;
		}

		this.previewCache.delete(cameraId);

		const jobKey = `${cameraId}:${candidate.key}`;

		if (this.previewJobs.has(jobKey)) {
			return this.previewJobs.get(jobKey);
		}

		if (this.previewJobs.size >= 16) {
			return null;
		}

		// Zwei unabhaengige Warteschlangen:
		// maximal zwei FFmpeg-Prozesse gleichzeitig.
		const lane = this.previewLane;

		this.previewLane = (this.previewLane + 1) % 2;

		const job = this.previewLanes[lane]
			.then(() => this.generateVideoPreview(cameraId, candidate))
			.catch(() => null)
			.finally(() => {
				this.previewJobs.delete(jobKey);
			});

		this.previewJobs.set(jobKey, job);

		this.previewLanes[lane] = job.then(() => undefined);

		return job;
	}

	/**
	 * Collects eligible image preview files for a camera.
	 *
	 * @param cameraId Camera identifier.
	 */
	async previewCandidates(cameraId) {
		if (!/^[0-9]{1,20}$/.test(String(cameraId))) {
			return [];
		}

		const fs = require('node:fs');
		const path = require('node:path');

		const snapshotRoot = this.snapshotRoot;

		if (typeof snapshotRoot !== 'string' || !path.isAbsolute(snapshotRoot)) {
			return [];
		}

		const root = path.resolve(snapshotRoot);

		try {
			const info = await fs.promises.lstat(root);

			if (!info.isDirectory() || info.isSymbolicLink() || (await fs.promises.realpath(root)) !== root) {
				return [];
			}
		} catch {
			return [];
		}

		const candidates = [];

		for (const name of [`${cameraId}.jpg`, `${cameraId}_live.jpg`]) {
			const file = path.join(root, name);

			try {
				const info = await fs.promises.lstat(file);

				if (info.isFile() && !info.isSymbolicLink() && info.size >= 4 && info.size <= 4 * 1024 * 1024) {
					candidates.push({
						file,
						mtime: info.mtimeMs,
					});
				}
			} catch {
				// Keine lokale Aufnahme vorhanden.
			}
		}

		candidates.sort((a, b) => b.mtime - a.mtime);

		return candidates;
	}

	/**
	 * Reads an available camera preview from validated candidates.
	 *
	 * @param cameraId Camera identifier.
	 */
	async readPreview(cameraId) {
		const fs = require('node:fs');

		const candidates = await this.previewCandidates(cameraId);

		for (const candidate of candidates) {
			let handle;

			try {
				handle = await fs.promises.open(
					candidate.file,
					fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
				);

				const info = await handle.stat();

				if (!info.isFile() || info.size < 4 || info.size > 4 * 1024 * 1024) {
					continue;
				}

				const buffer = Buffer.alloc(info.size);

				let offset = 0;

				while (offset < buffer.length) {
					const result = await handle.read(buffer, offset, buffer.length - offset, offset);

					if (result.bytesRead === 0) {
						break;
					}

					offset += result.bytesRead;
				}

				if (offset !== buffer.length) {
					continue;
				}

				// JPEG-Start- und Endmarkierung.
				if (
					buffer[0] !== 0xff ||
					buffer[1] !== 0xd8 ||
					buffer[2] !== 0xff ||
					buffer[buffer.length - 2] !== 0xff ||
					buffer[buffer.length - 1] !== 0xd9
				) {
					continue;
				}

				const after = await handle.stat();

				if (after.size !== info.size || after.mtimeMs !== info.mtimeMs) {
					continue;
				}

				return buffer;
			} catch {
				// Naechste vorhandene Aufnahme pruefen.
			} finally {
				if (handle) {
					await handle.close().catch(() => {});
				}
			}
		}

		// Kein gueltiges JPEG vorhanden:
		// Einzelbild aus dem letzten lokalen MP4.
		return this.readVideoPreview(cameraId);
	}

	/**
	 * Serves an authorized camera preview request.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	async preview(req, res) {
		if (!this.authorize(req, res)) {
			return;
		}

		const id = String(req.params?.cameraId || '');

		if (!/^[0-9]{1,20}$/.test(id)) {
			respond(res, 404);
			return;
		}

		try {
			// Nur aktuell vorhandene Blink-Kameras.
			const camera = await this.adapter.getForeignStateAsync(`${this.cameraStatePrefix + id}.info.type`);

			if (!camera || !camera.val) {
				respond(res, 404);
				return;
			}

			const buffer = await this.readPreview(id);

			if (!this.active) {
				respond(res, 503);
				return;
			}

			if (!buffer) {
				respond(res, 404);
				return;
			}

			res.writeHead(200, {
				'Content-Type': 'image/jpeg',
				'Content-Length': buffer.length,
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
				'Cross-Origin-Resource-Policy': 'same-origin',
			});

			res.end(buffer);
		} catch {
			respond(res, 503);
		}
	}

	/**
	 * Reads and validates current camera live view state.
	 *
	 * @param cameraId Camera identifier.
	 */
	async readLiveStatus(cameraId) {
		if (!/^[0-9]{1,20}$/.test(cameraId)) {
			return null;
		}

		const base = this.cameraStatePrefix + cameraId;

		const read = suffix => this.adapter.getForeignStateAsync(`${base}.${suffix}`);

		const type = await read('info.type');

		// Validate the discovered camera type.
		if (!dashboardLiveSupported(cameraId, type?.val)) {
			return null;
		}

		const [active, mode, backend, unsupported] = await Promise.all([
			read('live.active'),
			read('live.mode'),
			read('live.backend'),
			read('live.unsupported'),
		]);

		if (typeof active?.val !== 'boolean' || typeof mode?.val !== 'string') {
			return null;
		}

		const currentMode = ['idle', 'starting', 'running', 'error'].includes(mode.val) ? mode.val : 'unknown';

		return {
			active: active.val,
			mode: currentMode,
			playable:
				active.val === true &&
				currentMode === 'running' &&
				require('./liveview-routing').isNativePlaybackBackend(cameraId, type?.val, backend?.val),
			unsupported: unsupported?.val === true,
		};
	}

	/**
	 * Read-only dashboard status: return acknowledged motion and temperature values from this instance.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	async motionStatus(req, res) {
		if (!this.authorize(req, res)) {
			return;
		}
		try {
			const prefix = this.cameraStatePrefix;
			if (!prefix) {
				respond(res, 503);
				return;
			}
			const suffix = 'status.motion_detect_enabled';
			const temperatureSuffix = 'status.temperature';
			const [raw, rawTemperature] = await Promise.all([
				this.adapter.getForeignStatesAsync(`${prefix}*.${suffix}`),
				this.adapter.getForeignStatesAsync(`${prefix}*.${temperatureSuffix}`).catch(() => null),
			]);
			const states = selectCameraStates(raw, prefix, suffix);
			const result = Object.fromEntries(
				Object.entries(states).map(([id, state]) => [
					id.slice(prefix.length, -(suffix.length + 1)),
					state?.ack === true && (state.q == null || state.q === 0) && typeof state.val === 'boolean'
						? state.val
						: null,
				]),
			);
			const temperature = Object.fromEntries(
				Object.entries(selectCameraStates(rawTemperature, prefix, temperatureSuffix)).map(([id, state]) => [
					id.slice(prefix.length, -(temperatureSuffix.length + 1)),
					confirmedTemperature(state),
				]),
			);
			if (!this.authorize(req, res)) {
				return;
			}
			res.writeHead(200, {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
				'Cross-Origin-Resource-Policy': 'same-origin',
			});
			res.end(JSON.stringify({ ...result, temperature }));
		} catch {
			respond(res, 503);
		}
	}

	/**
	 * Serves current live view status for an authorized request.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	async liveStatus(req, res) {
		if (!this.authorize(req, res)) {
			return;
		}

		try {
			const id = String(req.params?.cameraId || '');

			const status = await this.readLiveStatus(id);

			if (!this.active) {
				respond(res, 503);
				return;
			}

			if (!status) {
				respond(res, 404);
				return;
			}

			res.writeHead(200, {
				'Content-Type': 'application/json; charset=utf-8',
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
				'Cross-Origin-Resource-Policy': 'same-origin',
			});

			res.end(JSON.stringify(status));
		} catch {
			respond(res, 503);
		}
	}

	/**
	 * Handles authorized live view start and stop requests.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	async liveControl(req, res) {
		if (!this.authorize(req, res, 'POST')) {
			return;
		}

		const headers = req.headers || {};

		const expectedOrigin = this.lan ? this.lan.origin : `https://${headers.host}`;

		// Zusaetzlicher Schutz fuer Schreibzugriffe.
		if (
			headers.origin !== expectedOrigin ||
			headers['x-blink-dashboard'] !== '1' ||
			headers['transfer-encoding'] ||
			(headers['content-length'] !== undefined && headers['content-length'] !== '0') ||
			String(req.url || '').includes('?')
		) {
			respond(res, 403);
			return;
		}

		const id = String(req.params?.cameraId || '');

		const action = req.params?.action;

		if (!/^[0-9]{1,20}$/.test(id) || !['start', 'stop'].includes(action)) {
			respond(res, 404);
			return;
		}

		if (this.controlPending.has(id)) {
			respond(res, 409);
			return;
		}

		this.controlPending.add(id);

		try {
			const status = await this.readLiveStatus(id);

			if (!status) {
				respond(res, 404);
				return;
			}

			const base = this.cameraStatePrefix + id;

			if (action === 'start') {
				if (
					status.unsupported ||
					status.active ||
					!['idle', 'error'].includes(status.mode) ||
					Date.now() < (this.controlCooldown.get(id) || 0)
				) {
					respond(res, 409);
					return;
				}
			}

			const command = `${base}.commands.${action === 'start' ? 'start_live' : 'stop_live'}`;

			const object = await this.adapter.getForeignObjectAsync(command);

			if (object?.type !== 'state' || object.common?.write !== true || object.common?.type !== 'boolean') {
				respond(res, 404);
				return;
			}

			const pending = await this.adapter.getForeignStateAsync(command);

			if (pending?.val === true && pending?.ack === false) {
				respond(res, 409);
				return;
			}

			if (!this.active) {
				respond(res, 503);
				return;
			}

			if (action === 'start') {
				this.controlCooldown.set(id, Date.now() + 5000);
			}

			// Nur die beiden vorhandenen
			// LiveView-Kommandos beschreiben.
			await this.adapter.setForeignStateAsync(command, true, false);

			respond(res, 202);
		} catch {
			respond(res, 503);
		} finally {
			this.controlPending.delete(id);
		}
	}

	/**
	 * Serves the bundled HLS browser library after authorization.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	serveHlsLibrary(req, res) {
		if (!this.authorize(req, res)) {
			return;
		}

		try {
			const fs = require('node:fs');
			const path = require('node:path');

			const data = fs.readFileSync(path.join(__dirname, 'vendor/hls.min.js'));

			res.writeHead(200, {
				'Content-Type': 'application/javascript; charset=utf-8',
				'Content-Length': data.length,
				'Cache-Control': 'no-store',
				'X-Content-Type-Options': 'nosniff',
				'Cross-Origin-Resource-Policy': 'same-origin',
			});

			res.end(data);
		} catch {
			respond(res, 503);
		}
	}

	/**
	 * Serves the archive browser script when archive access is enabled.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	serveArchiveScript(req, res) {
		if (!this.authorize(req, res)) {
			return;
		}

		if (this.archiveConfig?.archiveEnabled !== true) {
			res.writeHead(404);
			res.end();
			return;
		}

		const { archiveScript } = require('./archive-ui');

		res.writeHead(200, {
			'Content-Type': 'application/javascript; charset=utf-8',
			'Cache-Control': 'private, no-store',
			'X-Content-Type-Options': 'nosniff',
		});

		res.end(archiveScript(this.namespace));
	}

	/**
	 * Serves the instance-specific dashboard browser script.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	serveDashboardScript(req, res) {
		if (!this.authorize(req, res)) {
			return;
		}

		const script = dashboardScript(this.namespace);

		res.writeHead(200, {
			'Content-Type': 'application/javascript; charset=utf-8',
			'Cache-Control': 'no-store',
			'X-Content-Type-Options': 'nosniff',
			'Cross-Origin-Resource-Policy': 'same-origin',
		});

		res.end(script);
	}

	// DASHBOARD_MODEL_READER_1956_BEGIN

	/**
	 * Reads validated camera model and product metadata.
	 *
	 * @param cameraId Camera identifier.
	 */
	async readCameraModel1956(cameraId) {
		if (!/^[0-9]{1,20}$/.test(String(cameraId))) {
			return { model: '', product: '' };
		}

		const base = `${this.cameraStatePrefix + String(cameraId)}.info.`;

		const read = async suffix => {
			try {
				const state = await this.adapter.getForeignStateAsync(base + suffix);

				const value = state?.val;

				return typeof value === 'string' && /^[a-z0-9_]{1,40}$/.test(value) ? value : '';
			} catch {
				return '';
			}
		};

		const [model, product] = await Promise.all([read('model'), read('product_type')]);

		return { model, product };
	}

	// DASHBOARD_MODEL_READER_1956_END

	/**
	 * Reads and validates battery, wireless signal, temperature and motion detection status.
	 *
	 * @param cameraId Camera identifier.
	 */
	async readCameraHealth(cameraId) {
		if (!/^[0-9]{1,20}$/.test(String(cameraId))) {
			return {};
		}

		const base = this.cameraStatePrefix + cameraId;

		const read = async suffix => {
			try {
				return await this.adapter.getForeignStateAsync(`${base}.${suffix}`);
			} catch {
				return null;
			}
		};

		const [battery, wifi, motion, temperature] = await Promise.all([
			read('status.battery_volt'),
			read('status.wifi_strength'),
			read('status.motion_detect_enabled'),
			read('status.temperature'),
		]);

		const voltage = battery?.val;

		const validVoltage = typeof voltage === 'number' && Number.isFinite(voltage) && voltage > 0 && voltage <= 20;

		const rssi = wifi?.val;

		const validRssi = typeof rssi === 'number' && Number.isFinite(rssi) && rssi >= -120 && rssi < 0;

		const ts = battery?.ts;

		const validTimestamp = typeof ts === 'number' && Number.isFinite(ts) && ts > 0 && ts <= Date.now() + 60000;

		return {
			voltage: validVoltage ? voltage : null,

			wifi: validRssi ? rssi : null,

			temperature: confirmedTemperature(temperature),

			motionEnabled:
				motion?.ack === true && (motion.q == null || motion.q === 0) && typeof motion.val === 'boolean'
					? motion.val
					: null,

			batteryUpdated: validVoltage && validTimestamp ? ts : null,
		};
	}

	/**
	 * Provides welcome page metadata when the dashboard is available.
	 */
	welcomePage() {
		if (!this.active || !this.dashboardReady) {
			return undefined;
		}

		return {
			link: `${this.namespace}/`,
			localLink: `${this.namespace}/`,
			name: 'Blink',
			img: 'adapter/blink/blink.png',
			color: '#1682c4',
			order: 11,
			pro: false,
		};
	}

	/**
	 * Collects camera records from the current Blink instance.
	 */
	async readCameras() {
		const adapter = this.adapter;

		const [liveStates, typeStates] = await Promise.all([
			adapter
				.getForeignStatesAsync(`${this.cameraStatePrefix}*.live.active`)
				.then(states => selectCameraStates(states, this.cameraStatePrefix, 'live.active')),

			adapter
				.getForeignStatesAsync(`${this.cameraStatePrefix}*.info.type`)
				.then(states => selectCameraStates(states, this.cameraStatePrefix, 'info.type')),
		]);

		const ids = new Set();

		for (const key of [...Object.keys(liveStates || {}), ...Object.keys(typeStates || {})]) {
			const match = key.match(/^blink\.[0-9]+\.cameras\.([0-9]{1,20})\.(?:live\.active|info\.type)$/);

			if (match) {
				ids.add(match[1]);
			}
		}

		const cameras = [];

		for (const id of ids) {
			const base = this.cameraStatePrefix + id;

			const [object, nameState, backendState] = await Promise.all([
				adapter.getForeignObjectAsync(base).catch(() => null),

				adapter.getForeignStateAsync(`${base}.info.name`).catch(() => null),

				adapter.getForeignStateAsync(`${base}.live.backend`).catch(() => null),
			]);

			let name = nameState?.val;

			if (typeof name !== 'string' || !name.trim()) {
				name = object?.common?.name;

				if (name && typeof name === 'object') {
					name = name.de || name.en;
				}
			}

			if (typeof name !== 'string' || !name.trim()) {
				name = `Kamera ${id}`;
			}

			const previews = await this.previewCandidates(id);

			cameras.push({
				id,

				modelInfo: await this.readCameraModel1956(id),
				health: await this.readCameraHealth(id),
				preview: previews.length > 0 || Boolean(await this.latestVideoCandidate(id)),

				name: name.trim().slice(0, 160),

				type: String(typeStates?.[`${base}.info.type`]?.val || '').slice(0, 40),

				active: liveStates?.[`${base}.live.active`]?.val === true,

				immi: backendState?.val === 'immi',
			});
		}

		cameras.sort((a, b) => a.name.localeCompare(b.name, 'de', { numeric: true }));

		return cameras;
	}

	/**
	 * Escapes HTML-sensitive characters in a string representation.
	 *
	 * @param value Value to escape.
	 */
	escapeHtml(value) {
		return String(value).replace(
			/[&<>"']/g,
			char =>
				({
					'&': '&amp;',
					'<': '&lt;',
					'>': '&gt;',
					'"': '&quot;',
					"'": '&#39;',
				})[char],
		);
	}

	/**
	 * Renders the dashboard with history and optional archive content.
	 *
	 * @param cameras Camera records for the dashboard.
	 */
	renderDashboard(cameras) {
		let html = this.renderDashboardBase2033(cameras);

		if (typeof html === 'string') {
			const { historyAssets } = require('./history-native');

			html = html.replace(/<\/body>/i, () => `${historyAssets(this.namespace)}</body>`);
		}

		if (typeof html !== 'string' || this.archiveConfig?.archiveEnabled !== true) {
			return html;
		}

		const { renderArchivePanel } = require('./archive-ui');

		const panel = renderArchivePanel(cameras, true, this.namespace);

		if (!panel) {
			return html;
		}

		return html.replace(/<\/body>/i, () => `${panel}</body>`);
	}

	/**
	 * Renders the base dashboard and camera cards.
	 *
	 * @param cameras Camera records for the dashboard.
	 */
	renderDashboardBase2033(cameras) {
		const escape = value => this.escapeHtml(value);

		const cards = cameras
			.map(camera => {
				const status = camera.active ? 'LiveView aktiv' : 'LiveView inaktiv';

				const activeClass = camera.active ? ' active' : '';

				const playbackLink =
					camera.active && camera.immi
						? `<a class="action"
                         href="${this.basePath}/live/${camera.id}/index.m3u8">
                         LiveView ansehen
                       </a>`
						: `<span class="action disabled">
                         Kein aktiver IMMI-LiveView
                       </span>`;

				return `
                <article class="card">
                    <div class="card-header">
                        <h2>${escape(camera.name)}${renderCameraModel1956(camera)}</h2>
                        <span class="type">
                            ${escape(camera.type)}
                        </span>
                    </div>

                    <div class="preview">
                        <div class="camera-symbol">
                            <svg viewBox="0 0 24 24"
                                 width="48" height="48"
                                 fill="none"
                                 stroke="currentColor"
                                 stroke-width="1.5">
                                <rect x="3" y="6"
                                      width="13" height="12"
                                      rx="2"/>
                                <path d="M16 10l5-3v10l-5-3"/>
                            </svg>
                        </div>
                        <span>Vorschau nicht verfügbar</span>

                        ${
							camera.preview
								? `<img
                                class="camera-preview"
                                src="${this.basePath}/preview/${camera.id}.jpg"
                                alt=""
                                loading="lazy"
                                decoding="async">`
								: ''
						}
                    </div>

                    <div class="card-footer">
                        <span class="status${activeClass}">
                            <span class="dot"></span>
                            ${status}
                        </span>


                        ${renderCameraHealth(camera)}
                        ${
							dashboardLiveSupported(camera.id, camera.type)
								? `<div class="live-controls"
                                     data-camera-id="${camera.id}">
                                <div class="live-buttons">
                                    <button type="button"
                                            class="live-start">
                                        LiveView starten
                                    </button>
                                    <button type="button"
                                            class="live-stop"
                                            disabled>
                                        Beenden
                                    </button>
                                </div>
                                <div class="live-message"
                                     role="status"
                                     aria-live="polite">
                                </div>
                               </div>`
								: '<span class="live-note">LiveView-Unterstützung wird noch geprüft.</span>'
						}

                        ${dashboardLiveSupported(camera.id, camera.type) ? '' : playbackLink}
                    </div>
                ${require('./history-native').renderHistoryControls(camera.id)}
                </article>`;
			})
			.join('');

		return `<!DOCTYPE html>
<html lang="de">
<head>
<meta charset="UTF-8">
<meta name="viewport"
      content="width=device-width, initial-scale=1">
<title>Blink - Kameraübersicht</title>
<style>
*{box-sizing:border-box}
body{
    margin:0;
    background:#f3f5f8;
    color:#172638;
    font-family:system-ui,-apple-system,
                BlinkMacSystemFont,"Segoe UI",sans-serif;
}
header{
    background:#fff;
    border-bottom:1px solid #dfe5eb;
}
.topbar{
    max-width:1600px;
    margin:auto;
    padding:18px 24px;
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:20px;
}
.brand{
    display:flex;
    align-items:center;
    gap:12px;
}
.brand img{
    width:42px;
    height:42px;
    object-fit:contain;
}
.brand strong{
    font-size:26px;
    color:#1682c4;
}
.brand span{
    font-size:13px;
    color:#718093;
}
a{color:#17699d;text-decoration:none}
main{
    max-width:1600px;
    margin:0 auto;
    padding:24px;
}
.overview{
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:16px;
    margin-bottom:22px;
}
h1{
    font-size:24px;
    margin:0 0 6px;
}
.subtitle{
    color:#728094;
    font-size:14px;
}
.refresh{
    background:#fff;
    border:1px solid #dfe5eb;
    border-radius:8px;
    padding:10px 14px;
    font-size:14px;
}
.grid{
    display:grid;
    grid-template-columns:
        repeat(auto-fit,minmax(min(100%,320px),1fr));
    gap:20px;
}
.card{
    min-width:0;
    background:white;
    border:1px solid #dfe5eb;
    border-radius:12px;
    overflow:hidden;
    box-shadow:0 3px 12px #20304009;
}
.card-header{
    padding:15px 16px;
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:10px;
}
h2{
    margin:0;
    font-size:16px;
    overflow-wrap:anywhere;
}
.type{
    color:#748194;
    font-size:11px;
    text-transform:uppercase;
}
.preview{
    position:relative;
    overflow:hidden;
    aspect-ratio:16/9;
    background:#1b2634;
    color:#8998a9;
    display:flex;
    align-items:center;
    justify-content:center;
    flex-direction:column;
    gap:9px;
    font-size:13px;
}
.camera-preview{
    position:absolute;
    inset:0;
    width:100%;
    height:100%;
    object-fit:contain;
    color:transparent;
}
.preview .live-video{
    position:absolute;
    inset:0;
    width:100%;
    height:100%;
    object-fit:contain;
    background:#101820;
    z-index:2;
}
.preview .live-video[hidden]{
    display:none;
}
.live-buttons{
    display:flex;
    gap:8px;
}
.live-buttons button{
    flex:1;
    border:0;
    border-radius:7px;
    padding:11px 8px;
    font:inherit;
    font-size:13px;
    cursor:pointer;
}
.live-start{
    color:white;
    background:#1682c4;
}
.live-stop{
    color:#334155;
    background:#e8edf2;
}
.live-buttons button:disabled{
    cursor:default;
    opacity:.5;
}
.live-message,.live-note{
    color:#728094;
    font-size:12px;
}
.live-message{
    min-height:16px;
    margin-top:7px;
}
.camera-health{
    padding:10px 0;
    margin:5px 0;
    border-top:1px solid #e8edf2;
    border-bottom:1px solid #e8edf2;
}
.health-row{
    display:flex;
    flex-wrap:wrap;
    gap:10px;
}
.health-value{
    flex:1;
    display:flex;
    align-items:center;
    gap:8px;
    min-width:105px;
    color:#64748b;
}
.health-wireless{
    min-width:max-content;
}
.health-value svg{
    flex:none;
}
.temperature-indicator{
    flex:none;
    display:inline-flex;
    align-items:center;
    gap:4px;
    margin-left:6px;
    padding-left:10px;
    border-left:1px solid #dfe5eb;
    white-space:nowrap;
}
.motion-indicator{
    flex:none;
    display:inline-flex;
    align-items:center;
    justify-content:center;
    width:28px;
    height:28px;
    border-radius:7px;
    border:1px solid currentColor;
}
.motion-on{
    color:#15803d;
    background:#f0fdf4;
}
.motion-off{
    color:#b91c1c;
    background:#fef2f2;
}
.motion-unknown{
    color:#64748b;
    background:#f1f5f9;
}
.motion-slash,.motion-question{
    display:none;
}
.motion-off .motion-slash,.motion-unknown .motion-question{
    display:inline;
}
.health-value strong{
    display:block;
    font-size:13px;
    color:#334155;
    font-variant-numeric:tabular-nums;
}
.health-label{
    display:block;
    font-size:11px;
    color:#64748b;
}
.health-updated{
    margin-top:8px;
    font-size:11px;
    color:#64748b;
}
.card-footer{
    display:flex;
    flex-direction:column;
    gap:12px;
    padding:16px;
}
.status{
    display:flex;
    align-items:center;
    gap:7px;
    font-size:13px;
    color:#728094;
}
.dot{
    display:inline-block;
    width:8px;
    height:8px;
    border-radius:50%;
    background:#94a3b8;
}
.active .dot{background:#22a06b}
.active{color:#188057}
.action{
    border-radius:7px;
    background:#1682c4;
    color:white;
    padding:10px;
    text-align:center;
    font-size:13px;
}
.disabled{
    color:#8490a0;
    background:#eef2f6;
}
.empty{
    padding:32px;
    background:#fff;
    border-radius:10px;
    text-align:center;
    color:#748194;
}
footer{
    margin:26px 0;
    color:#728094;
    font-size:12px;
    text-align:center;
}
@media(min-width:1200px){
    .grid{
        grid-template-columns:repeat(3,minmax(0,1fr));
    }
}
@media(max-width:600px){
    main{padding:14px}
    .topbar{padding:14px}
    h1{font-size:20px}
    .grid{gap:14px}
}
</style>
</head>
<body>
<header>
    <div class="topbar">
        <div class="brand">
            <img src="/adapter/blink/blink.png"
                 alt="Blink">
            <div>
                <strong>Blink</strong><br>
                <span>ioBroker · ${this.namespace}</span>
            </div>
        </div>
        <a href="/">ioBroker</a>
    </div>
</header>
<main>
    <div class="overview">
        <div>
            <h1>Kameraübersicht</h1>
            <div class="subtitle">
                ${cameras.length} Kameras
            </div>
        </div>
        <a class="refresh" href="${this.basePath}/">
            Aktualisieren
        </a>
    </div>

    <section class="grid">
        ${cards || '<div class="empty">Keine Kameras gefunden.</div>'}
    </section>

    <footer>
        Blink-Kameraübersicht · Entwicklungsstand 1956
    </footer>
</main>
<script src="${this.basePath}/hls.min.js" defer></script>
<script src="${this.basePath}/dashboard.js" defer></script>
</body>
</html>`;
	}

	/**
	 * Serves the authorized dashboard with its HTTP security headers.
	 *
	 * @param req Incoming HTTP request.
	 * @param res HTTP response.
	 */
	async dashboard(req, res) {
		if (!this.authorize(req, res, 'GET', true)) {
			return;
		}

		try {
			const cameras = await this.readCameras();

			if (!this.active) {
				respond(res, 503);
				return;
			}

			const html = this.renderDashboard(cameras);

			res.writeHead(200, {
				'Content-Type': 'text/html; charset=utf-8',

				'Cache-Control': 'no-store',

				'X-Content-Type-Options': 'nosniff',

				'Cross-Origin-Resource-Policy': 'same-origin',

				'X-Frame-Options': 'SAMEORIGIN',

				'Referrer-Policy': 'no-referrer',

				'Content-Security-Policy':
					"default-src 'none'; " +
					"style-src 'unsafe-inline'; " +
					"img-src 'self'; " +
					"script-src 'self'; " +
					"connect-src 'self'; " +
					"media-src 'self' blob:; " +
					"base-uri 'none'; " +
					"form-action 'none'; " +
					`frame-ancestors 'self'${this.lan?.iframeOrigin ? ` ${this.lan.iframeOrigin}` : ''}`,
			});

			res.end(html);
		} catch {
			// Keine internen Daten oder
			// ungeprueften Fehlermeldungen ausgeben.
			respond(res, 503);
		}
	}

	/**
	 * Deactivates the extension and cleans up pending requests and workers.
	 */
	unload() {
		this.active = false;

		this.previewCache.clear();

		this.controlCooldown.clear();

		for (const child of this.previewChildren) {
			child.kill('SIGKILL');
		}

		for (const [request, response] of this.pending) {
			respond(response, 503);
			request.destroy();
		}

		this.pending.clear();

		return Promise.resolve();
	}
}

module.exports = BlinkWebExtension;
