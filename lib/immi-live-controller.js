'use strict';

/**
 * Coordinates IMMI process startup and HLS readiness.
 * Tracks pending starts and supports their cancellation.
 */
class ImmiLiveController {
	/**
	 * Initializes the controller with validated process and readiness dependencies.
	 *
	 * @param manager IMMI process management dependency.
	 * @param readiness HLS readiness inspection dependency.
	 */
	constructor(manager, readiness) {
		if (
			!manager ||
			typeof manager.startWithSession !== 'function' ||
			typeof manager.stop !== 'function' ||
			typeof manager.isRunning !== 'function' ||
			!readiness ||
			typeof readiness.waitForReady !== 'function'
		) {
			throw new Error('Ungueltige Controller-Abhaengigkeiten');
		}

		this.manager = manager;
		this.readiness = readiness;
		this.pendingStarts = new Map();
	}

	/**
	 * Starts an IMMI session and coordinates its playback readiness.
	 * Rejects duplicate pending starts for the same camera.
	 *
	 * @param cameraId Camera identifier.
	 * @param options Session startup and readiness options.
	 * @returns Result of the coordinated IMMI startup.
	 */
	async start(cameraId, options = {}) {
		const timeoutMs = options.timeoutMs ?? 10000;

		if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
			throw new Error('Ungueltiger Timeout');
		}

		if (this.pendingStarts.has(cameraId)) {
			throw new Error('IMMI_START_ALREADY_PENDING');
		}

		// Der IMMI-Hauptprozess wird synchron angefordert.
		const startTimestampMs = Date.now();
		const child = this.manager.startWithSession(cameraId, options);

		let cancelStart;
		const cancelled = new Promise(resolve => {
			cancelStart = () =>
				resolve({
					ready: false,
					reason: 'CANCELLED',
				});
		});

		const entry = {
			child,
			cancelled: false,
			cancelStart,
		};

		this.pendingStarts.set(cameraId, entry);

		let onExit;
		let onError;

		const exited = new Promise(resolve => {
			onExit = () =>
				resolve({
					ready: false,
					reason: 'PROCESS_EXITED',
				});

			onError = () =>
				resolve({
					ready: false,
					reason: 'PROCESS_ERROR',
				});

			child.once('exit', onExit);
			child.once('close', onExit);
			child.once('error', onError);
		});

		try {
			const result = await Promise.race([
				Promise.resolve().then(() =>
					this.readiness.waitForReady(cameraId, {
						timeoutMs,
						intervalMs: 100,
						minMtimeMs: startTimestampMs,
					}),
				),
				exited,
				cancelled,
			]);

			if (entry.cancelled) {
				return {
					ready: false,
					reason: 'CANCELLED',
				};
			}

			if (
				!result?.ready ||
				!this.manager.isRunning(cameraId) ||
				(child.exitCode !== null && child.exitCode !== undefined)
			) {
				if (!(await this.stopAfterFailure2514(cameraId))) {
					return { ready: false, reason: 'PROCESS_STOP_UNCONFIRMED' };
				}

				return {
					ready: false,
					reason: result?.ready ? 'PROCESS_NOT_RUNNING' : result?.reason || 'START_FAILED',
					lastReason: [
						'FILE_MISSING',
						'SYMLINK',
						'PLAYLIST_INVALID',
						'STALE_PLAYLIST',
						'FUTURE_PLAYLIST',
						'NO_SEGMENT',
						'SEGMENT_PATH_INVALID',
						'STALE_SEGMENT',
						'FUTURE_SEGMENT',
						'SEGMENT_EMPTY',
						'ACCESS_DENIED',
						'READ_ERROR',
					].includes(result?.lastReason)
						? result.lastReason
						: undefined,
				};
			}

			return {
				ready: true,
				reason: 'READY',
				segmentCount: result.segmentCount,
			};
		} catch {
			if (!entry.cancelled && !(await this.stopAfterFailure2514(cameraId))) {
				return { ready: false, reason: 'PROCESS_STOP_UNCONFIRMED' };
			}

			return {
				ready: false,
				reason: entry.cancelled ? 'CANCELLED' : 'START_FAILED',
			};
		} finally {
			child.removeListener('exit', onExit);
			child.removeListener('close', onExit);
			child.removeListener('error', onError);

			if (this.pendingStarts.get(cameraId) === entry) {
				this.pendingStarts.delete(cameraId);
			}
		}
	}

	/**
	 * Awaits termination after a failed startup.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Whether termination completed.
	 */
	async stopAfterFailure2514(cameraId) {
		try {
			await this.manager.stop(cameraId);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Cancels a pending camera startup and awaits process termination.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Result reported by the process manager.
	 */
	async stop(cameraId) {
		const entry = this.pendingStarts.get(cameraId);

		if (entry && !entry.cancelled) {
			entry.cancelled = true;
			entry.cancelStart();
		}

		return this.manager.stop(cameraId);
	}
}

module.exports = ImmiLiveController;
