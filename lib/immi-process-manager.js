'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const { workerEnvironment } = require('./liveview-worker-env');

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');

/**
 * Opens an owned, non-writable-by-others directory without following a final symlink.
 *
 * @param {string} directory Path to open.
 * @param {string} expectedPath Expected canonical path.
 * @param {{dev: number, ino: number}} [identity] Previously captured identity.
 * @returns Pinned directory handle and identity.
 */
function openOwnedHlsDirectory2515(directory, expectedPath, identity) {
	const fd = fs.openSync(
		directory,
		fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
	);

	try {
		const stat = fs.fstatSync(fd);
		const pinned = `/proc/self/fd/${fd}`;

		if (
			!stat.isDirectory() ||
			typeof process.getuid !== 'function' ||
			stat.uid !== process.getuid() ||
			(stat.mode & 0o022) !== 0 ||
			fs.realpathSync(pinned) !== expectedPath ||
			(identity && (stat.dev !== identity.dev || stat.ino !== identity.ino))
		) {
			throw new Error('IMMI_HLS_DIRECTORY_UNSAFE');
		}

		return { fd, stat, pinned };
	} catch (error) {
		fs.closeSync(fd);
		throw error;
	}
}

/**
 * Captures directory identities before spawning an adapter-owned worker.
 *
 * @param hlsRoot Configured HLS root.
 * @param hlsDir Camera-specific output directory.
 * @param cameraId Camera identifier.
 * @returns Safe cleanup ownership or null.
 */
function captureHlsOwnership2515(hlsRoot, hlsDir, cameraId) {
	if (
		process.platform !== 'linux' ||
		!hlsRoot ||
		path.basename(hlsRoot) !== 'live' ||
		!/^[0-9]{1,20}$/.test(cameraId) ||
		hlsDir !== path.join(hlsRoot, cameraId)
	) {
		return null;
	}

	let root;
	let camera;

	try {
		root = openOwnedHlsDirectory2515(hlsRoot, hlsRoot);
		const child = path.join(root.pinned, cameraId);

		try {
			fs.mkdirSync(child, { mode: 0o700 });
		} catch (error) {
			if (error?.code !== 'EEXIST') {
				throw error;
			}
		}

		camera = openOwnedHlsDirectory2515(child, hlsDir);

		return {
			hlsRoot,
			hlsDir,
			cameraId,
			rootIdentity: root.stat,
			cameraIdentity: camera.stat,
		};
	} catch {
		return null;
	} finally {
		if (camera) {
			fs.closeSync(camera.fd);
		}
		if (root) {
			fs.closeSync(root.fd);
		}
	}
}

/**
 * Removes only generated HLS files after confirmed process termination.
 *
 * @param ownership Previously captured worker directory ownership.
 * @returns Whether cleanup completed without unsafe candidates.
 */
function cleanOwnedHls2515(ownership) {
	if (!ownership) {
		return false;
	}

	let root;
	let camera;

	try {
		root = openOwnedHlsDirectory2515(ownership.hlsRoot, ownership.hlsRoot, ownership.rootIdentity);

		const child = path.join(root.pinned, ownership.cameraId);

		try {
			camera = openOwnedHlsDirectory2515(child, ownership.hlsDir, ownership.cameraIdentity);
		} catch (error) {
			if (error?.code === 'ENOENT') {
				return true;
			}
			throw error;
		}

		const candidates = [];

		for (const name of fs.readdirSync(camera.pinned)) {
			if (!/^(?:(?:index|live)\.m3u8|seg_\d{3,5}\.ts)(?:\.tmp)?$/.test(name)) {
				continue;
			}

			const file = path.join(camera.pinned, name);
			const stat = fs.lstatSync(file);

			if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== camera.stat.uid) {
				return false;
			}

			candidates.push({ file, stat });
		}

		const pathsUnchanged = () =>
			fs.realpathSync(root.pinned) === ownership.hlsRoot && fs.realpathSync(camera.pinned) === ownership.hlsDir;

		for (const candidate of candidates) {
			const stat = fs.lstatSync(candidate.file);

			if (
				!pathsUnchanged() ||
				!stat.isFile() ||
				stat.nlink !== 1 ||
				stat.uid !== camera.stat.uid ||
				stat.dev !== candidate.stat.dev ||
				stat.ino !== candidate.stat.ino
			) {
				return false;
			}

			fs.unlinkSync(candidate.file);
		}

		if (fs.readdirSync(camera.pinned).length === 0) {
			const current = fs.lstatSync(child);

			if (!pathsUnchanged() || current.dev !== camera.stat.dev || current.ino !== camera.stat.ino) {
				return false;
			}

			fs.rmdirSync(child);
		}

		return true;
	} catch {
		return false;
	} finally {
		if (camera) {
			fs.closeSync(camera.fd);
		}
		if (root) {
			fs.closeSync(root.fd);
		}
	}
}

// IMMI_DIAGNOSTICS_1889
// Ausschliesslich feste Ereigniskategorien ausgeben.
// Niemals Originalmeldungen weiterreichen.
function classifyDiagnostic(text) {
	/** @satisfies {[string, RegExp][]} */
	const rules = [
		['TLS_CONNECTED', /TLS connected|secureConnect|TLS authorized/i],

		[
			'TLS_CERTIFICATE_ERROR',
			/SELF_SIGNED_CERT|CERT_HAS_EXPIRED|CERTIFICATE_VERIFY_FAILED|FINGERPRINT_MISMATCH|unable to verify/i,
		],

		['TLS_CONNECTION_ERROR', /TLS error|TLS handshake failed/i],

		['SOCKET_ERROR', /socket error|ECONNRESET|ECONNREFUSED|ETIMEDOUT/i],

		['SOCKET_CLOSED', /socket closed|socket close/i],

		['FFMPEG_STARTED', /Starting ffmpeg/i],

		['FFMPEG_EXITED', /ffmpeg exited/i],

		['FFMPEG_INVALID_INPUT', /Invalid data found when processing input/i],

		['FFMPEG_BROKEN_PIPE', /Broken pipe/i],

		['FFMPEG_OUTPUT_ERROR', /Error opening output|Could not write header|Error writing trailer/i],

		['FFMPEG_INPUT_ERROR', /Error opening input|End of file/i],

		['VIDEO_DATA_REPORTED', /TS received|video data received/i],

		['PERMISSION_ERROR', /EACCES|EPERM|Permission denied/i],

		['FILE_MISSING', /ENOENT|No such file or directory/i],
	];

	return rules.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
}

/**
 * Manages camera-specific IMMI child processes and their lifecycle.
 * Tracks process entries and coordinates termination and session cleanup.
 */
class ImmiProcessManager {
	/**
	 * Initializes process management and validates the configured HLS root.
	 * Supports injected process and diagnostic dependencies.
	 *
	 * @param options Process management configuration and dependency overrides.
	 */
	constructor(options = {}) {
		this.scriptPath = options.scriptPath || path.join(__dirname, 'immi-adapter-bridge.js');

		this.spawnProcess = options.spawnProcess || spawn;
		this.onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : () => {};
		this.signalGroup = options.signalGroup || ((pid, signal) => process.kill(-pid, signal));
		this.groupExists =
			options.groupExists ||
			(pid => {
				try {
					process.kill(-pid, 0);
					return true;
				} catch (error) {
					if (error.code === 'ESRCH') {
						return false;
					}
					if (error.code === 'EPERM') {
						return true;
					}
					throw error;
				}
			});
		this.stopTimeoutMs = options.stopTimeoutMs ?? 5000;
		this.killConfirmTimeoutMs = options.killConfirmTimeoutMs ?? 2000;
		this.processes = new Map();

		this.hlsRoot = options.hlsRoot ? path.resolve(options.hlsRoot) : null;

		if (this.hlsRoot) {
			if (!path.isAbsolute(options.hlsRoot) || this.hlsRoot === path.parse(this.hlsRoot).root) {
				throw new Error('Ungueltiges HLS-Hauptverzeichnis');
			}
		}
	}

	/**
	 * Starts an IMMI process using the supplied session file.
	 * Rejects duplicate process entries and validates camera-specific HLS paths.
	 *
	 * @param cameraId Camera identifier.
	 * @param options Startup options containing session file, serial and HLS path.
	 * @returns Started IMMI child process.
	 */
	start(cameraId, options = {}) {
		if (typeof cameraId !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(cameraId)) {
			throw new Error('Ungueltige Kamera-Kennung');
		}

		if (this.processes.has(cameraId)) {
			throw new Error('IMMI-Prozess bereits vorhanden');
		}

		const { sessionFile, serial } = options;

		let hlsDir = options.hlsDir;

		if (this.hlsRoot) {
			const expected = path.join(this.hlsRoot, cameraId);

			if (hlsDir && path.resolve(hlsDir) !== expected) {
				throw new Error('HLS-Pfad passt nicht zur Kamera');
			}

			// Kein Root-Symlink und keine bereits vorhandenen
			// Symlinks im kamerabezogenen Zielpfad.
			for (const candidate of [this.hlsRoot, expected]) {
				try {
					if (fs.lstatSync(candidate).isSymbolicLink()) {
						throw new Error('HLS-Symlink nicht erlaubt');
					}
				} catch (error) {
					if (error.code !== 'ENOENT') {
						throw error;
					}
				}
			}

			hlsDir = expected;
		}

		if (
			!path.isAbsolute(sessionFile || '') ||
			!path.isAbsolute(hlsDir || '') ||
			!serial ||
			typeof serial !== 'string'
		) {
			throw new Error('IMMI-Startparameter unvollstaendig');
		}

		const hlsOwnership = captureHlsOwnership2515(this.hlsRoot, hlsDir, cameraId);

		const child = this.spawnProcess(process.execPath, [this.scriptPath, sessionFile], {
			stdio: ['ignore', 'pipe', 'pipe'],
			detached: process.platform === 'linux',
			env: {
				...workerEnvironment('immi'),
				IMMI_SESSION_JSON: sessionFile,
				IMMI_HLS_DIR: hlsDir,
				IMMI_SERIAL: serial,
				IMMI_START_LIVEVIEW: '0',
				IMMI_DISABLE_HTTP_SERVER: '1',
			},
		});

		const entry = {
			child,
			stopping: false,
			closed: false,
			stopPromise: null,
			hlsOwnership,
			groupId:
				process.platform === 'linux' &&
				Number.isSafeInteger(child.pid) &&
				child.pid > 1 &&
				child.pid !== process.pid
					? child.pid
					: null,
			error: null,
		};

		this.processes.set(cameraId, entry);

		const reconcile = () => {
			if (this.processes.get(cameraId) !== entry || entry.stopPromise) {
				return;
			}

			this.stop(cameraId).catch(() => {
				try {
					this.onDiagnostic(cameraId, 'PROCESS_STOP_UNCONFIRMED');
				} catch {
					// Diagnostics must not interrupt lifecycle handling.
				}
			});
		};

		child.on('error', error => {
			entry.error = error;
			reconcile();
		});

		child.on('exit', reconcile);
		child.on('close', () => {
			entry.closed = true;
			reconcile();
		});

		// IMMI_DIAGNOSTICS_OBSERVER_1889
		const reported = new Set();

		const tails = {
			stdout: '',
			stderr: '',
		};

		const report = label => {
			if (reported.has(label)) {
				return;
			}

			reported.add(label);

			try {
				this.onDiagnostic(cameraId, label);
			} catch {
				// Diagnose darf Streaming nicht beeinflussen.
			}
		};

		const observe = (channel, chunk) => {
			try {
				const text = tails[channel] + String(chunk).slice(0, 32768);

				for (const label of classifyDiagnostic(text)) {
					report(label);
				}

				tails[channel] = text.slice(-256);
			} catch {
				// Keine Originaldaten ausgeben.
			}
		};

		report('BRIDGE_STARTED');

		if (child.stdout) {
			child.stdout.on('data', chunk => observe('stdout', chunk));
			child.stdout.on('error', () => {});
		}

		child.once('exit', () => {
			report('BRIDGE_EXITED');
		});

		child.once('error', () => {
			report('BRIDGE_PROCESS_ERROR');
		});

		// stderr nicht an die Konsole weitergeben:
		// Protokollmeldungen koennen sensible Daten enthalten.
		if (child.stderr) {
			child.stderr.on('data', chunk => observe('stderr', chunk));
			child.stderr.on('error', () => {});
		}

		return child;
	}

	/**
	 * Validates IMMI session information before starting a camera process.
	 * Coordinates creation and cleanup of temporary session resources.
	 *
	 * @param cameraId Camera identifier.
	 * @param options Startup options containing session data and camera serial.
	 * @returns Started IMMI child process.
	 */
	startWithSession(cameraId, options = {}) {
		const { session, serial } = options;

		if (
			!session ||
			typeof session !== 'object' ||
			Array.isArray(session) ||
			typeof session.server !== 'string' ||
			!session.server.startsWith('immis://') ||
			typeof session.liveview_token !== 'string' ||
			!session.liveview_token.trim()
		) {
			throw new Error('Ungueltige IMMI-Sitzung');
		}

		if (typeof serial !== 'string' || !serial.trim()) {
			throw new Error('IMMI-Seriennummer fehlt');
		}

		// Vor Erstellung vertraulicher Dateien auf Doppelstart pruefen.
		if (this.processes.has(cameraId)) {
			throw new Error('IMMI-Prozess bereits vorhanden');
		}

		let sessionDir = null;

		const cleanupSession = () => {
			if (sessionDir) {
				try {
					fs.rmSync(sessionDir, {
						recursive: true,
						force: true,
					});
				} finally {
					sessionDir = null;
				}
			}
		};

		try {
			sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-immi-session-'));

			fs.chmodSync(sessionDir, 0o700);

			const sessionFile = path.join(sessionDir, 'session.json');

			fs.writeFileSync(sessionFile, JSON.stringify(session), {
				encoding: 'utf8',
				mode: 0o600,
				flag: 'wx',
			});

			const child = this.start(cameraId, {
				...options,
				sessionFile,
				serial,
			});

			// Die Sitzungsdatei wird nur bis zum Ende des
			// IMMI-Hauptprozesses benoetigt.
			child.once('exit', cleanupSession);
			child.once('close', cleanupSession);
			child.once('error', cleanupSession);

			return child;
		} catch (error) {
			cleanupSession();
			throw error;
		}
	}

	/**
	 * Signals only the tracked process or its process group.
	 *
	 * @param entry Tracked process entry.
	 * @param signal Signal to send.
	 */
	signalEntry2514(entry, signal) {
		try {
			if (entry.groupId && this.groupExists(entry.groupId)) {
				this.signalGroup(entry.groupId, signal);
			} else if (!entry.closed) {
				entry.child.kill(signal);
			}
		} catch (error) {
			if (error?.code !== 'ESRCH') {
				entry.error = error;
			}
		}
	}

	/**
	 * Waits for both child close and process-group disappearance.
	 *
	 * @param entry Tracked process entry.
	 * @param timeoutMs Maximum waiting time.
	 * @returns Whether termination has been confirmed.
	 */
	async waitStopped2514(entry, timeoutMs) {
		const deadline = performance.now() + timeoutMs;

		while (true) {
			if (entry.closed && (!entry.groupId || !this.groupExists(entry.groupId))) {
				return true;
			}

			if (performance.now() >= deadline) {
				return false;
			}

			await delay(25);
		}
	}

	/**
	 * Stops a camera and waits for confirmed process-group termination.
	 * Concurrent requests share the same operation.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Whether a tracked camera was stopped.
	 */
	async stop(cameraId) {
		const entry = this.processes.get(cameraId);

		if (!entry) {
			return false;
		}

		if (entry.stopPromise) {
			return entry.stopPromise;
		}

		entry.stopping = true;

		const pending = Promise.resolve().then(async () => {
			if (!(await this.waitStopped2514(entry, 0))) {
				this.signalEntry2514(entry, 'SIGTERM');

				if (!(await this.waitStopped2514(entry, this.stopTimeoutMs))) {
					this.signalEntry2514(entry, 'SIGKILL');

					if (!(await this.waitStopped2514(entry, this.killConfirmTimeoutMs))) {
						throw new Error('IMMI_STOP_UNCONFIRMED');
					}
				}
			}

			if (this.processes.get(cameraId) === entry) {
				if (this.hlsRoot && !cleanOwnedHls2515(entry.hlsOwnership)) {
					try {
						this.onDiagnostic(cameraId, 'HLS_CLEANUP_INCOMPLETE');
					} catch {
						// Diagnostics must not interrupt lifecycle handling.
					}
				}
				this.processes.delete(cameraId);
			}

			return true;
		});

		entry.stopPromise = pending;

		try {
			return await pending;
		} finally {
			// Keep an unconfirmed entry available for a later explicit retry.
			if (entry.stopPromise === pending) {
				entry.stopPromise = null;
			}
		}
	}

	/**
	 * Awaits every tracked IMMI stop operation.
	 */
	async stopAll() {
		const ids = [...this.processes.keys()];
		const results = await Promise.allSettled(ids.map(id => this.stop(id)));

		if (results.some(result => result.status === 'rejected')) {
			throw new Error('IMMI_STOP_ALL_INCOMPLETE');
		}
	}

	/**
	 * Checks whether the camera has a tracked IMMI process entry.
	 * Excludes stopping or closed entries; does not probe operating system liveness.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Whether a process entry exists for the camera.
	 */
	isRunning(cameraId) {
		const entry = this.processes.get(cameraId);
		return Boolean(entry && !entry.stopping && !entry.closed);
	}
}

module.exports = ImmiProcessManager;
