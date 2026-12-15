'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { validateNamespace, validateDirectory, resolveInstancePaths } = require('./instance-paths');

const { resolveInstancePorts } = require('./instance-ports');

const { checkInstancePortConflicts } = require('./instance-port-conflicts');

function normalizedDirectory(value) {
	return path.resolve(validateDirectory(value));
}

function canonicalDirectory(value) {
	// Resolve existing directory components,
	// including symbolic links.
	//
	// Missing suffixes are resolved relative
	// to the last existing canonical directory.
	//
	// Never create a directory during validation.

	try {
		const absolute = normalizedDirectory(value);

		const parsed = path.parse(absolute);

		const components = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);

		let resolved = fs.realpathSync(parsed.root);

		for (let index = 0; index < components.length; index++) {
			const candidate = path.join(resolved, components[index]);

			let info;

			try {
				info = fs.lstatSync(candidate);
			} catch (error) {
				if (error.code !== 'ENOENT') {
					throw error;
				}

				return path.join(resolved, ...components.slice(index));
			}

			if (!info.isDirectory() && !info.isSymbolicLink()) {
				throw new Error('NON_DIRECTORY_COMPONENT');
			}

			resolved = fs.realpathSync(candidate);

			if (!fs.statSync(resolved).isDirectory()) {
				throw new Error('NON_DIRECTORY_TARGET');
			}
		}

		return resolved;
	} catch {
		// Do not expose private filesystem paths.

		throw new Error('INSTANCE_DIRECTORY_RESOLUTION_FAILED');
	}
}

function containsDirectory(parent, child) {
	const relative = path.relative(parent, child);

	return (
		relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
	);
}

function overlapsDirectory(a, b) {
	return containsDirectory(a, b) || containsDirectory(b, a);
}

function makeRoot(role, value) {
	const lexical = normalizedDirectory(value);

	const canonical = canonicalDirectory(lexical);

	if (lexical === path.parse(lexical).root || canonical === path.parse(canonical).root) {
		throw new Error('UNSAFE_INSTANCE_DIRECTORY_ROOT');
	}

	return {
		role,
		lexical,
		canonical,
	};
}

function rootOverlap(a, b) {
	return overlapsDirectory(a.lexical, b.lexical) || overlapsDirectory(a.canonical, b.canonical);
}

function rootContains(a, b) {
	return containsDirectory(a.lexical, b.lexical) || containsDirectory(a.canonical, b.canonical);
}

function strictPhysicalChild(parent, child) {
	return parent.canonical !== child.canonical && containsDirectory(parent.canonical, child.canonical);
}

function collectRoots(instancePaths) {
	if (!instancePaths || typeof instancePaths !== 'object' || Array.isArray(instancePaths)) {
		throw new Error('INVALID_INSTANCE_PATHS');
	}

	const namespace = validateNamespace(instancePaths.namespace);

	const dataDir = normalizedDirectory(instancePaths.defaultDataDir);

	const instanceDir = normalizedDirectory(instancePaths.instanceDataDir);

	const snapshotDir = normalizedDirectory(instancePaths.snapshotDir);

	const archiveDir = normalizedDirectory(instancePaths.archiveDir);

	const hlsDir = normalizedDirectory(instancePaths.hlsDir);

	if (instanceDir !== path.join(dataDir, namespace)) {
		throw new Error('INVALID_INSTANCE_DATA_DIRECTORY');
	}

	if (hlsDir !== path.join(snapshotDir, 'live')) {
		throw new Error('INVALID_INSTANCE_HLS_DIRECTORY');
	}

	const roots = {
		instance: makeRoot('instance', instanceDir),

		snapshot: makeRoot('snapshot', snapshotDir),

		archive: makeRoot('archive', archiveDir),

		hls: makeRoot('hls', hlsDir),

		debug: makeRoot('debug', path.join(instanceDir, 'debug')),

		session: makeRoot('session', path.join(instanceDir, 'session-cache')),
	};

	return {
		namespace,
		roots,
	};
}

/**
 * Checks directory reservations for instances belonging to one host.
 * Reserved directories are considered even when optional features are disabled.
 * Conflict descriptions avoid exposing actual directory paths.
 *
 * @param instancePathsList Resolved directory configurations for the host.
 * @returns Directory conflict validation result.
 */
function checkInstanceDirectoryConflicts(instancePathsList) {
	// The caller supplies instances belonging
	// to the same host.
	//
	// Configured paths remain reserved even if
	// an optional feature is currently disabled.

	if (!Array.isArray(instancePathsList)) {
		throw new Error('INVALID_INSTANCE_PATH_LIST');
	}

	let instances;

	try {
		instances = instancePathsList.map(collectRoots);
	} catch {
		throw new Error('INSTANCE_PATH_VALIDATION_FAILED');
	}

	const seen = new Set();

	for (const instance of instances) {
		if (seen.has(instance.namespace)) {
			throw new Error('DUPLICATE_INSTANCE_NAMESPACE');
		}

		seen.add(instance.namespace);
	}

	const conflicts = [];

	function add(reason, first, firstRoot, second, secondRoot) {
		// Return namespace and role only.
		// Never expose actual directory names.

		conflicts.push(
			Object.freeze({
				reason,

				firstNamespace: first.namespace,

				firstRole: firstRoot.role,

				secondNamespace: second.namespace,

				secondRole: secondRoot.role,
			}),
		);
	}

	for (const instance of instances) {
		const r = instance.roots;

		// Snapshot and archive directories
		// must never overlap.

		if (rootOverlap(r.snapshot, r.archive)) {
			add('SNAPSHOT_ARCHIVE_OVERLAP', instance, r.snapshot, instance, r.archive);
		}

		// Snapshot and archive directories may
		// be children of the own instance root,
		// but must not contain that root.

		for (const media of [r.snapshot, r.archive, r.hls]) {
			if (rootContains(media, r.instance)) {
				add('MEDIA_CONTAINS_INSTANCE_ROOT', instance, media, instance, r.instance);
			}

			// Keep private debug and session
			// directories outside all media roots.

			for (const privateRoot of [r.debug, r.session]) {
				if (rootOverlap(media, privateRoot)) {
					add('MEDIA_PRIVATE_OVERLAP', instance, media, instance, privateRoot);
				}
			}
		}

		// HLS must physically remain beneath
		// its corresponding snapshot directory.

		if (!strictPhysicalChild(r.snapshot, r.hls)) {
			add('HLS_OUTSIDE_SNAPSHOT_ROOT', instance, r.hls, instance, r.snapshot);
		}

		if (rootOverlap(r.hls, r.archive)) {
			add('HLS_ARCHIVE_OVERLAP', instance, r.hls, instance, r.archive);
		}

		for (const privateRoot of [r.debug, r.session]) {
			if (!strictPhysicalChild(r.instance, privateRoot)) {
				add('PRIVATE_ROOT_OUTSIDE_INSTANCE', instance, privateRoot, instance, r.instance);
			}
		}

		if (rootOverlap(r.debug, r.session)) {
			add('PRIVATE_ROOT_OVERLAP', instance, r.debug, instance, r.session);
		}
	}

	// All protected roots belonging to different
	// instances must be disjoint.

	for (let i = 0; i < instances.length; i++) {
		for (let j = i + 1; j < instances.length; j++) {
			const first = instances[i];
			const second = instances[j];

			for (const a of Object.values(first.roots)) {
				for (const b of Object.values(second.roots)) {
					if (rootOverlap(a, b)) {
						add('CROSS_INSTANCE_OVERLAP', first, a, second, b);
					}
				}
			}
		}
	}

	return Object.freeze(conflicts);
}

function validHost2282(value) {
	return (
		typeof value === 'string' &&
		value.length > 0 &&
		value.length <= 255 &&
		value === value.trim() &&
		!Array.from(value).some(character => {
			const code = character.charCodeAt(0);
			return code <= 31 || code === 127;
		})
	);
}

async function checkHostInstanceResourcesInternal(adapter, currentPaths, adapterCore, currentPorts) {
	try {
		const namespace = validateNamespace(adapter.namespace);

		const host = adapter.host;

		if (
			!validHost2282(host) ||
			currentPaths.namespace !== namespace ||
			typeof adapter.getObjectViewAsync !== 'function'
		) {
			throw new Error('INVALID_ADAPTER_CONTEXT');
		}

		const view = await adapter.getObjectViewAsync(
			'system',

			'instance',

			{
				startkey: 'system.adapter.blink.',
				endkey: 'system.adapter.blink.\u9999',
			},
		);

		if (!Array.isArray(view?.rows)) {
			throw new Error('INVALID_INSTANCE_VIEW');
		}

		const seen = new Set();

		const localPaths = [];
		const localPortConfigs = [];
		const checkPorts = currentPorts !== undefined;

		let currentFound = false;

		for (const row of view.rows) {
			const object = row?.value;

			const id = row?.id;

			if (
				typeof id !== 'string' ||
				!id.startsWith('system.adapter.') ||
				!object ||
				object._id !== id ||
				object.type !== 'instance'
			) {
				throw new Error('INVALID_INSTANCE_OBJECT');
			}

			const otherNamespace = validateNamespace(id.slice('system.adapter.'.length));

			if (seen.has(otherNamespace)) {
				throw new Error('DUPLICATE_INSTANCE_OBJECT');
			}

			seen.add(otherNamespace);

			const otherHost = object.common?.host;

			if (!validHost2282(otherHost)) {
				throw new Error('INVALID_INSTANCE_HOST');
			}

			if (otherNamespace === namespace && otherHost !== host) {
				throw new Error('CURRENT_INSTANCE_HOST_MISMATCH');
			}

			// Only local instances participate.
			// Disabled instances remain reserved.

			if (otherHost !== host) {
				continue;
			}

			if (!object.native || typeof object.native !== 'object' || Array.isArray(object.native)) {
				throw new Error('INVALID_INSTANCE_CONFIGURATION');
			}

			// Use path fields only.
			// Authentication settings are not needed.

			const config = {
				snapshotDir: object.native.snapshotDir,

				archiveDir: object.native.archiveDir,
			};

			const resolved = resolveInstancePaths(
				otherNamespace,

				config,

				adapterCore,
			);

			if (checkPorts) {
				const portConfig = {
					streamPort: object.native.streamPort,

					hlsPort: object.native.hlsPort,

					hlsBindHost: object.native.hlsBindHost,
				};

				const resolvedPorts = resolveInstancePorts(otherNamespace, portConfig);

				if (otherNamespace === namespace) {
					for (const field of ['namespace', 'streamPort', 'hlsPort', 'hlsBindHost', 'hlsProxyHost']) {
						if (resolvedPorts[field] !== currentPorts[field]) {
							throw new Error('CURRENT_INSTANCE_PORT_MISMATCH');
						}
					}
				}

				localPortConfigs.push({
					namespace: otherNamespace,

					config: portConfig,
				});
			}

			if (otherNamespace === namespace) {
				for (const field of [
					'namespace',
					'defaultDataDir',
					'instanceDataDir',
					'snapshotDir',
					'archiveDir',
					'hlsDir',
				]) {
					if (resolved[field] !== currentPaths[field]) {
						throw new Error('CURRENT_INSTANCE_PATH_MISMATCH');
					}
				}

				currentFound = true;

				localPaths.push(currentPaths);
			} else {
				localPaths.push(resolved);
			}
		}

		if (!currentFound) {
			throw new Error('CURRENT_INSTANCE_NOT_FOUND');
		}

		const directoryConflicts = checkInstanceDirectoryConflicts(localPaths);

		if (!checkPorts) {
			return directoryConflicts;
		}

		const portConflicts = checkInstancePortConflicts(localPortConfigs);

		return Object.freeze([...directoryConflicts, ...portConflicts]);
	} catch {
		// Do not forward object data, paths,
		// configuration values or database errors.

		throw new Error('INSTANCE_DIRECTORY_HOST_CHECK_FAILED');
	}
}

// Existing directory-only interface retained
// until the WebExtension is migrated explicitly.

/**
 * Checks directory reservations for Blink instances on the current host.
 *
 * @param adapter Current adapter instance.
 * @param currentPaths Resolved paths for the current instance.
 * @param adapterCore Adapter core dependency used for path resolution.
 * @returns Host directory validation result.
 */
async function checkHostInstanceDirectories(adapter, currentPaths, adapterCore) {
	return checkHostInstanceResourcesInternal(adapter, currentPaths, adapterCore, undefined);
}

// Combined validation uses exactly one object view.

/**
 * Checks directory and port reservations for the current host.
 * Both resource checks use a combined instance object view.
 *
 * @param adapter Current adapter instance.
 * @param currentPaths Resolved paths for the current instance.
 * @param adapterCore Adapter core dependency used for path resolution.
 * @param currentPorts Resolved ports for the current instance.
 * @returns Combined host resource validation result.
 */
async function checkHostInstanceResources(adapter, currentPaths, adapterCore, currentPorts) {
	try {
		if (!currentPorts || typeof currentPorts !== 'object' || Array.isArray(currentPorts)) {
			throw new Error('CURRENT_INSTANCE_PORTS_REQUIRED');
		}

		return await checkHostInstanceResourcesInternal(adapter, currentPaths, adapterCore, currentPorts);
	} catch {
		throw new Error('INSTANCE_RESOURCE_HOST_CHECK_FAILED');
	}
}

module.exports = {
	checkInstanceDirectoryConflicts,
	checkHostInstanceDirectories,
	checkHostInstanceResources,
};
