'use strict';

// SYSTEM_PACKAGE_SOURCE_2322_BEGIN

function getInstallationPackages2322() {
	const packages = require('../io-package.json').common?.osDependencies?.linux;

	if (
		!Array.isArray(packages) ||
		packages.length === 0 ||
		packages.length > 128 ||
		packages.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9+.-]{0,127}$/.test(name)) ||
		new Set(packages).size !== packages.length
	) {
		throw new Error('INVALID_OS_DEPENDENCIES');
	}

	return packages.slice();
}

// SYSTEM_PACKAGE_SOURCE_2322_END

const fs = require('node:fs');
const { GST_ELEMENTS } = require('./runtime-dependencies');

const COMMAND = 'runtimeDiagnostics';

const { resolveInstancePaths, validateDirectory } = require('./instance-paths');

/**
 * Resolves the instance-specific HLS directory for runtime diagnostics.
 *
 * @param adapter Associated ioBroker adapter.
 * @param options Internal diagnostic configuration.
 */
function resolveDiagnosticHlsDirectory(adapter, options = {}) {
	// Internal test override, never taken from an
	// incoming Admin message.
	if (options.hlsDirectory !== undefined) {
		return validateDirectory(options.hlsDirectory);
	}

	return resolveInstancePaths(adapter.namespace, adapter.config ?? {}, options.adapterCore).hlsDir;
}

const CACHE_MS = 2000;
const MAX_WAITING = 16;

const GST_PACKAGES = Object.freeze(getInstallationPackages2322());

function safeVersion(value) {
	return typeof value === 'string' && /^[0-9][A-Za-z0-9.+:~_-]{0,79}$/.test(value) ? value : null;
}

function component(value) {
	return {
		available: typeof value?.available === 'boolean' ? value.available : null,
		version: safeVersion(value?.version),
	};
}

function checkWebSocket() {
	try {
		const ws = /** @type {typeof import('ws') | {WebSocket: typeof import('ws')}} */ (require('ws'));

		return {
			available: typeof ws === 'function' || typeof ws.WebSocket === 'function',
			version: safeVersion(require('ws/package.json').version),
		};
	} catch {
		return {
			available: false,
			version: null,
		};
	}
}

/**
 * Checks HLS directory availability and filesystem permissions.
 *
 * @param directory HLS directory to inspect.
 */
async function checkHlsDirectory(directory) {
	const result = {
		exists: /** @type {boolean | null} */ (null),
		isDirectory: /** @type {boolean | null} */ (null),
		mode: /** @type {string | null} */ (null),
		readable: false,
		writable: false,
		searchable: false,
		accessible: false,
	};

	let stat;

	try {
		stat = await fs.promises.stat(directory);
	} catch (error) {
		if (error?.code === 'ENOENT') {
			result.exists = false;
		}
		return result;
	}

	result.exists = true;
	result.isDirectory = stat.isDirectory();

	result.mode = (stat.mode & 0o777).toString(8).padStart(3, '0');

	if (!result.isDirectory) {
		return result;
	}

	async function access(mode) {
		try {
			await fs.promises.access(directory, mode);
			return true;
		} catch {
			return false;
		}
	}

	[result.readable, result.writable, result.searchable] = await Promise.all([
		access(fs.constants.R_OK),
		access(fs.constants.W_OK),
		access(fs.constants.X_OK),
	]);

	result.accessible = result.readable && result.writable && result.searchable;

	return result;
}

function gstGroup(elements, names) {
	if (names.some(name => elements[name] === false)) {
		return false;
	}

	if (names.every(name => elements[name] === true)) {
		return true;
	}

	return null;
}

/**
 * Collects runtime dependency and HLS directory diagnostics.
 *
 * @param adapter Associated ioBroker adapter.
 * @param options Internal diagnostic configuration.
 */
async function collectRuntimeDiagnostics(adapter, options = {}) {
	const [runtime, hls] = await Promise.all([
		adapter.refreshRuntimeDependencies2213(),
		checkHlsDirectory(resolveDiagnosticHlsDirectory(adapter, options)),
	]);

	const node = {
		available: true,
		version: safeVersion(process.versions.node),
	};

	const websocket = checkWebSocket();

	const python = component(runtime?.python);
	const pygobject = component(runtime?.pygobject);
	const gstreamer = component(runtime?.gstreamer);
	const ffmpeg = component(runtime?.ffmpeg);
	const ffprobe = component(runtime?.ffprobe);

	const elements = {};

	for (const name of GST_ELEMENTS) {
		const available = runtime?.gstreamer?.elements?.[name];

		elements[name] = typeof available === 'boolean' ? available : null;
	}

	const webrtc = gstGroup(elements, ['webrtcbin', 'dtlssrtpenc', 'dtlssrtpdec', 'srtpenc', 'srtpdec']);

	const ice = gstGroup(elements, ['nicesrc', 'nicesink']);

	const hlsSink = gstGroup(elements, ['hlssink2', 'mpegtsmux', 'rtph264depay', 'h264parse']);

	const allowedMissing = new Set([
		'python3',
		'python3-gi',
		'gstreamer-python',
		'runtime-probe-failed',
		...GST_ELEMENTS.map(name => `gst:${name}`),
	]);

	const missing = new Set();

	if (Array.isArray(runtime?.missingDunlinDependencies)) {
		for (const name of runtime.missingDunlinDependencies) {
			if (allowedMissing.has(name)) {
				missing.add(name);
			}
		}
	}

	const runtimeReady = runtime?.dunlinReady === true;

	if (!runtimeReady && missing.size === 0) {
		missing.add('runtime-probe-failed');
	}

	if (!websocket.available) {
		missing.add('ws');
	}

	if (!hls.accessible) {
		missing.add('hls-directory');
	}

	if (ffmpeg.available === false) {
		missing.add('ffmpeg');
	} else if (ffmpeg.available === null) {
		missing.add('ffmpeg-status-unknown');
	}

	if (ffprobe.available === false) {
		missing.add('ffprobe');
	} else if (ffprobe.available === null) {
		missing.add('ffprobe-status-unknown');
	}

	const packages = new Set();

	if (
		python.available === false ||
		pygobject.available === false ||
		gstreamer.available === false ||
		Object.values(elements).includes(false)
	) {
		for (const name of GST_PACKAGES) {
			packages.add(name);
		}
	}

	if (ffmpeg.available === false || ffprobe.available === false) {
		packages.add('ffmpeg');
	}

	return {
		checkedAt: new Date().toISOString(),
		node,
		websocket,
		python,
		pygobject,
		gstreamer,
		elements,
		webrtc,
		ice,
		hlsSink,
		ffmpeg,
		ffprobe,
		hlsDirectory: hls,
		runtimeReady,
		dunlinReady: runtimeReady && websocket.available && hls.accessible,
		missing: [...missing].sort(),
		installationPackages: [...packages].sort(),
	};
}

function status(value) {
	if (value === true) {
		return 'OK';
	}

	if (value === false) {
		return 'Missing / unavailable';
	}

	return 'Unknown';
}

function describe(value) {
	return status(value.available) + (value.version ? ` (${value.version})` : '');
}

/**
 * Formats runtime diagnostics as a human-readable report.
 *
 * @param diagnostics Collected runtime diagnostic results.
 */
function formatDiagnostics(diagnostics) {
	const d = diagnostics;
	const hls = d.hlsDirectory;

	const lines = [
		`Checked: ${d.checkedAt}`,
		'',
		`Node.js: ${describe(d.node)}`,
		`WebSocket: ${describe(d.websocket)}`,
		`Python: ${describe(d.python)}`,
		`PyGObject: ${describe(d.pygobject)}`,
		`GStreamer: ${describe(d.gstreamer)}`,
		`WebRTC: ${status(d.webrtc)}`,
		`ICE / Nice: ${status(d.ice)}`,
		`HLS sink: ${status(d.hlsSink)}`,
		`FFmpeg: ${describe(d.ffmpeg)}`,
		`FFprobe: ${describe(d.ffprobe)}`,
		'',
		`HLS directory: ${status(hls.accessible)}`,
		`Permissions: ${hls.mode || 'Unknown'}`,
		`Read access: ${status(hls.readable)}`,
		`Write access: ${status(hls.writable)}`,
		`Search access: ${status(hls.searchable)}`,
		'',
		`Dunlin: ${d.dunlinReady ? 'READY' : 'NOT READY'}`,
		`Missing components: ${d.missing.join(', ') || 'None'}`,
	];

	if (d.installationPackages.length) {
		lines.push(
			'',
			'Required Linux packages:',
			d.installationPackages.join(', '),
			'Check system package installation and retry.',
		);
	}

	if (!d.websocket.available) {
		lines.push('', 'Check the adapter npm installation.');
	}

	if (!hls.accessible) {
		lines.push('', 'Check HLS directory existence and access', 'for the ioBroker service account.');
	}

	return lines.join('\n');
}

/**
 * Creates a runtime diagnostic message handler with bounded request handling.
 *
 * @param adapter Associated ioBroker adapter.
 * @param options Internal handler configuration.
 */
function createRuntimeDiagnosticHandler(adapter, options = {}) {
	const collect = options.collect || (() => collectRuntimeDiagnostics(adapter));

	const now = options.now || Date.now;

	let pending = null;
	let cached = null;
	let cachedAt = 0;
	let waiting = 0;

	function failure(message) {
		return {
			error: message,
			text: message,
		};
	}

	async function reply(obj, response) {
		try {
			await adapter.sendTo(obj.from, COMMAND, response, obj.callback);
		} catch {
			// Do not log request or transport details.
		}
	}

	return async function handleMessage(obj) {
		if (
			!obj ||
			obj.command !== COMMAND ||
			!obj.callback ||
			obj.callback.ack === true ||
			typeof obj.from !== 'string' ||
			!/^system\.adapter\.[a-z0-9_-]+\.\d+$/i.test(obj.from)
		) {
			return;
		}

		if (adapter.rtspsUnloading2081) {
			await reply(obj, failure('Adapter is stopping'));
			return;
		}

		if (waiting >= MAX_WAITING) {
			await reply(obj, failure('Diagnostic check busy'));
			return;
		}

		waiting += 1;

		try {
			const age = now() - cachedAt;

			if (!pending && !(cached && age >= 0 && age < CACHE_MS)) {
				pending = Promise.resolve()
					.then(collect)
					.then(diagnostics => {
						const text = formatDiagnostics(diagnostics);

						const response = {
							text,
							result: text,
							style: {
								whiteSpace: 'pre-wrap',
								overflowWrap: 'anywhere',
							},
							diagnostics,
						};

						cached = response;
						cachedAt = now();

						return response;
					})
					.finally(() => {
						pending = null;
					});
			}

			const response = pending ? await pending : cached;

			if (adapter.rtspsUnloading2081) {
				await reply(obj, failure('Adapter is stopping'));
				return;
			}

			await reply(obj, response);
		} catch {
			await reply(obj, failure('Runtime diagnostic check failed'));
		} finally {
			waiting -= 1;
		}
	};
}

module.exports = {
	COMMAND,
	resolveDiagnosticHlsDirectory,
	checkHlsDirectory,
	collectRuntimeDiagnostics,
	formatDiagnostics,
	createRuntimeDiagnosticHandler,
};
