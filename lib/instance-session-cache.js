'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { validateNamespace, validateDirectory } = require('./instance-paths');

const MAX_SESSION_BYTES = 1024 * 1024;

function closeQuietly(fd) {
	if (fd === undefined) {
		return;
	}

	try {
		fs.closeSync(fd);
	} catch {
		// Optional cache operation.
	}
}

function supportedPlatform() {
	return (
		process.platform === 'linux' &&
		typeof process.getuid === 'function' &&
		typeof fs.constants.O_NOFOLLOW === 'number' &&
		typeof fs.constants.O_DIRECTORY === 'number' &&
		typeof fs.constants.O_NONBLOCK === 'number'
	);
}

function pinnedPath(fd, filename) {
	return path.join('/proc/self/fd', String(fd), filename);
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

function requireDirectory(fd, uid, privateOnly, allowRoot) {
	const stat = fs.fstatSync(fd);

	if (!stat.isDirectory()) {
		throw new Error('INVALID_CACHE_DIRECTORY');
	}

	if (stat.uid !== uid && !(allowRoot && stat.uid === 0)) {
		throw new Error('INVALID_CACHE_OWNER');
	}

	const mode = stat.mode & 0o7777;

	if (privateOnly) {
		if (mode !== 0o700) {
			throw new Error('UNSAFE_CACHE_DIRECTORY');
		}
	} else {
		// Preserve existing ioBroker group permissions.

		if ((mode & 0o002) !== 0) {
			throw new Error('UNSAFE_DATA_DIRECTORY');
		}
	}
}

function accountFilename(accountKey) {
	if (
		typeof accountKey !== 'string' ||
		!accountKey.trim() ||
		Buffer.byteLength(accountKey, 'utf8') > 4096 ||
		Array.from(accountKey).some(character => {
			const code = character.charCodeAt(0);
			return code <= 31 || code === 127;
		})
	) {
		throw new Error('INVALID_CACHE_ACCOUNT_KEY');
	}

	// The calling API is responsible for preserving
	// its existing account normalization policy.

	const digest = crypto.createHash('sha256').update(accountKey, 'utf8').digest('hex');

	return `${digest}.json`;
}

function requireSafeFile(fd, uid) {
	const stat = fs.fstatSync(fd);

	if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600) {
		throw new Error('UNSAFE_CACHE_FILE');
	}

	return stat;
}

function openExisting(directoryFd, filename, uid) {
	let fd;

	try {
		fd = fs.openSync(
			pinnedPath(directoryFd, filename),

			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		);

		requireSafeFile(fd, uid);

		return fd;
	} catch (error) {
		closeQuietly(fd);

		if (error?.code === 'ENOENT') {
			return undefined;
		}

		throw error;
	}
}

function isSessionObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Creates an instance-specific session cache.
 * Validates the relationship between the data root and instance directory.
 * Cache operations use the existing protected directory access mechanism.
 *
 * @param instancePaths Resolved instance directory configuration.
 * @param {'session' | 'pending-login'} [cacheKind] Isolated storage purpose.
 * @returns Instance-specific session cache operations.
 */
function createInstanceSessionCache(instancePaths, cacheKind = 'session') {
	if (cacheKind !== 'session' && cacheKind !== 'pending-login') {
		throw new Error('INVALID_CACHE_KIND');
	}

	if (!instancePaths || typeof instancePaths !== 'object') {
		throw new Error('INVALID_SESSION_CACHE_PATHS');
	}

	const namespace = validateNamespace(instancePaths.namespace);

	const dataRoot = path.resolve(validateDirectory(instancePaths.defaultDataDir));

	const instanceDir = path.resolve(validateDirectory(instancePaths.instanceDataDir));

	if (instanceDir !== path.join(dataRoot, namespace)) {
		throw new Error('INVALID_SESSION_CACHE_PATHS');
	}

	function withCacheDirectory(create, fallback, operation, strict = false) {
		let rootFd;
		let instanceFd;
		let cacheFd;

		try {
			if (!supportedPlatform()) {
				if (strict) {
					throw new Error('CACHE_PLATFORM_UNSUPPORTED');
				}
				return fallback;
			}

			if (typeof process.getuid !== 'function') {
				if (strict) {
					throw new Error('CACHE_PLATFORM_UNSUPPORTED');
				}
				return fallback;
			}

			const uid = process.getuid();

			rootFd = openDirectory(dataRoot);

			requireDirectory(rootFd, uid, false, true);

			const instancePath = pinnedPath(rootFd, namespace);

			if (create) {
				mkdirIfMissing(instancePath);
			}

			try {
				instanceFd = openDirectory(instancePath);
			} catch (error) {
				if (strict && !create && error?.code === 'ENOENT') {
					return fallback;
				}
				throw error;
			}

			requireDirectory(instanceFd, uid, false, false);

			const cachePath = pinnedPath(instanceFd, cacheKind === 'session' ? 'session-cache' : 'pending-login-cache');

			if (create) {
				mkdirIfMissing(cachePath);
			}

			try {
				cacheFd = openDirectory(cachePath);
			} catch (error) {
				if (strict && !create && error?.code === 'ENOENT') {
					return fallback;
				}
				throw error;
			}

			requireDirectory(cacheFd, uid, true, false);

			return operation(cacheFd, uid);
		} catch {
			if (strict) {
				throw new Error('CACHE_READ_FAILED');
			}
			// The persistent cache is optional.
			// Never disclose file contents or account keys.

			return fallback;
		} finally {
			closeQuietly(cacheFd);
			closeQuietly(instanceFd);
			closeQuietly(rootFd);
		}
	}

	function load(accountKey, strict = false) {
		let filename;

		try {
			filename = accountFilename(accountKey);
		} catch {
			if (strict) {
				throw new Error('CACHE_READ_FAILED');
			}
			return null;
		}

		return withCacheDirectory(
			false,
			null,
			(directoryFd, uid) => {
				let fd;

				try {
					fd = openExisting(directoryFd, filename, uid);

					if (fd === undefined) {
						return null;
					}

					const stat = requireSafeFile(fd, uid);

					if (stat.size < 1 || stat.size > MAX_SESSION_BYTES) {
						if (strict) {
							throw new Error('CACHE_READ_FAILED');
						}
						return null;
					}

					// Bounded read even if the file
					// grows after the initial stat.

					const buffer = Buffer.alloc(MAX_SESSION_BYTES + 1);

					let total = 0;

					while (total < buffer.length) {
						const received = fs.readSync(fd, buffer, total, buffer.length - total, null);

						if (received === 0) {
							break;
						}

						total += received;
					}

					if (total < 1 || total > MAX_SESSION_BYTES) {
						if (strict) {
							throw new Error('CACHE_READ_FAILED');
						}
						return null;
					}

					const session = JSON.parse(buffer.subarray(0, total).toString('utf8'));

					if (!isSessionObject(session) && strict) {
						throw new Error('CACHE_READ_FAILED');
					}
					return isSessionObject(session) ? session : null;
				} finally {
					closeQuietly(fd);
				}
			},
			strict,
		);
	}

	function writeSession(accountKey, session, onlyIfAbsent) {
		let filename;
		let data;

		try {
			filename = accountFilename(accountKey);

			if (!isSessionObject(session)) {
				return false;
			}

			data = Buffer.from(JSON.stringify(session), 'utf8');

			if (
				data.length < 1 ||
				data.length > MAX_SESSION_BYTES ||
				!isSessionObject(JSON.parse(data.toString('utf8')))
			) {
				return false;
			}
		} catch {
			return false;
		}

		return withCacheDirectory(true, false, (directoryFd, uid) => {
			let oldFd;
			let tempFd;
			let temporaryPath;

			let temporaryCreated = false;
			let committed = false;

			try {
				// Refuse existing insecure objects.
				// Never truncate an existing session.

				oldFd = openExisting(directoryFd, filename, uid);

				if (onlyIfAbsent && oldFd !== undefined) {
					return false;
				}

				closeQuietly(oldFd);
				oldFd = undefined;

				temporaryPath = pinnedPath(directoryFd, `.session-${crypto.randomBytes(16).toString('hex')}.tmp`);

				tempFd = fs.openSync(
					temporaryPath,

					fs.constants.O_WRONLY |
						fs.constants.O_CREAT |
						fs.constants.O_EXCL |
						fs.constants.O_NOFOLLOW |
						fs.constants.O_NONBLOCK,

					0o600,
				);

				temporaryCreated = true;

				requireSafeFile(tempFd, uid);

				fs.writeFileSync(tempFd, data);

				fs.fsyncSync(tempFd);

				fs.closeSync(tempFd);
				tempFd = undefined;

				// Validate the old target again
				// before replacing it.

				oldFd = openExisting(directoryFd, filename, uid);

				if (onlyIfAbsent && oldFd !== undefined) {
					return false;
				}

				closeQuietly(oldFd);
				oldFd = undefined;

				const targetPath = pinnedPath(directoryFd, filename);

				if (onlyIfAbsent) {
					// Atomic no-replacement publication.
					// linkSync fails with EEXIST if any
					// target object already exists.

					fs.linkSync(temporaryPath, targetPath);
				} else {
					fs.renameSync(temporaryPath, targetPath);
				}

				committed = true;

				return true;
			} finally {
				closeQuietly(oldFd);
				closeQuietly(tempFd);

				if (temporaryCreated && typeof temporaryPath === 'string' && (!committed || onlyIfAbsent)) {
					try {
						fs.unlinkSync(temporaryPath);
					} catch {
						// Best-effort temporary cleanup.
					}
				}
			}
		});
	}

	function save(accountKey, session) {
		return writeSession(accountKey, session, false);
	}

	function saveIfAbsent(accountKey, session) {
		return writeSession(accountKey, session, true);
	}

	function clear(accountKey) {
		let filename;

		try {
			filename = accountFilename(accountKey);
		} catch {
			return false;
		}

		return withCacheDirectory(false, false, (directoryFd, uid) => {
			let fd;

			try {
				fd = openExisting(directoryFd, filename, uid);

				if (fd === undefined) {
					return false;
				}

				fs.unlinkSync(pinnedPath(directoryFd, filename));

				return true;
			} finally {
				closeQuietly(fd);
			}
		});
	}

	return Object.freeze({
		load,
		loadStrict: accountKey => load(accountKey, true),
		save,
		saveIfAbsent,
		clear,
	});
}

module.exports = {
	MAX_SESSION_BYTES,
	createInstanceSessionCache,
};
