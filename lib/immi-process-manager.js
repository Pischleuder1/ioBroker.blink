'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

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

		const child = this.spawnProcess(process.execPath, [this.scriptPath, sessionFile], {
			stdio: ['ignore', 'pipe', 'pipe'],
			detached: process.platform === 'linux',
			env: {
				...process.env,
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
			killTimer: null,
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

		const cleanup = () => {
			if (this.processes.get(cameraId) !== entry) {
				return;
			}

			// Solange die Gruppe lebt, darf ein beendeter
			// Hauptprozess die Eskalation nicht abbrechen.
			if (entry.stopping && entry.groupId) {
				try {
					if (this.groupExists(entry.groupId)) {
						return;
					}
				} catch (error) {
					entry.error = error;
					return;
				}
			}

			if (entry.killTimer) {
				clearTimeout(entry.killTimer);
				entry.killTimer = null;
			}
			this.processes.delete(cameraId);
		};

		child.on('error', error => {
			entry.error = error;
			cleanup();
		});

		child.on('exit', cleanup);
		child.on('close', cleanup);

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
	 * Requests termination of the tracked IMMI process for a camera.
	 * Handles repeated stop requests without starting another stop operation.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Whether the stop request was accepted or already pending.
	 */
	stop(cameraId) {
		const entry = this.processes.get(cameraId);

		if (!entry) {
			return false;
		}

		if (entry.stopping) {
			return true;
		}

		entry.stopping = true;

		try {
			let sent;

			if (entry.groupId) {
				try {
					this.signalGroup(entry.groupId, 'SIGTERM');
					sent = true;
				} catch (error) {
					if (error.code === 'ESRCH') {
						sent = entry.child.kill('SIGTERM');
					} else {
						throw error;
					}
				}
			} else {
				sent = entry.child.kill('SIGTERM');
			}

			if (!sent) {
				entry.stopping = false;
				return false;
			}

			entry.killTimer = setTimeout(() => {
				if (this.processes.get(cameraId) !== entry) {
					return;
				}

				try {
					if (entry.groupId) {
						if (this.groupExists(entry.groupId)) {
							this.signalGroup(entry.groupId, 'SIGKILL');
						}
					} else {
						entry.child.kill('SIGKILL');
					}
				} catch (error) {
					if (error.code !== 'ESRCH') {
						entry.error = error;
					}
				}

				// SIGKILL wurde angefordert, nicht bestaetigt.
				// Ein spaeterer Exit/Close bereinigt den Eintrag.
				entry.killTimer = null;

				if (entry.groupId) {
					try {
						if (!this.groupExists(entry.groupId)) {
							this.processes.delete(cameraId);
						}
					} catch (error) {
						entry.error = error;
					}
				}
			}, this.stopTimeoutMs);

			entry.killTimer.unref?.();
		} catch (error) {
			entry.error = error;
			this.processes.delete(cameraId);
			return false;
		}

		return true;
	}

	/**
	 * Requests termination of every currently tracked IMMI process.
	 */
	stopAll() {
		for (const cameraId of this.processes.keys()) {
			this.stop(cameraId);
		}
	}

	/**
	 * Checks whether the camera has a tracked IMMI process entry.
	 * This check does not independently probe operating system process liveness.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Whether a process entry exists for the camera.
	 */
	isRunning(cameraId) {
		return this.processes.has(cameraId);
	}
}

module.exports = ImmiProcessManager;
