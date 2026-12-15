'use strict';

/*
 * Blink-compatible RTSP protocol core.
 *
 * Informed by ha-blink-live-view-proxy:
 * Copyright (c) 2026 Teethree89, MIT License.
 * See LICENSE-hacs-reference.txt.
 *
 * No network connections are created here.
 * The caller must provide a verified TLS transport.
 */

const MAX_HEADER = 32768;
const MAX_BODY = 65536;
const MAX_BUFFER = 262144;

const HEADER_END = Buffer.from('\r\n\r\n');

/**
 * Throws a protocol validation error.
 *
 * @param {string} code Error code.
 * @returns {never} Always throws an error.
 */
function failure(code) {
	throw new Error(code);
}

/**
 * Incrementally parses RTSP responses and interleaved RTP or RTCP frames.
 */
class RtspParser {
	/**
	 * Initializes an empty pending protocol buffer.
	 */
	constructor() {
		this.pending = Buffer.alloc(0);
	}

	/**
	 * Appends a binary protocol chunk while enforcing the pending buffer limit.
	 *
	 * @param chunk Incoming binary data.
	 */
	push(chunk) {
		if (!Buffer.isBuffer(chunk)) {
			failure('RTSP_INVALID_CHUNK');
		}

		if (this.pending.length + chunk.length > MAX_BUFFER) {
			failure('RTSP_BUFFER_LIMIT');
		}

		this.pending = Buffer.concat([this.pending, chunk]);
	}

	/**
	 * Consumes the next complete protocol unit from the pending buffer.
	 *
	 * @returns Parsed response or interleaved frame, or null when more data is required.
	 */
	next() {
		const data = this.pending;

		if (!data.length) {
			return null;
		}

		// Interleaved RTP/RTCP frame.
		if (data[0] === 0x24) {
			if (data.length < 4) {
				return null;
			}

			const channel = data[1];
			const length = data.readUInt16BE(2);

			if (!length) {
				failure('RTSP_EMPTY_FRAME');
			}

			if (data.length < length + 4) {
				return null;
			}

			const payload = data.subarray(4, length + 4);

			this.pending = data.subarray(length + 4);

			return {
				kind: 'frame',
				channel,
				payload,
			};
		}

		const end = data.indexOf(HEADER_END);

		if (end < 0) {
			if (data.length > MAX_HEADER) {
				failure('RTSP_HEADER_LIMIT');
			}

			return null;
		}

		if (end > MAX_HEADER) {
			failure('RTSP_HEADER_LIMIT');
		}

		const lines = data.subarray(0, end).toString('latin1').split('\r\n');

		const status = lines.shift()?.match(/^RTSP\/1\.0 ([1-5][0-9]{2})(?: [^\r\n]*)?$/);

		if (!status) {
			failure('RTSP_INVALID_STATUS');
		}

		const headers = Object.create(null);

		for (const line of lines) {
			const match = line.match(/^([A-Za-z0-9-]+):[ \t]*([^\r\n]*)$/);

			if (!match) {
				failure('RTSP_INVALID_HEADER');
			}

			const name = match[1].toLowerCase();

			if (Object.prototype.hasOwnProperty.call(headers, name)) {
				failure('RTSP_DUPLICATE_HEADER');
			}

			headers[name] = match[2].trim();
		}

		const lengthText = headers['content-length'] ?? '0';

		if (!/^[0-9]{1,6}$/.test(lengthText)) {
			failure('RTSP_INVALID_LENGTH');
		}

		const length = Number(lengthText);

		if (length > MAX_BODY) {
			failure('RTSP_BODY_LIMIT');
		}

		const total = end + 4 + length;

		if (data.length < total) {
			return null;
		}

		const body = data.subarray(end + 4, total);

		this.pending = data.subarray(total);

		return {
			kind: 'response',
			status: Number(status[1]),
			headers,
			body,
		};
	}
}

/**
 * Extracts the MPEG transport stream payload from a validated RTP packet.
 *
 * @param packet RTP packet containing MPEG transport stream data.
 * @returns Validated MPEG transport stream payload.
 */
function extractMpegTs(packet) {
	if (!Buffer.isBuffer(packet) || packet.length < 12 || packet[0] >> 6 !== 2 || (packet[1] & 0x7f) !== 33) {
		failure('RTP_INVALID_MP2T');
	}

	const csrcCount = packet[0] & 0x0f;

	let offset = 12 + csrcCount * 4;
	let end = packet.length;

	if (offset > end) {
		failure('RTP_INVALID_CSRC');
	}

	if (packet[0] & 0x10) {
		if (offset + 4 > end) {
			failure('RTP_INVALID_EXTENSION');
		}

		const words = packet.readUInt16BE(offset + 2);

		offset += 4 + words * 4;
	}

	if (packet[0] & 0x20) {
		const padding = packet[end - 1];

		if (!padding || padding > end - offset) {
			failure('RTP_INVALID_PADDING');
		}

		end -= padding;
	}

	if (offset >= end) {
		failure('RTP_EMPTY_PAYLOAD');
	}

	const payload = packet.subarray(offset, end);

	if (payload.length % 188 !== 0) {
		failure('MPEGTS_INVALID_LENGTH');
	}

	for (let index = 0; index < payload.length; index += 188) {
		if (payload[index] !== 0x47) {
			failure('MPEGTS_SYNC_MISSING');
		}
	}

	return payload;
}

function safeLocation(value) {
	if (typeof value !== 'string' || value.length > 8192 || !/^[\x21-\x7e]+$/.test(value) || value.includes('\\')) {
		failure('RTSPS_INVALID_LOCATION');
	}

	let url;

	try {
		url = new URL(value);
	} catch {
		failure('RTSPS_INVALID_LOCATION');
	}

	if (url.protocol !== 'rtsps:' || !url.hostname || url.username || url.password || url.hash) {
		failure('RTSPS_LOCATION_REJECTED');
	}

	return url;
}

/**
 * Selects the supported video track from the SDP response and resolves its control location.
 *
 * @param location Base RTSPS location.
 * @param sdp SDP response data.
 * @returns Validated video track control location.
 */
function videoTrack(location, sdp) {
	const base = safeLocation(location);

	/**
	 * Creates an SDP video track.
	 *
	 * @param {string | null} control Track identifier.
	 * @param {string | null} mapping RTP mapping.
	 */
	function createTrack(control, mapping) {
		return { control, mapping };
	}

	const tracks = [];
	let track = null;

	for (const raw of sdp.toString('utf8').split(/\r?\n/)) {
		const line = raw.trim();

		if (line.startsWith('m=')) {
			track = null;

			const parts = line.slice(2).split(/\s+/);

			if (parts[0] === 'video') {
				if (parts[2] !== 'RTP/AVP' || !parts.slice(3).includes('33')) {
					failure('RTSP_MEDIA_UNSUPPORTED');
				}

				track = createTrack(null, null);

				tracks.push(track);
			}
		} else if (track && line.startsWith('a=control:')) {
			if (track.control !== null) {
				failure('RTSP_DUPLICATE_CONTROL');
			}

			track.control = line.slice(10).trim();
		} else if (track && line.startsWith('a=rtpmap:33 ')) {
			track.mapping = line.slice(12).trim();
		}
	}

	if (tracks.length !== 1) {
		failure('RTSP_VIDEO_TRACK_UNSUPPORTED');
	}

	if (tracks[0].mapping !== null && tracks[0].mapping.toUpperCase() !== 'MP2T/90000') {
		failure('RTSP_MEDIA_MAPPING_UNSUPPORTED');
	}

	const control = tracks[0].control;

	if (control === null || control === '' || control === '*' || control === location) {
		return location;
	}

	// Only a simple relative track identifier.
	// No redirects to other hosts.
	if (!/^[A-Za-z0-9_=-][A-Za-z0-9_.=+-]{0,255}$/.test(control) || control.includes('..')) {
		failure('RTSP_CONTROL_REJECTED');
	}

	base.pathname = `${base.pathname.replace(/\/$/, '')}/${control}`;

	return base.href;
}

/**
 * Validates the response sequence number, including the supported Blink compatibility case.
 *
 * @param headers Parsed RTSP response headers.
 * @param expected Expected request sequence number.
 * @returns Sequence validation classification.
 */
function acceptCSeq(headers, expected) {
	const raw = headers.cseq;

	if (!/^[0-9]{1,9}$/.test(raw ?? '')) {
		failure('RTSP_CSEQ_INVALID');
	}

	const received = Number(raw);

	if (received === expected) {
		return 'MATCH';
	}

	// Blink-specific compatibility.
	// Only one outstanding request is permitted.
	// Do not accept arbitrary sequence numbers.
	if (received === 1 && expected > 1) {
		return 'BLINK_CONSTANT_ONE';
	}

	failure('RTSP_CSEQ_MISMATCH');
}

/**
 * Dispatches validated MPEG transport stream payloads and ignores RTCP frames.
 *
 * @param unit Parsed interleaved protocol frame.
 * @param onMedia Callback receiving the extracted media payload.
 */
function consumeFrame(unit, onMedia) {
	if (unit.channel === 1) {
		return; // RTCP
	}

	if (unit.channel !== 0) {
		failure('RTSP_CHANNEL_UNSUPPORTED');
	}

	const payload = extractMpegTs(unit.payload);

	onMedia(payload);
}

/**
 * Coordinates the RTSP session handshake and dispatches media over a verified transport.
 *
 * @param {object} options RTSP session context.
 * @param options.location RTSPS session location.
 * @param options.transport Verified protocol transport.
 * @param options.onMedia Callback receiving validated media payloads.
 * @returns Protocol handshake statistics.
 */
async function handshake({ location, transport, onMedia }) {
	safeLocation(location);

	if (
		!transport ||
		transport.verified !== true ||
		typeof transport.write !== 'function' ||
		typeof transport.next !== 'function'
	) {
		failure('RTSPS_VERIFIED_TRANSPORT_REQUIRED');
	}

	if (typeof onMedia !== 'function') {
		failure('RTSP_MEDIA_HANDLER_REQUIRED');
	}

	let sequence = 0;
	let session = null;
	let setupComplete = false;

	const stats = {
		constantCSeq: 0,
		earlyFrames: 0,
		setupSessionPresent: false,
		setupTransportPresent: false,
	};

	async function exchange(method, target, extra = []) {
		const expected = ++sequence;

		const lines = [`${method} ${target} RTSP/1.0`, `CSeq: ${expected}`, 'User-Agent: iobroker-blink'];

		if (session) {
			lines.push(`Session: ${session}`);
		}

		lines.push(...extra);

		await transport.write(Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'ascii'));

		while (true) {
			const unit = await transport.next();

			if (!unit) {
				failure('RTSP_CONNECTION_ENDED');
			}

			if (unit.kind === 'frame') {
				if (!setupComplete) {
					failure('RTSP_PREMATURE_MEDIA');
				}

				if (unit.channel === 0) {
					stats.earlyFrames++;
				}

				consumeFrame(unit, onMedia);

				continue;
			}

			if (unit.kind !== 'response') {
				failure('RTSP_UNKNOWN_UNIT');
			}

			if (acceptCSeq(unit.headers, expected) === 'BLINK_CONSTANT_ONE') {
				stats.constantCSeq++;
			}

			if (unit.status !== 200) {
				failure(`RTSP_${method}_STATUS_${unit.status}`);
			}

			return unit;
		}
	}

	await exchange('OPTIONS', location);

	const description = await exchange('DESCRIBE', location, ['Accept: application/sdp']);

	if ((description.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/sdp') {
		failure('RTSP_SDP_REQUIRED');
	}

	const track = videoTrack(location, description.body);

	const setup = await exchange('SETUP', track, ['Transport: RTP/AVP/TCP;unicast;interleaved=0-1']);

	if (setup.headers.session !== undefined) {
		session = setup.headers.session.split(';')[0].trim();

		if (!/^[A-Za-z0-9_.-]{1,128}$/.test(session)) {
			failure('RTSP_SESSION_INVALID');
		}

		stats.setupSessionPresent = true;
	}

	if (setup.headers.transport !== undefined) {
		const parts = setup.headers.transport
			.toLowerCase()
			.split(';')
			.map(part => part.trim());

		if (
			parts[0] !== 'rtp/avp/tcp' ||
			!parts.includes('unicast') ||
			!parts.includes('interleaved=0-1') ||
			parts.includes('multicast')
		) {
			failure('RTSP_TRANSPORT_UNSUPPORTED');
		}

		stats.setupTransportPresent = true;
	}

	// Missing Session and Transport headers are
	// compatible with the observed Blink behavior.
	setupComplete = true;

	await exchange('PLAY', location);

	return stats;
}

module.exports = {
	RtspParser,
	extractMpegTs,
	videoTrack,
	acceptCSeq,
	consumeFrame,
	handshake,
};
