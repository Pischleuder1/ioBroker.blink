'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { validateDirectory } = require('./instance-paths');
const crypto = require('node:crypto');

const { summarizeArchiveDays, paginateArchiveDay } = require('./archive-calendar');

const DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

const FILE_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function validCameraId(id) {
	return typeof id === 'string' && /^[0-9]{1,20}$/.test(id);
}

function validFilename(name) {
	return (
		typeof name === 'string' &&
		name.length <= 255 &&
		!name.startsWith('.') &&
		!Array.from(name).some(character => {
			const code = character.charCodeAt(0);
			return code <= 31 || code === 127 || code === 47 || code === 92;
		}) &&
		/\.mp4$/i.test(name)
	);
}

/**
 * Extracts a clip timestamp from its filename.
 * Falls back to the file modification time when necessary.
 *
 * @param filename Archive clip filename.
 * @param stat File metadata.
 * @returns Timestamp in ISO 8601 format.
 */
function parseArchiveTimestamp(filename, stat) {
	const match = filename.match(/^(\d{4}-\d{2}-\d{2})[T_](\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?([+-]\d{4})?/);

	if (match) {
		const offset = match[6] ? `${match[6].slice(0, 3)}:${match[6].slice(3)}` : 'Z';

		const value = new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5] || '000'}${offset}`);

		if (Number.isFinite(value.getTime())) {
			return value.toISOString();
		}
	}

	return stat.mtime.toISOString();
}

function fdPath(handle) {
	return `/proc/self/fd/${handle.fd}`;
}

function identity(cameraId, folder, name, stat) {
	return crypto
		.createHash('sha256')
		.update(JSON.stringify([cameraId, folder, name, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]))
		.digest('hex');
}

function sameStat(a, b) {
	return (
		a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
	);
}

async function unpublished(directory, filename) {
	const marker = path.join(fdPath(directory), `.${filename}.blink-reservation`);

	try {
		await fsp.lstat(marker);
		return true;
	} catch (error) {
		if (error.code === 'ENOENT') {
			return false;
		}
		throw error;
	}
}

async function withArchive(config, cameraId, callback) {
	if (!validCameraId(cameraId)) {
		throw new Error('INVALID_CAMERA_ID');
	}

	if (config?.archiveEnabled !== true) {
		return callback(null, []);
	}

	if (config.archiveCreateCameraFolders === false) {
		throw new Error('FLAT_ARCHIVE_LAYOUT_UNVERIFIED');
	}

	let configuredRoot;

	try {
		configuredRoot = validateDirectory(config.archiveDir);
	} catch {
		throw new Error('INVALID_ARCHIVE_ROOT');
	}

	if (!path.isAbsolute(configuredRoot)) {
		throw new Error('INVALID_ARCHIVE_ROOT');
	}

	const realRoot = await fsp.realpath(configuredRoot);

	if (realRoot === '/') {
		throw new Error('INVALID_ARCHIVE_ROOT');
	}

	const root = await fsp.open(realRoot, DIRECTORY_FLAGS);

	try {
		if ((await fsp.realpath(fdPath(root))) !== realRoot) {
			throw new Error('ARCHIVE_ROOT_CHANGED');
		}

		const entries = await fsp.readdir(fdPath(root), { withFileTypes: true });

		const folders = entries
			.filter(entry => entry.isDirectory() && (entry.name === cameraId || entry.name.startsWith(`${cameraId}_`)))
			.map(entry => entry.name)
			.sort();

		return await callback(root, folders);
	} finally {
		await root.close();
	}
}

async function withFolder(root, folder, callback) {
	let directory;

	try {
		directory = await fsp.open(path.join(fdPath(root), folder), DIRECTORY_FLAGS);
	} catch (error) {
		if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) {
			return null;
		}
		throw error;
	}

	try {
		const expected = path.join(await fsp.realpath(fdPath(root)), folder);

		if ((await fsp.realpath(fdPath(directory))) !== expected) {
			return null;
		}

		return await callback(directory);
	} finally {
		await directory.close();
	}
}

async function openPublished(directory, filename) {
	if (!validFilename(filename)) {
		return null;
	}

	if (await unpublished(directory, filename)) {
		return null;
	}

	const location = path.join(fdPath(directory), filename);

	let handle;

	try {
		const before = await fsp.lstat(location);

		if (!before.isFile() || before.size <= 0) {
			return null;
		}

		handle = await fsp.open(location, FILE_FLAGS);

		const stat = await handle.stat();

		if (!stat.isFile() || !sameStat(before, stat) || (await unpublished(directory, filename))) {
			await handle.close();
			return null;
		}

		return { handle, stat };
	} catch (error) {
		if (handle) {
			await handle.close().catch(() => {});
		}

		if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) {
			return null;
		}

		throw error;
	}
}

async function collect(root, folders, cameraId) {
	if (!root) {
		return [];
	}

	const clips = [];

	for (const folder of folders) {
		await withFolder(root, folder, async directory => {
			const entries = await fsp.readdir(fdPath(directory), { withFileTypes: true });

			for (const entry of entries) {
				if (!entry.isFile() || !validFilename(entry.name)) {
					continue;
				}

				const opened = await openPublished(directory, entry.name);

				if (!opened) {
					continue;
				}

				try {
					const { stat } = opened;

					clips.push({
						id: identity(cameraId, folder, entry.name, stat),
						folder,
						filename: entry.name,
						timestamp: parseArchiveTimestamp(entry.name, stat),
						size: stat.size,
						mtime: stat.mtimeMs,
					});
				} finally {
					await opened.handle.close();
				}
			}
		});
	}

	clips.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp) || a.id.localeCompare(b.id));

	return clips;
}

function collisionKey(clip) {
	const match = clip.filename.match(/_([0-9]+)\.mp4$/i);

	return match ? `${clip.timestamp}|${match[1]}|${clip.size}` : '';
}

async function contentHash(root, cameraId, clip) {
	return withFolder(root, clip.folder, async directory => {
		const opened = await openPublished(directory, clip.filename);

		if (!opened) {
			return null;
		}

		try {
			const { handle, stat } = opened;

			if (identity(cameraId, clip.folder, clip.filename, stat) !== clip.id) {
				return null;
			}

			const hash = crypto.createHash('sha256');

			for await (const chunk of handle.createReadStream({
				autoClose: false,
			})) {
				hash.update(chunk);
			}

			if (!sameStat(stat, await handle.stat()) || (await unpublished(directory, clip.filename))) {
				return null;
			}

			return hash.digest('hex');
		} finally {
			await opened.handle.close();
		}
	});
}

async function uniqueClips(root, cameraId, clips) {
	const counts = new Map();

	for (const clip of clips) {
		const key = collisionKey(clip);

		if (key) {
			counts.set(key, (counts.get(key) || 0) + 1);
		}
	}

	const seen = new Set();
	const result = [];

	for (const clip of clips) {
		const key = collisionKey(clip);

		if (!key || counts.get(key) === 1) {
			result.push(clip);
			continue;
		}

		const hash = await contentHash(root, cameraId, clip);

		if (!hash) {
			// Im Zweifel keine Aufnahme verbergen.
			result.push(clip);
			continue;
		}

		const logicalKey = `${key}|${hash}`;

		if (!seen.has(logicalKey)) {
			seen.add(logicalKey);
			result.push(clip);
		}
	}

	return result;
}

function publicClip(clip) {
	return {
		id: clip.id,
		timestamp: clip.timestamp,
		size: clip.size,
	};
}

/**
 * Collects archive clips and removes duplicate entries.
 *
 * @param config Archive configuration.
 * @param cameraId Camera identifier.
 * @returns Public metadata for the resulting clip collection.
 */
async function listArchive(config, cameraId) {
	return withArchive(config, cameraId, async (root, folders) => {
		const clips = await collect(root, folders, cameraId);

		const unique = await uniqueClips(root, cameraId, clips);

		return unique.map(publicClip);
	});
}

/**
 * Builds the calendar summary for a camera archive.
 *
 * @param config Archive configuration.
 * @param cameraId Camera identifier.
 * @returns Calendar days with their respective clip counts.
 */
async function readCalendar(config, cameraId) {
	return summarizeArchiveDays(await listArchive(config, cameraId));
}

/**
 * Reads a single page of clips for an archive calendar day.
 *
 * @param config Archive configuration.
 * @param cameraId Camera identifier.
 * @param date Calendar day in YYYY-MM-DD format.
 * @param page One-based page number; defaults to 1.
 * @returns Paginated clip metadata.
 */
async function readDay(config, cameraId, date, page = 1) {
	return paginateArchiveDay(await listArchive(config, cameraId), date, page);
}

/**
 * Opens an archive clip and verifies its recorded file identity.
 * The caller is responsible for closing a returned file handle.
 *
 * @param config Archive configuration.
 * @param cameraId Camera identifier.
 * @param id Archive clip identity.
 * @returns Opened clip information, or null if unavailable or changed.
 */
async function openArchiveClip(config, cameraId, id) {
	if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
		throw new Error('INVALID_CLIP_ID');
	}

	return withArchive(config, cameraId, async (root, folders) => {
		const clips = await collect(root, folders, cameraId);

		const clip = clips.find(item => item.id === id);

		if (!clip) {
			return null;
		}

		return withFolder(root, clip.folder, async directory => {
			const opened = await openPublished(directory, clip.filename);

			if (!opened) {
				return null;
			}

			if (identity(cameraId, clip.folder, clip.filename, opened.stat) !== id) {
				await opened.handle.close();
				return null;
			}

			// Aufrufer muss Handle schliessen.
			return {
				handle: opened.handle,
				size: opened.stat.size,
				timestamp: clip.timestamp,
			};
		});
	});
}

module.exports = {
	parseArchiveTimestamp,
	listArchive,
	readCalendar,
	readDay,
	openArchiveClip,
};
