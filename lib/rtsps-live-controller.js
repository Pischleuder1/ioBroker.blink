'use strict';

const { parseLocation, resolvePublicAddress } = require('./blink-rtsps-endpoint');

/**
 * Coordinates RTSPS process startup, endpoint resolution and HLS readiness.
 */
class RtspsLiveController {
	/**
	 * Initializes the controller with its required lifecycle and readiness dependencies.
	 *
	 * @param manager RTSPS process management dependency.
	 * @param readiness HLS readiness dependency.
	 * @param options Controller configuration and address resolver override.
	 */
	constructor(manager, readiness, options = {}) {
		if (
			!manager ||
			typeof manager.start !== 'function' ||
			typeof manager.stop !== 'function' ||
			typeof manager.waitForExit !== 'function' ||
			typeof manager.isRunning !== 'function' ||
			!readiness ||
			typeof readiness.waitForReady !== 'function'
		) {
			throw new Error('RTSPS_CONTROLLER_INVALID_DEPENDENCIES');
		}

		this.manager = manager;
		this.readiness = readiness;

		this.resolveAddress = options.resolveAddress || resolvePublicAddress;

		this.pendingStarts = new Map();
	}

	/**
	 * Coordinates a camera-specific RTSPS startup and rejects concurrent starts.
	 *
	 * @param cameraId Camera identifier.
	 * @param options Session location and startup timing options.
	 * @returns Coordinated startup result.
	 */
	async start(cameraId, options = {}) {
		if (typeof cameraId !== 'string' || !/^[0-9]{1,20}$/.test(cameraId)) {
			throw new Error('RTSPS_INVALID_CAMERA');
		}

		if (this.pendingStarts.has(cameraId) || this.manager.isRunning(cameraId)) {
			throw new Error('RTSPS_ALREADY_STARTED');
		}

		const timeoutMs = options.timeoutMs ?? 30000;

		if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
			throw new Error('RTSPS_INVALID_TIMEOUT');
		}

		const endpoint = parseLocation(options.location);

		/**
		 * Creates a pending stream start entry.
		 *
		 * @param {(() => void) | null} cancel Cancellation callback.
		 */
		function createPendingStartEntry(cancel) {
			return {
				cancelled: false,
				spawned: false,
				cancel,
			};
		}

		const entry = createPendingStartEntry(null);

		const cancellation = new Promise(resolve => {
			entry.cancel = () => {
				entry.cancelled = true;

				resolve({
					cancelled: true,
				});
			};
		});

		this.pendingStarts.set(cameraId, entry);

		try {
			const resolved = await Promise.race([
				Promise.resolve()
					.then(() => this.resolveAddress(endpoint.hostname))
					.then(address => ({ address })),

				cancellation,
			]);

			if (entry.cancelled || resolved.cancelled) {
				throw new Error('RTSPS_START_CANCELLED');
			}

			const started = this.manager.start(cameraId, {
				location: options.location,
				address: resolved.address,
			});

			entry.spawned = true;

			const result = await Promise.race([
				this.readiness.waitForReady(cameraId, {
					timeoutMs,
					intervalMs: 100,
					minMtimeMs: started.startedAt,
				}),

				this.manager.waitForExit(cameraId).then(() => ({
					ready: false,
					reason: 'WORKER_EXITED',
				})),

				cancellation,
			]);

			if (entry.cancelled || result.cancelled) {
				throw new Error('RTSPS_START_CANCELLED');
			}

			if (result.ready !== true || !this.manager.isRunning(cameraId)) {
				const reason = String(result.reason || 'WORKER_EXITED');

				throw new Error(`RTSPS_STREAM_NOT_READY_${/^[A-Z0-9_]{1,60}$/.test(reason) ? reason : 'UNKNOWN'}`);
			}

			return {
				ready: true,
				startedAt: started.startedAt,
				directory: started.directory,
			};
		} catch (error) {
			if (entry.spawned) {
				await this.manager.stop(cameraId);
			}

			throw error;
		} finally {
			if (this.pendingStarts.get(cameraId) === entry) {
				this.pendingStarts.delete(cameraId);
			}
		}
	}

	/**
	 * Cancels pending startup and requests termination of the camera process.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Result reported by the process manager.
	 */
	async stop(cameraId) {
		const entry = this.pendingStarts.get(cameraId);

		if (entry) {
			entry.cancel();
		}

		return this.manager.stop(cameraId);
	}

	/**
	 * Cancels pending starts and awaits the process manager stop operation.
	 */
	async stopAll() {
		for (const entry of this.pendingStarts.values()) {
			entry.cancel();
		}

		await this.manager.stopAll();
	}

	/**
	 * Queries the process manager for the camera running state.
	 *
	 * @param cameraId Camera identifier.
	 * @returns Whether the manager reports an active camera process.
	 */
	isRunning(cameraId) {
		return this.manager.isRunning(cameraId);
	}
}

module.exports = RtspsLiveController;
