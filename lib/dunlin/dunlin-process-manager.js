'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { validateSessionDuration } = require('./dunlin-session-policy');

const { validateWorkerInput } = require('./dunlin-worker-input');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function validId(value) {
	const id = String(value);

	if (
		!['string', 'number'].includes(typeof value) ||
		!/^[1-9][0-9]{0,15}$/.test(id) ||
		!Number.isSafeInteger(Number(id))
	) {
		throw new Error('INVALID_CAMERA_ID');
	}

	return id;
}

function safeFile(file, read = false) {
	let fd;

	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);

		const stat = fs.fstatSync(fd);

		if (!stat.isFile() || stat.size <= 0) {
			return null;
		}

		if (!read) {
			return stat.size;
		}

		if (stat.size > 65536) {
			return null;
		}

		return fs.readFileSync(fd, 'utf8');
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			fs.closeSync(fd);
		}
	}
}

/**
 * Checks the live playlist and referenced media files for readiness.
 *
 * @param directory HLS output directory.
 */
function inspectReadiness(directory) {
	const playlist = safeFile(path.join(directory, 'index.m3u8'), true);

	if (typeof playlist !== 'string' || !playlist.startsWith('#EXTM3U') || playlist.includes('#EXT-X-ENDLIST')) {
		return false;
	}

	const lines = playlist.split(/\r?\n/);

	const entries = lines.map(line => line.trim()).filter(line => line && !line.startsWith('#'));

	const durations = [...playlist.matchAll(/^#EXTINF:([0-9.]+),/gm)].map(match => Number(match[1]));

	if (
		entries.length < 2 ||
		entries.length > 3 ||
		new Set(entries).size !== entries.length ||
		durations.length !== entries.length ||
		durations.some(value => !Number.isFinite(value) || value <= 0)
	) {
		return false;
	}

	return entries.every(name => /^segment[0-9]{5}\.ts$/.test(name) && safeFile(path.join(directory, name)) !== null);
}

/**
 * Manages isolated Dunlin media worker processes.
 */
class DunlinProcessManager {
	/**
	 * Initializes the manager and validates its runtime paths.
	 *
	 * @param options Process manager configuration.
	 */
	constructor(options = {}) {
		if (typeof options.hlsRoot !== 'string' || !path.isAbsolute(options.hlsRoot)) {
			throw new Error('INVALID_HLS_ROOT');
		}

		this.hlsRoot = options.hlsRoot;

		const stat = fs.lstatSync(this.hlsRoot);

		if (
			!stat.isDirectory() ||
			stat.isSymbolicLink() ||
			fs.realpathSync(this.hlsRoot) !== this.hlsRoot ||
			typeof process.getuid !== 'function' ||
			stat.uid !== process.getuid() ||
			(stat.mode & 0o022) !== 0
		) {
			throw new Error('UNSAFE_HLS_ROOT');
		}

		this.rootIdentity = {
			dev: stat.dev,
			ino: stat.ino,
		};

		this.workerPath = options.workerPath || path.join(__dirname, 'dunlin-webrtc-worker.js');

		const workerInfo = fs.lstatSync(this.workerPath);

		if (
			!path.isAbsolute(this.workerPath) ||
			!workerInfo.isFile() ||
			workerInfo.isSymbolicLink() ||
			fs.realpathSync(this.workerPath) !== this.workerPath
		) {
			throw new Error('INVALID_WORKER_PATH');
		}

		this.processes = new Map();
		this.closed = false;
	}

	/**
	 * Verifies that the HLS root retains its expected identity and permissions.
	 */
	verifyRoot() {
		const stat = fs.lstatSync(this.hlsRoot);

		if (
			!stat.isDirectory() ||
			stat.isSymbolicLink() ||
			fs.realpathSync(this.hlsRoot) !== this.hlsRoot ||
			stat.dev !== this.rootIdentity.dev ||
			stat.ino !== this.rootIdentity.ino ||
			typeof process.getuid !== 'function' ||
			stat.uid !== process.getuid() ||
			(stat.mode & 0o022) !== 0
		) {
			throw new Error('HLS_ROOT_CHANGED');
		}
	}

	/**
	 * Sends a signal to the worker process group.
	 *
	 * @param entry Managed worker entry.
	 * @param signal Process signal.
	 */
	signal(entry, signal) {
		if (!entry.child || !entry.child.pid) {
			return;
		}

		try {
			process.kill(-entry.child.pid, signal);
		} catch (error) {
			if (error.code !== 'ESRCH') {
				entry.signalError = true;
			}
		}
	}

	/**
	 * Requests worker termination with a bounded escalation delay.
	 *
	 * @param entry Managed worker entry.
	 */
	terminate(entry) {
		if (entry.finished || entry.stopping) {
			return;
		}

		entry.stopping = true;

		try {
			if (entry.child && entry.child.pid) {
				entry.child.kill('SIGTERM');
			}
		} catch {
			entry.signalError = true;
		}

		entry.killTimer = setTimeout(() => {
			if (!entry.finished) {
				this.signal(entry, 'SIGKILL');
			}
		}, 3500);
	}

	/**
	 * Removes the worker directory after verifying its identity.
	 *
	 * @param entry Managed worker entry.
	 */
	cleanup(entry) {
		try {
			this.verifyRoot();

			const stat = fs.lstatSync(entry.directory);

			if (
				!stat.isDirectory() ||
				stat.isSymbolicLink() ||
				stat.dev !== entry.identity.dev ||
				stat.ino !== entry.identity.ino
			) {
				return false;
			}

			fs.rmSync(entry.directory, {
				recursive: true,
				force: false,
			});

			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Starts a validated Dunlin worker for the selected camera.
	 *
	 * @param cameraId Camera identifier.
	 * @param options Worker and session configuration.
	 */
	async start(cameraId, options = {}) {
		const id = validId(cameraId);

		if (this.closed) {
			throw new Error('MANAGER_CLOSED');
		}

		if (this.processes.has(id)) {
			throw new Error('CAMERA_ALREADY_STARTED');
		}

		const input = {
			cameraId: id,
			cameras: options.cameras,
			session: options.session,
		};

		validateWorkerInput(input);

		const payload = JSON.stringify(input);

		if (Buffer.byteLength(payload) > 65536) {
			throw new Error('WORKER_INPUT_TOO_LARGE');
		}

		const timeoutMs = options.timeoutMs ?? 15000;

		if (!Number.isInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 30000) {
			throw new Error('INVALID_START_TIMEOUT');
		}

		const maxSessionMs = validateSessionDuration(options.maxSessionMs);

		this.verifyRoot();

		const directory = path.join(this.hlsRoot, id);

		// Vorhandene Verzeichnisse niemals ungeprueft loeschen.
		fs.mkdirSync(directory, { mode: 0o700 });

		const stat = fs.lstatSync(directory);

		let resolveExit;

		/**
		 * Creates a worker lifecycle entry.
		 *
		 * @param {import('node:child_process').ChildProcessByStdio<import('node:stream').Writable, null, null> | null} child Worker process.
		 * @param {ReturnType<typeof setTimeout> | null} killTimer Termination timer.
		 * @param {ReturnType<typeof setTimeout> | null} sessionTimer Session timer.
		 */
		function createWorkerEntry(child, killTimer, sessionTimer) {
			return {
				id,
				directory,
				identity: {
					dev: stat.dev,
					ino: stat.ino,
				},
				child,
				stopping: false,
				finished: false,
				ready: false,
				signalError: false,
				killTimer,
				sessionTimer,
				exited: new Promise(resolve => {
					resolveExit = resolve;
				}),
			};
		}

		const entry = createWorkerEntry(null, null, null);

		this.processes.set(id, entry);

		const finish = (code, signal) => {
			if (entry.finished) {
				return;
			}

			// Noch vorhandene Prozesse derselben Gruppe beenden.
			this.signal(entry, 'SIGKILL');

			entry.finished = true;
			entry.ready = false;

			if (entry.killTimer !== null) {
				clearTimeout(entry.killTimer);
			}
			if (entry.sessionTimer !== null) {
				clearTimeout(entry.sessionTimer);
			}

			const cleanupOk = this.cleanup(entry);

			if (this.processes.get(id) === entry) {
				this.processes.delete(id);
			}

			resolveExit({
				code,
				signal,
				cleanupOk,
				signalError: entry.signalError,
			});
		};

		try {
			const env = { ...process.env };

			for (const key of [
				'NODE_PATH',
				'NODE_OPTIONS',
				'NODE_TLS_REJECT_UNAUTHORIZED',
				'NODE_DEBUG',
				'GST_DEBUG',
				'DUNLIN_HLS_DIR',
			]) {
				delete env[key];
			}

			env.DUNLIN_HLS_DIR = directory;

			env.DUNLIN_MAX_SESSION_MS = String(maxSessionMs);

			entry.child = spawn(process.execPath, [this.workerPath], {
				cwd: path.dirname(this.workerPath),
				detached: true,
				env,
				stdio: ['pipe', 'ignore', 'ignore'],
			});

			entry.child.once('error', () => {
				this.terminate(entry);
			});

			entry.child.once('exit', () => {
				this.terminate(entry);
			});

			entry.child.once('close', finish);

			entry.child.stdin.on('error', () => {
				this.terminate(entry);
			});

			// Keine Zugangsdaten in Argumenten oder Dateien.
			entry.child.stdin.end(payload, 'utf8');

			const deadline = Date.now() + timeoutMs;

			while (Date.now() < deadline) {
				if (entry.stopping || entry.finished) {
					throw new Error('WORKER_STOPPED');
				}

				if (inspectReadiness(directory)) {
					entry.ready = true;

					entry.sessionTimer = setTimeout(() => {
						this.terminate(entry);
					}, maxSessionMs);

					return {
						cameraId: id,
						playlistPath: path.join(directory, 'index.m3u8'),
						exited: entry.exited,
					};
				}

				await delay(100);
			}

			throw new Error('HLS_START_TIMEOUT');
		} catch (error) {
			if (!entry.child) {
				finish(null, null);
			} else {
				this.terminate(entry);
			}

			await entry.exited;

			throw error;
		}
	}

	/**
	 * Checks whether the camera has a ready and active worker.
	 *
	 * @param cameraId Camera identifier.
	 */
	isActive(cameraId) {
		const entry = this.processes.get(validId(cameraId));

		return Boolean(entry && entry.ready && !entry.stopping && !entry.finished);
	}

	/**
	 * Requests termination of the selected camera worker.
	 *
	 * @param cameraId Camera identifier.
	 */
	async stop(cameraId) {
		const entry = this.processes.get(validId(cameraId));

		if (!entry) {
			return null;
		}

		this.terminate(entry);

		return entry.exited;
	}

	/**
	 * Closes the manager and stops all managed workers.
	 */
	async stopAll() {
		this.closed = true;

		return Promise.all([...this.processes.keys()].map(id => this.stop(id)));
	}
}

module.exports = {
	DunlinProcessManager,
	inspectReadiness,
};
