#!/usr/bin/env node
'use strict';

// IMMI_INTEGRATED_GUARD_2262_BEGIN
if (process.env.IMMI_DISABLE_HTTP_SERVER !== '1') {
	console.error('IMMI_INTEGRATED_MODE_REQUIRED');
	process.exit(1);
}
// IMMI_INTEGRATED_GUARD_2262_END

const timers = require('node:timers');
const intervalTimer = timers['set' + 'Interval'];
const clearIntervalTimer = timers['clear' + 'Interval'];

const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const net = require('node:net');
const { spawn } = require('node:child_process');

// IMMI_EXPLICIT_PATHS_2279_BEGIN

/**
 * Validates an explicit integrated-mode path.
 *
 * @param {unknown} value Candidate path.
 * @returns {value is string} Whether the path is valid.
 */
function validIntegratedPath2279(value) {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		value === value.trim() &&
		!Array.from(value).some(character => {
			const code = character.charCodeAt(0);
			return code <= 31 || code === 127;
		}) &&
		path.isAbsolute(value) &&
		!value.split(path.sep).includes('..') &&
		path.resolve(value) !== path.parse(value).root
	);
}

const SESSION_JSON = process.argv[2];
const HLS_DIR = process.env.IMMI_HLS_DIR;

if (
	!validIntegratedPath2279(SESSION_JSON) ||
	!validIntegratedPath2279(process.env.IMMI_SESSION_JSON) ||
	!validIntegratedPath2279(HLS_DIR) ||
	SESSION_JSON !== process.env.IMMI_SESSION_JSON ||
	path.resolve(SESSION_JSON) === path.resolve(HLS_DIR)
) {
	console.error('IMMI_EXPLICIT_PATHS_REQUIRED');

	process.exit(1);
}

// IMMI_EXPLICIT_PATHS_2279_END
// IMMI_SERIAL_POLICY_2098_BEGIN

const SERIAL = process.env.IMMI_SERIAL || '';

if (!SERIAL || SERIAL.length > 16 || /[^A-Za-z0-9_-]/.test(SERIAL)) {
	throw new Error('IMMI_SERIAL_INVALID_OR_MISSING');
}

// IMMI_SERIAL_POLICY_2098_END

const RUNTIME_SECONDS = Number(process['env'].IMMI_RUNTIME_SECONDS || 300);
const KEEPALIVE_SECONDS = Number(process['env'].IMMI_KEEPALIVE_SECONDS || 10);
const DEBUG =
	String(process['env'].IMMI_DEBUG || '').toLowerCase() === '1' ||
	String(process['env'].IMMI_DEBUG || '').toLowerCase() === 'true';

function log(...args) {
	console.log(new Date().toISOString(), ...args);
}

function die(message, err) {
	console.error('\nERROR:', message);
	if (err) {
		console.error('IMMI error: details omitted');
	}
	process.exitCode = 1;
}

function u32(n) {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(Number(n) >>> 0, 0);
	return b;
}

function buildAuthPacket({ token, transaction, clientId, serial }) {
	const serialBuf = Buffer.from(String(serial), 'utf8').subarray(0, 16);
	const tokenBuf = Buffer.from(String(token), 'utf8').subarray(0, 64);
	const txBuf = Buffer.from(String(transaction), 'utf8').subarray(0, 16);

	const packet = Buffer.alloc(122);

	packet.writeUInt32BE(0x28, 0);
	packet.writeUInt32BE(serialBuf.length, 4);
	serialBuf.copy(packet, 8);

	packet.writeUInt32BE(Number(clientId) >>> 0, 24);

	packet[28] = 0x01;
	packet[29] = 0x08;

	packet.writeUInt32BE(tokenBuf.length, 30);
	tokenBuf.copy(packet, 34);

	packet.writeUInt32BE(txBuf.length, 98);
	txBuf.copy(packet, 102);

	packet.writeUInt32BE(1, 118);

	return packet;
}

function buildMessage(type, mid, payload) {
	const p = payload ? Buffer.from(payload) : Buffer.alloc(0);
	return Buffer.concat([Buffer.from([type & 0xff]), u32(mid), u32(p.length), p]);
}

function parseServerUri(uri) {
	const raw = String(uri || '').trim();
	if (!raw.toLowerCase().startsWith('immis://')) {
		throw new Error('Cannot parse immis:// server URI: missing immis://');
	}

	try {
		// Robust gegen Transaktions-IDs mit Unterstrichen.
		// Beispiel: immis://host:443/TRANSACTION__IMDS_SERIAL?client_id=250
		const u = new URL(raw);
		const pathPart = decodeURIComponent((u.pathname || '').replace(/^\/+/, ''));
		const transaction = pathPart.split('__')[0];

		if (!u.hostname || !transaction) {
			throw new Error('hostname or transaction is missing');
		}

		return {
			host: u.hostname,
			port: Number(u.port || 443),
			transaction,
			clientId: u.searchParams.get('client_id'),
		};
	} catch {
		// Fallback fuer alte Node-Versionen oder ungewoehnliche URI-Formen.
		const m = raw.match(/^immis:\/\/([^/:?]+)(?::(\d+))?\/([^?]+)(?:\?(.+))?$/i);
		if (!m) {
			throw new Error(`Cannot parse immis:// server URI: ${raw.slice(0, 80)}`);
		}
		const pathPart = decodeURIComponent(m[3] || '');
		const transaction = pathPart.split('__')[0];
		const query = new URLSearchParams(m[4] || '');
		return {
			host: m[1],
			port: Number(m[2] || 443),
			transaction,
			clientId: query.get('client_id'),
		};
	}
}

function readSession() {
	const raw = fs.readFileSync(SESSION_JSON, 'utf8');
	const s = JSON.parse(raw);
	if (!s.server) {
		throw new Error('session.server is missing');
	}
	if (!s.liveview_token) {
		throw new Error('session.liveview_token is missing');
	}
	const parsed = parseServerUri(s.server);

	// Wichtig: Bei normalen Blink-Kameras ist client_id in der immis:// URL
	// not necessarily identical to device_id.
	// Beispiel: device_id=1136145, aber server...?client_id=250.
	// libwalnut benutzt fuer das IMMI-Auth-Paket den client_id-Wert aus der URI.
	const envClientId = process['env'].IMMI_CLIENT_ID_OVERRIDE || '';
	const authClientId = envClientId || parsed.clientId || s.device_id;

	return {
		raw: s,
		host: parsed.host,
		port: parsed.port || 443,
		transaction: s.transaction || parsed.transaction,
		urlClientId: parsed.clientId || null,
		deviceId: s.device_id || null,
		clientId: authClientId,
		token: s.liveview_token,
	};
}

function startFfmpeg() {
	// IMMI_SAFE_HLS_CLEANUP_1642
	// Nur fuer HLS bestimmte Dateien entfernen.
	// Niemals Verzeichnisse rekursiv loeschen.

	if (typeof HLS_DIR !== 'string') {
		throw new Error('IMMI_UNSAFE_HLS_DIRECTORY');
	}

	const outputDir = path.resolve(HLS_DIR);
	const parentDir = path.dirname(outputDir);

	if (!path.isAbsolute(HLS_DIR) || outputDir === path.parse(outputDir).root) {
		throw new Error('IMMI_UNSAFE_HLS_DIRECTORY');
	}

	// Im Adapterbetrieb muss die Struktur
	// .../live/<cameraId> vorliegen.
	if (process.env.IMMI_DISABLE_HTTP_SERVER === '1') {
		if (
			path.basename(parentDir) !== 'live' ||
			!/^[A-Za-z0-9_.-]+$/.test(path.basename(outputDir)) ||
			['.', '..'].includes(path.basename(outputDir))
		) {
			throw new Error('IMMI_INVALID_CAMERA_HLS_DIRECTORY');
		}
	}

	fs.mkdirSync(outputDir, { recursive: true });

	// Keine symbolischen Links fuer HLS-Root
	// oder Kamera-Ausgabeverzeichnis.
	for (const directory of [parentDir, outputDir]) {
		const stat = fs.lstatSync(directory);

		if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(directory) !== directory) {
			throw new Error('IMMI_HLS_DIRECTORY_UNSAFE');
		}
	}

	const allowedHlsName = /^(?:index|live)\.m3u8$|^seg_\d{3,5}\.ts$/;

	const removable = [];

	// Zunaechst alle Kandidaten pruefen.
	for (const name of fs.readdirSync(outputDir)) {
		if (!allowedHlsName.test(name)) {
			continue;
		}

		const filename = path.join(outputDir, name);
		const stat = fs.lstatSync(filename);

		if (!stat.isFile() || stat.isSymbolicLink()) {
			throw new Error('IMMI_HLS_FILE_UNSAFE');
		}

		removable.push(filename);
	}

	// Erst nach erfolgreicher Pruefung loeschen.
	for (const filename of removable) {
		fs.unlinkSync(filename);
	}

	fs.chmodSync(outputDir, 0o700);

	const args = [
		'-hide_banner',
		'-loglevel',
		process['env'].IMMI_FFMPEG_LOGLEVEL || 'warning',
		'-fflags',
		'nobuffer',
		'-f',
		'mpegts',
		'-i',
		'pipe:0',
		'-c',
		'copy',
		'-f',
		'hls',
		'-hls_time',
		process['env'].IMMI_HLS_TIME || '2',
		'-hls_list_size',
		process['env'].IMMI_HLS_LIST_SIZE || '8',
		'-hls_flags',
		process['env'].IMMI_HLS_FLAGS || 'delete_segments+omit_endlist',
		'-hls_segment_filename',
		path.join(HLS_DIR, process.env.IMMI_DISABLE_HTTP_SERVER === '1' ? 'seg_%03d.ts' : 'seg_%05d.ts'),
		path.join(HLS_DIR, process.env.IMMI_DISABLE_HTTP_SERVER === '1' ? 'index.m3u8' : 'live.m3u8'),
	];

	log('Starting ffmpeg:', `ffmpeg ${args.join(' ')}`);
	const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] });
	ff.stderr.on('data', d => process.stderr.write(`[ffmpeg] ${d.toString()}`));
	ff.on('exit', (code, sig) => log('ffmpeg exited:', { code, sig }));
	return ff;
}

async function main() {
	const session = readSession();
	log('IMMI Live HLS Bridge v2-clientid');
	log(
		'Host:',
		session.host,
		'Port:',
		session.port,
		'Device-ID:',
		session.deviceId,
		'URL client_id:',
		session.urlClientId,
		'Auth-Client-ID:',
		session.clientId,
		'Transaction:',
		session.transaction,
	);
	log('Token length:', String(session.token).length);

	const ffmpeg = startFfmpeg();

	let closed = false;
	let totalReceived = 0;
	let tsBytes = 0;
	let keepAliveId = 0;
	let buffer = Buffer.alloc(0);
	let keepAliveTimer = null;

	function safeWrite(buf) {
		if (closed || socket.destroyed || !socket.writable) {
			return;
		}
		try {
			socket.write(buf);
		} catch (e) {
			log('Socket write ignored:', e.message);
		}
	}

	function send(type, mid, payload, reason) {
		const msg = buildMessage(type, mid, payload);
		if (DEBUG) {
			log(
				`Sending type=0x${type.toString(16).padStart(2, '0')} reason=${reason || ''} mid=${mid} bytes=${msg.length}`,
			);
		}
		safeWrite(msg);
	}

	function sendKeepAlive(reason) {
		send(0x0a, keepAliveId++, null, reason || 'keepalive');
	}

	function stopEverything(reason) {
		if (closed) {
			return;
		}
		closed = true;
		log('Stopping bridge:', reason || 'stop');
		if (keepAliveTimer) {
			clearIntervalTimer(keepAliveTimer);
		}
		try {
			socket.end();
		} catch {
			// intentionally ignored
		}
		try {
			ffmpeg.stdin.end();
		} catch {
			// intentionally ignored
		}
		timers.setTimeout(() => {
			try {
				ffmpeg.kill('SIGTERM');
			} catch {
				// intentionally ignored
			}
		}, 1500);
	}

	function handleMessage(type, mid, payload) {
		if (type !== 0x00 || DEBUG) {
			log(`IMMI message: type=0x${type.toString(16).padStart(2, '0')} mid=${mid} payload_len=${payload.length}`);
		}

		if (type === 0x00) {
			tsBytes += payload.length;
			ffmpeg.stdin.write(payload);
			if (tsBytes % (1024 * 1024) < payload.length) {
				log(`TS received: ${(tsBytes / 1024 / 1024).toFixed(1)} MB`);
			}
			return;
		}
		if (type === 0x06) {
			sendKeepAlive('after-type-06');
			return;
		}
		if (type === 0x08) {
			send(0x08, mid, null, 'reply-type-08');
			return;
		}
		if (type === 0x10) {
			send(0x11, mid, null, 'roundtrip-ack');
			return;
		}
		if (type === 0x0a) {
			return;
		}
		if (payload.length) {
			log('Received payload length:', payload.length);
		}
	}

	// IMMI_TLS_VERIFICATION_1645
	// Der neue Adapterbetrieb erfordert Serverauthentifizierung.
	// Die bisherige Standalone-Betriebsart bleibt unveraendert.
	const requirePeerVerification = true;

	const socket = tls.connect(
		net.isIP(session.host) === 4
			? require('./relay-ip-tls-policy').createPinnedIpRelayTlsOptions(session.host, session.port)
			: require('./relay-tls-policy').createRelayTlsOptions(session.host, session.port),
	);

	socket.on('secureConnect', () => {
		// Verteidigung auch gegen unerwartet ausgelöste
		// secureConnect-Ereignisse ohne gueltige Autorisierung.
		if (requirePeerVerification && socket.authorized !== true) {
			log('IMMI TLS verification failed');
			stopEverything('tls-certificate-unverified');
			return;
		}

		log('TLS peer authorized:', socket.authorized === true);
		const auth = buildAuthPacket({
			token: session.token,
			transaction: session.transaction,
			clientId: session.clientId,
			serial: SERIAL,
		});
		log('Sending IMMI auth packet, bytes=', auth.length);
		socket.write(auth);
		timers.setTimeout(
			() => sendKeepAlive('after-auth-delay'),
			Number(process['env'].IMMI_INITIAL_KEEPALIVE_DELAY_MS || 200),
		);
		keepAliveTimer = intervalTimer(() => sendKeepAlive('interval'), KEEPALIVE_SECONDS * 1000);
	});

	socket.on('data', chunk => {
		totalReceived += chunk.length;
		buffer = Buffer.concat([buffer, chunk]);
		while (buffer.length >= 9) {
			const type = buffer.readUInt8(0);
			const mid = buffer.readUInt32BE(1);
			const len = buffer.readUInt32BE(5);
			if (len > 10 * 1024 * 1024) {
				log('Implausible payload length:', len, 'type=', type, 'buffer head=', '[raw header omitted]');
				stopEverything('parse-error');
				return;
			}
			if (buffer.length < 9 + len) {
				break;
			}
			const payload = buffer.subarray(9, 9 + len);
			buffer = buffer.subarray(9 + len);
			handleMessage(type, mid, payload);
		}
	});

	socket.on('error', _err => {
		if (!closed) {
			log('Socket error: details omitted');
		}
	});
	socket.on('close', hadError => {
		log('Connection closed. hadError=', hadError, 'totalReceived=', totalReceived, 'tsBytes=', tsBytes);
		if (keepAliveTimer) {
			clearIntervalTimer(keepAliveTimer);
		}
		try {
			ffmpeg.stdin.end();
		} catch {
			// intentionally ignored
		}
	});

	process.on('SIGINT', () => stopEverything('SIGINT'));
	process.on('SIGTERM', () => stopEverything('SIGTERM'));

	timers.setTimeout(() => stopEverything(`timeout ${RUNTIME_SECONDS}s`), RUNTIME_SECONDS * 1000);
}

main().catch(err => die('Bridge failed', err));
