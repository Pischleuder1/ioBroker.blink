'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { validateNamespace, validateDirectory } = require('./instance-paths');

const MAX_LOG_BYTES = 5 * 1024 * 1024;

const EVENTS = Object.freeze([
	'DEBUG_ENABLED',
	'LOGIN_START',
	'LOGIN_RESULT',
	'LOGIN_CHALLENGE',
	'API_REQUEST',
	'API_RESPONSE',
	'API_ERROR',
	'VIDEO_LOOKUP',
	'VIDEO_RESULT',
	'LIVEVIEW_START',
	'LIVEVIEW_STOP',
	'LIVEVIEW_RESULT',
]);

const EVENT_SET = new Set(EVENTS);

const NUMERIC_FIELDS = Object.freeze({
	status: [100, 599],
	count: [0, 1000000000],
	durationMs: [0, 86400000],
	attempt: [0, 10000],
});

function buildRecord(event, details) {
	if (typeof event !== 'string' || !EVENT_SET.has(event)) {
		return null;
	}

	if (!details || typeof details !== 'object' || Array.isArray(details)) {
		return null;
	}

	const record = {
		timestamp: new Date().toISOString(),
		event,
	};

	for (const key of Reflect.ownKeys(details)) {
		if (typeof key !== 'string' || !Object.hasOwn(NUMERIC_FIELDS, key)) {
			return null;
		}

		const descriptor = Object.getOwnPropertyDescriptor(details, key);

		if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
			return null;
		}

		const value = descriptor.value;

		const [minimum, maximum] = NUMERIC_FIELDS[key];

		if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
			return null;
		}

		record[key] = value;
	}

	return `${JSON.stringify(record)}\n`;
}

function closeQuietly(fd) {
	if (fd === undefined) {
		return;
	}

	try {
		fs.closeSync(fd);
	} catch {
		// Debug logging is optional.
	}
}

function pinnedPath(fd, name) {
	return path.join('/proc/self/fd', String(fd), name);
}

function mkdirIfMissing(directory) {
	try {
		fs.mkdirSync(directory, {
			mode: 0o700,
		});
	} catch (error) {
		if (error?.code !== 'EEXIST') {
			throw error;
		}
	}
}

function openDirectory(directory) {
	return fs.openSync(
		directory,
		fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
	);
}

function validDirectory(fd, uid, privateOnly, allowRoot) {
	const stat = fs.fstatSync(fd);

	if (!stat.isDirectory()) {
		return false;
	}

	if (stat.uid !== uid && !(allowRoot && stat.uid === 0)) {
		return false;
	}

	const mode = stat.mode & 0o7777;

	if (privateOnly) {
		return mode === 0o700;
	}

	// Existing ioBroker data directories may
	// legitimately be group writable.
	return (mode & 0o002) === 0;
}

/**
 * Creates an instance-specific diagnostic logger.
 * Validates the relationship between the data root and instance directory.
 * Logging is disabled unless explicitly enabled.
 *
 * @param instancePaths Resolved instance directory configuration.
 * @param enabled Whether diagnostic logging is enabled; defaults to false.
 * @returns Instance-specific diagnostic logger.
 */
function createInstanceDebugLogger(instancePaths, enabled = false) {
	if (!instancePaths || typeof instancePaths !== 'object') {
		throw new Error('INVALID_DEBUG_PATHS');
	}

	const namespace = validateNamespace(instancePaths.namespace);

	const dataRoot = path.resolve(validateDirectory(instancePaths.defaultDataDir));

	const instanceDir = path.resolve(validateDirectory(instancePaths.instanceDataDir));

	if (instanceDir !== path.join(dataRoot, namespace)) {
		throw new Error('INVALID_DEBUG_PATHS');
	}

	const active = enabled === true;

	function write(event, details = {}) {
		if (!active) {
			return false;
		}

		let rootFd;
		let instanceFd;
		let debugFd;
		let fileFd;

		try {
			if (
				process.platform !== 'linux' ||
				typeof process.getuid !== 'function' ||
				typeof fs.constants.O_NOFOLLOW !== 'number' ||
				typeof fs.constants.O_NONBLOCK !== 'number' ||
				typeof fs.constants.O_DIRECTORY !== 'number'
			) {
				return false;
			}

			const record = buildRecord(event, details);

			if (record === null) {
				return false;
			}

			const uid = process.getuid();

			rootFd = openDirectory(dataRoot);

			if (!validDirectory(rootFd, uid, false, true)) {
				return false;
			}

			const instancePath = pinnedPath(rootFd, namespace);

			mkdirIfMissing(instancePath);

			instanceFd = openDirectory(instancePath);

			if (!validDirectory(instanceFd, uid, false, false)) {
				return false;
			}

			const debugPath = pinnedPath(instanceFd, 'debug');

			mkdirIfMissing(debugPath);

			debugFd = openDirectory(debugPath);

			if (!validDirectory(debugFd, uid, true, false)) {
				return false;
			}

			fileFd = fs.openSync(
				pinnedPath(debugFd, 'debug.log'),

				fs.constants.O_WRONLY |
					fs.constants.O_APPEND |
					fs.constants.O_CREAT |
					fs.constants.O_NOFOLLOW |
					fs.constants.O_NONBLOCK,

				0o600,
			);

			const stat = fs.fstatSync(fileFd);

			if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) {
				return false;
			}

			if (stat.size + Buffer.byteLength(record, 'utf8') > MAX_LOG_BYTES) {
				return false;
			}

			fs.writeFileSync(fileFd, record, { encoding: 'utf8' });

			return true;
		} catch {
			// An optional diagnostic failure must
			// never interrupt the Blink workflow.
			return false;
		} finally {
			closeQuietly(fileFd);
			closeQuietly(debugFd);
			closeQuietly(instanceFd);
			closeQuietly(rootFd);
		}
	}

	return Object.freeze({
		enabled: active,
		write,
	});
}

module.exports = {
	MAX_LOG_BYTES,
	EVENTS,
	createInstanceDebugLogger,
};
