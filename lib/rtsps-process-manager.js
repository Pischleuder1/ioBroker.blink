'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { parseLocation, isPublicIPv4 } = require('./blink-rtsps-endpoint');

function fail(code) {
	throw new Error(code);
}

function exists(file) {
	try {
		return fs.lstatSync(file);
	} catch (error) {
		if (error.code === 'ENOENT') {
			return null;
		}
		throw error;
	}
}

function delay(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function safeDirectory(directory) {
	const info = fs.lstatSync(directory);

	if (
		!info.isDirectory() ||
		info.isSymbolicLink() ||
		fs.realpathSync(directory) !== directory ||
		typeof process.getuid !== 'function' ||
		info.uid !== process.getuid()
	) {
		fail('RTSPS_UNSAFE_DIRECTORY');
	}
}

function cleanDirectory(directory) {
	const info = exists(directory);

	if (!info) {
		return;
	}

	safeDirectory(directory);

	const files = fs.readdirSync(directory);

	// Check all files before removing anything.
	for (const name of files) {
		if (!/^(?:index\.m3u8|seg_[0-9]+\.ts)(?:\.tmp)?$/.test(name)) {
			fail('RTSPS_UNEXPECTED_HLS_FILE');
		}

		const file = path.join(directory, name);
		const info = fs.lstatSync(file);

		if (
			!info.isFile() ||
			info.isSymbolicLink() ||
			typeof process.getuid !== 'function' ||
			info.uid !== process.getuid() ||
			info.nlink !== 1
		) {
			fail('RTSPS_UNSAFE_HLS_FILE');
		}
	}

	for (const name of files) {
		fs.unlinkSync(path.join(directory, name));
	}

	fs.rmdirSync(directory);
}

/**
 * Manages camera-specific RTSPS worker processes and their HLS directories.
 */
class RtspsProcessManager {
	/**
	 * Initializes Linux process management and validates the configured HLS root.
	 *
	 * @param options Process configuration and dependency overrides.
	 */
	constructor(options = {}) {
		if (process.platform !== 'linux' || typeof process.getuid !== 'function') {
			fail('RTSPS_LINUX_REQUIRED');
		}

		if (typeof options.hlsRoot !== 'string' || !path.isAbsolute(options.hlsRoot)) {
			fail('RTSPS_INVALID_HLS_ROOT');
		}

		this.hlsRoot = path.resolve(options.hlsRoot);

		if (this.hlsRoot === '/') {
			fail('RTSPS_INVALID_HLS_ROOT');
		}

		this.processes = new Map();

		this.spawnProcess = options.spawnProcess || spawn;

		this.onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : () => {};

		this.entry = path.join(__dirname, '..', 'isolated-entry.py');
	}

	/**
	 * Resolves the camera-specific HLS directory after identifier validation.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Camera-specific directory path.
	 */
	directory(cameraId) {
		if (typeof cameraId !== 'string' || !/^[0-9]{1,20}$/.test(cameraId)) {
			fail('RTSPS_INVALID_CAMERA');
		}

		return path.join(this.hlsRoot, cameraId);
	}

	/**
	 * Reports a diagnostic event without allowing callback errors to interrupt streaming.
	 *
	 * @param cameraId Camera identifier.
	 * @param label Diagnostic event label.
	 */
	report(cameraId, label) {
		try {
			this.onDiagnostic(cameraId, label);
		} catch {
			// Diagnostics must not stop streaming.
		}
	}

	/**
	 * Checks whether the tracked process entry is active and not stopping.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Whether the process entry is active.
	 */
	isRunning(cameraId) {
		const item = this.processes.get(cameraId);

		return Boolean(item && !item.exited && !item.stopping);
	}

	/**
	 * Starts a camera worker after endpoint and directory validation.
	 *
	 * @param cameraId Camera identifier.
	 * @param options RTSPS location and selected endpoint address.
	 */
	start(cameraId, options = {}) {
		const directory = this.directory(cameraId);

		if (this.processes.has(cameraId)) {
			fail('RTSPS_ALREADY_STARTED');
		}

		parseLocation(options.location);

		if (!isPublicIPv4(options.address)) {
			fail('RTSPS_PUBLIC_IPV4_REQUIRED');
		}

		const payload = JSON.stringify({
			location: options.location,

			address: options.address,
		});

		if (Buffer.byteLength(payload) > 8192) {
			fail('RTSPS_INPUT_LIMIT');
		}

		fs.mkdirSync(this.hlsRoot, {
			recursive: true,
			mode: 0o700,
		});

		safeDirectory(this.hlsRoot);

		cleanDirectory(directory);

		fs.mkdirSync(directory, {
			mode: 0o700,
		});

		const startedAt = Date.now();

		let child;

		try {
			child = this.spawnProcess(
				'/usr/bin/python3',

				['-I', '-B', this.entry, directory],

				{
					detached: true,

					stdio: ['pipe', 'ignore', 'pipe'],

					// Do not inherit credentials
					// or runtime debugging options.
					env: {
						PATH: '/usr/bin:/bin',
						LANG: 'C.UTF-8',
					},
				},
			);
		} catch {
			cleanDirectory(directory);

			fail('RTSPS_SPAWN_FAILED');
		}

		/**
		 * Creates a process lifecycle entry.
		 *
		 * @param {Promise<boolean> | null} stopPromise Pending stop operation.
		 * @param {Promise<{code: number | null, signal: string | null}> | null} closed Process close operation.
		 */
		function createProcessEntry(stopPromise, closed) {
			return {
				child,
				directory,
				startedAt,

				exited: false,
				stopping: false,

				stopPromise,
				closed,
			};
		}

		const item = createProcessEntry(null, null);

		this.processes.set(cameraId, item);

		item.closed = new Promise(resolve => {
			child.once('close', (code, signal) => {
				item.exited = true;

				this.report(cameraId, code === 0 && !signal ? 'WORKER_EXIT_OK' : 'WORKER_EXIT_ERROR');

				resolve({ code, signal });
			});
		});

		child.once('error', () => {
			item.exited = true;

			this.report(cameraId, 'WORKER_SPAWN_ERROR');
		});

		child.once('exit', () => {
			item.exited = true;

			// Remove descendants if the worker
			// exits before FFmpeg has terminated.
			this.signalGroup(item, 'SIGKILL');
		});

		let pending = '';

		child.stderr.on('data', chunk => {
			pending += chunk.toString('utf8');

			if (pending.length > 16384) {
				pending = '';
				return;
			}

			while (true) {
				const end = pending.indexOf('\n');

				if (end < 0) {
					break;
				}

				const line = pending.slice(0, end).trim();

				pending = pending.slice(end + 1);

				const match = line.match(/^RTSPS_DIAGNOSTIC ([A-Z0-9_]{1,120})$/);

				if (!match) {
					continue;
				}

				this.report(cameraId, match[1]);
			}
		});

		child.stdin.on('error', () => {
			this.report(cameraId, 'WORKER_INPUT_ERROR');

			this.signalGroup(item, 'SIGKILL');
		});

		child.stdin.end(payload);

		return {
			startedAt,
			directory,
		};
	}

	/**
	 * Requests delivery of a signal to the tracked worker process group.
	 *
	 * @param item Tracked worker entry.
	 * @param signal Operating system signal.
	 */
	signalGroup(item, signal) {
		const pid = item.child.pid;

		if (!Number.isInteger(pid) || pid <= 1) {
			return;
		}

		try {
			process.kill(-pid, signal);
		} catch (error) {
			if (error.code !== 'ESRCH') {
				this.report(path.basename(item.directory), 'WORKER_GROUP_SIGNAL_ERROR');
			}
		}
	}

	/**
	 * Checks for a remaining process group using a conservative existence policy.
	 *
	 * @param item Tracked worker entry.
	 * @returns Whether the process group may still exist.
	 */
	groupExists(item) {
		const pid = item.child.pid;

		if (!Number.isInteger(pid) || pid <= 1) {
			return false;
		}

		try {
			process.kill(-pid, 0);

			return true;
		} catch (error) {
			if (error.code === 'ESRCH') {
				return false;
			}

			return true;
		}
	}

	/**
	 * Returns the completion promise for a tracked camera worker.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Worker completion promise, or a promise resolving to null if absent.
	 */
	waitForExit(cameraId) {
		const item = this.processes.get(cameraId);

		return item ? item.closed : Promise.resolve(null);
	}

	/**
	 * Coordinates bounded worker termination and reuses an existing stop operation.
	 *
	 * @param cameraId Camera identifier.
	 */
	async stop(cameraId) {
		this.directory(cameraId);

		const item = this.processes.get(cameraId);

		if (!item) {
			return false;
		}

		if (item.stopPromise) {
			return item.stopPromise;
		}

		item.stopping = true;

		item.stopPromise = (async () => {
			this.signalGroup(item, 'SIGTERM');

			let completed = false;

			item.closed.then(() => {
				completed = true;
			});

			let deadline = Date.now() + 2000;

			while (Date.now() < deadline && (!completed || this.groupExists(item))) {
				await delay(50);
			}

			if (!completed || this.groupExists(item)) {
				this.signalGroup(item, 'SIGKILL');

				deadline = Date.now() + 3000;

				while (Date.now() < deadline && (!completed || this.groupExists(item))) {
					await delay(50);
				}
			}

			if (!completed || this.groupExists(item)) {
				fail('RTSPS_STOP_UNCONFIRMED');
			}

			cleanDirectory(item.directory);

			if (this.processes.get(cameraId) === item) {
				this.processes.delete(cameraId);
			}

			this.report(cameraId, 'WORKER_STOPPED');

			return true;
		})();

		try {
			return await item.stopPromise;
		} catch (error) {
			// A later explicit stop may retry cleanup.
			item.stopPromise = null;

			throw error;
		}
	}

	/**
	 * Awaits stop operations for all tracked cameras and reports rejected operations.
	 */
	async stopAll() {
		const ids = [...this.processes.keys()];

		const results = await Promise.allSettled(ids.map(id => this.stop(id)));

		if (results.some(result => result.status === 'rejected')) {
			fail('RTSPS_STOP_ALL_INCOMPLETE');
		}
	}
}

module.exports = RtspsProcessManager;
