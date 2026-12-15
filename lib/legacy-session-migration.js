'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { validateDirectory } = require('./instance-paths');

const { MAX_SESSION_BYTES, createInstanceSessionCache } = require('./instance-session-cache');

const SESSION_FIELDS = Object.freeze(['accessToken', 'apiHost', 'email', 'expiresAt', 'hardwareId', 'refreshToken']);

function validAccountKey(value) {
	return (
		typeof value === 'string' &&
		!!value.trim() &&
		Buffer.byteLength(value, 'utf8') <= 4096 &&
		!Array.from(value).some(character => {
			const code = character.charCodeAt(0);
			return code <= 31 || code === 127;
		})
	);
}

function validToken(value) {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		!Array.from(value).some(character => {
			const code = character.charCodeAt(0);
			return code <= 31 || code === 127 || /\s/u.test(character);
		})
	);
}

function validApiHost(value) {
	return (
		typeof value === 'string' &&
		/^[a-z0-9.-]+$/.test(value) &&
		/^rest-[a-z0-9]+(?:-[a-z0-9]+)*\.immedia-semi\.com$/.test(value) &&
		value.split('.')[0].length <= 63
	);
}

function validHardwareId(value) {
	return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Validates legacy session structure and account association.
 *
 * @param session Legacy session data.
 * @param accountKey Expected account identifier.
 * @param now Current timestamp in milliseconds.
 */
function validateLegacySession(session, accountKey, now = Date.now()) {
	try {
		if (
			!validAccountKey(accountKey) ||
			!session ||
			typeof session !== 'object' ||
			Array.isArray(session) ||
			!Number.isSafeInteger(now) ||
			now < 0
		) {
			return false;
		}

		const keys = Reflect.ownKeys(session);

		if (
			keys.length !== SESSION_FIELDS.length ||
			keys.some(key => typeof key !== 'string' || !SESSION_FIELDS.includes(key))
		) {
			return false;
		}

		// Accept data properties only.

		for (const name of SESSION_FIELDS) {
			const descriptor = Object.getOwnPropertyDescriptor(session, name);

			if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
				return false;
			}
		}

		if (session.email !== accountKey) {
			return false;
		}

		if (!validToken(session.accessToken)) {
			return false;
		}

		if (session.refreshToken !== null && !validToken(session.refreshToken)) {
			return false;
		}

		if (!Number.isSafeInteger(session.expiresAt) || session.expiresAt <= 0) {
			return false;
		}

		if (session.expiresAt <= now && !validToken(session.refreshToken)) {
			return false;
		}

		if (!validHardwareId(session.hardwareId)) {
			return false;
		}

		if (!validApiHost(session.apiHost)) {
			return false;
		}

		return true;
	} catch {
		return false;
	}
}

function closeQuietly(fd) {
	if (fd !== undefined) {
		try {
			fs.closeSync(fd);
		} catch {
			// Optional migration operation.
		}
	}
}

function pinnedPath(fd, filename) {
	return path.join('/proc/self/fd', String(fd), filename);
}

function openDirectory(directory) {
	return fs.openSync(
		directory,
		fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
	);
}

function requireDirectory(fd, uid, currentPath, finalDirectory) {
	const info = fs.fstatSync(fd);

	if (!info.isDirectory()) {
		throw new Error('INVALID_SOURCE_DIRECTORY');
	}

	if (finalDirectory) {
		if (info.uid !== uid) {
			throw new Error('INVALID_SOURCE_OWNER');
		}
	} else if (info.uid !== 0 && info.uid !== uid) {
		throw new Error('INVALID_ANCESTOR_OWNER');
	}

	if ((info.mode & 0o022) !== 0) {
		// The standard Linux /tmp directory is
		// permitted only as a sticky root-owned
		// ancestor, never as the cache directory.

		const trustedTmpAncestor =
			!finalDirectory && currentPath === '/tmp' && info.uid === 0 && (info.mode & 0o1000) !== 0;

		if (!trustedTmpAncestor) {
			throw new Error('UNSAFE_SOURCE_DIRECTORY');
		}
	}
}

function openLegacyDirectory(directory, uid) {
	const absolute = path.resolve(validateDirectory(directory));

	const components = absolute.split(path.sep).filter(Boolean);

	let fd;
	let currentPath = '/';

	try {
		fd = openDirectory('/');

		requireDirectory(fd, uid, currentPath, false);

		for (let index = 0; index < components.length; index++) {
			const component = components[index];

			const nextFd = openDirectory(pinnedPath(fd, component));

			closeQuietly(fd);
			fd = nextFd;

			currentPath = path.join(currentPath, component);

			requireDirectory(fd, uid, currentPath, index === components.length - 1);
		}

		const result = fd;

		fd = undefined;

		return result;
	} finally {
		closeQuietly(fd);
	}
}

function safeSourceFile(info, uid) {
	return (
		info.isFile() &&
		info.uid === uid &&
		info.nlink === 1 &&
		(info.mode & 0o7777) === 0o600 &&
		info.size > 0 &&
		info.size <= MAX_SESSION_BYTES
	);
}

function readLegacySession(directory, accountKey) {
	let directoryFd;
	let fileFd;

	try {
		if (
			process.platform !== 'linux' ||
			typeof process.getuid !== 'function' ||
			typeof fs.constants.O_NOFOLLOW !== 'number' ||
			typeof fs.constants.O_DIRECTORY !== 'number' ||
			typeof fs.constants.O_NONBLOCK !== 'number'
		) {
			return null;
		}

		if (!validAccountKey(accountKey)) {
			return null;
		}

		const uid = process.getuid();

		const filename = `${crypto.createHash('sha256').update(accountKey, 'utf8').digest('hex')}.json`;

		directoryFd = openLegacyDirectory(directory, uid);

		const filePath = pinnedPath(directoryFd, filename);

		// Inspect only the exact account file.
		// Never enumerate the legacy directory.

		const metadata = fs.lstatSync(filePath);

		if (!safeSourceFile(metadata, uid)) {
			return null;
		}

		fileFd = fs.openSync(
			filePath,

			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		);

		const before = fs.fstatSync(fileFd);

		if (!safeSourceFile(before, uid) || before.dev !== metadata.dev || before.ino !== metadata.ino) {
			return null;
		}

		const buffer = Buffer.alloc(MAX_SESSION_BYTES + 1);

		let total = 0;

		while (total < buffer.length) {
			const received = fs.readSync(fileFd, buffer, total, buffer.length - total, null);

			if (received === 0) {
				break;
			}

			total += received;
		}

		const after = fs.fstatSync(fileFd);

		if (
			!safeSourceFile(after, uid) ||
			total !== before.size ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs ||
			total > MAX_SESSION_BYTES
		) {
			return null;
		}

		return JSON.parse(buffer.subarray(0, total).toString('utf8'));
	} catch {
		return null;
	} finally {
		closeQuietly(fileFd);
		closeQuietly(directoryFd);
	}
}

/**
 * Performs explicitly confirmed offline legacy session migration.
 *
 * @param options Migration configuration.
 */
function migrateLegacySession(options = {}) {
	// This is an explicit offline import helper.
	// It must never be called as an automatic
	// login fallback.

	if (options?.confirmed !== true) {
		return 'NOT_CONFIRMED';
	}

	try {
		const { legacyDirectory, instancePaths, accountKey } = options;

		if (!validAccountKey(accountKey)) {
			return 'INVALID_ACCOUNT';
		}

		const targetCache = createInstanceSessionCache(instancePaths);

		const legacyPath = path.resolve(validateDirectory(legacyDirectory));

		const targetPath = path.resolve(instancePaths.instanceDataDir, 'session-cache');

		if (legacyPath === targetPath) {
			return 'INVALID_PATH';
		}

		const session = readLegacySession(legacyPath, accountKey);

		if (session === null) {
			return 'SOURCE_REJECTED';
		}

		if (!validateLegacySession(session, accountKey)) {
			return 'SESSION_REJECTED';
		}

		if (!targetCache.saveIfAbsent(accountKey, session)) {
			return 'TARGET_NOT_CREATED';
		}

		return 'IMPORTED';
	} catch {
		return 'MIGRATION_FAILED';
	}
}

module.exports = {
	SESSION_FIELDS,
	validateLegacySession,
	migrateLegacySession,
};
