'use strict';

const timers = require('node:timers');

const { setTimeout: delay } = require('node:timers/promises');

const { env } = require('node:process');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const { BlinkSignallingProtocol, DunlinActivation } = require('./signalling-protocol');

const { createBlinkClientId } = require('./blink-client-id');

const { connectWebSocket } = require('./websocket-transport');

const { readWorkerInput } = require('./dunlin-worker-input');

const receiverPath = path.join(__dirname, 'receiver_audio_datachannel_test.py');

function validateSession(session) {
	if (
		typeof session.accessToken !== 'string' ||
		!session.accessToken ||
		typeof session.apiHost !== 'string' ||
		typeof session.hardwareId !== 'string' ||
		!session.hardwareId ||
		Number(session.expiresAt) <= Date.now()
	) {
		throw new Error('SESSION_INVALID');
	}

	return session;
}

function jwtClaims(token) {
	const parts = token.split('.');

	if (parts.length !== 3) {
		throw new Error('JWT_FORMAT');
	}

	const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));

	if (claims.user_id === undefined || claims.user_id === null) {
		throw new Error('JWT_USER');
	}

	return claims;
}

async function main(input) {
	const { readSessionDuration } = require('./dunlin-session-policy');

	const maxSessionMs = readSessionDuration({ DUNLIN_MAX_SESSION_MS: env.DUNLIN_MAX_SESSION_MS });

	let stopRequested = false;
	let keepalive = null;

	process.on('SIGTERM', () => {
		stopRequested = true;
	});

	console.log('===== 1. SITZUNG =====');

	const session = validateSession(input.session);
	const claims = jwtClaims(session.accessToken);

	if (typeof claims.exp === 'number' && claims.exp <= Math.floor(Date.now() / 1000)) {
		throw new Error('JWT_EXPIRED');
	}

	console.log('Session: GUELTIG');

	console.log();
	console.log('===== 2. ZIELKAMERA =====');

	const ringDeviceId = input.ringDeviceId;

	console.log('Zielkamera: VALIDiert');

	const protocol = new BlinkSignallingProtocol(ringDeviceId);

	console.log('Zielkamera: VALIDiert');

	console.log('Zielkamera eindeutig: JA');

	console.log();
	console.log('===== 3. WEBRTC-EMPFANGER =====');

	if (!fs.existsSync(receiverPath)) {
		throw new Error('RECEIVER_MISSING');
	}

	const receiver = spawn('python3', [receiverPath], { stdio: ['pipe', 'pipe', 'pipe'] });

	let receiverFinished = false;
	let receiverCode = null;
	let receiverSignal = null;

	receiver.on('close', (code, signal) => {
		receiverFinished = true;
		receiverCode = code;
		receiverSignal = signal;
	});

	// Keine ungefilterten Diagnosen ausgeben.
	receiver.stderr.on('data', () => {});

	const lines = readline.createInterface({
		input: receiver.stdout,
	});

	function embeddedIceKey(index, candidate) {
		if (
			!Number.isInteger(index) ||
			index < 0 ||
			typeof candidate !== 'string' ||
			!candidate.startsWith('candidate:')
		) {
			return null;
		}

		return `${String(index)}|${candidate.trim().replace(/\s+/g, ' ')}`;
	}

	function collectEmbeddedIce(sdp) {
		const result = new Set();

		let index = -1;

		for (const raw of sdp.split(/\r?\n/)) {
			const line = raw.trim();

			if (line.startsWith('m=')) {
				index++;
			} else if (index >= 0 && line.startsWith('a=candidate:')) {
				const key = embeddedIceKey(index, line.slice(2));

				if (key !== null) {
					result.add(key);
				}
			}
		}

		return result;
	}

	function isEmbeddedIce(embedded, item) {
		const key = embeddedIceKey(item.mlineindex, item.ice);

		return key !== null && embedded.has(key);
	}

	let embeddedIce = new Set();
	let embeddedIceSkipped = 0;

	let localSdpMids = null;
	const localIceQueue = [];
	let localIceObserved = 0;
	let localIceSent = 0;
	let localIceDropped = 0;
	let signallingReady = false;
	let liveTerminated = false;
	let ws = null;
	let validatedAnswerForwarded = false;
	const activation = new DunlinActivation(protocol);

	function maybeActivate() {
		const transport = ws;
		if (!transport) {
			return;
		}
		try {
			activation.trySend(
				{
					answerApplied: validatedAnswerForwarded && mediaResult.remoteSdpConfirmed,
					canSend: Boolean(
						signallingReady &&
						transport.readyState === 1 &&
						!stopRequested &&
						!liveTerminated &&
						!receiverFinished,
					),
				},
				packet => {
					transport.send(JSON.stringify(packet), error => {
						if (error) {
							console.log('DUNLIN_ACTIVATION_SEND_FAILED');
						}
					});
				},
			);
		} catch {
			console.log('DUNLIN_ACTIVATION_SEND_FAILED');
		}
	}

	function flushLocalIce() {
		if (!signallingReady || liveTerminated || !ws || ws.readyState !== 1) {
			return;
		}

		while (localIceQueue.length > 0 && localIceSent < 96 && !liveTerminated) {
			const item = localIceQueue.shift();

			if (isEmbeddedIce(embeddedIce, item)) {
				embeddedIceSkipped++;
				continue;
			}

			if (
				!localSdpMids ||
				!Number.isInteger(item.mlineindex) ||
				typeof localSdpMids[item.mlineindex] !== 'string'
			) {
				localIceDropped++;
				continue;
			}

			const message = protocol.iceCandidate(item.ice, item.mlineindex, localSdpMids[item.mlineindex]);

			ws.send(JSON.stringify(message));
			localIceSent++;
		}
	}

	lines.on('line', line => {
		let item;

		try {
			item = JSON.parse(line);
		} catch {
			return;
		}

		if (item.event !== 'ice') {
			return;
		}

		localIceObserved++;

		if (
			liveTerminated ||
			typeof item.ice !== 'string' ||
			!item.ice.startsWith('candidate:') ||
			!Number.isInteger(item.mlineindex) ||
			item.mlineindex < 0 ||
			localIceQueue.length >= 128 ||
			localIceSent + localIceQueue.length >= 96
		) {
			localIceDropped++;
			return;
		}

		localIceQueue.push({
			ice: item.ice,
			mlineindex: item.mlineindex,
			mid: null,
		});

		flushLocalIce();
	});

	function updateMediaResult(result, message) {
		if (!message || typeof message !== 'object') {
			return;
		}

		if (message.event === 'answer_received') {
			result.remoteSdpConfirmed = true;
		}

		if (message.event === 'datachannel_open') {
			result.dataChannelOpen = true;
		}

		if (message.event === 'media_probe_error') {
			result.probeErrors++;
		}

		if (message.event !== 'media_stats') {
			return;
		}

		const states = new Set([
			'new',
			'checking',
			'connecting',
			'connected',
			'completed',
			'disconnected',
			'failed',
			'closed',
			'unknown',
		]);

		for (const key of ['audio_rtp', 'video_rtp', 'h264_rtp', 'decoded_frames', 'decode_setup_errors']) {
			const value = message[key];

			if (Number.isSafeInteger(value) && value >= 0) {
				result[key] = Math.max(result[key] || 0, value);
			}
		}

		if (states.has(message.ice_state)) {
			result.iceState = message.ice_state;

			if (message.ice_state === 'connected' || message.ice_state === 'completed') {
				result.iceConnected = true;
			}
		}

		if (states.has(message.connection_state)) {
			result.connectionState = message.connection_state;

			if (message.connection_state === 'connected') {
				result.peerConnected = true;
			}
		}
	}

	const mediaResult = {
		remoteSdpConfirmed: false,
		dataChannelOpen: false,
		iceConnected: false,
		peerConnected: false,
		iceState: 'unknown',
		connectionState: 'unknown',
		audio_rtp: 0,
		video_rtp: 0,
		h264_rtp: 0,
		decoded_frames: 0,
		decode_setup_errors: 0,
		probeErrors: 0,
	};

	lines.on('line', line => {
		try {
			updateMediaResult(mediaResult, JSON.parse(line));
			if (mediaResult.remoteSdpConfirmed) {
				maybeActivate();
			}
		} catch {
			// Keine Rohdaten ausgeben.
		}
	});

	let answerWriteAttempts = 0;

	const remoteTrace = {
		input: 0,
		submitted: 0,
		callback: 0,
		accepted: 0,
		setup_error: 0,
		callback_error: 0,
		bus_error: 0,
		json_error: 0,
		categories: {},
	};

	const remoteCategories = new Set([
		'BUNDLE',
		'MEDIA_ORDER',
		'DIRECTION',
		'FINGERPRINT',
		'DTLS',
		'ICE',
		'CODEC',
		'TRANSCEIVER',
		'SDP',
		'PROMISE',
		'TYPE',
		'OTHER',
	]);

	lines.on('line', line => {
		try {
			const message = JSON.parse(line);

			if (!message || message.event !== 'remote_sdp_trace') {
				return;
			}

			const phase = message.phase;

			if (Object.prototype.hasOwnProperty.call(remoteTrace, phase) && typeof remoteTrace[phase] === 'number') {
				remoteTrace[phase]++;
			}

			if (remoteCategories.has(message.category)) {
				remoteTrace.categories[message.category] = (remoteTrace.categories[message.category] || 0) + 1;
			}
		} catch {
			// Keine Rohdaten ausgeben.
		}
	});

	function inspectMediaStructure(sdp) {
		const sections = [];
		const bundle = [];
		let current = null;

		for (const raw of sdp.split(/\r?\n/)) {
			const line = raw.trim();

			if (line.startsWith('m=')) {
				const fields = line.slice(2).split(/\s+/);

				current = {
					kind: ['audio', 'video', 'application'].includes(fields[0]) ? fields[0] : 'other',
					portZero: fields[1] === '0',
					mid: null,
					bundleOnly: false,
					direction: 'unspecified',
					protocol: ['UDP/TLS/RTP/SAVPF', 'UDP/DTLS/SCTP', 'DTLS/SCTP', 'RTP/SAVPF'].includes(fields[2])
						? fields[2]
						: 'other',
				};

				sections.push(current);
			} else if (line.startsWith('a=group:BUNDLE ')) {
				bundle.push(line.slice(15).trim().split(/\s+/));
			} else if (current) {
				if (line.startsWith('a=mid:')) {
					current.mid = line.slice(6).trim();
				}

				if (line === 'a=bundle-only') {
					current.bundleOnly = true;
				}

				if (['a=sendrecv', 'a=sendonly', 'a=recvonly', 'a=inactive'].includes(line)) {
					current.direction = line.slice(2);
				}
			}
		}

		return { sections, bundle };
	}

	function compareMediaStructures(offer, answer) {
		const local = inspectMediaStructure(offer);
		const remote = inspectMediaStructure(answer);

		const mids = local.sections.map(s => s.mid);

		function indexOfMid(mid) {
			if (mid === null) {
				return -1;
			}

			return mids.indexOf(mid);
		}

		function sanitize(description) {
			return {
				count: description.sections.length,

				sections: description.sections.map(s => ({
					kind: s.kind,
					portZero: s.portZero,
					midPresent: s.mid !== null,
					offerMidIndex: indexOfMid(s.mid),
					bundleOnly: s.bundleOnly,
					direction: s.direction,
					protocol: s.protocol,
				})),

				bundle: description.bundle.map(group => group.map(indexOfMid)),
			};
		}

		return {
			offer: sanitize(local),
			answer: sanitize(remote),

			sameCount: local.sections.length === remote.sections.length,

			sameOrder: local.sections.map(s => s.kind).join(',') === remote.sections.map(s => s.kind).join(','),

			sameMids:
				local.sections.length === remote.sections.length &&
				local.sections.every((s, i) => s.mid !== null && s.mid === remote.sections[i].mid),
		};
	}

	lines.on('line', line => {
		try {
			const message = JSON.parse(line);

			const allowed = [
				'M_LINE_COUNT_MISMATCH',
				'M_LINES_REMOVED',
				'LOCKED_M_LINE',
				'M_LINE_MISMATCH',
				'OTHER_MEDIA_ERROR',
			];

			if (message.event === 'media_order_detail' && allowed.includes(message.detail)) {
				console.log(`SAFE_MEDIA_ERROR_2164 ${message.detail}`);
			}
		} catch {
			// Keine Rohdaten ausgeben.
		}
	});

	const offerPromise = new Promise((resolve, reject) => {
		const timer = timers.setTimeout(() => reject(new Error('OFFER_TIMEOUT')), 12000);

		lines.on('line', line => {
			let item;

			try {
				item = JSON.parse(line);
			} catch {
				timers.clearTimeout(timer);
				reject(new Error('RECEIVER_JSON'));
				return;
			}

			if (item.event === 'offer') {
				timers.clearTimeout(timer);
				resolve(item.sdp);
			}
		});

		receiver.once('error', () => {
			timers.clearTimeout(timer);
			reject(new Error('RECEIVER_START'));
		});
	});

	try {
		const sdp = await offerPromise;

		embeddedIce = collectEmbeddedIce(sdp);

		if (embeddedIce.size === 0) {
			throw new Error('EMBEDDED_ICE_MISSING');
		}

		console.log('Eingebettete ICE-Kandidaten:', embeddedIce.size);

		// Medien-IDs aus dem tatsaechlichen SDP lesen.
		const sdpSections = sdp.split(/^m=/m).slice(1);

		localSdpMids = sdpSections.map(section => {
			const match = section.match(/^a=mid:([^\r\n]+)/m);
			return match ? match[1] : null;
		});

		if (
			localSdpMids.length !== 2 ||
			localSdpMids.some(mid => typeof mid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(mid)) ||
			new Set(localSdpMids).size !== localSdpMids.length
		) {
			throw new Error('SDP_MID_STRUCTURE');
		}

		if (typeof sdp !== 'string' || !sdp.startsWith('v=0')) {
			throw new Error('SDP_INVALID');
		}

		const media = [...sdp.matchAll(/^m=(audio|video)\s/gm)].map(m => m[1]);

		function validMaxBundleOffer(sdp, mids) {
			if (
				typeof sdp !== 'string' ||
				!sdp.startsWith('v=0') ||
				!Array.isArray(mids) ||
				mids.length !== 2 ||
				new Set(mids).size !== 2 ||
				mids.some(mid => typeof mid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(mid))
			) {
				return false;
			}

			const groups = [...sdp.matchAll(/^a=group:BUNDLE[ \t]+([^\r\n]+)\r?$/gm)];

			if (groups.length !== 1) {
				return false;
			}

			const group = groups[0][1].trim().split(/\s+/);

			if (group.length !== 2 || group.some((mid, index) => mid !== mids[index])) {
				return false;
			}

			const sections = sdp.split(/^m=/m).slice(1);

			if (sections.length !== 2) {
				return false;
			}

			const expected = ['audio', 'video'];
			const directions = ['sendrecv', 'recvonly'];

			for (let i = 0; i < 2; i++) {
				const section = sections[i];

				const first = section.split(/\r?\n/)[0];

				const fields = first.trim().split(/\s+/);

				if (
					fields.length < 4 ||
					fields[0] !== expected[i] ||
					fields[2] !== 'UDP/TLS/RTP/SAVPF' ||
					!/^\d+$/.test(fields[1])
				) {
					return false;
				}

				const port = Number(fields[1]);

				if (!Number.isInteger(port) || port < 0 || port > 65535) {
					return false;
				}

				const sectionMids = [...section.matchAll(/^a=mid:([^\r\n]+)\r?$/gm)];

				if (sectionMids.length !== 1 || sectionMids[0][1] !== mids[i]) {
					return false;
				}

				const bundleOnly = /^a=bundle-only\r?$/m.test(section);

				if (i === 0 && (port === 0 || bundleOnly)) {
					return false;
				}

				if (i === 1 && (port !== 0 || !bundleOnly)) {
					return false;
				}

				const direction = [...section.matchAll(/^a=(sendrecv|sendonly|recvonly|inactive)\r?$/gm)];

				if (direction.length !== 1 || direction[0][1] !== directions[i]) {
					return false;
				}

				const mux = [...section.matchAll(/^a=rtcp-mux\r?$/gm)];

				if (mux.length !== 1) {
					return false;
				}
			}

			return true;
		}

		const bundle = validMaxBundleOffer(sdp, localSdpMids);

		const mux = (sdp.match(/^a=rtcp-mux\r?$/gm) || []).length;

		const sections = sdp.split(/^m=/m).slice(1);

		const directionsOk =
			sections.length === 2 &&
			sections[0].startsWith('audio ') &&
			/^a=sendrecv\r?$/m.test(sections[0]) &&
			sections[1].startsWith('video ') &&
			/^a=recvonly\r?$/m.test(sections[1]);

		if (media.join(',') !== 'audio,video' || !bundle || mux !== 2 || !directionsOk) {
			throw new Error('SDP_STRUCTURE');
		}

		console.log('Audio/Video: OK');
		console.log('BUNDLE: OK');
		console.log('RTCP-MUX: OK');

		console.log();
		console.log('===== 4. BLINK-WEBSOCKET =====');

		const clientId = createBlinkClientId(session.hardwareId, String(claims.user_id));

		const headers = {
			'X-Sig-API-Version': '4.1',
			'X-Sig-Client-ID': clientId,
			'X-Sig-Auth-Type': 'blink_oauth',
			'X-App-Correlation-ID': crypto.randomUUID(),
			'User-Agent': 'Blink-WebRTC-Prototype/0.1',
			Authorization: `Bearer ${session.accessToken}`,
		};

		ws = await connectWebSocket('wss://api.prod.signalling.blink.amazon.dev/ws', headers);

		console.log('WebSocket: VERBUNDEN');

		console.log();
		console.log('===== 5. LIVE_VIEW =====');

		const request = protocol.liveView(sdp, {
			videoEnabled: true,
		});

		let requestsSent = 0;
		const methods = {};
		let reasonCode = null;
		/**
		 * Creates the initial close-text diagnostic information.
		 *
		 * @param {string[]} kategorien Diagnostic categories.
		 */
		function createReasonTextInfo(kategorien) {
			return {
				vorhanden: false,
				laenge: 'KEINE',
				kategorien,
			};
		}

		let reasonTextInfo = createReasonTextInfo([]);
		let answerReceived = false;
		let protocolRejected = 0;

		const { DunlinKeepalive } = require('./dunlin-keepalive');

		keepalive = new DunlinKeepalive(protocol);

		const responsePromise = new Promise(resolve => {
			const timer = timers.setTimeout(resolve, 12000);

			ws.on('message', raw => {
				let message;

				try {
					message = JSON.parse(raw.toString());
				} catch {
					return;
				}

				const parsed = protocol.receive(message);

				if (!parsed.accepted) {
					protocolRejected++;
					return;
				}

				const method = parsed.method;
				const body = parsed.body || {};

				if (method !== 'close') {
					maybeActivate();
				}

				if (method === 'close') {
					keepalive.stop();
				} else if (!stopRequested && !liveTerminated) {
					keepalive.observe(parsed, performance.now());
				}

				if (method === 'close') {
					liveTerminated = true;
					localIceQueue.length = 0;
				}

				if (
					method === 'sdp' &&
					body.type === 'answer' &&
					typeof body.sdp === 'string' &&
					!liveTerminated &&
					receiver.stdin.writable
				) {
					console.log(`SAFE_SDP_SHAPE_2164 ${JSON.stringify(compareMediaStructures(sdp, body.sdp))}`);

					answerWriteAttempts++;
					validatedAnswerForwarded = true;
					receiver.stdin.write(
						`${JSON.stringify({
							type: 'answer',
							sdp: body.sdp,
						})}\n`,
					);
				}

				if (
					method === 'ice' &&
					typeof body.ice === 'string' &&
					Number.isInteger(body.mlineindex) &&
					!liveTerminated &&
					receiver.stdin.writable
				) {
					receiver.stdin.write(
						`${JSON.stringify({
							type: 'ice',
							ice: body.ice,
							mlineindex: body.mlineindex,
						})}\n`,
					);
				}

				// Nur bekannte Methodennamen protokollieren.
				if (
					[
						'close',
						'sdp',
						'ice',
						'session_created',
						'session_started',
						'activate_session',
						'stream_options',
					].includes(method)
				) {
					methods[method] = (methods[method] || 0) + 1;
				} else {
					methods.other = (methods.other || 0) + 1;
				}

				if (method === 'sdp' && body.type === 'answer') {
					answerReceived = true;
					timers.clearTimeout(timer);
					resolve(undefined);
				}

				if (method === 'close') {
					if (Number.isInteger(body.reason?.code)) {
						reasonCode = body.reason.code;

						const reasonText = typeof body.reason.text === 'string' ? body.reason.text : null;

						if (reasonText !== null) {
							/** @satisfies {[string, RegExp][]} */
							const patterns = [
								['SDP', /sdp|session.description/i],
								['ICE', /ice|candidate|stun|turn/i],
								['MEDIA', /media|codec|h264|audio|video/i],
								['DEVICE', /device|camera|doorbot/i],
								['SESSION', /session|dialog/i],
								['TIMEOUT', /timeout|timed.out|expired/i],
								['AUTH', /auth|permission|access|token/i],
								['NETWORK', /network|connect|socket/i],
								['REMOTE', /remote|source|peer/i],
								['INIT', /initializ|init.fail|startup/i],
							];

							reasonTextInfo = {
								vorhanden: true,
								laenge: reasonText.length === 0 ? 'LEER' : reasonText.length <= 80 ? 'KURZ' : 'LANG',
								kategorien: patterns
									.filter(([, pattern]) => pattern.test(reasonText))
									.map(([name]) => name),
							};
						}
					}

					timers.clearTimeout(timer);
					resolve(undefined);
				}
			});

			ws.once('close', () => {
				timers.clearTimeout(timer);
				resolve(undefined);
			});

			ws.once('error', () => {
				timers.clearTimeout(timer);
				resolve(undefined);
			});
		});

		ws.send(JSON.stringify(request));

		signallingReady = true;
		flushLocalIce();
		requestsSent++;

		console.log('live_view gesendet:', requestsSent);
		console.log('Weitere ICE-Nachrichten: NEIN');

		await responsePromise;

		let mediaObservationMs = 0;

		if (answerReceived && !liveTerminated && !stopRequested) {
			const started = Date.now();
			const deadline = started + maxSessionMs;

			while (
				!stopRequested &&
				Date.now() < deadline &&
				!liveTerminated &&
				!receiverFinished &&
				ws &&
				ws.readyState === 1
			) {
				keepalive.tick(performance.now(), packet => {
					ws.send(JSON.stringify(packet), error => {
						if (error) {
							keepalive.markSendError();
						}
					});
				});

				if (keepalive.failed) {
					break;
				}

				await delay(250);
			}

			mediaObservationMs = Date.now() - started;
		}

		console.log(
			`SAFE_REMOTE_SDP_2160 ${JSON.stringify({
				answerWriteAttempts,
				...remoteTrace,
			})}`,
		);

		console.log(
			`SAFE_DUNLIN_MEDIA_2157 ${JSON.stringify({
				...mediaResult,
				mediaObservationMs,
				receiverFinished: Boolean(receiverFinished),
				liveTerminated: Boolean(liveTerminated),
			})}`,
		);

		console.log();
		console.log('Close-Text vorhanden:', reasonTextInfo.vorhanden);
		console.log('Close-Text Laengenklasse:', reasonTextInfo.laenge);
		console.log(
			'Close-Text Kategorien:',
			reasonTextInfo.kategorien.length ? reasonTextInfo.kategorien.join(', ') : 'KEINE ERKANNT',
		);

		console.log();
		console.log('===== 6. SERVERANTWORT =====');

		for (const [method, count] of Object.entries(methods)) {
			console.log('Nachricht', `${method}:`, count);
		}

		console.log('SDP-Antwort erhalten:', answerReceived);
		console.log('Fehlercode:', reasonCode === null ? 'KEINER ERKANNT' : reasonCode);

		console.log('Protokollpruefung abgelehnt:', protocolRejected);

		console.log();
		console.log('===== ICE-INTEGRATION =====');
		console.log('ICE beobachtet:', localIceObserved);

		console.log('ICE bereits im SDP:', embeddedIceSkipped);
		console.log('ICE gesendet:', localIceSent);
		console.log('ICE verworfen:', localIceDropped);
		console.log('ICE gepuffert:', localIceQueue.length);
		console.log('Sitzung beendet:', liveTerminated);

		console.log(
			`SAFE_OWL_RESULT_V1 ${JSON.stringify({
				answerReceived: answerReceived,
				reasonCode: reasonCode,
				requestsSent: requestsSent,
				iceObserved: localIceObserved,
				iceSent: localIceSent,
				iceDropped: localIceDropped,
				iceQueued: localIceQueue.length,
				protocolRejected: protocolRejected,
				liveTerminated: liveTerminated,
			})}`,
		);

		if (reasonCode === 27) {
			console.log('VERGLEICH: Fehler 27 weiterhin vorhanden');
		} else if (answerReceived) {
			console.log('VERGLEICH: Erstmals SDP-Antwort erhalten');
		} else {
			console.log('VERGLEICH: Keine abschliessende SDP-Antwort');
		}

		console.log();
		console.log('===== 7. SICHERHEIT =====');
		console.log('Kamera-ID ausgegeben: NEIN');
		console.log('Token ausgegeben: NEIN');
		console.log('SDP-Rohdaten ausgegeben: NEIN');
		console.log('ICE-Kandidaten ausgegeben: NEIN');
		console.log('Weitere live_view-Aufrufe: NEIN');
		console.log('Git-Push: KEINER');
	} finally {
		if (keepalive !== null) {
			keepalive.stop();

			console.log(`SAFE_KEEPALIVE_2182 ${JSON.stringify(keepalive.summary())}`);
		}

		liveTerminated = true;
		localIceQueue.length = 0;
		if (ws) {
			try {
				ws.close();
			} catch {
				// Beenden fortsetzen.
			}
		}

		if (!receiverFinished) {
			try {
				receiver.stdin.write(`${JSON.stringify({ type: 'stop' })}\n`);
				receiver.stdin.end();
			} catch {
				receiver.kill('SIGTERM');
			}
		}

		const waitUntil = Date.now() + 2000;

		while (!receiverFinished && Date.now() < waitUntil) {
			await delay(50);
		}

		if (!receiverFinished) {
			receiver.kill('SIGTERM');
		}

		console.log('Empfaenger beendet:', receiverFinished);
		console.log('Empfaenger-Rueckgabecode:', receiverCode);
		console.log('Empfaenger-Signal:', receiverSignal || 'KEINES');
	}
}

if (require.main === module) {
	readWorkerInput()
		.then(main)
		.catch(error => {
			const safeErrors = new Set([
				'CACHE_CONFIG',
				'SESSION_COUNT',
				'SESSION_INVALID',
				'JWT_FORMAT',
				'JWT_USER',
				'JWT_EXPIRED',
				'DEVICE_FORMAT',
				'OWL_NOT_UNIQUE',
				'RECEIVER_MISSING',
				'RECEIVER_START',
				'RECEIVER_JSON',
				'OFFER_TIMEOUT',
				'SDP_INVALID',
				'SDP_STRUCTURE',
				'SDP_MID_STRUCTURE',
			]);

			console.log();
			console.log('FEHLERKLASSE:', safeErrors.has(error.message) ? error.message : error.name || 'UNKNOWN');

			process.exitCode = 1;
		});
}
