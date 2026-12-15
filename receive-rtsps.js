'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { parseLocation, isPublicIPv4, openInheritedBlinkTransport } = require('./lib/blink-rtsps-endpoint');

const { receiveHls } = require('./lib/blink-rtsps-hls');

let activeTransport = null;

function diagnostic(message) {
	process.stderr.write(`RTSPS_DIAGNOSTIC ${message}\n`);
}

function readRequest() {
	const buffer = Buffer.alloc(8194);

	let size = 0;

	try {
		while (size < buffer.length) {
			const count = fs.readSync(
				0,

				buffer,

				size,

				buffer.length - size,

				null,
			);

			if (!count) {
				break;
			}

			size += count;
		}

		if (!size || size > 8192) {
			throw new Error('BLINK_INVALID_INPUT_SIZE');
		}

		let request;

		try {
			request = JSON.parse(buffer.subarray(0, size).toString('utf8'));
		} catch {
			throw new Error('BLINK_INVALID_INPUT_JSON');
		}

		if (
			!request ||
			typeof request !== 'object' ||
			Array.isArray(request) ||
			Object.keys(request).sort().join(',') !== 'address,location'
		) {
			throw new Error('BLINK_INVALID_REQUEST');
		}

		parseLocation(request.location);

		if (!isPublicIPv4(request.address)) {
			throw new Error('BLINK_PUBLIC_IPV4_REQUIRED');
		}

		return {
			location: request.location,
			address: request.address,
		};
	} finally {
		buffer.fill(0);
	}
}

async function main() {
	if (process.argv.length !== 3) {
		throw new Error('INVALID_ARGUMENTS');
	}

	const directory = process.argv[2];

	if (!path.isAbsolute(directory)) {
		throw new Error('INVALID_HLS_DIRECTORY');
	}

	const info = fs.lstatSync(directory);

	if (
		!info.isDirectory() ||
		info.isSymbolicLink() ||
		fs.realpathSync(directory) !== directory ||
		(info.mode & 0o077) !== 0 ||
		typeof process.getuid !== 'function' ||
		info.uid !== process.getuid() ||
		fs.readdirSync(directory).length
	) {
		throw new Error('UNSAFE_HLS_DIRECTORY');
	}

	const { location, address } = readRequest();

	diagnostic('LOCATION_VALIDATED');

	const transport = await openInheritedBlinkTransport(location, address);

	activeTransport = transport;

	diagnostic('TLS_PEER_VERIFIED');

	let method = '';
	let mediaFrames = 0;
	let mediaBytes = 0;

	const allowed = new Set(['OPTIONS', 'DESCRIBE', 'SETUP', 'PLAY']);

	const observedTransport = {
		get verified() {
			return transport.verified;
		},

		async write(data) {
			method = data.subarray(0, 12).toString('ascii').split(' ')[0];

			if (!allowed.has(method)) {
				throw new Error('RTSP_METHOD_REJECTED');
			}

			diagnostic(`REQUEST_${method}`);

			await transport.write(data);
		},

		async next() {
			const unit = await transport.next();

			if (unit && unit.kind === 'response') {
				diagnostic(`RESPONSE_${method}_${unit.status}`);
			}

			if (unit && unit.kind === 'frame' && unit.channel === 0) {
				mediaFrames++;

				mediaBytes += unit.payload.length;

				if (mediaFrames === 1) {
					diagnostic('FIRST_RTP_VIDEO_FRAME');
				}
			}

			return unit;
		},

		close() {
			transport.close();
		},
	};

	try {
		const result = await receiveHls({
			location,

			transport: observedTransport,

			directory,

			timeoutMs: 55000,
			live: true,
		});

		diagnostic(`MPEGTS_BYTES_${result.bytes}`);

		diagnostic('HLS_RECEIVE_COMPLETED');

		diagnostic(`END_REASON_${result.endReason}`);

		// A preserved recording does not mean
		// the connection ended normally.
		if (result.endReason !== 'EOF') {
			process.exitCode = 1;
		}
	} finally {
		transport.close();

		activeTransport = null;

		diagnostic(`RTP_FRAMES_${mediaFrames}`);

		diagnostic(`RTP_BYTES_${mediaBytes}`);
	}
}

function stop() {
	if (activeTransport) {
		activeTransport.close();
	}

	process.exitCode = 1;
}

process.once('SIGTERM', stop);
process.once('SIGINT', stop);

main().catch(error => {
	if (activeTransport) {
		activeTransport.close();
	}

	const message = String((error && error.message) || '');

	const safe = /^(?:BLINK|RTSPS?|RTP|MPEGTS|FFMPEG|HLS|INVALID|UNSAFE)_[A-Z0-9_]{1,90}$/.test(message);

	diagnostic(`ERROR_${safe ? message : 'UNCLASSIFIED'}`);

	process.exitCode = 1;
});
