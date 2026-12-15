'use strict';

const path = require('node:path');

/**
 * Validates a Blink adapter instance namespace.
 * The instance number must be a nonnegative safe integer.
 *
 * @param namespace Namespace to validate.
 * @returns Validated namespace.
 */
function validateNamespace(namespace) {
	if (typeof namespace !== 'string' || !/^blink\.(0|[1-9]\d*)$/.test(namespace)) {
		throw new Error('INVALID_BLINK_NAMESPACE');
	}

	const instance = Number(namespace.slice(6));

	if (!Number.isSafeInteger(instance)) {
		throw new Error('INVALID_BLINK_NAMESPACE');
	}

	return namespace;
}

/**
 * Validates an absolute data directory path.
 * Rejects empty paths, null characters, parent traversal and filesystem roots.
 *
 * @param value Directory path to validate.
 * @returns Validated and trimmed directory path.
 */
function validateDirectory(value) {
	if (typeof value !== 'string') {
		throw new Error('INVALID_DATA_DIRECTORY');
	}

	const directory = value.trim();

	if (
		!directory ||
		!path.isAbsolute(directory) ||
		directory.includes('\0') ||
		directory.split(path.sep).includes('..') ||
		path.parse(path.normalize(directory)).root === path.normalize(directory)
	) {
		throw new Error('INVALID_DATA_DIRECTORY');
	}

	return directory;
}

function resolveConfiguredDirectory(value, fallback) {
	if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) {
		return validateDirectory(fallback);
	}

	return validateDirectory(value);
}

/**
 * Resolves the data directories for a Blink adapter instance.
 * Preserves the legacy default snapshot and archive paths for blink.0.
 * Other instances use their own instance-specific directories by default.
 *
 * @param namespace Adapter instance namespace.
 * @param config Directory configuration; defaults to an empty object.
 * @param [adapterCore] Adapter core dependency used for path resolution.
 * @returns Immutable resolved instance path configuration.
 */
function resolveInstancePaths(namespace, config = {}, adapterCore) {
	namespace = validateNamespace(namespace);

	if (!config || typeof config !== 'object' || Array.isArray(config)) {
		throw new Error('INVALID_PATH_CONFIGURATION');
	}

	const core = adapterCore || require('@iobroker/adapter-core');

	const defaultDataDir = validateDirectory(core.getAbsoluteDefaultDataDir());

	const instanceDataDir = validateDirectory(core.getAbsoluteInstanceDataDir(namespace));

	const legacy = namespace === 'blink.0';

	const defaultSnapshotDir = legacy ? path.join(defaultDataDir, 'blink') : path.join(instanceDataDir, 'snapshots');

	const defaultArchiveDir = legacy
		? path.join(defaultDataDir, 'blink-archive')
		: path.join(instanceDataDir, 'archive');

	const snapshotDir = resolveConfiguredDirectory(
		/** @type {{snapshotDir?: unknown}} */ (config).snapshotDir,
		defaultSnapshotDir,
	);

	const archiveDir = resolveConfiguredDirectory(
		/** @type {{archiveDir?: unknown}} */ (config).archiveDir,
		defaultArchiveDir,
	);

	return Object.freeze({
		namespace,
		defaultDataDir,
		instanceDataDir,
		snapshotDir,
		archiveDir,
		hlsDir: path.join(snapshotDir, 'live'),
	});
}

module.exports = {
	validateNamespace,
	validateDirectory,
	resolveInstancePaths,
};
