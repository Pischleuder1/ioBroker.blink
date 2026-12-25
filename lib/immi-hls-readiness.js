'use strict';

const { setTimeout: delay } = require('node:timers/promises');

const fs = require('node:fs');
const path = require('node:path');

/**
 * Checks whether camera-specific IMMI HLS output is ready for playback.
 * Provides direct inspection and bounded asynchronous readiness polling.
 */
class ImmiHlsReadiness {
	/**
	 * Initializes readiness inspection with an absolute HLS root directory.
	 *
	 * @param hlsRoot Absolute root directory containing camera HLS output.
	 */
	constructor(hlsRoot) {
		if (typeof hlsRoot !== 'string' || !path.isAbsolute(hlsRoot)) {
			throw new Error('Ungueltiges HLS-Hauptverzeichnis');
		}

		this.hlsRoot = path.resolve(hlsRoot);
	}

	/**
	 * Inspects the HLS output associated with a camera.
	 * Validates the camera identifier and rejects symbolic links.
	 * An optional minimum modification time supports freshness checks.
	 *
	 * @param cameraId Camera identifier.
	 * @param options Inspection options, including minMtimeMs.
	 * @returns Readiness information or a reason why playback is not ready.
	 */
	inspect(cameraId, options = {}) {
		if (
			typeof cameraId !== 'string' ||
			!/^[A-Za-z0-9_.-]+$/.test(cameraId) ||
			cameraId === '.' ||
			cameraId === '..'
		) {
			throw new Error('Ungueltige Kamera-Kennung');
		}

		const directory = path.join(this.hlsRoot, cameraId);
		const playlist = path.join(directory, 'index.m3u8');

		const minMtimeMs = options.minMtimeMs;

		if (minMtimeMs !== undefined && (!Number.isFinite(minMtimeMs) || minMtimeMs < 0)) {
			throw new Error('IMMI_HLS_INVALID_START_TIME');
		}

		const notReady = reason => ({
			ready: false,
			reason,
		});

		try {
			// Symlinks in HLS-Root, Kamera-Verzeichnis
			// und Playlist nicht zulassen.
			for (const candidate of [this.hlsRoot, directory, playlist]) {
				if (fs.lstatSync(candidate).isSymbolicLink()) {
					return notReady('SYMLINK');
				}
			}

			if (
				fs.realpathSync(this.hlsRoot) !== this.hlsRoot ||
				fs.realpathSync(directory) !== directory ||
				fs.realpathSync(playlist) !== playlist
			) {
				return notReady('SYMLINK');
			}

			if (!fs.statSync(playlist).isFile()) {
				return notReady('PLAYLIST_INVALID');
			}

			if (minMtimeMs !== undefined && fs.statSync(playlist).mtimeMs < minMtimeMs) {
				return notReady('STALE_PLAYLIST');
			}

			// Zeitstempel deutlich in der Zukunft sind kein
			// Nachweis fuer Daten aus diesem Startvorgang.
			if (minMtimeMs !== undefined && fs.statSync(playlist).mtimeMs > Date.now() + 2000) {
				return notReady('FUTURE_PLAYLIST');
			}

			const contents = fs.readFileSync(playlist, 'utf8');

			if (!contents.startsWith('#EXTM3U')) {
				return notReady('PLAYLIST_INVALID');
			}

			const segments = contents
				.split(/\r?\n/)
				.map(line => line.trim())
				.filter(line => line && !line.startsWith('#'));

			if (segments.length === 0) {
				return notReady('NO_SEGMENT');
			}

			// Nur lokale, einfache Dateinamen zulassen.
			// Keine URLs, Pfadangaben oder Traversal.
			for (const name of segments) {
				if (!/^[A-Za-z0-9_.-]+\.ts$/.test(name) || name.includes('..')) {
					return notReady('SEGMENT_PATH_INVALID');
				}
			}

			for (const name of segments) {
				const file = path.join(directory, name);

				if (fs.lstatSync(file).isSymbolicLink()) {
					return notReady('SYMLINK');
				}

				if (fs.realpathSync(file) !== file) {
					return notReady('SYMLINK');
				}

				const stat = fs.statSync(file);

				if (minMtimeMs !== undefined && stat.mtimeMs < minMtimeMs) {
					return notReady('STALE_SEGMENT');
				}

				if (minMtimeMs !== undefined && stat.mtimeMs > Date.now() + 2000) {
					return notReady('FUTURE_SEGMENT');
				}

				if (!stat.isFile() || stat.size === 0) {
					return notReady('SEGMENT_EMPTY');
				}

				// Tatsächlichen Lesezugriff prüfen.
				fs.accessSync(file, fs.constants.R_OK);
			}

			fs.accessSync(playlist, fs.constants.R_OK);

			return {
				ready: true,
				reason: 'READY',
				segmentCount: segments.length,
			};
		} catch (error) {
			if (error.code === 'ENOENT') {
				return notReady('FILE_MISSING');
			}

			if (error.code === 'EACCES') {
				return notReady('ACCESS_DENIED');
			}

			return notReady('READ_ERROR');
		}
	}

	/**
	 * Polls camera HLS readiness until it becomes ready or the deadline expires.
	 *
	 * @param cameraId Camera identifier.
	 * @param options Polling options, including timeout, interval and freshness.
	 * @returns Readiness information or timeout information with the last reason.
	 */
	async waitForReady(cameraId, options = {}) {
		const timeoutMs = options.timeoutMs ?? 10000;
		const intervalMs = options.intervalMs ?? 100;

		if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(intervalMs) || intervalMs <= 0) {
			throw new Error('Ungueltige Warteparameter');
		}

		const deadline = Date.now() + timeoutMs;

		while (true) {
			const result = this.inspect(cameraId, {
				minMtimeMs: options.minMtimeMs,
			});

			if (result.ready) {
				return result;
			}

			if (Date.now() >= deadline) {
				return {
					ready: false,
					reason: 'TIMEOUT',
					lastReason: result.reason,
				};
			}

			await delay(Math.min(intervalMs, deadline - Date.now()));
		}
	}
}

module.exports = ImmiHlsReadiness;
