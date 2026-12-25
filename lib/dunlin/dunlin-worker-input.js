'use strict';

const timers = require('node:timers');

const MAX_INPUT_BYTES = 65536;

function cameraId(value) {
	if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
		return String(value);
	}

	if (typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value))) {
		return value;
	}

	throw new Error('INVALID_CAMERA_ID');
}

/**
 * Selects a unique supported camera and validates its identifiers.
 *
 * @param cameras Available camera records.
 * @param requestedId Requested camera identifier.
 */
function selectCamera(cameras, requestedId) {
	const id = cameraId(requestedId);

	if (!Array.isArray(cameras)) {
		throw new Error('INVALID_CAMERA_LIST');
	}

	const matches = cameras.filter(camera => camera && String(camera.id) === id);

	if (matches.length !== 1) {
		throw new Error('CAMERA_NOT_UNIQUE');
	}

	const selected = matches[0];

	if (typeof selected.apiType !== 'string' || selected.apiType.trim().toLowerCase() !== 'owl') {
		throw new Error('UNSUPPORTED_CAMERA_TYPE');
	}

	const ringDeviceId = selected.ringDeviceId;

	if (!Number.isSafeInteger(ringDeviceId) || ringDeviceId <= 0 || String(ringDeviceId) === id) {
		throw new Error('INVALID_RING_DEVICE_ID');
	}

	if (
		cameras.some(
			camera =>
				camera &&
				String(camera.id) !== id &&
				camera.ringDeviceId != null &&
				String(camera.ringDeviceId) === String(ringDeviceId),
		)
	) {
		throw new Error('RING_DEVICE_ID_NOT_UNIQUE');
	}

	return {
		cameraId: id,
		ringDeviceId,
	};
}

/**
 * Validates the worker input and selects the requested camera.
 *
 * @param input Worker input object.
 */
function validateWorkerInput(input) {
	if (
		!input ||
		typeof input !== 'object' ||
		Array.isArray(input) ||
		!input.session ||
		typeof input.session !== 'object' ||
		Array.isArray(input.session)
	) {
		throw new Error('INVALID_WORKER_INPUT');
	}

	return {
		...selectCamera(input.cameras, input.cameraId),
		session: input.session,
	};
}

/**
 * Reads bounded JSON input and validates the worker configuration.
 *
 * @param stream Worker input stream.
 * @param {number} timeoutMs Input timeout in milliseconds.
 */
async function readWorkerInput(stream = process.stdin, timeoutMs = 5000) {
	const chunks = [];
	let size = 0;

	const timer = timers.setTimeout(() => {
		stream.destroy(new Error('WORKER_INPUT_TIMEOUT'));
	}, timeoutMs);

	try {
		for await (const chunk of stream) {
			const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

			size += bytes.length;

			if (size > MAX_INPUT_BYTES) {
				throw new Error('WORKER_INPUT_TOO_LARGE');
			}

			chunks.push(bytes);
		}

		let input;

		try {
			input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		} catch {
			throw new Error('WORKER_INPUT_INVALID_JSON');
		}

		return validateWorkerInput(input);
	} finally {
		timers.clearTimeout(timer);
	}
}

module.exports = {
	selectCamera,
	validateWorkerInput,
	readWorkerInput,
};
