'use strict';
/*
 * Created with @iobroker/create-adapter v3.1.2
 */

// These deadlines must settle pending account checks even during adapter unload.
const deadlines = require('node:timers');
const utils = require('@iobroker/adapter-core');
const { resolveInstancePaths } = require('./lib/instance-paths');
const { checkHostInstanceResources } = require('./lib/instance-directory-conflicts');
const { resolveInstancePorts, HLS_INSTANCE_HEADER, getHlsInstanceIdentity } = require('./lib/instance-ports');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const { createBlinkApi } = require('./lib/blink-api');
const { createMotionCoordinator } = require('./lib/dunlin/motion-coordinator');
const { createInstanceDebugLogger } = require('./lib/instance-debug');
const { createInstanceSessionCache } = require('./lib/instance-session-cache');
const { createPendingLoginCache } = require('./lib/instance-pending-login-cache');
const { createDatabaseAuthCache } = require('./lib/instance-database-auth-cache');
const {
	migrateFileAuthCaches,
	consumeAuthReset,
	retireMigratedFileAuthCaches,
} = require('./lib/instance-auth-cache-migration');
const { MjpegServer } = require('./lib/mjpeg-server');

class BlinkAdapter extends utils.Adapter {
	constructor(options = {}) {
		super({ ...options, name: 'blink' });
		this.blinkApi2266 = createBlinkApi();
		this.on('ready', this.onReady.bind(this));
		this.on('stateChange', this.onStateChange.bind(this));
		this.on('unload', this.onUnload.bind(this));

		this.pollTimer = null;
		this.liveTimer = null;
		this.liveInProgress = false;
		this.liveSnapshotCursor = 0;
		this.videoSyncInProgress = false;
		this.videoCheckCooldownMs = 25 * 1000;
		this.lastVideoCheckByDevId = new Map();
		this.lastMotionNotifyByDevId = new Map();
		this.lastLiveSnapshotBusyInfoByDevId = new Map();
		this.liveSnapshotBusyInfoIntervalMs = 10 * 60 * 1000;
		this.motionSnapshotBackfillAttempted = new Set();
		this.videoBusyUntilByDevId = new Map();
		this.historySyncInProgressByDevId = new Set();
		this.corruptCloudClipUntil = new Map();
		this.corruptCloudClipCooldownMs = 24 * 60 * 60 * 1000;
		this.videoBusyCooldownMs = 2 * 60 * 1000;
		this.localStorageBusyCooldownMs = 2 * 60 * 1000;
		this.localStorageBusyUntilBySyncId = new Map();
		this.camerasById = new Map();
		this.dunlinMotionCoordinator = createMotionCoordinator();
		this.syncById = new Map();
		this.session = null;
		this.liveSessionContinuity2512 = new WeakMap();
		this.loginFailureCount = 0;
		this.loginBlocked = false;
		this.loginCacheBlocked = false;
		this.loginRateLimitUntil = 0;
		this.loginRateLimitMessage = '';
		this.login2faRequired = false;
		this.login2faMessage = '';
		this.maxLoginFailures = 3;
		this.mjpegServer = null;
		this.mjpegStatusTimer = null;
		this.mjpegStart2290 = null;
		this.mjpegStop2290 = null;
		this.mjpegStartingServer2290 = null;
		this.mjpegUnloading2290 = false;
		this.mjpegStatusWrites2290 = new Set();

		// Neues Gerüst für echten 30s-Livestream (später Blink-App-Liveview / RTSP/HLS)
		this.liveSessions = new Map();
		this.liveStartGeneration = new Map();
		this.liveActiveStateWrites = new Map();
		this.liveStopTimers = new Map();
		this.liveProcesses = new Map();
		this.hlsServer = null;
		this.sessionAutoClearTried = false;
	}

	isCredentialError(err) {
		const msg = String(err?.message || err || '').toLowerCase();

		return (
			msg.includes('invalid_user_credentials') ||
			msg.includes('invalid user credentials') ||
			msg.includes('unauthorized') ||
			msg.includes('http 401') ||
			msg.includes('401')
		);
	}

	isUnauthorizedSessionError(err) {
		const msg = String(err?.message || err || '').toLowerCase();
		const code = String(err?.code ?? '').toLowerCase();

		return (
			code === '101' ||
			msg.includes('http 401') ||
			msg.includes('unauthorized access') ||
			msg.includes('"code":101') ||
			msg.includes('code 101') ||
			msg.includes('code:101')
		);
	}

	// LiveView continuity is separate from the per-poll session object.
	// Never reuse the object itself: its camera caches are poll-local.
	liveAuthenticationMatches2512(first, second, email) {
		if (
			!first ||
			!second ||
			first.email !== email ||
			typeof email !== 'string' ||
			!email.trim() ||
			!Number.isFinite(first.expiresAt) ||
			first.expiresAt <= Date.now() ||
			(first.refreshToken !== null && (typeof first.refreshToken !== 'string' || !first.refreshToken))
		) {
			return false;
		}

		const required = ['accessToken', 'apiHost', 'hardwareId'];

		if (required.some(key => typeof first[key] !== 'string' || !first[key].trim())) {
			return false;
		}

		const fields = [...required, 'email', 'refreshToken', 'expiresAt'];

		return (
			fields.every(key => first[key] === second[key]) &&
			(first._accountId == null || second._accountId == null || first._accountId === second._accountId)
		);
	}

	liveSessionMatches2512(expected, current, email) {
		if (!expected || !current) {
			return false;
		}

		if (expected === current) {
			return true;
		}

		const identity = this.liveSessionContinuity2512.get(expected);

		return (
			identity !== undefined &&
			this.liveSessionContinuity2512.get(current) === identity &&
			this.liveAuthenticationMatches2512(expected, current, email)
		);
	}

	async connectAndPollOnce(email, password, pin) {
		if (this.mjpegUnloading2290) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}
		const previous = this.session;
		const api = this.blinkApi2266;
		const next = await this.getBlinkSessionSafe(email, password, pin);
		if (this.mjpegUnloading2290) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}
		const current = this.session;

		if (
			this.cfg?.email === email &&
			this.blinkApi2266 === api &&
			!this.isAdapterUnloading2414() &&
			this.liveSessionMatches2512(previous, current, email) &&
			this.liveAuthenticationMatches2512(current, next, email)
		) {
			const identity = this.liveSessionContinuity2512.get(current) || {};
			this.liveSessionContinuity2512.set(current, identity);
			this.liveSessionContinuity2512.set(next, identity);
		}

		this.session = next;
		await this.pollOnce();
		this.sessionAutoClearTried = false;
	}

	async connectAndPollWithSessionRecovery(email, password, pin, context) {
		try {
			await this.connectAndPollOnce(email, password, pin);
			return;
		} catch (err) {
			if (this.mjpegUnloading2290) {
				throw err;
			}
			if (!this.isUnauthorizedSessionError(err) || this.sessionAutoClearTried) {
				throw err;
			}

			this.sessionAutoClearTried = true;
			this.session = null;
			await this.blinkApi2266.clearSession(email);
			this.log.warn(
				`${context} failed with HTTP 401/code 101. Cached Blink session may be expired or invalid. ` +
					'Clearing session cache once and retrying.',
			);

			await this.connectAndPollOnce(email, password, pin);
		}
	}

	isLogin2faRequiredError(err) {
		const msg = String(err?.message || err || '').toLowerCase();
		return (
			err?.code === 'NEED_2FA' ||
			msg.includes('tsv/2fa erforderlich') ||
			msg.includes('2fa/pin erforderlich') ||
			(msg.includes('http 202') && msg.includes('tsv_methods'))
		);
	}

	isLoginRateLimitError(err) {
		const msg = String(err?.message || err || '').toLowerCase();
		const body = err?.body && typeof err.body === 'object' ? err.body : null;
		const bodyCause = String(body?.error_cause || body?.error || '').toLowerCase();
		const bodyDescription = String(body?.error_description || body?.message || '').toLowerCase();

		return (
			err?.code === 'BLINK_2FA_RATE_LIMIT' ||
			err?.statusCode === 429 ||
			msg.includes('2fa_rate_limit_exceeded') ||
			msg.includes('2fa rate limit exceeded') ||
			msg.includes('2fa-rate-limit') ||
			(msg.includes('http 429') && msg.includes('too_many_requests')) ||
			bodyCause.includes('2fa_rate_limit_exceeded') ||
			bodyDescription.includes('2fa rate limit')
		);
	}

	getLoginRateLimitWaitMs(err) {
		const body = err?.body && typeof err.body === 'object' ? err.body : null;
		let sec = Number(err?.nextTimeInSecs || body?.next_time_in_secs);

		if (!Number.isFinite(sec) || sec <= 0) {
			const msg = String(err?.message || err || '');
			const m = msg.match(/"next_time_in_secs"\s*:\s*(\d+)/) || msg.match(/next_time_in_secs[^0-9]+(\d+)/i);
			sec = m ? Number(m[1]) : 600;
		}

		return Math.max(60, Math.ceil(sec)) * 1000;
	}

	getLoginRateLimitRemainingMs() {
		const until = this.loginRateLimitUntil || 0;
		if (!until) {
			return 0;
		}

		const remaining = until - Date.now();
		if (remaining <= 0) {
			this.loginRateLimitUntil = 0;
			this.loginRateLimitMessage = '';
			this.log.info('Blink 2FA rate limit expired, login will be retried on the next poll.');
			return 0;
		}

		return remaining;
	}

	formatLoginRateLimitMessage(remainingMs) {
		const retryAt = new Date(Date.now() + remainingMs).toISOString();
		return `Blink 2FA rate limit is active. Login is paused for another ${Math.ceil(remainingMs / 1000)}s until ${retryAt}.`;
	}

	stopLoginRelatedTimers() {
		if (this.pollTimer) {
			this.clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		if (this.liveTimer) {
			this.clearTimeout(this.liveTimer);
			this.liveTimer = null;
		}
	}

	async clearStoredPinAfterSuccessfulLogin() {
		try {
			await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
				native: { pin: '' },
			});

			if (this.config) {
				this.config.pin = '';
			}
			if (this.cfg) {
				this.cfg.pin = '';
			}

			this.log.info('Blink 2FA/PIN was removed from the adapter configuration after a successful login.');
		} catch (e) {
			this.log.warn(
				`Blink login was successful, but the 2FA/PIN could not be removed from the adapter configuration automatically. ` +
					`Please remove the PIN manually: ${e?.message || e}`,
			);
		}
	}

	async getBlinkSessionSafe(email, password, pin) {
		if (this.mjpegUnloading2290) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}
		if (this.loginCacheBlocked) {
			throw Object.assign(
				new Error(
					'Secure Blink session cache is unavailable. Restart the adapter after resolving the cache problem.',
				),
				{ code: 'BLINK_SESSION_CACHE_FAILED' },
			);
		}

		if (this.loginBlocked) {
			throw new Error(
				`Blink login was blocked after ${this.loginFailureCount} failed attempts. ` +
					`Please check the credentials and restart the adapter.`,
			);
		}

		if (this.login2faRequired) {
			const err = Object.assign(
				new Error(
					this.login2faMessage ||
						'Blink 2FA/TSV code is required. Enter the code in the adapter configuration and restart the adapter.',
				),
				{
					code: 'LOGIN_2FA_REQUIRED_ACTIVE',
				},
			);
			throw err;
		}

		const rateLimitRemainingMs = this.getLoginRateLimitRemainingMs();
		if (rateLimitRemainingMs > 0) {
			const err = Object.assign(new Error(this.formatLoginRateLimitMessage(rateLimitRemainingMs)), {
				code: 'LOGIN_RATE_LIMIT_ACTIVE',
				retryAt: this.loginRateLimitUntil,
			});
			throw err;
		}

		// INSTANCE_ACCOUNT_SESSION_CHECK_2303
		await this.assertAccountAvailable2303(email);
		if (this.mjpegUnloading2290) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}

		try {
			const session = await this.blinkApi2266.getSession(email, password, pin);
			if (this.mjpegUnloading2290) {
				throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
			}
			this.loginFailureCount = 0;
			this.loginBlocked = false;
			this.login2faRequired = false;
			this.login2faMessage = '';

			if (String(pin || '').trim()) {
				await this.clearStoredPinAfterSuccessfulLogin();
			}

			return session;
		} catch (err) {
			if (this.mjpegUnloading2290) {
				throw err;
			}
			if (err?.code === 'BLINK_SESSION_CACHE_FAILED') {
				this.loginCacheBlocked = true;
				this.session = null;
				this.stopLoginRelatedTimers();
				this.setState('info.connection', false, true);

				this.log.error(
					'Secure Blink session cache operation failed. Automatic authentication has been stopped until restart.',
				);

				throw err;
			}

			if (this.isLoginRateLimitError(err)) {
				const waitMs = this.getLoginRateLimitWaitMs(err);
				this.loginRateLimitUntil = Date.now() + waitMs;
				this.loginRateLimitMessage = err?.message || 'Blink 2FA rate limit is active.';
				this.session = null;
				this.setState('info.connection', false, true);

				this.log.warn(
					`Blink 2FA rate limit detected. Further login attempts are blocked locally until ` +
						`${new Date(this.loginRateLimitUntil).toISOString()}. ` +
						`Reason: ${err?.message || err}`,
				);

				err.code = err.code || 'BLINK_2FA_RATE_LIMIT';
				err.retryAt = this.loginRateLimitUntil;
				throw err;
			}

			if (this.isLogin2faRequiredError(err)) {
				this.login2faRequired = true;
				this.login2faMessage = err?.message || 'Blink 2FA/TSV code required.';
				this.session = null;
				this.setState('info.connection', false, true);

				this.log.warn(
					`${this.login2faMessage} No further Blink login attempts will be sent until the adapter is restarted. ` +
						`Enter the code and restart the adapter.`,
				);

				err.code = err.code || 'NEED_2FA';
				throw err;
			}

			if (this.isCredentialError(err)) {
				this.loginFailureCount += 1;

				this.log.warn(
					`Blink login failed (${this.loginFailureCount}/${this.maxLoginFailures}): ${err?.message || err}`,
				);

				if (this.loginFailureCount >= this.maxLoginFailures) {
					this.loginBlocked = true;
					this.session = null;
					this.stopLoginRelatedTimers();
					this.setState('info.connection', false, true);
					this.log.error(
						`Blink login was stopped after ${this.maxLoginFailures} failed attempts. ` +
							`No further login attempts will be started to avoid a Blink lockout. ` +
							`Please check email/password/PIN and restart the adapter.`,
					);
				}
			}

			throw err;
		}
	}

	isBlinkSystemBusyError(err) {
		const msg = String(err?.message || err || '').toLowerCase();

		return (
			msg.includes('system is busy') ||
			msg.includes('http 409') ||
			msg.includes('status 409') ||
			msg.includes('"code":307') ||
			msg.includes('code 307') ||
			msg.includes('code=307')
		);
	}

	getVideoBusyRemainingMs(devId) {
		const until = this.videoBusyUntilByDevId.get(devId) || 0;
		if (!until) {
			return 0;
		}
		const remaining = until - Date.now();
		if (remaining <= 0) {
			this.videoBusyUntilByDevId.delete(devId);
			return 0;
		}
		return remaining;
	}

	isVideoBusyCooldownActive(devId) {
		return this.getVideoBusyRemainingMs(devId) > 0;
	}

	async markVideoBusy(devId, cam, err) {
		const until = Date.now() + this.videoBusyCooldownMs;
		this.videoBusyUntilByDevId.set(devId, until);

		const retryAt = new Date(until).toISOString();
		const msg = `System is busy, retry after ${retryAt}`;

		try {
			await this.setStateAsync(`cameras.${devId}.video.ready`, false, true);
			await this.setStateAsync(`cameras.${devId}.video.lastError`, msg, true);
		} catch (stateErr) {
			this.log.debug(
				`Video busy state could not be set (${cam?.name || devId}): ${stateErr?.message || stateErr}`,
			);
		}

		this.log.info(`Video download paused for ${cam?.name || devId}: ${msg} (${err?.message || err})`);
	}

	async writeVideoBusyCooldownState(devId, cam) {
		const until = this.videoBusyUntilByDevId.get(devId) || 0;
		if (!until) {
			return;
		}

		const retryAt = new Date(until).toISOString();
		const msg = `System is busy cooldown active until ${retryAt}`;

		await this.setStateAsync(`cameras.${devId}.video.ready`, false, true);
		await this.setStateAsync(`cameras.${devId}.video.lastError`, msg, true);

		this.log.info(`Video download still paused for ${cam?.name || devId}: ${msg}`);
	}

	isUsableFile(file) {
		try {
			if (!file) {
				return false;
			}
			const st = fs.statSync(file);
			return st.isFile() && st.size > 0;
		} catch {
			return false;
		}
	}

	fileSize(file) {
		try {
			return fs.statSync(file).size || 0;
		} catch {
			return 0;
		}
	}

	getLocalStorageBusyRemainingMs(syncId) {
		const key = String(syncId || '');
		if (!key) {
			return 0;
		}

		const until = this.localStorageBusyUntilBySyncId.get(key) || 0;
		if (!until) {
			return 0;
		}

		const remaining = until - Date.now();
		if (remaining <= 0) {
			this.localStorageBusyUntilBySyncId.delete(key);
			this.log.info(`Local Storage/USB cooldown expired for sync module ${key}, will retry on the next fetch.`);
			return 0;
		}

		return remaining;
	}

	isLocalStorageBusyCooldownActive(syncId) {
		return this.getLocalStorageBusyRemainingMs(syncId) > 0;
	}

	markLocalStorageBusy(syncId, networkId, err) {
		const key = String(syncId || '');
		if (!key) {
			return;
		}

		const until = Date.now() + this.localStorageBusyCooldownMs;
		this.localStorageBusyUntilBySyncId.set(key, until);

		const retryAt = new Date(until).toISOString();
		this.log.info(
			`Local Storage/USB paused for sync module ${key}` +
				`${networkId ? ` network_id=${networkId}` : ''}: System is busy, retry after ${retryAt} (${err?.message || err})`,
		);
	}

	nameVariants(value) {
		const raw = String(value || '')
			.trim()
			.toLowerCase()
			.replace(/\s+/g, ' ');
		if (!raw) {
			return new Set();
		}

		const german = raw.replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');

		const folded = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
		const compact = raw.replace(/[^a-z0-9]/g, '');
		const germanCompact = german.replace(/[^a-z0-9]/g, '');
		const foldedCompact = folded.replace(/[^a-z0-9]/g, '');

		return new Set([raw, german, folded, compact, germanCompact, foldedCompact].filter(Boolean));
	}

	namesMatch(a, b) {
		const av = this.nameVariants(a);
		const bv = this.nameVariants(b);

		for (const v of av) {
			if (bv.has(v)) {
				return true;
			}
		}

		return false;
	}

	getClipCameraIds(clip) {
		const values = [
			clip?.camera_id,
			clip?.cameraId,
			clip?.device_id,
			clip?.deviceId,
			clip?.device,
			clip?.camera?.id,
			clip?.camera?.camera_id,
			clip?.metadata?.camera_id,
			clip?.metadata?.device_id,
		];

		return values.filter(v => v !== null && v !== undefined && v !== '').map(v => String(v));
	}

	getClipCameraNames(clip) {
		const values = [
			clip?.camera_name,
			clip?.cameraName,
			clip?.device_name,
			clip?.deviceName,
			clip?.camera?.name,
			clip?.metadata?.camera_name,
			clip?.metadata?.device_name,
		];

		return values.filter(v => v !== null && v !== undefined && v !== '').map(v => String(v));
	}

	getClipId(clip) {
		return String(
			clip?.id || clip?.clip_id || clip?.clipId || clip?.video_id || clip?.videoId || clip?.media_id || '',
		);
	}

	getClipTimestamp(clip) {
		return String(
			clip?.created_at ||
				clip?.createdAt ||
				clip?.timestamp ||
				clip?.time ||
				clip?.date ||
				clip?.updated_at ||
				'',
		);
	}

	isClipForCamera(clip, cam) {
		const camId = String(cam?.id || '');
		if (camId) {
			const clipIds = this.getClipCameraIds(clip);
			if (clipIds.some(id => id === camId)) {
				return true;
			}
		}

		const camName = String(cam?.name || '');
		if (!camName) {
			return false;
		}

		const clipNames = this.getClipCameraNames(clip);
		return clipNames.some(name => this.namesMatch(name, camName));
	}

	sortClipsNewestFirst(clips) {
		return [...(clips || [])].sort((a, b) => {
			const ta = Date.parse(this.getClipTimestamp(a)) || 0;
			const tb = Date.parse(this.getClipTimestamp(b)) || 0;
			return tb - ta;
		});
	}

	findLocalClipsForCamera(localManifest, cam) {
		const clips = Array.isArray(localManifest?.clips) ? localManifest.clips : [];
		return this.sortClipsNewestFirst(clips.filter(clip => this.isClipForCamera(clip, cam)));
	}

	logLocalStorageNames(localManifest, cam, syncId) {
		const clips = Array.isArray(localManifest?.clips) ? localManifest.clips : [];
		const names = [...new Set(clips.flatMap(clip => this.getClipCameraNames(clip)).filter(Boolean))].slice(0, 20);

		const ids = [...new Set(clips.flatMap(clip => this.getClipCameraIds(clip)).filter(Boolean))].slice(0, 20);

		this.log.debug(
			`Local Storage: no clips matching "${cam?.name || ''}" id=${cam?.id || ''} sync=${syncId || ''}. ` +
				`manifest cameras: names=[${names.join(', ')}], ids=[${ids.join(', ')}]`,
		);
	}

	/**
	 * @param {string|number} networkId - Network-ID.
	 * @param {string|number|null|undefined} syncId - Sync-Modul-ID.
	 * @param {Map<string, object|null>|null} [manifestCacheBySyncId] - Gemeinsamer Manifest-Cache des Synchronisationslaufs.
	 */
	async getLocalStorageManifestCached(networkId, syncId, manifestCacheBySyncId = null) {
		if (this.mjpegUnloading2290) {
			return null;
		}
		if (!syncId) {
			return null;
		}

		const key = String(syncId);
		if (manifestCacheBySyncId && manifestCacheBySyncId.has(key)) {
			return manifestCacheBySyncId.get(key);
		}

		if (this.isLocalStorageBusyCooldownActive(key)) {
			if (manifestCacheBySyncId) {
				manifestCacheBySyncId.set(key, null);
			}
			return null;
		}

		try {
			const manifest = await this.requestAccountVideo2309(
				'getLocalStorageClips',
				this.session,
				networkId,
				syncId,
			);
			if (this.mjpegUnloading2290) {
				return null;
			}
			if (manifestCacheBySyncId) {
				manifestCacheBySyncId.set(key, manifest);
			}
			return manifest;
		} catch (e) {
			if (this.mjpegUnloading2290) {
				return null;
			}
			if (this.isBlinkSystemBusyError(e)) {
				this.markLocalStorageBusy(key, networkId, e);
				if (manifestCacheBySyncId) {
					manifestCacheBySyncId.set(key, null);
				}
				return null;
			}

			this.log.debug(`Local Storage manifest not available (sync ${syncId}): ${e?.message || e}`);

			if (manifestCacheBySyncId) {
				manifestCacheBySyncId.set(key, null);
			}
			return null;
		}
	}

	/**
	 * @param {object} cam - Kamera-Objekt.
	 * @param {Map<string, object|null>|null} [manifestCacheBySyncId] - Gemeinsamer Manifest-Cache des Synchronisationslaufs.
	 */
	async getLatestLocalClipForCamera(cam, manifestCacheBySyncId = null) {
		const syncId = this.findSyncIdForNetwork(cam?.network_id);
		if (!syncId) {
			return null;
		}

		const localManifest = await this.getLocalStorageManifestCached(cam.network_id, syncId, manifestCacheBySyncId);
		if (!localManifest) {
			return null;
		}

		const matches = this.findLocalClipsForCamera(localManifest, cam);
		if (!matches.length) {
			this.logLocalStorageNames(localManifest, cam, syncId);
			return { syncId, localManifest, localClip: null };
		}

		return {
			syncId,
			localManifest,
			localClip: matches[0],
		};
	}

	/**
	 * @param {object} cam - Kamera-Objekt.
	 * @param {string} devId - Device-ID.
	 * @param {string} file - Zieldatei.
	 * @param {Map<string, object|null>|null} [manifestCacheBySyncId] - Gemeinsamer Manifest-Cache des Synchronisationslaufs.
	 */
	async downloadNewestVideoLocalFirst(cam, devId, file, manifestCacheBySyncId = null) {
		const local = await this.getLatestLocalClipForCamera(cam, manifestCacheBySyncId);
		if (local?.localClip) {
			const clipId = this.getClipId(local.localClip);
			try {
				const res = await this.requestAccountVideo2309(
					'downloadLocalClip',
					this.session,
					cam.network_id,
					local.syncId,
					local.localManifest.manifestId,
					clipId,
					file,
				);

				return {
					...res,
					source: 'local_storage',
					id: clipId,
					created_at: this.getClipTimestamp(local.localClip),
					localManifest: local.localManifest,
					localClip: local.localClip,
				};
			} catch (e) {
				if (this.isBlinkSystemBusyError(e)) {
					this.markLocalStorageBusy(local.syncId, cam.network_id, e);
					// USB/Local-Storage ist beschäftigt; Cloud bleibt als Fallback erlaubt.
				} else {
					throw e;
				}
			}
		}

		try {
			const latest = await this.requestAccountVideo2309(
				'getLatestVideoInfo',
				this.session,
				cam.network_id,
				cam.id,
			);
			if (!latest) {
				throw new Error('No video found in Local Storage or cloud');
			}
			return await this.requestAccountVideo2309(
				'downloadVideo',
				this.session,
				cam.network_id,
				cam.id,
				file,
				latest,
			);
		} catch (e) {
			if (e?.code === 'NO_VIDEO') {
				throw new Error('No video found in Local Storage or cloud');
			}
			throw e;
		}
	}

	async refreshRuntimeDependencies2213() {
		if (this.runtimeProbe2213) {
			return this.runtimeProbe2213;
		}

		const pending = Promise.resolve()
			.then(() => require('./lib/runtime-dependencies').checkRuntimeDependencies())
			.then(result => {
				if (!result || typeof result.dunlinReady !== 'boolean') {
					throw new Error('INVALID_RUNTIME_RESULT');
				}

				if (!this.rtspsUnloading2081) {
					this.runtimeDependencies2213 = result;

					const summary = [
						`Python=${result.python?.available ? 'OK' : 'missing'}`,
						`GStreamer=${result.gstreamer?.available ? 'OK' : 'missing'}`,
						`FFmpeg=${result.ffmpegAvailable ? 'OK' : 'missing'}`,
						`FFprobe=${result.ffprobeAvailable ? 'OK' : 'missing'}`,
						`Dunlin=${result.dunlinReady ? 'ready' : 'not ready'}`,
					].join(', ');

					if (summary !== this.runtimeSummary2213) {
						this.runtimeSummary2213 = summary;

						this.log.info(`Runtime dependencies: ${summary}`);
					}
				}

				return result;
			})
			.catch(() => {
				const result = {
					dunlinReady: false,
					missingDunlinDependencies: ['runtime-probe-failed'],
					ffmpegAvailable: false,
					ffprobeAvailable: false,
				};

				if (!this.rtspsUnloading2081) {
					this.runtimeDependencies2213 = result;

					this.log.warn('Runtime dependency check failed');
				}

				return result;
			})
			.finally(() => {
				if (this.runtimeProbe2213 === pending) {
					this.runtimeProbe2213 = null;
				}
			});

		this.runtimeProbe2213 = pending;

		return pending;
	}

	async requireDunlinRuntime2213(current) {
		if (!current()) {
			throw new Error('DUNLIN_START_CANCELLED');
		}

		const result = await this.refreshRuntimeDependencies2213();

		if (!current()) {
			throw new Error('DUNLIN_START_CANCELLED');
		}

		if (result.dunlinReady !== true) {
			const missing = (result.missingDunlinDependencies || [])
				.filter(name => typeof name === 'string' && /^[A-Za-z0-9:_-]{1,80}$/.test(name))
				.slice(0, 30);

			const message =
				`Dunlin LiveView unavailable: ` +
				`missing runtime dependencies: ${
					missing.join(', ') || 'unknown'
				}. Install the required Python/GStreamer packages ` +
				`and retry LiveView.`;

			this.log.warn(message);

			throw new Error(message);
		}

		return true;
	}

	// INSTANCE_ACCOUNT_SESSION_GUARD_2303_BEGIN

	isAdapterUnloading2414() {
		return this.mjpegUnloading2290 === true;
	}

	async assertAccountAvailable2303(email) {
		const unavailable = () => new Error('INSTANCE_ACCOUNT_REVALIDATION_FAILED');

		if (this.mjpegUnloading2290 === true || typeof email !== 'string' || !email.trim()) {
			throw unavailable();
		}

		let timer;
		let conflicts;

		try {
			const { checkInstanceAccountConflicts } = require('./lib/instance-account-conflicts');

			const view = await Promise.race([
				this.getObjectViewAsync('system', 'instance', {
					startkey: 'system.adapter.blink.',
					endkey: 'system.adapter.blink.\u9999',
				}),

				new Promise((resolve, reject) => {
					timer = deadlines.setTimeout(() => reject(unavailable()), 5000);
				}),
			]);

			conflicts = checkInstanceAccountConflicts(this.namespace, email, view?.rows);
		} catch {
			throw unavailable();
		} finally {
			if (timer !== undefined) {
				deadlines.clearTimeout(timer);
			}
		}

		if (this.isAdapterUnloading2414()) {
			throw unavailable();
		}

		if (conflicts.length !== 0) {
			throw new Error('INSTANCE_ACCOUNT_CONFLICT');
		}
	}

	// INSTANCE_ACCOUNT_SESSION_GUARD_2303_END

	// INSTANCE_ACCOUNT_SNAPSHOT_GUARD_2308_BEGIN

	async requestAccountSnapshot2308(method, ...args) {
		const unavailable = () => new Error('INSTANCE_ACCOUNT_SNAPSHOT_UNAVAILABLE');

		if (method !== 'snapshot' && method !== 'snapshotBuffer') {
			throw unavailable();
		}

		const session = this.session;
		const email = this.cfg?.email;
		const api = this.blinkApi2266;

		if (
			!session ||
			args[0] !== session ||
			!api ||
			typeof api[method] !== 'function' ||
			this.mjpegUnloading2290 === true
		) {
			throw unavailable();
		}

		await this.assertAccountAvailable2303(email);

		if (
			this.session !== session ||
			this.cfg?.email !== email ||
			this.blinkApi2266 !== api ||
			this.isAdapterUnloading2414()
		) {
			throw unavailable();
		}

		// Preserve the original receiver, arguments,
		// successful results and API errors.
		return await api[method](...args);
	}

	// INSTANCE_ACCOUNT_SNAPSHOT_GUARD_2308_END

	// INSTANCE_ACCOUNT_VIDEO_GUARD_2309_BEGIN

	async requestAccountVideo2309(method, ...args) {
		const unavailable = () => new Error('INSTANCE_ACCOUNT_VIDEO_UNAVAILABLE');

		const allowed = [
			'getLocalStorageClips',
			'downloadLocalClip',
			'getLatestVideoInfo',
			'getLatestVideoSummary',
			'downloadVideo',
			'getHistoryClips',
			'downloadCloudClip',
		];

		if (!allowed.includes(method)) {
			throw unavailable();
		}

		const session = this.session;
		const email = this.cfg?.email;
		const api = this.blinkApi2266;

		if (
			!session ||
			args[0] !== session ||
			!api ||
			typeof api[method] !== 'function' ||
			this.mjpegUnloading2290 === true
		) {
			throw unavailable();
		}

		await this.assertAccountAvailable2303(email);

		if (
			this.session !== session ||
			this.cfg?.email !== email ||
			this.blinkApi2266 !== api ||
			this.isAdapterUnloading2414()
		) {
			throw unavailable();
		}

		// Preserve receiver, original arguments,
		// successful results and original API errors.
		return await api[method](...args);
	}

	// INSTANCE_ACCOUNT_VIDEO_GUARD_2309_END

	// INSTANCE_ACCOUNT_LIVE_CLEANUP_2313_BEGIN

	async stopLiveForAccountConflict2313() {
		if (this.accountLiveCleanup2313) {
			return await this.accountLiveCleanup2313;
		}

		// Invalidate pending account checks, including starts
		// which have not yet reserved a camera generation.

		this.accountLiveConflictEpoch2313 = (this.accountLiveConflictEpoch2313 || 0) + 1;

		const targets = new Set([
			...this.liveSessions.keys(),
			...this.liveStartGeneration.keys(),
			...this.liveStopTimers.keys(),
		]);

		// Close published HLS access before asynchronous cleanup.

		for (const session of this.liveSessions.values()) {
			if (session) {
				session.hlsAccessClosed = true;
			}
		}

		// Cancel already reserved starts synchronously.

		for (const devId of targets) {
			this.liveStartGeneration.set(devId, (this.liveStartGeneration.get(devId) || 0) + 1);
		}

		const cleanup = Promise.resolve().then(async () => {
			const results = await Promise.allSettled(
				[...targets].map(devId => Promise.resolve().then(() => this.stopRealLive(devId, 'account-conflict'))),
			);

			const failed = results.filter(result => result.status === 'rejected').length;

			if (failed > 0) {
				this.log.warn('ACCOUNT_CONFLICT_LIVE_CLEANUP_INCOMPLETE');
			}

			return {
				attempted: targets.size,
				failed,
			};
		});

		this.accountLiveCleanup2313 = cleanup;

		try {
			return await cleanup;
		} finally {
			if (this.accountLiveCleanup2313 === cleanup) {
				this.accountLiveCleanup2313 = null;
			}
		}
	}

	// INSTANCE_ACCOUNT_LIVE_CLEANUP_2313_END

	// INSTANCE_HLS_DIRECTORY_2318_BEGIN

	initializeHlsDirectory2318(instancePaths) {
		const { validateDirectory } = require('./lib/instance-paths');

		const snapshotDir = validateDirectory(instancePaths?.snapshotDir);

		const hlsDir = validateDirectory(instancePaths?.hlsDir);

		if (hlsDir !== path.join(snapshotDir, 'live')) {
			throw new Error('INVALID_HLS_DIRECTORY');
		}

		// Create missing parent directories using the
		// normal directory creation semantics.

		fs.mkdirSync(snapshotDir, { recursive: true });

		const realParent = fs.realpathSync(snapshotDir);

		const flags =
			fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

		let parentFd;
		let liveFd;
		let created = false;

		try {
			parentFd = fs.openSync(realParent, flags);

			const pinnedParent = `/proc/self/fd/${parentFd}`;

			if (fs.realpathSync(pinnedParent) !== realParent) {
				throw new Error('HLS_PARENT_CHANGED');
			}

			const target = `${pinnedParent}/live`;

			try {
				fs.mkdirSync(target, { mode: 0o700 });
				created = true;
			} catch (error) {
				if (error?.code !== 'EEXIST') {
					throw error;
				}
			}

			// O_NOFOLLOW rejects symbolic links.
			// O_DIRECTORY rejects ordinary files.

			liveFd = fs.openSync(target, flags);

			const stat = fs.fstatSync(liveFd);

			if (!stat.isDirectory()) {
				throw new Error('INVALID_HLS_DIRECTORY');
			}

			// Never chmod an existing directory.

			if (created && (stat.mode & 0o777) !== 0o700) {
				throw new Error('INVALID_NEW_HLS_PERMISSIONS');
			}

			const pinnedLive = `/proc/self/fd/${liveFd}`;

			fs.accessSync(pinnedLive, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);

			const current = fs.lstatSync(hlsDir);

			if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino) {
				throw new Error('HLS_DIRECTORY_CHANGED');
			}

			return { created };
		} finally {
			if (liveFd !== undefined) {
				fs.closeSync(liveFd);
			}

			if (parentFd !== undefined) {
				fs.closeSync(parentFd);
			}
		}
	}

	// INSTANCE_HLS_DIRECTORY_2318_END

	async initializeBlinkApi2266(instancePaths, debugLogEnabled) {
		let debugLogger;

		try {
			debugLogger = createInstanceDebugLogger(instancePaths, debugLogEnabled === true);
		} catch {
			this.log.warn('Instance debug logger could not be initialized');
		}

		const systemConfig = await this.getForeignObjectAsync('system.config');
		const secret = systemConfig?.native?.secret;

		if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 16) {
			throw new Error('BLINK_AUTH_CACHE_SECRET_UNAVAILABLE');
		}

		const email = (this.config.email || '').trim();
		const password = this.config.password || '';
		const database = createDatabaseAuthCache(this, secret, password);

		if (await consumeAuthReset(this, database, email, password)) {
			if (!this.isAdapterUnloading2414()) {
				this.log.info(
					'Blink authentication reset completed. The old PIN was removed. Restart the adapter if it does not restart automatically.',
				);
			}

			return false;
		}

		if (process.platform === 'linux' && email && password) {
			const legacySession = createInstanceSessionCache(instancePaths);
			const legacyPending = createPendingLoginCache(instancePaths, secret);

			const migration = await migrateFileAuthCaches(database, email, password, {
				session: () => legacySession.loadStrict(email),
				pendingLogin: () => legacyPending.loadStrict(email, password),
			});

			const cleanup = retireMigratedFileAuthCaches(migration, {
				session: () => legacySession.clear(email),
				pendingLogin: () => legacyPending.clear(email),
			});

			if (cleanup.session === 'REMOVED') {
				this.log.info('Previous file-based Blink session cache retired after verified migration.');
			}

			if (cleanup.pendingLogin === 'REMOVED') {
				this.log.info('Previous file-based Blink authentication context retired after verified migration.');
			}

			if (cleanup.session === 'NOT_REMOVED' || cleanup.pendingLogin === 'NOT_REMOVED') {
				this.log.warn(
					'Previous Blink cache files could not be retired securely. The encrypted database cache remains available.',
				);
			}

			if (migration.session === 'IMPORTED') {
				this.log.info('Existing Blink session migrated to the encrypted database cache.');
			}

			if (migration.pendingLogin === 'IMPORTED') {
				this.log.info('Existing Blink 2FA context migrated to the encrypted database cache.');
			}

			if (migration.session === 'SOURCE_REJECTED') {
				this.log.warn(
					'Previous Blink session could not be imported securely. A new authentication may be required.',
				);
			}
		}

		this.blinkApi2266 = createBlinkApi({
			debugLogger,
			sessionCache: database.sessionCache,
			pendingLoginCache: database.pendingLoginCache,
			requirePersistentSessionCache: true,
		});

		return true;
	}

	async onReady() {
		if (this.mjpegUnloading2290) {
			return;
		}
		// Read-only runtime diagnostics.
		if (!this.adminRuntimeHandler2216) {
			this.adminRuntimeHandler2216 = require('./lib/admin-runtime-diagnostics').createRuntimeDiagnosticHandler(
				this,
			);
			this.on('message', this.adminRuntimeHandler2216);
		}

		// Non-blocking runtime dependency detection.
		void this.refreshRuntimeDependencies2213().catch(() => {
			if (this.mjpegUnloading2290) {
				return;
			}
			this.log.warn('Runtime dependency check could not be completed');
		});

		const debugLogEnabled = this.config.debugLogEnabled === true;

		this.setState('info.connection', false, true);

		const email = (this.config.email || '').trim();
		const password = this.config.password || '';
		let pin = this.config.pin || '';
		const pollIntervalSec = Math.max(15, Number(this.config.pollIntervalSec) || 60);
		let instancePaths;
		try {
			instancePaths = resolveInstancePaths(this.namespace, this.config, utils);
		} catch {
			this.log.error('Could not resolve Blink data directories; check adapter configuration');
			return;
		}
		// INSTANCE_RESOURCE_START_GUARD_2286_BEGIN

		let startupPorts2286;
		let resourceConflicts2286;

		try {
			startupPorts2286 = resolveInstancePorts(this.namespace, this.config);

			resourceConflicts2286 = await checkHostInstanceResources(this, instancePaths, utils, startupPorts2286);
		} catch {
			if (this.mjpegUnloading2290) {
				return;
			}
			this.log.error('Blink instance resource validation failed');

			return;
		}

		if (this.mjpegUnloading2290) {
			return;
		}
		if (resourceConflicts2286.length > 0) {
			const conflict = resourceConflicts2286[0];

			const portConflict = conflict.reason === 'CROSS_INSTANCE_PORT_OVERLAP';

			this.log.error(
				`Blink ${portConflict ? 'port conflict: ' : 'directory conflict: '}${conflict.reason}${
					portConflict ? ` port ${conflict.port}` : ''
				} (${conflict.firstNamespace}/${conflict.firstRole} versus ${conflict.secondNamespace}/${
					conflict.secondRole
				})`,
			);

			return;
		}

		// INSTANCE_RESOURCE_START_GUARD_2286_END

		// INSTANCE_ACCOUNT_START_GUARD_2302_BEGIN

		if (!email) {
			this.log.warn('No Blink account configured; cloud connection not started');
			return;
		}

		let accountCheckTimer2302;

		try {
			const { checkInstanceAccountConflicts } = require('./lib/instance-account-conflicts');

			const accountView2302 = await Promise.race([
				this.getObjectViewAsync('system', 'instance', {
					startkey: 'system.adapter.blink.',
					endkey: 'system.adapter.blink.\u9999',
				}),

				new Promise((resolve, reject) => {
					accountCheckTimer2302 = deadlines.setTimeout(
						() => reject(new Error('INSTANCE_ACCOUNT_CHECK_TIMEOUT')),
						5000,
					);
				}),
			]);

			if (this.mjpegUnloading2290) {
				return;
			}
			const accountConflicts2302 = checkInstanceAccountConflicts(this.namespace, email, accountView2302?.rows);

			if (accountConflicts2302.length !== 0) {
				this.log.error(
					'Blink account is already reserved by another ' +
						'instance. Configure a separate account before starting.',
				);

				return;
			}
		} catch {
			if (this.mjpegUnloading2290) {
				return;
			}
			this.log.error('Blink account validation failed; cloud connection not started');

			return;
		} finally {
			if (accountCheckTimer2302 !== undefined) {
				deadlines.clearTimeout(accountCheckTimer2302);
			}
		}

		if (this.isAdapterUnloading2414()) {
			return;
		}

		// INSTANCE_ACCOUNT_START_GUARD_2302_END

		try {
			if (!(await this.initializeBlinkApi2266(instancePaths, debugLogEnabled))) {
				return;
			}
		} catch {
			if (this.isAdapterUnloading2414()) {
				return;
			}

			if (this.config.resetAuthCache === true) {
				this.log.error('Blink authentication reset could not be completed. No login attempted.');
			} else {
				this.log.error('Secure Blink authentication cache could not be initialized. No login attempted.');
			}
			return;
		}

		if (this.isAdapterUnloading2414()) {
			return;
		}

		// INSTANCE_HLS_STARTUP_2318_BEGIN

		if (this.isAdapterUnloading2414()) {
			return;
		}

		try {
			this.initializeHlsDirectory2318(instancePaths);
		} catch {
			this.log.error('HLS directory initialization failed; check data directory configuration and permissions');

			return;
		}

		// INSTANCE_HLS_STARTUP_2318_END

		const snapshotDir = instancePaths.snapshotDir;
		const liveSnapshotEnabled = this.config.liveSnapshotEnabled !== false;
		const liveSnapshotIntervalSec = Math.max(5, Number(this.config.liveSnapshotIntervalSec) || 30);
		const storeBase64 = this.config.storeBase64 !== false;
		const cleanupOldSnapshots = this.config.cleanupOldSnapshots !== false;
		const maxSnapshotAgeHours = Math.max(1, Number(this.config.maxSnapshotAgeHours) || 24);
		const archiveEnabled = this.config.archiveEnabled === true;
		const archiveDir = instancePaths.archiveDir;
		const archiveCreateCameraFolders = this.config.archiveCreateCameraFolders !== false;
		const archiveMaxClipsPerCamera = Math.max(1, Math.min(500, Number(this.config.archiveMaxClipsPerCamera) || 50));
		const batteryWarningEnabled = this.config.batteryWarningEnabled === true;
		const batteryWarningThresholdVolt = Number(this.config.batteryWarningThresholdVolt) || 1.1;
		const batteryWarningCooldownHours = Math.max(1, Number(this.config.batteryWarningCooldownHours) || 24);

		// Benachrichtigungskanäle – getrennt pro Auslöser (Batterie / Bewegung).
		// Jeder Kanal ist einzeln aktivierbar; alle aktivierten werden bedient.
		const notify = {
			battery: {
				telegram: {
					enabled: this.config.battery_telegram_enabled === true,
					instance: (this.config.battery_telegram_instance || 'telegram.0').trim(),
					users: (this.config.battery_telegram_users || '').trim(),
				},
				pushover: {
					enabled: this.config.battery_pushover_enabled === true,
					instance: (this.config.battery_pushover_instance || 'pushover.0').trim(),
				},
				email: {
					enabled: this.config.battery_email_enabled === true,
					instance: (this.config.battery_email_instance || 'email.0').trim(),
					to: (this.config.battery_email_to || '').trim(),
				},
			},
			motion: {
				enabled: this.config.motionNotifyEnabled === true,
				cooldownMinutes: Math.max(1, Number(this.config.motionNotifyCooldownMinutes) || 5),
				telegram: {
					enabled: this.config.motion_telegram_enabled === true,
					photoEnabled: this.config.motion_telegram_photo_enabled === true,
					instance: (this.config.motion_telegram_instance || 'telegram.0').trim(),
					users: (this.config.motion_telegram_users || '').trim(),
				},
				pushover: {
					enabled: this.config.motion_pushover_enabled === true,
					instance: (this.config.motion_pushover_instance || 'pushover.0').trim(),
				},
				email: {
					enabled: this.config.motion_email_enabled === true,
					instance: (this.config.motion_email_instance || 'email.0').trim(),
					to: (this.config.motion_email_to || '').trim(),
				},
			},
		};

		// MJPEG-Streaming-Konfiguration (alle Felder optional, Streaming ist opt-in)
		const streamEnabled = this.config.streamEnabled === true;
		let instancePorts;

		try {
			instancePorts = startupPorts2286;
		} catch {
			this.log.error('Invalid Blink streaming port or HLS bind configuration');

			return;
		}

		const { streamPort, hlsPort, hlsBindHost } = instancePorts;
		let streamToken = (this.config.streamToken || '').trim();
		const streamPublicHost = (this.config.streamPublicHost || '').trim();
		const streamWiredIntervalSec = Math.max(5, Number(this.config.streamWiredIntervalSec) || 8);
		const streamBatteryIntervalSec = Math.max(8, Number(this.config.streamBatteryIntervalSec) || 10);
		const streamBatteryIdleTimeoutSec = Math.max(15, Number(this.config.streamBatteryIdleTimeoutSec) || 60);
		const streamBatteryMinLevel = Math.max(0, Math.min(3, this.toNum(this.config.streamBatteryMinLevel) ?? 2));
		const ffmpegPath = (this.config.ffmpegPath || '').trim();

		// Token automatisch generieren, wenn leer und Streaming aktiv – und in
		// der eigenen Adapter-Konfiguration persistieren, damit der Token nach
		// einem Restart stabil bleibt und in der Admin-UI erscheint.
		if (streamEnabled && !streamToken) {
			streamToken = crypto.randomBytes(16).toString('hex');
			this.log.info('Stream token was generated automatically and saved to the adapter configuration.');
			try {
				await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
					native: { streamToken },
				});
			} catch (e) {
				this.log.warn(
					`Stream token could not be persisted; a new one will be generated on the next restart: ${e?.message || e}`,
				);
			}
		}

		if (this.mjpegUnloading2290) {
			return;
		}
		this.cfg = {
			email,
			password,
			pin,
			pollIntervalSec,
			snapshotDir,
			liveSnapshotEnabled,
			liveSnapshotIntervalSec,
			storeBase64,
			cleanupOldSnapshots,
			maxSnapshotAgeHours,
			archiveEnabled,
			archiveDir,
			archiveCreateCameraFolders,
			archiveMaxClipsPerCamera,
			batteryWarningEnabled,
			batteryWarningThresholdVolt,
			batteryWarningCooldownHours,
			notify,
			streamEnabled,
			streamPort,
			hlsPort,
			streamToken,
			streamPublicHost,
			hlsBindHost,
			streamWiredIntervalSec,
			streamBatteryIntervalSec,
			streamBatteryIdleTimeoutSec,
			streamBatteryMinLevel,
			ffmpegPath,
		};

		try {
			await this.ensureRootObjects();
		} catch (e) {
			if (this.mjpegUnloading2290) {
				return;
			}
			this.log.error(`Root object initialization failed: ${e?.message || e}`);
			return;
		}

		if (this.mjpegUnloading2290) {
			return;
		}
		if (!email || !password) {
			this.log.error('Please enter email and password in the adapter configuration.');
			return;
		}

		try {
			fs.mkdirSync(snapshotDir, { recursive: true });
		} catch {
			// Verzeichnis existiert bereits oder kann nicht angelegt werden – beim Schreiben fällt das ohnehin auf.
		}

		await this.updateArchiveAvailabilityState();
		if (this.mjpegUnloading2290) {
			return;
		}

		await this.setObjectNotExistsAsync('info.connection', {
			type: 'state',
			common: { name: 'Connected', type: 'boolean', role: 'indicator.connected', read: true, write: false },
			native: {},
		});

		if (this.mjpegUnloading2290) {
			return;
		}
		await this.setObjectNotExistsAsync('info.account_id', {
			type: 'state',
			common: { name: 'Blink Account ID', type: 'string', role: 'text', read: true, write: false },
			native: {},
		});

		if (this.mjpegUnloading2290) {
			return;
		}
		this.subscribeStates('cameras.*.commands.*');
		this.subscribeStates('sync.*.commands.*');

		try {
			pin = this.cfg?.pin || '';
			await this.connectAndPollWithSessionRecovery(email, password, pin, 'Initial connect/poll');
			if (this.mjpegUnloading2290) {
				return;
			}
			await this.archiveExistingVideoFiles();
			if (this.mjpegUnloading2290) {
				return;
			}
			if (cleanupOldSnapshots) {
				this.cleanupSnapshots();
			}
			this.setState('info.connection', true, true);
			if (this.cfg.streamEnabled) {
				await this.startMjpegServer();
			}
		} catch (e) {
			if (this.mjpegUnloading2290) {
				return;
			}
			this.log.error(`Initial connect/poll failed: ${e?.message || e}`);
			this.setState('info.connection', false, true);
		}

		if (this.mjpegUnloading2290) {
			return;
		}
		this.pollTimer = this.setInterval(async () => {
			if (this.mjpegUnloading2290) {
				return;
			}
			try {
				pin = this.cfg?.pin || '';
				await this.connectAndPollWithSessionRecovery(email, password, pin, 'Poll');
			} catch (err) {
				if (this.mjpegUnloading2290) {
					return;
				}
				if (err?.code === 'LOGIN_RATE_LIMIT_ACTIVE' || err?.code === 'LOGIN_2FA_REQUIRED_ACTIVE') {
					this.log.debug(err.message);
					this.setState('info.connection', false, true);
					return;
				}
				this.log.warn(`Poll error: ${err?.message || err}`);
				this.setState('info.connection', false, true);
			}
		}, pollIntervalSec * 1000);

		if (liveSnapshotEnabled) {
			const scheduleLiveSnapshots = () => {
				if (this.mjpegUnloading2290) {
					return;
				}
				this.liveTimer = this.setTimeout(async () => {
					if (this.mjpegUnloading2290) {
						return;
					}
					try {
						await this.updateLiveSnapshots();
					} catch (e) {
						if (this.mjpegUnloading2290) {
							return;
						}
						this.log.warn(`Live snapshot error: ${e?.message || e}`);
					}
					if (this.liveTimer && !this.mjpegUnloading2290) {
						scheduleLiveSnapshots();
					}
				}, liveSnapshotIntervalSec * 1000);
			};
			scheduleLiveSnapshots();
		}
	}

	/**
	 * Vergleicht zwei Versionsstrings im Format x.y.z.
	 *
	 * @param {string} a - Erste Version.
	 * @param {string} b - Zweite Version.
	 * @returns {number} >0 wenn a neuer als b, <0 wenn a älter, 0 wenn gleich.
	 */
	compareVersions(a, b) {
		const pa = String(a || '0')
			.split('.')
			.map(n => parseInt(n, 10) || 0);
		const pb = String(b || '0')
			.split('.')
			.map(n => parseInt(n, 10) || 0);
		const len = Math.max(pa.length, pb.length);
		for (let i = 0; i < len; i++) {
			const da = pa[i] || 0;
			const db = pb[i] || 0;
			if (da > db) {
				return 1;
			}
			if (da < db) {
				return -1;
			}
		}
		return 0;
	}

	findSyncIdForNetwork(networkId) {
		for (const mod of this.syncById.values()) {
			if (String(mod?.network_id) === String(networkId)) {
				return mod?.sync_id || null;
			}
		}
		return null;
	}

	async ensureRootObjects() {
		await this.setObjectNotExistsAsync('info', {
			type: 'channel',
			common: { name: 'Info' },
			native: {},
		});

		await this.ensureObjectType('cameras', 'folder', 'Cameras');
		await this.ensureObjectType('sync', 'folder', 'Sync modules');

		await this.setObjectNotExistsAsync('storage', {
			type: 'meta',
			common: {
				name: 'Blink VIS snapshots',
				type: 'meta.folder',
			},
			native: {},
		});

		await this.setObjectNotExistsAsync('archive', {
			type: 'channel',
			common: { name: 'Video archive' },
			native: {},
		});

		await this.ensureState('archive.enabled', 'Archive enabled', 'boolean', 'indicator', false);
		await this.ensureState('archive.available', 'Archive available', 'boolean', 'indicator', false);
		await this.ensureState('archive.directory', 'Archive directory', 'string', 'text', false);
		await this.ensureState('archive.lastFile', 'Last archived source file', 'string', 'text', false);
		await this.ensureState('archive.lastTarget', 'Last archive target file', 'string', 'text', false);
		await this.ensureState('archive.lastSuccess', 'Last archive success', 'string', 'date', false);
		await this.ensureState('archive.lastError', 'Last archive error', 'string', 'text', false);
	}

	async pollOnce() {
		if (this.mjpegUnloading2290) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}
		await this.ensureRootObjects();

		// INSTANCE_ACCOUNT_POLL_GUARD_2307_BEGIN

		const session2307 = this.session;
		const email2307 = this.cfg?.email;

		if (!session2307 || this.isAdapterUnloading2414()) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}

		// INSTANCE_ACCOUNT_POLL_CLEANUP_2313_BEGIN

		try {
			await this.assertAccountAvailable2303(email2307);
		} catch (error) {
			// Only confirmed account conflicts stop existing
			// streams. Database errors still block this poll.

			if (
				error?.message === 'INSTANCE_ACCOUNT_CONFLICT' &&
				this.session === session2307 &&
				this.cfg?.email === email2307 &&
				!this.isAdapterUnloading2414()
			) {
				try {
					await this.stopLiveForAccountConflict2313();
				} catch {
					this.log.warn('ACCOUNT_CONFLICT_LIVE_CLEANUP_FAILED');
				}
			}

			throw error;
		}

		// INSTANCE_ACCOUNT_POLL_CLEANUP_2313_END

		if (
			!this.session ||
			this.session !== session2307 ||
			this.cfg?.email !== email2307 ||
			this.isAdapterUnloading2414()
		) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}

		// INSTANCE_ACCOUNT_POLL_GUARD_2307_END

		const motionPollGeneration = this.dunlinMotionCoordinator.snapshot();
		const { cameras, syncModules, accountId } = await this.blinkApi2266.getDevices(this.session);
		if (this.mjpegUnloading2290) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}

		// Account ID in einen State schreiben, damit externe Helfer (z. B. das
		// blink-video-url-server-Script) sie zuverlässig finden, auch wenn noch
		// nie eine LiveView-Session lief.
		if (accountId) {
			await this.setStateAsync('info.account_id', String(accountId), true);
		}

		for (const mod of syncModules) {
			if (this.mjpegUnloading2290) {
				throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
			}
			const devId = this.sanitizeId(mod.id || mod.name);
			const base = `sync.${devId}`;
			this.syncById.set(devId, mod);

			await this.ensureSyncObjects(base, mod);
			if (this.mjpegUnloading2290) {
				throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
			}
			await this.setSyncStates(base, mod);
		}

		for (const cam of cameras) {
			if (this.mjpegUnloading2290) {
				throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
			}
			const devId = this.sanitizeId(cam.id || cam.name);
			const base = `cameras.${devId}`;
			this.camerasById.set(devId, cam);

			await this.ensureDeviceObjects(base, cam);
			if (this.mjpegUnloading2290) {
				throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
			}
			await this.setCameraStates(base, cam, devId, accountId, motionPollGeneration);
			if (this.mjpegUnloading2290) {
				throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
			}

			// Modellbasierte LiveView-Erkennung (deterministisch, aus der Blink-API):
			// Native RTSPS allows explicit attempts for classic models.
			// liveViewCapable wird von blink-api.js anhand des Homescreen-Typs gesetzt.
			if (require('./lib/liveview-routing').canAttemptNativeLiveView(devId, cam.apiType)) {
				// Older versions marked classic
				// cameras unsupported permanently.
				await this.setStateAsync(`${base}.live.unsupported`, false, true);
			} else if (cam.liveViewCapable === false) {
				await this.setStateAsync(`${base}.live.unsupported`, true, true);
			} else if (cam.liveViewCapable === true) {
				// Modernes Modell: sicherstellen, dass kein veralteter Marker hängenbleibt.
				const cur = await this.getStateAsync(`${base}.live.unsupported`);
				if (cur && cur.val === true) {
					await this.setStateAsync(`${base}.live.unsupported`, false, true);
				}
			}
		}

		if (this.mjpegUnloading2290) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}
		await this.syncLatestCloudVideos(cameras);
		if (this.mjpegUnloading2290) {
			throw new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
		}
		this.setState('info.connection', true, true);

		if (this.mjpegServer) {
			await this.refreshMjpegCameraRegistry();
		}
	}

	async ensureDeviceObjects(base, cam) {
		await this.setObjectNotExistsAsync(base, {
			type: 'device',
			common: { name: cam.name || base },
			native: { blinkId: cam.id },
		});
		for (const ch of ['info', 'status', 'battery', 'commands', 'video', 'live']) {
			await this.setObjectNotExistsAsync(`${base}.${ch}`, { type: 'channel', common: { name: ch }, native: {} });
		}

		await this.ensureState(`${base}.info.name`, 'Name', 'string', 'info.name', false);
		await this.ensureState(`${base}.info.serial`, 'Serial', 'string', 'info.serial', false);
		await this.ensureState(`${base}.info.network_id`, 'Network ID', 'number', 'value', false);
		await this.ensureState(`${base}.info.type`, 'Camera model (Blink type)', 'string', 'info.model', false);

		// CAMERA_MODEL_OBJECTS_1949_BEGIN
		await this.ensureState(`${base}.info.model`, 'Reported camera model', 'string', 'info.model', false);

		await this.ensureState(
			`${base}.info.live_view_classification`,
			'Adapter LiveView classification',
			'string',
			'text',
			false,
		);
		// CAMERA_MODEL_OBJECTS_1949_END

		// PRODUCT_TYPE_OBJECT_1954_BEGIN
		await this.ensureState(`${base}.info.product_type`, 'Reported Blink product type', 'string', 'text', false);
		// PRODUCT_TYPE_OBJECT_1954_END

		await this.ensureState(`${base}.info.account_id`, 'Account ID', 'string', 'text', false);

		await this.ensureState(`${base}.status.battery`, 'Battery (V)', 'number', 'value.battery', false, {
			unit: 'V',
		});
		await this.ensureState(`${base}.status.battery_raw`, 'Raw battery', 'number', 'value', false);
		await this.ensureState(`${base}.status.battery_volt`, 'Battery voltage (V)', 'number', 'value.voltage', false, {
			unit: 'V',
		});
		await this.ensureState(`${base}.status.battery_text`, 'Battery note', 'string', 'text', false);
		await this.ensureState(`${base}.status.temperature`, 'Temperature (°C)', 'number', 'value.temperature', false, {
			unit: '°C',
		});
		await this.ensureState(`${base}.status.temperature_f`, 'Temperature (°F)', 'number', 'value', false, {
			unit: '°F',
		});
		await this.ensureState(`${base}.status.temperature_text`, 'Temperature note', 'string', 'text', false);
		await this.ensureState(`${base}.status.wifi_strength`, 'Wi-Fi strength', 'number', 'value', false, {
			unit: 'dBm',
		});
		await this.ensureState(
			`${base}.status.motion_detect_enabled`,
			'Motion detection',
			'boolean',
			'indicator',
			false,
		);
		await this.ensureState(`${base}.status.armed`, 'Armed (system)', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.status.last_update`, 'Last update', 'string', 'date', false);
		await this.ensureState(
			`${base}.status.smart_detection`,
			'Smart detection active',
			'boolean',
			'indicator',
			false,
		);
		await this.ensureState(`${base}.status.person_detected`, 'Person detected', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.status.vehicle_detected`, 'Vehicle detected', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.status.animal_detected`, 'Animal detected', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.status.package_detected`, 'Package detected', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.status.detection_type`, 'Detection type', 'string', 'text', false);
		await this.ensureState(
			`${base}.status.smart_detection_raw`,
			'Smart Detection raw data',
			'string',
			'json',
			false,
		);
		await this.ensureState(`${base}.status.motion_source`, 'Motion source', 'string', 'text', false);

		await this.ensureState(`${base}.battery.low`, 'Battery low', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.battery.lastWarning`, 'Last warning', 'string', 'date', false);
		await this.ensureState(`${base}.battery.warningSent`, 'Warning sent', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.battery.lastMessage`, 'Last warning message', 'string', 'text', false);

		await this.ensureState(
			`${base}.commands.motion_detect`,
			'Set motion detection',
			'boolean',
			'switch.enable',
			true,
		);
		await this.ensureState(`${base}.commands.snapshot`, 'Trigger snapshot', 'boolean', 'button', true);
		await this.ensureState(`${base}.commands.snapshot_file`, 'Last snapshot path', 'string', 'text', false);
		await this.ensureState(`${base}.commands.fetch_video`, 'Load latest MP4', 'boolean', 'button', true);
		await this.ensureState(`${base}.commands.clear_session`, 'Clear session cache', 'boolean', 'button', true);

		await this.ensureState(`${base}.video.file`, 'MP4 file', 'string', 'text', false);
		await this.ensureState(`${base}.video.timestamp`, 'MP4 timestamp', 'string', 'date', false);
		await this.ensureState(`${base}.video.id`, 'MP4 cloud ID', 'string', 'text', false);
		await this.ensureState(`${base}.video.size`, 'MP4 file size', 'number', 'value', false);
		await this.ensureState(`${base}.video.ready`, 'MP4 ready', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.video.lastError`, 'MP4 last error', 'string', 'text', false);
		await this.ensureState(`${base}.video.snapshot_url`, 'Motion snapshot URL', 'string', 'text.url', false);
		await this.ensureState(
			`${base}.video.snapshot_timestamp`,
			'Motion snapshot timestamp',
			'string',
			'date',
			false,
		);

		await this.ensureObjectType(`${base}.video.history`, 'folder', 'History');

		for (let i = 0; i < 10; i++) {
			await this.ensureObjectType(`${base}.video.history.${i}`, 'folder', `History ${i}`);
		}

		// Galerie: 10 Slots pro Kamera (0 = neuester, 9 = ältester)
		for (let i = 0; i < 10; i++) {
			await this.ensureState(
				`${base}.video.history.${i}.file`,
				`History ${i} – MP4 file`,
				'string',
				'text',
				false,
			);
			await this.ensureState(
				`${base}.video.history.${i}.timestamp`,
				`History ${i} – timestamp`,
				'string',
				'date',
				false,
			);
			await this.ensureState(`${base}.video.history.${i}.id`, `History ${i} – Clip ID`, 'string', 'text', false);
			await this.ensureState(
				`${base}.video.history.${i}.source`,
				`History ${i} – source (cloud|local_storage)`,
				'string',
				'text',
				false,
			);
		}

		await this.ensureState(`${base}.live.file`, 'Live snapshot file', 'string', 'text', false);
		await this.ensureState(`${base}.live.image_base64`, 'Live snapshot Base64', 'string', 'text', false);
		await this.ensureState(`${base}.live.image_url`, 'VIS snapshot URL', 'string', 'text', false);
		await this.ensureState(`${base}.live.mime_type`, 'Image MIME type', 'string', 'text', false);
		await this.ensureState(`${base}.live.timestamp`, 'Live snapshot timestamp', 'string', 'date', false);
		await this.ensureState(`${base}.live.stream_url`, 'MJPEG-Stream URL', 'string', 'text.url', false);
		await this.ensureState(
			`${base}.live.stream_active`,
			'Stream is currently polled',
			'boolean',
			'indicator',
			false,
		);
		await this.ensureState(
			`${base}.commands.live_request`,
			'Manually enable stream polling (60s)',
			'boolean',
			'button',
			true,
		);

		// Neues Gerüst für echten 30s-Livestream
		await this.ensureState(`${base}.live.mode`, 'Live mode', 'string', 'text', false);
		await this.ensureState(`${base}.live.active`, 'Real LiveView session active', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.live.url`, 'Live URL', 'string', 'text', false);
		await this.ensureState(`${base}.live.expires_at`, 'Live expires at', 'string', 'date', false);
		await this.ensureState(`${base}.live.last_error`, 'Last live error', 'string', 'text', false);
		await this.ensureState(`${base}.live.session_id`, 'Live session ID', 'string', 'text', false);
		await this.ensureState(`${base}.live.backend`, 'Live Backend', 'string', 'text', false);
		await this.ensureState(
			`${base}.live.unsupported`,
			'LiveView is not supported by this camera (self-learning)',
			'boolean',
			'indicator',
			false,
		);

		await this.ensureState(`${base}.commands.start_live`, 'Start real live stream', 'boolean', 'button', true);
		await this.ensureState(`${base}.commands.stop_live`, 'Stop real live stream', 'boolean', 'button', true);

		await this.initStateIfUnset(`${base}.status.armed`, false);
		await this.initStateIfUnset(`${base}.status.battery_text`, '');
		await this.initStateIfUnset(`${base}.status.temperature_text`, '');
		await this.initStateIfUnset(`${base}.status.smart_detection`, false);
		await this.initStateIfUnset(`${base}.status.person_detected`, false);
		await this.initStateIfUnset(`${base}.status.vehicle_detected`, false);
		await this.initStateIfUnset(`${base}.status.animal_detected`, false);
		await this.initStateIfUnset(`${base}.status.package_detected`, false);
		await this.initStateIfUnset(`${base}.status.detection_type`, '');
		await this.initStateIfUnset(`${base}.status.smart_detection_raw`, '');
		await this.initStateIfUnset(`${base}.status.motion_source`, '');
		await this.initStateIfUnset(`${base}.battery.low`, false);
		await this.initStateIfUnset(`${base}.battery.lastWarning`, '');
		await this.initStateIfUnset(`${base}.battery.warningSent`, false);
		await this.initStateIfUnset(`${base}.battery.lastMessage`, '');
		await this.initStateIfUnset(`${base}.commands.motion_detect`, false);
		await this.initStateIfUnset(`${base}.commands.snapshot`, false);
		await this.initStateIfUnset(`${base}.commands.snapshot_file`, '');
		await this.initStateIfUnset(`${base}.commands.fetch_video`, false);
		await this.initStateIfUnset(`${base}.commands.clear_session`, false);
		await this.initStateIfUnset(`${base}.video.file`, '');
		await this.initStateIfUnset(`${base}.video.timestamp`, '');
		await this.initStateIfUnset(`${base}.video.id`, '');
		await this.initStateIfUnset(`${base}.video.size`, 0);
		await this.initStateIfUnset(`${base}.video.ready`, false);
		await this.initStateIfUnset(`${base}.video.lastError`, '');
		await this.initStateIfUnset(`${base}.video.snapshot_url`, '');
		await this.initStateIfUnset(`${base}.video.snapshot_timestamp`, '');
		for (let i = 0; i < 10; i++) {
			await this.initStateIfUnset(`${base}.video.history.${i}.file`, '');
			await this.initStateIfUnset(`${base}.video.history.${i}.timestamp`, '');
			await this.initStateIfUnset(`${base}.video.history.${i}.id`, '');
			await this.initStateIfUnset(`${base}.video.history.${i}.source`, '');
		}
		await this.initStateIfUnset(`${base}.live.file`, '');
		await this.initStateIfUnset(`${base}.live.image_base64`, '');
		await this.initStateIfUnset(`${base}.live.image_url`, '');
		await this.initStateIfUnset(`${base}.live.mime_type`, '');
		await this.initStateIfUnset(`${base}.live.timestamp`, '');
		await this.initStateIfUnset(`${base}.live.stream_url`, '');
		await this.initStateIfUnset(`${base}.live.stream_active`, false);
		await this.initStateIfUnset(`${base}.commands.live_request`, false);

		await this.initStateIfUnset(`${base}.live.mode`, 'idle');
		await this.initStateIfUnset(`${base}.live.active`, false);
		await this.initStateIfUnset(`${base}.live.url`, '');
		await this.initStateIfUnset(`${base}.live.expires_at`, '');
		await this.initStateIfUnset(`${base}.live.last_error`, '');
		await this.initStateIfUnset(`${base}.live.session_id`, '');
		await this.initStateIfUnset(`${base}.live.backend`, '');
		await this.initStateIfUnset(`${base}.live.unsupported`, false);
		await this.initStateIfUnset(`${base}.commands.start_live`, false);
		await this.initStateIfUnset(`${base}.commands.stop_live`, false);
	}

	async setCameraStates(base, cam, devId, accountId, motionPollGeneration = this.dunlinMotionCoordinator.snapshot()) {
		await this.setStateAsync(`${base}.info.name`, String(cam.name || ''), true);
		await this.setStateAsync(`${base}.info.serial`, String(cam.serial || ''), true);
		await this.setNumStateIfValid(`${base}.info.network_id`, cam.network_id);

		const apiType = String(cam.apiType || '').toLowerCase();
		const nameLc = String(cam.name || '').toLowerCase();
		const serialLc = String(cam.serial || '').toLowerCase();

		// apiType (owl/doorbell/camera) als State, damit externe Helfer (z. B. das
		// blink-video-url-server-Script) den korrekten LiveView-Endpoint wählen.
		await this.setStateAsync(`${base}.info.type`, apiType || 'camera', true);

		// CAMERA_MODEL_VALUES_1949_BEGIN

		const reportedModel1949 = typeof cam.model === 'string' ? cam.model.trim() : '';

		const safeModel1949 =
			/^[A-Za-z0-9 ._()+/-]{1,64}$/.test(reportedModel1949) &&
			!/token|secret|password|https?/i.test(reportedModel1949)
				? reportedModel1949
				: '';

		const classification1949 =
			cam.liveViewCapable === true ? 'eligible' : cam.liveViewCapable === false ? 'blocked' : 'unknown';

		await this.setStateAsync(`${base}.info.model`, safeModel1949 || (cam.isDunlin === true ? 'dunlin' : ''), true);

		await this.setStateAsync(`${base}.info.live_view_classification`, classification1949, true);

		// CAMERA_MODEL_VALUES_1949_END

		// PRODUCT_TYPE_VALUE_1954_BEGIN
		const knownProductTypes1954 = new Set([
			'white',
			'xt',
			'xt2',
			'catalina',
			'default',
			'owl',
			'hawk',
			'lotus',
			'superior',
			'superior_owl',
		]);

		await this.setStateAsync(
			`${base}.info.product_type`,
			knownProductTypes1954.has(cam.productType) ? cam.productType : '',
			true,
		);
		// PRODUCT_TYPE_VALUE_1954_END

		// Account ID pro Kamera spiegeln (das JS-Script sucht u. a. hier).
		if (accountId) {
			await this.setStateAsync(`${base}.info.account_id`, String(accountId), true);
		}

		await this.setNumStateIfValid(`${base}.status.battery`, cam.battery_volt);
		await this.setNumStateIfValid(`${base}.status.battery_raw`, cam.battery_raw);
		await this.setNumStateIfValid(`${base}.status.battery_volt`, cam.battery_volt);

		const batteryVolt = this.toNum(cam.battery_volt);
		const batteryRaw = this.toNum(cam.battery_raw);

		const noBatteryDevice =
			apiType === 'owl' ||
			apiType === 'mini' ||
			nameLc.includes('pantilt') ||
			nameLc.includes('pan tilt') ||
			nameLc.includes('blink mini') ||
			nameLc.includes('mini') ||
			serialLc.includes('mini');

		const noBatteryData =
			(batteryVolt === null && batteryRaw === null) ||
			((batteryVolt === 0 || batteryVolt === null) && (batteryRaw === 0 || batteryRaw === null));

		if (noBatteryDevice && noBatteryData) {
			await this.setStateAsync(`${base}.status.battery`, { val: null, ack: true });
			await this.setStateAsync(`${base}.status.battery_raw`, { val: null, ack: true });
			await this.setStateAsync(`${base}.status.battery_volt`, { val: null, ack: true });
			await this.setStateAsync(`${base}.status.battery_text`, 'not available', true);
		} else {
			await this.setStateAsync(`${base}.status.battery_text`, '', true);
		}

		const tempC = this.toNum(cam.temperature);
		const tempF = this.toNum(cam.temperature_f);

		const noTemperatureDevice =
			apiType === 'owl' ||
			apiType === 'mini' ||
			nameLc.includes('pantilt') ||
			nameLc.includes('pan tilt') ||
			nameLc.includes('blink mini') ||
			nameLc.includes('mini') ||
			serialLc.includes('mini');

		const noTemperatureData =
			(tempC === null && tempF === null) || ((tempC === 0 || tempC === null) && (tempF === 0 || tempF === null));

		const doorbellNoTemp =
			apiType === 'doorbell' &&
			((tempC === null && tempF === null) ||
				((tempC === 0 || tempC === null) && (tempF === 0 || tempF === null)));

		if (doorbellNoTemp || (noTemperatureDevice && noTemperatureData)) {
			await this.setStateAsync(`${base}.status.temperature`, { val: null, ack: true });
			await this.setStateAsync(`${base}.status.temperature_f`, { val: null, ack: true });
			await this.setStateAsync(`${base}.status.temperature_text`, 'not available', true);
		} else {
			if (tempC !== null) {
				await this.setStateAsync(`${base}.status.temperature`, tempC, true);
			}
			if (tempF !== null) {
				await this.setStateAsync(`${base}.status.temperature_f`, tempF, true);
			}
			await this.setStateAsync(`${base}.status.temperature_text`, '', true);
		}

		if (apiType === 'owl' && cam.wifi_strength === null) {
			await this.setStateAsync(`${base}.status.wifi_strength`, { val: null, ack: true });
		} else {
			await this.setNumStateIfValid(`${base}.status.wifi_strength`, cam.wifi_strength);
		}
		if (cam.isDunlin !== true) {
			await this.setBoolStateIfDefined(`${base}.status.motion_detect_enabled`, cam.motion_detect_enabled);
		}
		await this.setStateAsync(`${base}.status.smart_detection`, !!cam.smart_detection, true);
		await this.setStateAsync(`${base}.status.person_detected`, !!cam.person_detected, true);
		await this.setStateAsync(`${base}.status.vehicle_detected`, !!cam.vehicle_detected, true);
		await this.setStateAsync(`${base}.status.animal_detected`, !!cam.animal_detected, true);
		await this.setStateAsync(`${base}.status.package_detected`, !!cam.package_detected, true);
		await this.setStateAsync(`${base}.status.detection_type`, String(cam.detection_type || ''), true);
		await this.setStateAsync(`${base}.status.smart_detection_raw`, String(cam.smart_detection_raw || ''), true);
		await this.setStateAsync(`${base}.status.motion_source`, String(cam.motion_source || ''), true);

		const sync = [...this.syncById.values()].find(mod => String(mod?.network_id) === String(cam?.network_id));
		const effectiveArmed = cam.armed != null ? cam.armed : sync?.armed != null ? sync.armed : null;
		if (effectiveArmed != null) {
			await this.setStateAsync(`${base}.status.armed`, !!effectiveArmed, true);
		}

		if (cam.updated != null) {
			await this.setStateAsync(`${base}.status.last_update`, String(cam.updated || ''), true);
		}

		await this.checkBatteryWarning(devId, cam);

		if (cam.isDunlin === true) {
			if (typeof cam.motion_detect_enabled === 'boolean') {
				await this.dunlinMotionCoordinator.poll(devId, motionPollGeneration, async current => {
					if (this.isAdapterUnloading2414()) {
						return;
					}
					await this.setStateAsync(`${base}.status.motion_detect_enabled`, cam.motion_detect_enabled, true);
					if (current() && !this.isAdapterUnloading2414()) {
						await this.setStateAsync(`${base}.commands.motion_detect`, cam.motion_detect_enabled, true);
					}
				});
			}
		} else if (cam.motion_detect_enabled != null) {
			await this.setStateAsync(`${base}.commands.motion_detect`, !!cam.motion_detect_enabled, true);
		}

		await this.setStateAsync(`${base}.commands.fetch_video`, false, true);
		await this.setStateAsync(`${base}.commands.start_live`, false, true);
		await this.setStateAsync(`${base}.commands.stop_live`, false, true);
	}

	async ensureSyncObjects(base, mod) {
		await this.setObjectNotExistsAsync(base, {
			type: 'device',
			common: { name: mod.name || base },
			native: { blinkId: mod.id },
		});
		for (const ch of ['info', 'status', 'commands']) {
			await this.setObjectNotExistsAsync(`${base}.${ch}`, { type: 'channel', common: { name: ch }, native: {} });
		}

		await this.ensureState(`${base}.info.name`, 'Name', 'string', 'info.name', false);
		await this.ensureState(`${base}.info.serial`, 'Serial', 'string', 'info.serial', false);
		await this.ensureState(`${base}.status.armed`, 'Armed', 'boolean', 'indicator', false);
		await this.ensureState(`${base}.status.last_update`, 'Last update', 'string', 'date', false);
		await this.ensureState(`${base}.commands.armed`, 'Arm/disarm', 'boolean', 'switch.enable', true);

		await this.initStateIfUnset(`${base}.commands.armed`, false);
	}

	async setSyncStates(base, mod) {
		await this.setStateAsync(`${base}.info.name`, String(mod.name || ''), true);
		await this.setStateAsync(`${base}.info.serial`, String(mod.serial || ''), true);
		await this.setBoolStateIfDefined(`${base}.status.armed`, mod.armed);

		if (mod.updated != null) {
			await this.setStateAsync(`${base}.status.last_update`, String(mod.updated || ''), true);
		}
		if (mod.armed != null) {
			await this.setStateAsync(`${base}.commands.armed`, !!mod.armed, true);
		}
	}

	async updateLiveSnapshots() {
		if (this.mjpegUnloading2290) {
			return;
		}
		const cfg = this.cfg;
		if (!cfg || this.liveInProgress || !this.session) {
			return;
		}
		this.liveInProgress = true;
		try {
			const cams = [...this.camerasById.entries()].filter(([, cam]) => !!cam?.id);
			if (cams.length === 0) {
				return;
			}

			const index = this.liveSnapshotCursor % cams.length;
			this.liveSnapshotCursor = (index + 1) % cams.length;

			const [devId, cam] = cams[index];
			const file = path.join(cfg.snapshotDir, `${devId}_live.jpg`);

			try {
				const snapshotInfo = {};
				await this.requestAccountSnapshot2308(
					'snapshot',
					this.session,
					cam.network_id,
					cam.id,
					cam.thumbnail,
					file,
					cam.apiType,
					snapshotInfo,
				);
				if (this.mjpegUnloading2290) {
					return;
				}
				await this.setLiveStates(devId, file, snapshotInfo.capturedAt);
				this.lastLiveSnapshotBusyInfoByDevId.delete(devId);
				if (this.mjpegServer) {
					try {
						const buf = fs.readFileSync(file);
						this.mjpegServer.pushSnapshot(devId, buf);
					} catch {
						// Cache-Push ist optional – Fehler nicht eskalieren.
					}
				}
			} catch (e) {
				if (this.mjpegUnloading2290) {
					return;
				}
				const msg = String(e?.message || e);
				if (msg.includes('HTTP 409') && msg.includes('System is busy')) {
					const now = Date.now();
					const lastInfo = this.lastLiveSnapshotBusyInfoByDevId.get(devId);
					const message = `Live snapshot skipped for ${cam.name || devId}: ${msg}`;

					if (lastInfo === undefined || now - lastInfo >= this.liveSnapshotBusyInfoIntervalMs) {
						this.log.info(message);
						this.lastLiveSnapshotBusyInfoByDevId.set(devId, now);
					} else {
						this.log.debug(message);
					}
				} else {
					this.log.warn(`Live snapshot error for ${cam.name}: ${msg}`);
				}
			}

			if (this.mjpegUnloading2290) {
				return;
			}
			if (cfg.cleanupOldSnapshots) {
				this.cleanupSnapshots();
			}
		} finally {
			this.liveInProgress = false;
		}
	}

	async setLiveStates(devId, file, capturedAt = null) {
		const base = `cameras.${devId}`;
		await this.setStateAsync(`${base}.commands.snapshot_file`, file, true);
		await this.setStateAsync(`${base}.live.file`, file, true);
		await this.setStateAsync(`${base}.live.mime_type`, 'image/jpeg', true);
		await this.setStateAsync(`${base}.live.timestamp`, capturedAt || '', true);
		await this.publishSnapshotToStorage(devId, file);

		if (this.cfg?.storeBase64) {
			try {
				const b64 = fs.readFileSync(file).toString('base64');
				await this.setStateAsync(`${base}.live.image_base64`, `data:image/jpeg;base64,${b64}`, true);
			} catch {
				// base64-State ist optional – Lesefehler nicht eskalieren.
			}
		}
	}

	async publishSnapshotToStorage(devId, file) {
		try {
			const storagePath = `snapshots/${devId}_live.jpg`;
			const image = fs.readFileSync(file);

			await this.writeFileAsync(`${this.namespace}.storage`, storagePath, image);

			const url = `/${this.namespace}.storage/${storagePath}?t=${Date.now()}`;

			await this.setStateAsync(`cameras.${devId}.live.image_url`, url, true);
		} catch (e) {
			this.log.warn(`VIS snapshot storage failed (${devId}): ${e?.message || e}`);
		}
	}

	resolveStreamHost() {
		const override = (this.cfg?.streamPublicHost || '').trim();
		if (override) {
			return override;
		}
		try {
			const hn = (os.hostname() || '').trim();
			if (hn && hn.toLowerCase() !== 'localhost') {
				return hn;
			}
		} catch {
			// Hostname-Auflösung failed – weiter mit IP-Detection.
		}
		try {
			const ifaces = os.networkInterfaces();
			for (const list of Object.values(ifaces)) {
				for (const addr of list || []) {
					if (addr.family === 'IPv4' && !addr.internal && addr.address) {
						return addr.address;
					}
				}
			}
		} catch {
			// Netzwerk-Interfaces nicht ermittelbar.
		}
		return 'localhost';
	}

	async startHlsServer() {
		if (this.hlsServerStop2259) {
			throw new Error('HLS_SERVER_STOPPING');
		}

		if (this.hlsServerStart2259) {
			return this.hlsServerStart2259;
		}

		const cfg = this.cfg;
		if (!cfg) {
			throw new Error('HLS_CONFIGURATION_UNAVAILABLE');
		}

		const port = cfg.hlsPort;
		const bindHost = cfg.hlsBindHost;

		if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
			throw new Error('HLS_PORT_INVALID');
		}

		if (bindHost !== '127.0.0.1' && bindHost !== '::1') {
			throw new Error('HLS_BIND_HOST_INVALID');
		}

		const matchesBinding = server => {
			const address = server.address();

			return (
				server.listening === true &&
				address !== null &&
				typeof address === 'object' &&
				address.address === bindHost &&
				address.port === port
			);
		};

		if (this.hlsServer) {
			if (!matchesBinding(this.hlsServer)) {
				throw new Error('HLS_SERVER_BIND_MISMATCH');
			}

			return;
		}

		const server = this.createHlsServer2259();

		server.on('error', () => {
			if (this.hlsServer === server) {
				this.log.error('HLS server runtime error');
			}
		});

		server.once('close', () => {
			if (this.hlsServer === server) {
				this.hlsServer = null;
			}
		});

		const starting = (async () => {
			try {
				await new Promise((resolve, reject) => {
					const cleanup = () => {
						server.removeListener('error', onError);

						server.removeListener('listening', onListening);
					};

					const onError = error => {
						cleanup();
						reject(error);
					};

					const onListening = () => {
						cleanup();
						resolve(undefined);
					};

					server.once('error', onError);
					server.once('listening', onListening);

					try {
						server.listen(port, bindHost);
					} catch (error) {
						onError(error);
					}
				});

				if (this.hlsServerStop2259) {
					throw new Error('HLS_SERVER_START_CANCELLED');
				}

				if (!matchesBinding(server)) {
					throw new Error('HLS_SERVER_BIND_MISMATCH');
				}

				this.hlsServer = server;

				this.log.info(`HLS server listening on local port ${port}`);
			} catch (error) {
				await this.closeHlsServer2259(server);

				throw error;
			}
		})();

		this.hlsServerStart2259 = starting;

		try {
			await starting;
		} finally {
			if (this.hlsServerStart2259 === starting) {
				this.hlsServerStart2259 = null;
			}
		}
	}

	createHlsServer2259() {
		const cfg = this.cfg;
		if (!cfg) {
			throw new Error('HLS_CONFIGURATION_UNAVAILABLE');
		}

		const rootDir = path.join(cfg.snapshotDir, 'live');

		// Optional: HLS nur ueber eine Loopback-Adresse
		// fuer einen lokalen Reverse Proxy bereitstellen.
		// Ohne Konfiguration bleibt der Legacy-Modus erhalten.
		const hlsBindHost = String(cfg.hlsBindHost || '').trim();

		if (hlsBindHost && hlsBindHost !== '127.0.0.1' && hlsBindHost !== '::1') {
			throw new Error('HLS_BIND_HOST_INVALID');
		}

		const MIME = {
			'.m3u8': 'application/vnd.apple.mpegurl',
			'.ts': 'video/mp2t',
			'.m4s': 'video/iso.segment',
			'.mp4': 'video/mp4',
		};

		const hlsIdentity = getHlsInstanceIdentity(this.namespace);

		const server = http.createServer((req, res) => {
			// HLS_INSTANCE_HEADER_2256_BEGIN
			res.setHeader(HLS_INSTANCE_HEADER, hlsIdentity);
			// HLS_INSTANCE_HEADER_2256_END
			const respond = status => {
				if (res.headersSent) {
					res.destroy();
					return;
				}
				res.writeHead(status, {
					'Content-Type': 'text/plain; charset=utf-8',
					'Cache-Control': 'no-store',
					'X-Content-Type-Options': 'nosniff',
				});
				res.end();
			};

			try {
				// Keine pauschale CORS-Freigabe.
				res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');

				if (req.method === 'OPTIONS') {
					res.writeHead(204);
					res.end();
					return;
				}

				if (req.method !== 'GET') {
					respond(405);
					return;
				}

				if (typeof req.url !== 'string') {
					respond(404);
					return;
				}

				const requestUrl = new URL(req.url, 'http://localhost');

				const match = requestUrl.pathname.match(/^\/live\/([^/]+)\/([^/]+)$/);

				if (!match) {
					respond(404);
					return;
				}

				const devId = decodeURIComponent(match[1]);
				const filename = decodeURIComponent(match[2]);

				if (
					!/^[A-Za-z0-9_.-]+$/.test(devId) ||
					devId === '.' ||
					devId === '..' ||
					!/^[A-Za-z0-9_-]+\.(?:m3u8|ts)$/.test(filename)
				) {
					respond(403);
					return;
				}

				// HLS_SESSION_ACCESS_1895
				const liveSession = this.liveSessions.get(devId);

				if (
					!liveSession ||
					liveSession.hlsAccessClosed === true ||
					!['immi', 'rtsp_hls', 'dunlin_webrtc'].includes(liveSession.backend)
				) {
					respond(403);
					return;
				}

				const root = path.resolve(rootDir);
				const cameraDir = path.resolve(root, devId);

				if (!cameraDir.startsWith(root + path.sep)) {
					respond(403);
					return;
				}

				const rootStat = fs.lstatSync(root);
				const cameraStat = fs.lstatSync(cameraDir);

				if (
					!rootStat.isDirectory() ||
					!cameraStat.isDirectory() ||
					rootStat.isSymbolicLink() ||
					cameraStat.isSymbolicLink() ||
					fs.realpathSync(root) !== root ||
					fs.realpathSync(cameraDir) !== cameraDir
				) {
					respond(403);
					return;
				}

				// DUNLIN_HLS_ACCESS_2192
				if (liveSession.backend === 'dunlin_webrtc') {
					if (!this.dunlinProcessManager2191?.isActive(devId)) {
						respond(403);
						return;
					}

					const { readDunlinPlaylist } = require('./lib/dunlin/dunlin-hls-access');

					const playlist = readDunlinPlaylist(cameraDir);

					if (!playlist) {
						respond(404);
						return;
					}

					if (filename === 'index.m3u8') {
						res.writeHead(200, {
							'Content-Type': MIME['.m3u8'],
							'Content-Length': playlist.content.length,
							'Cache-Control': 'no-store',
							'X-Content-Type-Options': 'nosniff',
						});

						res.end(playlist.content);
						return;
					}

					if (!playlist.segments.has(filename)) {
						respond(404);
						return;
					}
				}

				const filePath = path.join(cameraDir, filename);
				let fd;

				try {
					if (typeof fs.constants.O_NOFOLLOW !== 'number') {
						respond(503);
						return;
					}

					fd = fs.openSync(
						filePath,
						fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
					);

					const stat = fs.fstatSync(fd);

					if (!stat.isFile()) {
						respond(403);
						return;
					}

					const stream = fs.createReadStream('', {
						fd,
						autoClose: true,
					});

					fd = undefined;

					stream.on('error', () => {
						res.destroy();
					});

					const ext = path.extname(filename).toLowerCase();

					res.writeHead(200, {
						'Content-Type': MIME[ext] || 'application/octet-stream',
						'Content-Length': stat.size,
						'Cache-Control': 'no-store',
						'X-Content-Type-Options': 'nosniff',
					});

					stream.pipe(res);
				} catch (error) {
					respond(error?.code === 'ELOOP' ? 403 : 404);
				} finally {
					if (fd !== undefined) {
						try {
							fs.closeSync(fd);
						} catch {
							// Bereits geschlossen.
						}
					}
				}
			} catch (error) {
				respond(error?.code === 'ENOENT' ? 404 : 403);
			}
		});

		return server;
	}

	async stopHlsServer() {
		if (this.hlsServerStop2259) {
			return this.hlsServerStop2259;
		}

		const starting = this.hlsServerStart2259;

		const stopping = (async () => {
			if (starting) {
				try {
					await starting;
				} catch {
					// Failed or cancelled startup
					// performs its own cleanup.
				}
			}

			// Ensure that the stop promise is published
			// before inspecting the final server state.

			await Promise.resolve();

			const server = this.hlsServer;

			if (!server) {
				return;
			}

			await this.closeHlsServer2259(server);

			if (this.hlsServer === server) {
				this.hlsServer = null;
			}
		})();

		this.hlsServerStop2259 = stopping;

		try {
			await stopping;
		} finally {
			if (this.hlsServerStop2259 === stopping) {
				this.hlsServerStop2259 = null;
			}
		}
	}

	async closeHlsServer2259(server) {
		await new Promise((resolve, reject) => {
			try {
				server.close(error => {
					if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') {
						reject(error);
						return;
					}

					resolve(undefined);
				});

				if (typeof server.closeAllConnections === 'function') {
					server.closeAllConnections();
				}
			} catch (error) {
				if (error?.code === 'ERR_SERVER_NOT_RUNNING') {
					resolve(undefined);
				} else {
					reject(error);
				}
			}
		});
	}

	resolveFfmpegBinary() {
		const configured = String(this.config.ffmpegPath || this.cfg?.ffmpegPath || '').trim();
		if (configured && fs.existsSync(configured)) {
			return configured;
		}
		const candidates = ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/bin/ffmpeg'];
		for (const candidate of candidates) {
			try {
				if (fs.existsSync(candidate)) {
					return candidate;
				}
			} catch {
				// ignore
			}
		}
		return 'ffmpeg';
	}

	isMjpegReady2290() {
		return (
			!this.mjpegUnloading2290 &&
			!this.mjpegStop2290 &&
			!!this.mjpegServer &&
			this.mjpegServer.stopRequested !== true &&
			this.mjpegServer.server?.listening === true
		);
	}

	async clearMjpegStates2290() {
		let failed = false;

		for (const devId of this.camerasById.keys()) {
			for (const [suffix, value] of [
				['stream_url', ''],
				['stream_active', false],
			]) {
				try {
					await this.setStateAsync(`cameras.${devId}.live.${suffix}`, value, true);
				} catch {
					failed = true;
				}
			}
		}

		if (failed) {
			this.log.warn('MJPEG state cleanup incomplete');
		}

		return !failed;
	}

	clearMjpegStatusTimer2290() {
		const timer = this.mjpegStatusTimer;

		this.mjpegStatusTimer = null;

		if (timer !== null && timer !== undefined) {
			this.clearInterval(timer);
		}
	}

	async startMjpegServer() {
		if (this.mjpegUnloading2290 || this.mjpegStop2290) {
			return false;
		}

		if (this.mjpegStart2290) {
			return this.mjpegStart2290;
		}

		if (this.isMjpegReady2290()) {
			return true;
		}

		if (this.mjpegServer) {
			return false;
		}

		const operation = Promise.resolve().then(async () => {
			let candidate = null;

			try {
				if (this.mjpegUnloading2290 || this.mjpegStop2290) {
					return false;
				}

				const cfg = this.cfg;
				if (!cfg) {
					return false;
				}

				const publicHost = this.resolveStreamHost();

				candidate = new MjpegServer({
					adapter: this,
					port: cfg.streamPort,
					token: cfg.streamToken,
					publicHost,
					wiredIntervalSec: cfg.streamWiredIntervalSec,
					batteryIntervalSec: cfg.streamBatteryIntervalSec,
					batteryIdleTimeoutSec: cfg.streamBatteryIdleTimeoutSec,
					batteryMinLevel: cfg.streamBatteryMinLevel,
				});

				this.mjpegStartingServer2290 = candidate;

				await this.refreshMjpegCameraRegistry(candidate);

				if (this.mjpegUnloading2290 || this.mjpegStop2290) {
					throw new Error('MJPEG_MAIN_START_CANCELLED');
				}

				await candidate.start();

				if (
					this.mjpegUnloading2290 ||
					this.mjpegStop2290 ||
					candidate.stopRequested ||
					candidate.server?.listening !== true
				) {
					throw new Error('MJPEG_MAIN_START_CANCELLED');
				}

				const unavailable = () => {
					if (this.mjpegServer === candidate && !this.mjpegUnloading2290 && !this.mjpegStop2290) {
						void this.stopMjpegServer2290().catch(() => {});
					}
				};

				candidate.server.once('close', unavailable);

				candidate.server.once('error', unavailable);

				this.mjpegServer = candidate;

				for (const devId of this.camerasById.keys()) {
					if (!this.isMjpegReady2290()) {
						throw new Error('MJPEG_MAIN_START_CANCELLED');
					}

					await this.setStateAsync(`cameras.${devId}.live.stream_url`, candidate.streamUrl(devId), true);
				}

				if (!this.isMjpegReady2290()) {
					throw new Error('MJPEG_MAIN_START_CANCELLED');
				}

				this.mjpegStatusTimer = this.setInterval(() => {
					if (this.mjpegServer !== candidate || !this.isMjpegReady2290()) {
						return;
					}

					for (const devId of this.camerasById.keys()) {
						const write = Promise.resolve()

							.then(() => {
								if (this.mjpegServer !== candidate || !this.isMjpegReady2290()) {
									return;
								}

								return this.setStateAsync(
									`cameras.${devId}.live.stream_active`,
									candidate.isActive(devId),
									true,
								);
							})

							.catch(() => {});

						this.mjpegStatusWrites2290.add(write);

						void write.then(() => {
							this.mjpegStatusWrites2290.delete(write);
						});
					}
				}, 5000);

				return true;
			} catch (error) {
				if (this.mjpegServer === candidate) {
					this.mjpegServer = null;
				}

				this.clearMjpegStatusTimer2290();

				if (candidate) {
					try {
						await candidate.stop();
					} catch {
						this.log.warn('MJPEG server cleanup incomplete');
					}
				}

				if (!this.mjpegUnloading2290 && !this.mjpegStop2290) {
					this.log.error(
						error?.code === 'EADDRINUSE'
							? 'MJPEG server could not start: port already in use'
							: 'MJPEG server could not start',
					);

					await this.clearMjpegStates2290();
				}

				return false;
			} finally {
				if (this.mjpegStartingServer2290 === candidate) {
					this.mjpegStartingServer2290 = null;
				}
			}
		});

		const pending = operation.finally(() => {
			if (this.mjpegStart2290 === pending) {
				this.mjpegStart2290 = null;
			}
		});

		this.mjpegStart2290 = pending;

		return pending;
	}

	async stopMjpegServer2290() {
		if (this.mjpegStop2290) {
			return this.mjpegStop2290;
		}

		const candidate = this.mjpegServer || this.mjpegStartingServer2290;

		const starting = this.mjpegStart2290;

		const needsCleanup = !!(
			candidate ||
			starting ||
			this.mjpegStatusTimer !== null ||
			this.mjpegStatusWrites2290.size
		);

		this.mjpegServer = null;

		const operation = Promise.resolve().then(async () => {
			this.clearMjpegStatusTimer2290();

			if (candidate) {
				try {
					await candidate.stop();
				} catch {
					this.log.warn('MJPEG server cleanup incomplete');
				}
			}

			if (starting) {
				await starting.catch(() => {});
			}

			await Promise.allSettled([...this.mjpegStatusWrites2290]);

			this.mjpegStartingServer2290 = null;

			if (needsCleanup) {
				await this.clearMjpegStates2290();
			}
		});

		const pending = operation.finally(() => {
			if (this.mjpegStop2290 === pending) {
				this.mjpegStop2290 = null;
			}
		});

		this.mjpegStop2290 = pending;

		return pending;
	}

	async refreshMjpegCameraRegistry(server = this.mjpegServer) {
		if (!server) {
			return;
		}
		for (const [devId, cam] of this.camerasById.entries()) {
			if (!cam?.id || !cam?.network_id) {
				continue;
			}
			const apiType = String(cam.apiType || '').toLowerCase();
			const wired = apiType === 'owl' || apiType === 'mini' || apiType === 'doorbell';
			const meta = {
				name: cam.name || devId,
				apiType: apiType || 'camera',
				wired,
				batteryLevel: this.toNum(cam.battery_state) ?? null,
			};
			const fetchSnapshot = async () => {
				return await this.requestAccountSnapshot2308(
					'snapshotBuffer',
					this.session,
					cam.network_id,
					cam.id,
					cam.thumbnail,
					cam.apiType,
				);
			};
			server.registerCamera(devId, meta, fetchSnapshot);
		}
	}

	requestLive(devId) {
		const server = this.mjpegServer;
		if (!server || !this.isMjpegReady2290()) {
			this.log.warn('MJPEG stream request ignored: server unavailable');

			return false;
		}

		server.manualWake(devId);

		return true;
	}

	async setRealLiveStates(devId, patch = {}) {
		const base = `cameras.${devId}.live`;
		if (Object.prototype.hasOwnProperty.call(patch, 'mode')) {
			await this.setStateAsync(`${base}.mode`, String(patch.mode || ''), true);
		}
		if (Object.prototype.hasOwnProperty.call(patch, 'active')) {
			await this.setStateAsync(`${base}.active`, !!patch.active, true);
		}
		if (Object.prototype.hasOwnProperty.call(patch, 'url')) {
			await this.setStateAsync(`${base}.url`, String(patch.url || ''), true);
		}
		if (Object.prototype.hasOwnProperty.call(patch, 'expires_at')) {
			await this.setStateAsync(`${base}.expires_at`, String(patch.expires_at || ''), true);
		}
		if (Object.prototype.hasOwnProperty.call(patch, 'last_error')) {
			await this.setStateAsync(`${base}.last_error`, String(patch.last_error || ''), true);
		}
		if (Object.prototype.hasOwnProperty.call(patch, 'session_id')) {
			await this.setStateAsync(`${base}.session_id`, String(patch.session_id || ''), true);
		}
		if (Object.prototype.hasOwnProperty.call(patch, 'backend')) {
			await this.setStateAsync(`${base}.backend`, String(patch.backend || ''), true);
		}
	}

	resolveImmiPlaybackUrl(devId, _fallbackUrl) {
		let namespace;

		try {
			namespace = require('./lib/instance-paths').validateNamespace(this.namespace);
		} catch {
			throw new Error('HLS_PLAYBACK_ROUTE_UNAVAILABLE');
		}

		const config = this.config || {};

		// PLAYBACK_PUBLICATION_POLICY_2294_BEGIN
		// Internal HLS addresses are not public playback URLs.

		const webInstance = config.webInstance;

		const webMatch = typeof webInstance === 'string' ? /^web\.(0|[1-9][0-9]*)$/.exec(webInstance) : null;

		if (!webMatch || webMatch[0] !== webInstance || !Number.isSafeInteger(Number(webMatch[1]))) {
			throw new Error('HLS_PLAYBACK_ROUTE_UNAVAILABLE');
		}

		const securityMode = config.liveWebSecurityMode;

		if (securityMode !== 'trustedLan' && securityMode !== 'protected') {
			throw new Error('HLS_PLAYBACK_ROUTE_UNAVAILABLE');
		}

		const cameraId = String(devId);

		if (!/^[0-9]{1,20}$/.test(cameraId)) {
			throw new Error('HLS_PLAYBACK_ROUTE_UNAVAILABLE');
		}

		// Protected playback uses the current browser origin.
		// The WebExtension enforces transport and authorization.
		if (securityMode === 'protected') {
			return `/${namespace}/live/${cameraId}/index.m3u8`;
		}

		// PLAYBACK_PUBLICATION_POLICY_2294_END

		const host = String(config.liveWebLanHost || '').match(/^([0-9.]+):([0-9]{1,5})$/);

		const cidr = String(config.liveWebLanCidr || '').match(/^([0-9.]+)\/([0-9]{1,2})$/);

		const net = require('node:net');

		if (!host || !cidr || !net.isIPv4(host[1]) || !net.isIPv4(cidr[1])) {
			throw new Error('HLS_PLAYBACK_ROUTE_UNAVAILABLE');
		}

		const port = Number(host[2]);
		const bits = Number(cidr[2]);

		if (port < 1 || port > 65535 || bits < 8 || bits > 32) {
			throw new Error('HLS_PLAYBACK_ROUTE_UNAVAILABLE');
		}

		const toNumber = address =>
			address
				.split('.')
				.map(Number)
				.reduce((value, part) => value * 256 + part, 0) >>> 0;

		const network = toNumber(cidr[1]);
		const mask = (0xffffffff << (32 - bits)) >>> 0;

		if ((network & mask) >>> 0 !== network || (toNumber(host[1]) & mask) >>> 0 !== network) {
			throw new Error('HLS_PLAYBACK_ROUTE_UNAVAILABLE');
		}

		const privateRanges = [
			{ base: '10.0.0.0', prefix: 8 },
			{ base: '172.16.0.0', prefix: 12 },
			{ base: '192.168.0.0', prefix: 16 },
		];

		const validNetwork = privateRanges.some(({ base, prefix }) => {
			const privateMask = (0xffffffff << (32 - prefix)) >>> 0;

			return bits >= prefix && (network & privateMask) >>> 0 === toNumber(base);
		});

		if (!validNetwork) {
			throw new Error('HLS_PLAYBACK_ROUTE_UNAVAILABLE');
		}

		return `http://${host[1]}:${port}/${namespace}/live/${cameraId}/index.m3u8`;
	}

	async startImmiHls(devId, cam, live) {
		const generation = this.liveStartGeneration.get(devId);
		const current = () => !this.mjpegUnloading2290 && this.liveStartGeneration.get(devId) === generation;

		if (!current()) {
			throw new Error('IMMI_START_CANCELLED');
		}

		// HLS_PREFLIGHT_2325_startImmiHls_BEGIN
		this.resolveImmiPlaybackUrl(devId);
		// HLS_PREFLIGHT_2325_startImmiHls_END

		const ImmiProcessManager = require('./lib/immi-process-manager');
		const ImmiHlsReadiness = require('./lib/immi-hls-readiness');
		const ImmiLiveController = require('./lib/immi-live-controller');

		if (!live?.immiSession) {
			throw new Error('IMMI_SESSION_MISSING');
		}

		const serial = String(cam?.serial || '').trim();

		if (!serial) {
			throw new Error('IMMI_SERIAL_MISSING');
		}

		if (!/^[A-Za-z0-9_.-]+$/.test(String(devId)) || devId === '.' || devId === '..') {
			throw new Error('IMMI_CAMERA_ID_INVALID');
		}

		const cfg = this.cfg;
		if (!cfg) {
			throw new Error('IMMI_CONFIGURATION_UNAVAILABLE');
		}

		const immiHlsBindHost = String(cfg.hlsBindHost || '').trim();

		if (immiHlsBindHost !== '127.0.0.1' && immiHlsBindHost !== '::1') {
			throw new Error('IMMI_HLS_LOCAL_BIND_REQUIRED');
		}

		const hlsRoot = path.join(cfg.snapshotDir, 'live');

		if (!this.immiProcessManager) {
			this.immiProcessManager = new ImmiProcessManager({
				hlsRoot,
				onDiagnostic: (cameraId, event) => {
					this.log.info(`IMMI_DIAGNOSTIC ${cameraId}: ${event}`);
				},
			});

			this.immiReadiness = new ImmiHlsReadiness(hlsRoot);

			this.immiLiveController = new ImmiLiveController(this.immiProcessManager, this.immiReadiness);
		}

		await this.startHlsServer();

		if (!current()) {
			throw new Error('IMMI_START_CANCELLED');
		}

		// Entscheidend ist die tatsaechliche Socket-Bindung.
		// Ein vorhandener Server kann vorher durch andere
		// Streamingfunktionen gestartet worden sein.
		const immiActualHlsAddress = this.hlsServer?.address?.();

		if (
			this.hlsServer?.listening !== true ||
			!immiActualHlsAddress ||
			typeof immiActualHlsAddress !== 'object' ||
			(immiActualHlsAddress.address !== '127.0.0.1' && immiActualHlsAddress.address !== '::1') ||
			immiActualHlsAddress.address !== immiHlsBindHost
		) {
			throw new Error('IMMI_HLS_RUNTIME_BIND_UNSAFE');
		}

		const controller = this.immiLiveController;
		if (!controller) {
			throw new Error('IMMI_CONTROLLER_UNAVAILABLE');
		}

		const result = await controller.start(String(devId), {
			session: live.immiSession,
			serial,
			timeoutMs: 30000,
		});

		if (!current()) {
			throw new Error('IMMI_START_CANCELLED');
		}

		if (!result.ready) {
			throw new Error(
				`IMMI_STREAM_NOT_READY:${result.reason}${result.lastReason ? `:${result.lastReason}` : ''}`,
			);
		}

		const port = cfg.hlsPort;

		const host = this.resolveStreamHost();

		return this.resolveImmiPlaybackUrl(
			devId,
			`http://${host}:${port}/live/${encodeURIComponent(devId)}/index.m3u8`,
		);
	}

	async startNativeRtsps2081(devId, live, generation) {
		// HLS_PREFLIGHT_2325_startNativeRtsps2081_BEGIN
		this.resolveImmiPlaybackUrl(devId);
		// HLS_PREFLIGHT_2325_startNativeRtsps2081_END

		const id = String(devId);

		if (!require('./lib/liveview-routing').validCameraId(id)) {
			throw new Error('RTSPS_INVALID_CAMERA_ID');
		}

		const current = () => !this.rtspsUnloading2081 && this.liveStartGeneration.get(devId) === generation;

		if (!current()) {
			throw new Error('RTSPS_START_CANCELLED');
		}

		const Manager = require('./lib/rtsps-process-manager');

		const Readiness = require('./lib/immi-hls-readiness');

		const Controller = require('./lib/rtsps-live-controller');

		const { parseLocation } = require('./lib/blink-rtsps-endpoint');

		try {
			parseLocation(live?.sourceUrl);
		} catch {
			throw new Error('RTSPS_ENDPOINT_REJECTED');
		}

		const cfg = this.cfg;
		if (!cfg) {
			throw new Error('RTSPS_CONFIGURATION_UNAVAILABLE');
		}

		const immiHlsBindHost = String(cfg.hlsBindHost || '').trim();

		if (immiHlsBindHost !== '127.0.0.1' && immiHlsBindHost !== '::1') {
			throw new Error('RTSPS_HLS_LOCAL_BIND_REQUIRED');
		}

		const hlsRoot = path.join(cfg.snapshotDir, 'live');

		if (!this.rtspsProcessManager2081) {
			this.rtspsProcessManager2081 = new Manager({
				hlsRoot,

				onDiagnostic: (cameraId, event) => {
					if (event === 'WORKER_EXIT_ERROR') {
						// An explicit stop may terminate
						// the worker with a nonzero code.
						this.log.debug(`RTSPS_DIAGNOSTIC ${cameraId}: ${event}`);

						return;
					}

					this.log.info(`RTSPS_DIAGNOSTIC ${cameraId}: ${event}`);
				},
			});

			this.rtspsLiveController2081 = new Controller(this.rtspsProcessManager2081, new Readiness(hlsRoot));
		}

		await this.startHlsServer();

		// Entscheidend ist die tatsaechliche Socket-Bindung.
		// Ein vorhandener Server kann vorher durch andere
		// Streamingfunktionen gestartet worden sein.
		const immiActualHlsAddress = this.hlsServer?.address?.();

		if (
			this.hlsServer?.listening !== true ||
			!immiActualHlsAddress ||
			typeof immiActualHlsAddress !== 'object' ||
			(immiActualHlsAddress.address !== '127.0.0.1' && immiActualHlsAddress.address !== '::1') ||
			immiActualHlsAddress.address !== immiHlsBindHost
		) {
			throw new Error('RTSPS_HLS_RUNTIME_BIND_UNSAFE');
		}

		if (!current()) {
			throw new Error('RTSPS_START_CANCELLED');
		}

		try {
			const controller = this.rtspsLiveController2081;
			if (!controller) {
				throw new Error('RTSPS_CONTROLLER_UNAVAILABLE');
			}

			const result = await controller.start(
				id,

				{
					location: live.sourceUrl,
					timeoutMs: 30000,
				},
			);

			if (
				!result.ready ||
				!current() ||
				this.rtspsLiveController2081 !== controller ||
				!controller.isRunning(id)
			) {
				throw new Error('RTSPS_START_CANCELLED');
			}
		} catch (error) {
			const message = String(error?.message || '');

			throw new Error(/^RTSPS_[A-Z0-9_]{1,120}$/.test(message) ? message : 'RTSPS_NATIVE_START_FAILED');
		}

		// Observe the specific worker started above.
		// Old worker exits must never stop a new session.

		const exited = this.rtspsProcessManager2081.waitForExit(id);

		exited
			.then(result => {
				if (!current()) {
					return;
				}

				if (!result) {
					return;
				}

				this.log.info(`RTSPS_DIAGNOSTIC ${id}: SESSION_ENDED`);

				this.stopRealLive(devId, 'rtsps_worker_exit').catch(() => {
					this.log.warn('RTSPS_SESSION_CLEANUP_FAILED');
				});
			})
			.catch(() => {
				this.log.warn('RTSPS_EXIT_OBSERVER_FAILED');
			});

		if (!current()) {
			throw new Error('RTSPS_START_CANCELLED');
		}

		const port = cfg.hlsPort;

		const host = this.resolveStreamHost();

		return this.resolveImmiPlaybackUrl(
			devId,
			`http://${host}:${port}/live/${encodeURIComponent(devId)}/index.m3u8`,
		);
	}

	async startHlsProxy(devId, live) {
		// HLS_PREFLIGHT_2325_startHlsProxy_BEGIN
		this.resolveImmiPlaybackUrl(devId);
		// HLS_PREFLIGHT_2325_startHlsProxy_END

		const cfg = this.cfg;
		if (!cfg) {
			throw new Error('HLS_PROXY_CONFIGURATION_UNAVAILABLE');
		}

		const { spawn } = require('node:child_process');
		await this.startHlsServer();
		const outDir = path.join(cfg.snapshotDir, 'live', devId);
		fs.mkdirSync(outDir, { recursive: true });
		const playlist = path.join(outDir, 'index.m3u8');

		try {
			for (const f of fs.readdirSync(outDir)) {
				fs.unlinkSync(path.join(outDir, f));
			}
		} catch {
			// ignore
		}

		const args = [
			'-rtsp_transport',
			'tcp',
			'-i',
			String(live.sourceUrl || ''),
			'-an',
			'-c:v',
			'copy',
			'-t',
			'30',
			'-f',
			'hls',
			'-hls_time',
			'1',
			'-hls_list_size',
			'10',
			'-hls_flags',
			'delete_segments+append_list+independent_segments',
			'-hls_segment_filename',
			path.join(outDir, 'seg_%03d.ts'),
			playlist,
		];

		const ffmpegBin = this.resolveFfmpegBinary();
		let stderr = '';
		/**
		 * Create the asynchronous process error state.
		 *
		 * @param {Error | null} error Initial process error.
		 */
		function createSpawnState(error) {
			return { error };
		}

		const spawnState = createSpawnState(null);
		this.log.info(`ffmpeg live ${devId} starting: ${ffmpegBin}`);
		let proc;
		try {
			proc = spawn(ffmpegBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		} catch (e) {
			throw new Error(`ffmpeg could not be started (${ffmpegBin}): ${e?.message || e}`);
		}
		proc.on('error', err => {
			spawnState.error = err;
		});
		proc.stderr.on('data', chunk => {
			stderr += String(chunk || '');
			if (stderr.length > 4000) {
				stderr = stderr.slice(-4000);
			}
		});
		proc.on('exit', code => {
			if (code && code !== 0) {
				this.log.warn(`ffmpeg live ${devId} exit=${code}: ${stderr.slice(-1000)}`);
			}
			this.liveProcesses.delete(devId);
		});
		this.liveProcesses.set(devId, proc);

		const start = Date.now();
		while (Date.now() - start < 10000) {
			const spawnError = spawnState.error;
			if (spawnError) {
				throw new Error(`ffmpeg start error (${ffmpegBin}): ${spawnError?.message || spawnError}`);
			}
			if (fs.existsSync(playlist)) {
				break;
			}
			if (proc.exitCode != null && proc.exitCode !== 0) {
				throw new Error(`ffmpeg exited with code ${proc.exitCode}: ${stderr.slice(-500)}`);
			}
			await this.delay(250);
		}
		if (!fs.existsSync(playlist)) {
			throw new Error(`HLS playlist was not created: ${stderr.slice(-500)}`);
		}

		return this.resolveImmiPlaybackUrl(
			devId,
			`http://${this.resolveStreamHost()}:${cfg.hlsPort}/live/${encodeURIComponent(devId)}/index.m3u8`,
		);
	}

	/**
	 * Prüft, ob eine Fehlermeldung des LiveView-Starts darauf hindeutet, dass die
	 * Kamera echten LiveView grundsätzlich nicht unterstützt (typischerweise klassische
	 * XT/XT2-Modelle, deren LiveView-Start-API keine immis://-URL zurückgibt).
	 *
	 * @param {Error|string} err - Die abgefangene Fehlermeldung.
	 * @returns {boolean} true, wenn die Cam dauerhaft als nicht unterstützt markiert werden soll.
	 */
	isLiveViewUnsupportedError(err) {
		const msg = String((typeof err === 'string' ? err : err?.message) || err || '').toLowerCase();
		if (!msg) {
			return false;
		}
		// Bekannte Indikatoren: Adapter-LiveView-Helper meldet fehlende immis://-URL,
		// Server-URI nicht parsebar, oder kein server-Feld in der API-Antwort.
		return (
			msg.includes('keinen gueltigen immis') ||
			msg.includes('keinen gültigen immis') ||
			msg.includes('immis:// server') ||
			msg.includes('session.server fehlt') ||
			msg.includes('server uri') ||
			msg.includes('kein server')
		);
	}

	// DUNLIN_NATIVE_START_2191
	async startNativeDunlin2191(devId, cam, generation) {
		// HLS_PREFLIGHT_2325_startNativeDunlin2191_BEGIN
		this.resolveImmiPlaybackUrl(devId);
		// HLS_PREFLIGHT_2325_startNativeDunlin2191_END

		const id = String(devId);

		const current = () => !this.rtspsUnloading2081 && this.liveStartGeneration.get(devId) === generation;

		if (!current()) {
			throw new Error('DUNLIN_START_CANCELLED');
		}

		// Only Dunlin requires Python/GStreamer WebRTC.
		await this.requireDunlinRuntime2213(current);

		const cameras = [...this.camerasById.values()].map(item => ({
			id: item.id,
			apiType: item.apiType,
			isDunlin: item.isDunlin === true,
			ringDeviceId: item.ringDeviceId,
		}));

		const routing = require('./lib/liveview-routing');

		if (routing.getDunlinRoute(id, cam, cameras) !== 'dunlin_webrtc') {
			throw new Error('DUNLIN_MAPPING_INVALID');
		}

		const cfg = this.cfg;
		if (!cfg) {
			throw new Error('DUNLIN_CONFIGURATION_UNAVAILABLE');
		}

		const bindHost = String(cfg.hlsBindHost || '').trim();

		if (!['127.0.0.1', '::1'].includes(bindHost)) {
			throw new Error('DUNLIN_HLS_LOCAL_BIND_REQUIRED');
		}

		const { DunlinProcessManager } = require('./lib/dunlin/dunlin-process-manager');

		const hlsRoot = path.resolve(cfg.snapshotDir, 'live');

		try {
			fs.mkdirSync(hlsRoot, {
				recursive: true,
				mode: 0o700,
			});

			if (!this.dunlinProcessManager2191) {
				this.dunlinProcessManager2191 = new DunlinProcessManager({ hlsRoot });
			}

			await this.startHlsServer();
		} catch {
			throw new Error('DUNLIN_HLS_SETUP_FAILED');
		}

		const address = this.hlsServer?.address?.();

		if (
			this.hlsServer?.listening !== true ||
			!address ||
			typeof address !== 'object' ||
			address.address !== bindHost
		) {
			throw new Error('DUNLIN_HLS_RUNTIME_BIND_UNSAFE');
		}

		if (!current()) {
			throw new Error('DUNLIN_START_CANCELLED');
		}

		const manager = this.dunlinProcessManager2191;

		let result;

		try {
			result = await manager.start(id, {
				cameras,
				session: this.session,
				timeoutMs: 20000,
				maxSessionMs: 60000,
			});
		} catch {
			throw new Error(current() ? 'DUNLIN_NATIVE_START_FAILED' : 'DUNLIN_START_CANCELLED');
		}

		if (!current() || !manager.isActive(id)) {
			throw new Error('DUNLIN_START_CANCELLED');
		}

		// Nur das Ende dieser konkreten Sitzung beobachten.
		result.exited
			.then(() => {
				if (!current()) {
					return;
				}

				this.stopRealLive(devId, 'dunlin_worker_exit').catch(() => {
					this.log.warn('DUNLIN_SESSION_CLEANUP_FAILED');
				});
			})
			.catch(() => {
				this.log.warn('DUNLIN_EXIT_OBSERVER_FAILED');
			});

		const host = bindHost === '::1' ? '[::1]' : bindHost;

		const port = Number(address.port);

		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new Error('DUNLIN_HLS_PORT_INVALID');
		}

		const fallbackUrl = `http://${host}:${port}/live/${id}/index.m3u8`;

		return this.resolveImmiPlaybackUrl(devId, fallbackUrl);
	}

	// LIVEVIEW_LIFECYCLE_LOGGING_2321_BEGIN

	liveLogCamera2321(devId) {
		return typeof devId === 'string' && /^[0-9]{1,20}$/.test(devId) ? devId : 'unknown';
	}

	liveLogBackend2321(backend) {
		return ['dunlin_webrtc', 'immi', 'rtsp_hls', 'blink_direct', 'mjpeg_fallback'].includes(backend)
			? backend
			: 'unknown';
	}

	liveLogReason2321(reason) {
		return [
			'manual',
			'timeout',
			'restart',
			'account-conflict',
			'dunlin_worker_exit',
			'rtsps_worker_exit',
			'start-failed',
		].includes(reason)
			? reason
			: 'other';
	}

	logLiveViewStarted2321(devId, generation) {
		try {
			if (this.liveStartGeneration.get(devId) !== generation || !this.liveStopTimers.has(devId)) {
				return;
			}

			const live = this.liveSessions.get(devId);

			if (!live || typeof live !== 'object' || live.hlsAccessClosed === true) {
				return;
			}

			if (!this.loggedLiveSessions2321) {
				this.loggedLiveSessions2321 = new WeakSet();
			}

			if (this.loggedLiveSessions2321.has(live)) {
				return;
			}

			this.loggedLiveSessions2321.add(live);

			this.log.info(
				`LiveView started: camera=${this.liveLogCamera2321(devId)}, backend=${this.liveLogBackend2321(
					live.backend,
				)}`,
			);
		} catch {
			// Logging must never interrupt streaming.
		}
	}

	logLiveViewStopped2321(devId, live, reason) {
		try {
			if (!live || !this.loggedLiveSessions2321?.has(live)) {
				return;
			}

			// Consume the marker before emitting the message.
			// Concurrent stop requests cannot log it twice.

			this.loggedLiveSessions2321.delete(live);

			this.log.info(
				`LiveView stopped: camera=${this.liveLogCamera2321(devId)}, backend=${this.liveLogBackend2321(
					live.backend,
				)}, reason=${this.liveLogReason2321(reason)}`,
			);
		} catch {
			// Logging must never interrupt cleanup.
		}
	}

	// LIVEVIEW_LIFECYCLE_LOGGING_2321_END

	// LIVEVIEW_COORDINATION_2328_BEGIN

	getLiveOperation2328(devId) {
		if (typeof devId !== 'string' || !/^[0-9]{1,20}$/.test(devId)) {
			throw new Error('INVALID_LIVEVIEW_CAMERA');
		}

		if (!this.liveOperations2328) {
			this.liveOperations2328 = new Map();
		}

		let operation = this.liveOperations2328.get(devId);

		if (!operation) {
			operation = {
				start: null,
				stop: null,
				cancelled: false,
			};

			this.liveOperations2328.set(devId, operation);
		}

		return operation;
	}

	releaseLiveOperation2328(devId, operation) {
		const operations = this.liveOperations2328;
		if (operations && !operation.start && !operation.stop && operations.get(devId) === operation) {
			operations.delete(devId);
		}
	}

	async startRealLive(devId) {
		if (this.mjpegUnloading2290 === true) {
			return;
		}

		const operation = this.getLiveOperation2328(devId);

		if (operation.stop) {
			throw new Error('LIVEVIEW_STOP_IN_PROGRESS');
		}

		if (operation.start) {
			return operation.start;
		}

		operation.cancelled = false;

		const pending = Promise.resolve().then(async () => {
			if (operation.cancelled || this.mjpegUnloading2290 === true) {
				return;
			}

			return this.startRealLiveUnlocked2328(devId);
		});

		operation.start = pending;

		try {
			return await pending;
		} finally {
			if (operation.start === pending) {
				operation.start = null;
			}

			this.releaseLiveOperation2328(devId, operation);
		}
	}

	async stopRealLive(devId, reason = 'manual', preserveStartGeneration = false, expectedGeneration) {
		if (this.mjpegUnloading2290 === true) {
			return;
		}

		if (preserveStartGeneration) {
			throw new Error('INVALID_EXTERNAL_LIVEVIEW_STOP');
		}

		if (expectedGeneration !== undefined && this.liveStartGeneration.get(devId) !== expectedGeneration) {
			return;
		}

		const operation = this.getLiveOperation2328(devId);

		if (operation.stop) {
			return operation.stop;
		}

		const currentSession = this.liveSessions.get(devId);

		if (currentSession) {
			currentSession.hlsAccessClosed = true;
		}

		operation.cancelled = true;

		const starting = operation.start;

		if (starting) {
			// Invalidate a running start before waiting.
			this.liveStartGeneration.set(devId, (this.liveStartGeneration.get(devId) || 0) + 1);
		}

		const pending = Promise.resolve().then(async () => {
			if (starting) {
				try {
					await starting;
				} catch {
					// The original start caller receives the error.
				}
			}

			if (this.mjpegUnloading2290 === true) {
				return;
			}

			return this.stopRealLiveUnlocked2328(devId, reason, false);
		});

		operation.stop = pending;

		try {
			return await pending;
		} finally {
			if (operation.stop === pending) {
				operation.stop = null;
			}

			this.releaseLiveOperation2328(devId, operation);
		}
	}

	// LIVEVIEW_COORDINATION_2328_END

	async startRealLiveUnlocked2328(devId) {
		const cam = this.camerasById.get(devId);
		if (!cam?.id || !cam?.network_id) {
			this.log.warn(`startRealLive: camera ${devId} not found`);
			return;
		}

		// INSTANCE_ACCOUNT_LIVE_GUARD_2310_BEGIN

		const session2310 = this.session;
		const email2310 = this.cfg?.email;
		const api2310 = this.blinkApi2266;
		const observedConflictEpoch2313 = this.accountLiveConflictEpoch2313 || 0;
		const observedGeneration2310 = this.liveStartGeneration.get(devId);

		const liveContextValid2310 = () =>
			!!session2310 &&
			!!api2310 &&
			this.liveSessionMatches2512(session2310, this.session, email2310) &&
			this.cfg?.email === email2310 &&
			this.blinkApi2266 === api2310 &&
			!this.accountLiveCleanup2313 &&
			(this.accountLiveConflictEpoch2313 || 0) === observedConflictEpoch2313 &&
			this.mjpegUnloading2290 !== true;

		if (!liveContextValid2310()) {
			throw new Error('INSTANCE_ACCOUNT_LIVE_UNAVAILABLE');
		}

		await this.assertAccountAvailable2303(email2310);

		// A stop or another start may have superseded
		// this request while account validation was pending.

		if (this.liveStartGeneration.get(devId) !== observedGeneration2310) {
			return;
		}

		if (!liveContextValid2310()) {
			throw new Error('INSTANCE_ACCOUNT_LIVE_UNAVAILABLE');
		}

		// INSTANCE_ACCOUNT_LIVE_GUARD_2310_END

		const generation = (this.liveStartGeneration.get(devId) || 0) + 1;
		this.liveStartGeneration.set(devId, generation);

		await this.stopRealLiveUnlocked2328(devId, 'restart', true);

		if (this.liveStartGeneration.get(devId) !== generation) {
			return;
		}

		// INSTANCE_ACCOUNT_LIVE_RESTART_CHECK_2310_BEGIN

		// Do not initialize a new backend if the session,
		// account or adapter lifecycle changed during cleanup.

		if (!liveContextValid2310()) {
			throw new Error('INSTANCE_ACCOUNT_LIVE_UNAVAILABLE');
		}

		// INSTANCE_ACCOUNT_LIVE_RESTART_CHECK_2310_END

		await this.setRealLiveStates(devId, {
			mode: 'starting',
			active: false,
			url: '',
			expires_at: '',
			last_error: '',
			session_id: '',
			backend: '',
		});
		if (this.liveStartGeneration.get(devId) !== generation) {
			return;
		}

		// UNPUBLISHED_CLOUD_CLEANUP_2329_BEGIN

		let unpublishedCloud2329 = null;

		const operation2329 = this.liveOperations2328?.get(devId);

		const cleanupUnpublished2329 = async () => {
			const pending = unpublishedCloud2329;

			// Consume ownership before awaiting any operation.
			// The same response must never be stopped twice.

			unpublishedCloud2329 = null;

			if (!pending) {
				return;
			}

			const warn = () => {
				try {
					this.log.warn('UNPUBLISHED_CLOUD_SESSION_CLEANUP_INCOMPLETE');
				} catch {
					// Logging must not interrupt cleanup.
				}
			};

			const owned = () =>
				!!operation2329 &&
				!!operation2329.start &&
				this.liveOperations2328?.get(devId) === operation2329 &&
				!this.liveSessions.has(devId) &&
				liveContextValid2310();

			try {
				if (!owned()) {
					warn();
					return;
				}

				// Revalidate the account before an additional cloud call.

				await this.assertAccountAvailable2303(email2310);

				if (!owned() || typeof api2310.stopUnpublishedLiveView2327 !== 'function') {
					warn();
					return;
				}

				const result = await api2310.stopUnpublishedLiveView2327(session2310, pending);

				if (result?.ok !== true) {
					warn();
				}
			} catch {
				warn();
			}
		};

		// UNPUBLISHED_CLOUD_CLEANUP_2329_END

		try {
			let backend = '';
			let publicUrl = '';
			let sessionId = '';
			let expiresAt = new Date(Date.now() + 30000).toISOString();

			let usedFallback = false;

			// Modellbasierte Vorabprüfung (schnellster Weg, kein API-Call):
			// Use the camera type and the API response for routing.
			const nativeEligible2094 = require('./lib/liveview-routing').canAttemptNativeLiveView(devId, cam.apiType);

			const modelIncapable = !nativeEligible2094 && cam.liveViewCapable === false;

			// Selbstlernend: wenn diese Kamera in der Vergangenheit bereits als "kann keinen
			// echten LiveView" markiert wurde, gehen wir sofort in den MJPEG-Fallback.
			const unsupportedStateId = `cameras.${devId}.live.unsupported`;
			let unsupportedCached = false;
			try {
				const cachedState = await this.getStateAsync(unsupportedStateId);
				unsupportedCached = !nativeEligible2094 && cachedState?.val === true;
			} catch {
				// State noch nicht vorhanden – kein Problem, gilt als "nicht markiert".
			}

			// LIVEVIEW_DISPATCH_GUARD_2330_BEGIN

			if (this.mjpegUnloading2290 === true || this.liveStartGeneration.get(devId) !== generation) {
				return;
			}

			if (!liveContextValid2310()) {
				throw new Error('INSTANCE_ACCOUNT_LIVE_UNAVAILABLE');
			}

			// LIVEVIEW_DISPATCH_GUARD_2330_END

			const dunlinRoute2191 = require('./lib/liveview-routing').getDunlinRoute(devId, cam, [
				...this.camerasById.values(),
			]);

			if (dunlinRoute2191 === 'blocked') {
				throw new Error('DUNLIN_MAPPING_INVALID');
			} else if (dunlinRoute2191 === 'dunlin_webrtc') {
				backend = 'dunlin_webrtc';

				publicUrl = await this.startNativeDunlin2191(devId, cam, generation);

				if (this.liveStartGeneration.get(devId) !== generation) {
					return;
				}

				// Lokale Sitzungskennung, keine Blink-Sitzungs-ID.
				sessionId = `dunlin-${generation}-${Date.now()}`;

				expiresAt = new Date(Date.now() + 30000).toISOString();

				await this.setStateAsync(unsupportedStateId, false, true);
			} else if (modelIncapable || unsupportedCached) {
				this.log.debug(
					`LiveView for ${devId} (${cam.name || devId}) is not supported (model '${cam.model || '?'}'), using MJPEG fallback.`,
				);
				usedFallback = true;
			} else if (typeof this.blinkApi2266.startLiveView === 'function') {
				try {
					const live = await this.blinkApi2266.startLiveView(
						this.session,
						cam.network_id,
						cam.id,
						cam.apiType,
					);

					// UNPUBLISHED_CLOUD_CAPTURE_2329_BEGIN

					unpublishedCloud2329 = {
						sessionId: live?.sessionId,
						raw: live?.raw,
						networkId: cam.network_id,
						cameraId: cam.id,
						apiType: cam.apiType || 'camera',
					};

					if (!liveContextValid2310()) {
						return;
					}

					// UNPUBLISHED_CLOUD_CAPTURE_2329_END

					// Eine nach einem Stopp eintreffende Antwort
					// darf keinen IMMI-Prozess mehr starten.
					if (this.liveStartGeneration.get(devId) !== generation) {
						return;
					}

					backend = String(live?.backend || '');
					sessionId = String(live?.sessionId || '');
					expiresAt = String(live?.expiresAt || expiresAt);

					if (backend === 'immi') {
						publicUrl = await this.startImmiHls(devId, cam, live);
					} else if (backend === 'blink_direct') {
						publicUrl = String(live?.sourceUrl || '');
					} else if (backend === 'rtsp_hls') {
						if (require('./lib/liveview-routing').canUseNativeRtsps(devId, cam.apiType)) {
							publicUrl = await this.startNativeRtsps2081(devId, live, generation);
						} else {
							publicUrl = await this.startHlsProxy(devId, live);
						}
					} else {
						throw new Error(`Unknown live backend: ${backend || 'empty'}`);
					}

					// Erfolg: einen evtl. zuvor gesetzten unsupported-Marker zurücknehmen.
					await this.setStateAsync(unsupportedStateId, false, true);
				} catch (e) {
					// CAMERA_V6_ERROR_1930:
					// Preserve the sanitized primary error
					// when no MJPEG server is configured.
					if (!this.mjpegServer && /^CAMERA_LIVEVIEW_V6_[A-Z0-9_]+$/.test(String(e?.message || ''))) {
						// BACKEND_ERROR_1959_BEGIN
						if (e?.message === 'CAMERA_LIVEVIEW_V6_BACKEND_UNCONFIRMED') {
							const allowed = new Set(['RTSP', 'RTSPS', 'HTTPS', 'HTTP', 'WEBRTC', 'OTHER']);

							const category = allowed.has(e.backendCategory) ? e.backendCategory : 'OTHER';

							throw new Error(
								`${e.message}_${category}${
									category === 'RTSPS' &&
									[
										'TRUSTED',
										'UNKNOWN_CA',
										'BAD_IDENTITY',
										'CERT_INVALID',
										'CA_UNAVAILABLE',
										'DNS_FAILED',
										'POLICY_REJECTED',
										'TIMEOUT',
										'TLS_FAILED',
									].includes(e.tlsTrust)
										? `_TLS_${e.tlsTrust}`
										: ''
								}${
									category === 'RTSPS' &&
									typeof e.endpointShape === 'string' &&
									/^(?:(?:IPV4|IPV6|DNS|OTHER)_PORT_(?:IMPLICIT|[1-9][0-9]{0,4})_(?:NO_USERINFO|USERINFO)|UNPARSEABLE)$/.test(
										e.endpointShape,
									)
										? `_${e.endpointShape}`
										: ''
								}`,
							);
						}
						// BACKEND_ERROR_1959_END

						throw e;
					}

					if (
						require('./lib/liveview-routing').canUseNativeRtsps(devId, cam.apiType) &&
						backend === 'rtsp_hls'
					) {
						throw e;
					}

					// IMMI-Fehler nicht als MJPEG-Fallback behandeln.
					if (backend === 'immi' || String(e?.message || '').includes('IMMI_LIVEVIEW_TOKEN_MISSING')) {
						throw e;
					}

					if (this.isLiveViewUnsupportedError(e)) {
						this.log.info(
							`LiveView for ${devId} (${cam.name || devId}) is permanently marked as unsupported (${e?.message || e}). Future attempts will use the MJPEG fallback directly.`,
						);
						try {
							await this.setStateAsync(unsupportedStateId, true, true);
						} catch (markErr) {
							this.log.debug(`Unsupported marker could not be set: ${markErr?.message || markErr}`);
						}
					} else {
						this.log.warn(`startLiveView failed, using MJPEG fallback for ${devId}: ${e?.message || e}`);
					}
					usedFallback = true;
				}
			} else {
				usedFallback = true;
			}

			if (usedFallback) {
				// UNPUBLISHED_CLOUD_FALLBACK_2329_BEGIN

				await cleanupUnpublished2329();

				if (this.liveStartGeneration.get(devId) !== generation || !liveContextValid2310()) {
					return;
				}

				// UNPUBLISHED_CLOUD_FALLBACK_2329_END
				const server = this.mjpegServer;
				if (!server || !this.isMjpegReady2290()) {
					throw new Error('Neither real LiveView nor MJPEG server is available');
				}
				if (!this.requestLive(devId) || this.mjpegServer !== server || !this.isMjpegReady2290()) {
					throw new Error('Neither real LiveView nor MJPEG server is available');
				}
				backend = 'mjpeg_fallback';
				publicUrl = server.streamUrl(devId);
				sessionId = `mjpeg-${Date.now()}`;
				expiresAt = new Date(Date.now() + 30000).toISOString();
			}

			if (this.liveStartGeneration.get(devId) !== generation) {
				return;
			}

			// LIVEVIEW_REGISTRATION_GUARD_2330_BEGIN

			if (this.isAdapterUnloading2414() || this.liveStartGeneration.get(devId) !== generation) {
				return;
			}

			if (!liveContextValid2310()) {
				throw new Error('INSTANCE_ACCOUNT_LIVE_UNAVAILABLE');
			}

			// LIVEVIEW_REGISTRATION_GUARD_2330_END

			this.liveSessions.set(devId, {
				sessionId,
				backend,
				publicUrl,
				expiresAt,
				networkId: cam.network_id,
				cameraId: cam.id,
				apiType: cam.apiType || 'camera',
			});

			// UNPUBLISHED_CLOUD_TRANSFER_2329_BEGIN

			// The registered session is now owned by the normal stop path.

			unpublishedCloud2329 = null;

			// UNPUBLISHED_CLOUD_TRANSFER_2329_END

			const activeWrite = this.setRealLiveStates(devId, {
				mode: 'running',
				active: true,
				url: publicUrl,
				expires_at: expiresAt,
				session_id: sessionId,
				backend,
			});
			this.liveActiveStateWrites.set(devId, activeWrite);
			try {
				await activeWrite;
			} finally {
				if (this.liveActiveStateWrites.get(devId) === activeWrite) {
					this.liveActiveStateWrites.delete(devId);
				}
			}

			if (this.liveStartGeneration.get(devId) !== generation) {
				return;
			}

			// LIVEVIEW_TIMER_GUARD_2330_BEGIN

			if (this.isAdapterUnloading2414() || this.liveStartGeneration.get(devId) !== generation) {
				return;
			}

			// LIVEVIEW_TIMER_GUARD_2330_END

			const t = this.setTimeout(() => {
				this.stopRealLive(devId, 'timeout', false, generation).catch(e =>
					this.log.warn(`stopRealLive timeout ${devId}: ${e?.message || e}`),
				);
			}, 30000);
			this.liveStopTimers.set(devId, t);

			// LIVEVIEW_START_LOG_2321_BEGIN
			this.logLiveViewStarted2321(devId, generation);
			// LIVEVIEW_START_LOG_2321_END
		} catch (e) {
			// IMMI_START_CLEANUP_1627
			// Ein veralteter Start darf keinen neueren beenden.
			if (this.liveStartGeneration.get(devId) !== generation) {
				return;
			}

			try {
				// Beendet IMMI samt Prozessgruppe und entfernt
				// die vorhandene Live-Sitzung.
				await this.stopRealLiveUnlocked2328(devId, 'start-failed');
			} catch (cleanupError) {
				this.log.warn(`Live cleanup failed: ${cleanupError?.message || String(cleanupError)}`);
				// Auch bei einem ioBroker-Statusfehler den
				// Prozess und die Sitzung nicht behalten.
				if (this.rtspsLiveController2081) {
					await this.rtspsLiveController2081.stop(String(devId)).catch(() => {
						this.log.warn('RTSPS_CLEANUP_RETRY_FAILED');
					});
				}

				if (this.liveStartGeneration.get(devId) === generation + 1) {
					await this.dunlinProcessManager2191?.stop(String(devId)).catch(() => {
						this.log.warn('DUNLIN_CLEANUP_RETRY_FAILED');
					});
				}

				await this.immiLiveController?.stop(String(devId)).catch(() => {
					this.log.warn('IMMI_CLEANUP_RETRY_FAILED');
				});
				this.liveSessions.delete(devId);
			}

			// stopRealLive hat die Generation erhoeht.
			// Ein inzwischen gestarteter neuer Vorgang
			// darf keinen alten Fehlerstatus erhalten.
			if (this.liveStartGeneration.get(devId) !== generation + 1) {
				return;
			}

			await this.setRealLiveStates(devId, {
				mode: 'error',
				active: false,
				last_error: e?.message || String(e),
			});
			this.log.warn(`startRealLive ${devId}: ${e?.message || e}`);
		} finally {
			// Covers late responses, backend failures and early returns.

			await cleanupUnpublished2329();
		}
	}

	async stopRealLiveUnlocked2328(devId, reason = 'manual', preserveStartGeneration = false) {
		// HLS_SESSION_CLOSE_1895
		const stoppingSession = this.liveSessions.get(devId);

		if (stoppingSession) {
			stoppingSession.hlsAccessClosed = true;
		}

		if (!preserveStartGeneration) {
			this.liveStartGeneration.set(devId, (this.liveStartGeneration.get(devId) || 0) + 1);
		}

		const timer = this.liveStopTimers.get(devId);
		if (timer) {
			this.clearTimeout(timer);
			this.liveStopTimers.delete(devId);
		}

		// DUNLIN_NATIVE_STOP_2191
		const dunlinStopGeneration2191 = this.liveStartGeneration.get(devId);

		const dunlinManager2191 = this.dunlinProcessManager2191;

		if (dunlinManager2191?.processes.has(String(devId))) {
			await dunlinManager2191.stop(String(devId));

			if (this.liveStartGeneration.get(devId) !== dunlinStopGeneration2191) {
				return;
			}
		}

		// Native RTSPS process group including FFmpeg.

		if (this.rtspsLiveController2081) {
			await this.rtspsLiveController2081.stop(String(devId));
		}

		// IMMI-Prozessgruppe einschliesslich FFmpeg stoppen.
		if (this.immiLiveController) {
			await this.immiLiveController.stop(String(devId));
		}

		const proc = this.liveProcesses.get(devId);
		if (proc) {
			try {
				proc.kill('SIGTERM');
			} catch {
				// ignore
			}
			this.liveProcesses.delete(devId);
		}

		// Ein bereits begonnener active=true-Schreibvorgang
		// muss vor dem abschliessenden active=false enden.
		const pendingActiveWrite = this.liveActiveStateWrites?.get(devId);

		if (pendingActiveWrite) {
			try {
				await pendingActiveWrite;
			} catch {
				// Der Startpfad verarbeitet den Schreibfehler.
			}
		}

		const liveSession = this.liveSessions.get(devId);
		if (!liveSession) {
			await this.setRealLiveStates(devId, {
				mode: 'idle',
				active: false,
				url: '',
				expires_at: '',
				session_id: '',
				backend: '',
				last_error: '',
			});
			return;
		}

		await this.setRealLiveStates(devId, { mode: 'stopping' });

		try {
			if (
				this.session &&
				liveSession.backend !== 'mjpeg_fallback' &&
				liveSession.backend !== 'dunlin_webrtc' &&
				typeof this.blinkApi2266.stopLiveView === 'function'
			) {
				await this.blinkApi2266.stopLiveView(this.session, liveSession);
			}
		} catch (e) {
			this.log.debug(`stopLiveView ${devId}: ${e?.message || e}`);
		}

		this.liveSessions.delete(devId);
		await this.setRealLiveStates(devId, {
			mode: 'idle',
			active: false,
			url: '',
			expires_at: '',
			session_id: '',
			backend: '',
			last_error: reason === 'timeout' ? '' : '',
		});

		// LIVEVIEW_STOP_LOG_2321_BEGIN

		if (stoppingSession === liveSession) {
			this.logLiveViewStopped2321(devId, liveSession, reason);
		}

		// LIVEVIEW_STOP_LOG_2321_END
	}

	async onStateChange(id, state) {
		if (!state || state.ack) {
			return;
		}

		const parts = id.split('.');
		const cmd = parts[parts.length - 1];
		const devId = parts[parts.length - 3];
		const group = parts[parts.length - 4];

		if (cmd === 'clear_session') {
			const email = this.cfg?.email;
			if (!email) {
				this.log.warn('Configuration unavailable.');
				return;
			}
			await this.blinkApi2266.clearSession(email);
			this.session = null;
			this.sessionAutoClearTried = false;
			this.log.info('Blink session cache cleared.');
			await this.setStateAsync(this.stripNs(id), false, true);
			return;
		}

		if (!this.session && !(group === 'cameras' && cmd === 'stop_live')) {
			this.log.warn('Not connected yet.');
			return;
		}

		try {
			// INSTANCE_ACCOUNT_COMMAND_GUARD_2306_BEGIN

			if ((group === 'cameras' || group === 'sync') && !(group === 'cameras' && cmd === 'stop_live')) {
				const session2306 = this.session;
				const email2306 = this.cfg?.email;

				if (!session2306 || this.mjpegUnloading2290 === true) {
					throw new Error('INSTANCE_ACCOUNT_COMMAND_UNAVAILABLE');
				}

				await this.assertAccountAvailable2303(email2306);

				// A session or configuration may have changed
				// while the object view query was pending.

				if (
					!this.session ||
					this.session !== session2306 ||
					this.cfg?.email !== email2306 ||
					this.isAdapterUnloading2414()
				) {
					throw new Error('INSTANCE_ACCOUNT_COMMAND_UNAVAILABLE');
				}
			}

			// INSTANCE_ACCOUNT_COMMAND_GUARD_2306_END

			if (group === 'cameras') {
				const cam = this.camerasById.get(devId);
				if (!cam) {
					throw new Error('Unknown camera (waiting for next poll)');
				}

				if (cmd === 'start_live') {
					if (state.val !== true) {
						return;
					}
					await this.startRealLive(devId);
					await this.setStateAsync(this.stripNs(id), false, true);
				} else if (cmd === 'stop_live') {
					if (state.val !== true) {
						return;
					}
					await this.stopRealLive(devId, 'manual');
					await this.setStateAsync(this.stripNs(id), false, true);
				} else if (cmd === 'motion_detect') {
					const enable = state.val === true;
					if (cam.isDunlin === true) {
						if (typeof state.val !== 'boolean') {
							throw new Error('DUNLIN_MOTION_VALUE_INVALID');
						}
						const session = this.session;
						const email = this.cfg?.email;
						const api = this.blinkApi2266;
						const isCurrent = () =>
							this.cfg?.email === email &&
							this.blinkApi2266 === api &&
							!this.isAdapterUnloading2414() &&
							this.liveSessionMatches2512(session, this.session, email);
						await this.dunlinMotionCoordinator.command(devId, async latest => {
							if (!isCurrent()) {
								throw new Error('DUNLIN_MOTION_SESSION_CHANGED');
							}
							await this.assertAccountAvailable2303(email);
							await api.setMotion(session, cam.network_id, cam.id, enable, cam.apiType, {
								isDunlin: true,
								ringDeviceId: cam.ringDeviceId,
								isCurrent,
							});
							if (!isCurrent()) {
								throw new Error('DUNLIN_MOTION_SESSION_CHANGED');
							}
							await this.setStateAsync(`cameras.${devId}.status.motion_detect_enabled`, enable, true);
							if (latest() && isCurrent()) {
								await this.setStateAsync(this.stripNs(id), enable, true);
							}
						});
					} else {
						await this.blinkApi2266.setMotion(this.session, cam.network_id, cam.id, enable, cam.apiType);
						await this.setStateAsync(`cameras.${devId}.status.motion_detect_enabled`, enable, true);
						await this.setStateAsync(this.stripNs(id), enable, true);
					}
				} else if (cmd === 'snapshot') {
					if (state.val !== true) {
						return;
					}
					const snapshotDir = this.cfg?.snapshotDir;
					if (!snapshotDir) {
						throw new Error('SNAPSHOT_DIRECTORY_UNAVAILABLE');
					}
					const file = path.join(snapshotDir, `${devId}.jpg`);
					const snapshotInfo = {};
					await this.blinkApi2266.snapshot(
						this.session,
						cam.network_id,
						cam.id,
						cam.thumbnail,
						file,
						cam.apiType,
						snapshotInfo,
					);
					await this.setLiveStates(devId, file, snapshotInfo.capturedAt);
					await this.setStateAsync(this.stripNs(id), false, true);
				} else if (cmd === 'fetch_video') {
					if (state.val !== true) {
						return;
					}
					const ts = new Date().toISOString().replace(/[:.]/g, '-');
					const snapshotDir = this.cfg?.snapshotDir;
					if (!snapshotDir) {
						throw new Error('SNAPSHOT_DIRECTORY_UNAVAILABLE');
					}
					const file = path.join(snapshotDir, `${devId}_${ts}.mp4`);
					if (this.isVideoBusyCooldownActive(devId)) {
						await this.writeVideoBusyCooldownState(devId, cam);
						await this.setStateAsync(this.stripNs(id), false, true);
						return;
					}
					try {
						const res = await this.downloadNewestVideoLocalFirst(cam, devId, file);
						await this.updateVideoStates(devId, res);

						// Nach manuellem Download auch die History mit Local-Storage-first aktualisieren.
						try {
							await this.syncCameraHistory(cam, devId, res.localManifest || null);
						} catch (histErr) {
							this.log.debug(
								`History sync after manual download skipped (${cam.name || devId}): ${histErr?.message || histErr}`,
							);
						}
					} catch (e) {
						if (this.isBlinkSystemBusyError(e)) {
							await this.markVideoBusy(devId, cam, e);
						} else {
							await this.setStateAsync(`cameras.${devId}.video.ready`, false, true);
							await this.setStateAsync(`cameras.${devId}.video.lastError`, String(e?.message || e), true);
							this.log.warn(`Video download failed (${cam.name}): ${e?.message || e}`);
						}
					}
					await this.setStateAsync(this.stripNs(id), false, true);
				} else if (cmd === 'live_request') {
					if (state.val !== true) {
						return;
					}
					if (!this.requestLive(devId)) {
						await this.setStateAsync(this.stripNs(id), false, true);

						return;
					}

					await this.setRealLiveStates(devId, {
						mode: 'running',
						active: true,
						url: this.mjpegServer ? this.mjpegServer.streamUrl(devId) : '',
						expires_at: new Date(Date.now() + 30000).toISOString(),
						session_id: `mjpeg-${Date.now()}`,
						backend: 'mjpeg_fallback',
						last_error: '',
					});
					await this.setStateAsync(this.stripNs(id), false, true);
				}
			} else if (group === 'sync') {
				const mod = this.syncById.get(devId);
				if (!mod) {
					throw new Error('Unknown sync module (waiting for next poll)');
				}

				if (cmd === 'armed') {
					const armed = state.val === true;
					await this.blinkApi2266.setArmed(this.session, mod.network_id, armed);
					await this.setStateAsync(`sync.${devId}.status.armed`, armed, true);
					await this.setStateAsync(this.stripNs(id), armed, true);
				}
			}
		} catch (e) {
			this.log.warn(`Command failed (${id}): ${e?.message || e}`);
		}
	}

	async updateArchiveAvailabilityState() {
		const enabled = !!this.cfg?.archiveEnabled;
		const dir = String(this.cfg?.archiveDir || '').trim();

		await this.setStateAsync('archive.enabled', enabled, true);
		await this.setStateAsync('archive.directory', dir, true);

		if (!enabled) {
			await this.setStateAsync('archive.available', false, true);
			await this.setStateAsync('archive.lastError', '', true);
			return false;
		}

		if (!dir) {
			const msg = 'Archive directory is empty';
			await this.setStateAsync('archive.available', false, true);
			await this.setStateAsync('archive.lastError', msg, true);
			return false;
		}

		try {
			fs.mkdirSync(dir, { recursive: true });
			fs.accessSync(dir, fs.constants.W_OK);

			const testFile = path.join(dir, `.iobroker-blink-archive-test-${process.pid}`);
			fs.writeFileSync(testFile, 'test');
			fs.unlinkSync(testFile);

			await this.setStateAsync('archive.available', true, true);
			await this.setStateAsync('archive.lastError', '', true);
			return true;
		} catch (e) {
			const msg = `Archive directory is not writable: ${e?.message || e}`;
			await this.setStateAsync('archive.available', false, true);
			await this.setStateAsync('archive.lastError', msg, true);
			this.log.warn(msg);
			return false;
		}
	}

	safeArchiveSegment(value, fallback = 'unknown') {
		const raw = String(value || '').trim();
		const cleaned = raw
			.replace(/[\\/:*?"<>|]+/g, '_')
			.replace(/\s+/g, '_')
			.replace(/_+/g, '_')
			.replace(/^_+|_+$/g, '');
		return cleaned || fallback;
	}

	archiveTimestamp(value) {
		const d = value ? new Date(value) : new Date();
		const valid = Number.isFinite(d.getTime()) ? d : new Date();
		const pad = (number, width = 2) => String(number).padStart(width, '0');

		const offsetMinutes = -valid.getTimezoneOffset();
		const offsetSign = offsetMinutes >= 0 ? '+' : '-';
		const offsetHours = Math.floor(Math.abs(offsetMinutes) / 60);
		const offsetRemainder = Math.abs(offsetMinutes) % 60;

		const timestamp =
			`${valid.getFullYear()}-${pad(valid.getMonth() + 1)}-${pad(valid.getDate())}` +
			`T${pad(valid.getHours())}-${pad(valid.getMinutes())}-${pad(valid.getSeconds())}` +
			`-${pad(valid.getMilliseconds(), 3)}`;

		return `${timestamp}${offsetSign}${pad(offsetHours)}${pad(offsetRemainder)}`;
	}

	async cleanupOrphanedArchiveFiles() {
		if (!this.cfg?.archiveEnabled) {
			return 0;
		}

		const root = path.resolve(String(this.cfg.archiveDir || '').trim());
		const minimumAgeMs = 48 * 60 * 60 * 1000;
		const now = Date.now();

		const temporaryName = /^\.[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.blink-archive\.tmp$/i;

		const dirs = [root];

		if (this.cfg.archiveCreateCameraFolders !== false) {
			const cameraIds = new Set(Array.from(this.camerasById || [], ([id]) => this.safeArchiveSegment(id)));

			try {
				const entries = await fs.promises.readdir(root, {
					withFileTypes: true,
				});

				for (const entry of entries) {
					if (!entry.isDirectory()) {
						continue;
					}

					const matchingCamera = Array.from(cameraIds).some(
						id => entry.name === id || entry.name.startsWith(`${id}_`),
					);

					if (matchingCamera) {
						dirs.push(path.join(root, entry.name));
					}
				}
			} catch (e) {
				this.log.debug(`Archive cleanup directory scan skipped: ${e.message}`);
			}
		}

		let removed = 0;

		for (const dir of dirs) {
			let entries;

			try {
				entries = await fs.promises.readdir(dir, {
					withFileTypes: true,
				});
			} catch (e) {
				this.log.debug(`Archive cleanup skipped ${dir}: ${e.message}`);
				continue;
			}

			for (const entry of entries) {
				if (!entry.isFile() || !temporaryName.test(entry.name)) {
					continue;
				}

				const file = path.join(dir, entry.name);

				try {
					const stat = await fs.promises.lstat(file);

					if (!stat.isFile() || now - stat.mtimeMs < minimumAgeMs) {
						continue;
					}

					await fs.promises.unlink(file);
					removed++;
				} catch (e) {
					this.log.warn(`Archive temporary file cleanup failed for ${file}: ${e.message}`);
				}
			}
		}

		if (removed > 0) {
			this.log.info(`Removed ${removed} orphaned archive temporary file(s).`);
		}

		return removed;
	}

	async archiveExistingVideoFiles() {
		if (!this.cfg?.archiveEnabled || this.archiveBackfillInProgress) {
			return;
		}

		this.archiveBackfillInProgress = true;
		let archived = 0;

		try {
			const available = await this.updateArchiveAvailabilityState();
			if (!available) {
				return;
			}

			await this.cleanupOrphanedArchiveFiles();

			for (const [devId] of this.camerasById || []) {
				archived += await this.archiveExistingVideoFilesForCamera(devId);
			}

			if (archived > 0) {
				this.log.info(`Archived ${archived} existing local video file(s).`);
			}
		} catch (e) {
			this.log.warn(`Existing video archive backfill failed: ${e?.message || e}`);
		} finally {
			this.archiveBackfillInProgress = false;
		}
	}

	async archiveExistingVideoFilesForCamera(devId) {
		if (!this.cfg?.archiveEnabled) {
			return 0;
		}

		/**
		 * Create an archive state descriptor.
		 *
		 * @param {string} label Archive item label.
		 * @param {string} fileState File state ID.
		 * @param {string} timestampState Timestamp state ID.
		 * @param {string} idState Video ID state.
		 * @param {string | null} sourceState Optional source state ID.
		 */
		function createArchiveItem(label, fileState, timestampState, idState, sourceState) {
			return { label, fileState, timestampState, idState, sourceState };
		}

		const items = [
			createArchiveItem(
				'current',
				`cameras.${devId}.video.file`,
				`cameras.${devId}.video.timestamp`,
				`cameras.${devId}.video.id`,
				null,
			),
		];

		for (let i = 0; i < 10; i++) {
			items.push(
				createArchiveItem(
					`history_${i}`,
					`cameras.${devId}.video.history.${i}.file`,
					`cameras.${devId}.video.history.${i}.timestamp`,
					`cameras.${devId}.video.history.${i}.id`,
					`cameras.${devId}.video.history.${i}.source`,
				),
			);
		}

		let archived = 0;

		for (const item of items) {
			try {
				const fileState = await this.getStateAsync(item.fileState);
				const sourceFile = String(fileState?.val || '');

				if (!this.isUsableFile(sourceFile)) {
					continue;
				}

				const timestampState = await this.getStateAsync(item.timestampState);
				const idState = await this.getStateAsync(item.idState);
				const sourceState = item.sourceState ? await this.getStateAsync(item.sourceState) : null;

				let createdAt = String(timestampState?.val || '');
				if (!createdAt) {
					try {
						createdAt = fs.statSync(sourceFile).mtime.toISOString();
					} catch {
						createdAt = new Date().toISOString();
					}
				}

				const fallbackId = `${item.label}_${path.basename(sourceFile, path.extname(sourceFile))}`;
				const videoId = String(idState?.val || fallbackId);
				const source = String(sourceState?.val || item.label);

				const wasArchived = await this.archiveVideo(devId, {
					file: sourceFile,
					created_at: createdAt,
					id: videoId,
					video_id: videoId,
					size: this.fileSize(sourceFile),
					source,
				});

				if (wasArchived === true) {
					archived++;
				}
			} catch (e) {
				this.log.debug(`Archive backfill skipped ${item.label} for ${devId}: ${e?.message || e}`);
			}
		}

		return archived;
	}

	async archiveFileHash(file) {
		const hash = crypto.createHash('sha256');

		for await (const chunk of fs.createReadStream(file)) {
			hash.update(chunk);
		}

		return hash.digest('hex');
	}

	async findIdenticalArchivedVideo(targetDir, devId, videoId, sourceFile) {
		const sourceStat = await fs.promises.stat(sourceFile);
		const cameraMarker = `_${this.safeArchiveSegment(devId)}_`;
		const videoSuffix = `_${videoId}.mp4`;

		const entries = await fs.promises.readdir(targetDir, {
			withFileTypes: true,
		});

		let sourceHash = null;

		for (const entry of entries) {
			if (!entry.isFile()) {
				continue;
			}

			if (!entry.name.includes(cameraMarker) || !entry.name.endsWith(videoSuffix)) {
				continue;
			}

			const candidate = path.join(targetDir, entry.name);

			// A marked MP4 has not been published successfully.
			// It must never satisfy the duplicate check.
			const markerFile = path.join(targetDir, `.${entry.name}.blink-reservation`);

			try {
				await fs.promises.lstat(markerFile);
				continue;
			} catch (e) {
				if (e.code !== 'ENOENT') {
					throw e;
				}
			}

			const stat = await fs.promises.stat(candidate);

			if (!stat.isFile() || stat.size !== sourceStat.size) {
				continue;
			}

			if (sourceHash === null) {
				sourceHash = await this.archiveFileHash(sourceFile);
			}

			if ((await this.archiveFileHash(candidate)) === sourceHash) {
				return candidate;
			}
		}

		return null;
	}

	async archiveVideo(devId, res) {
		// Serialize archive operations for each camera.
		// Different cameras may continue concurrently.
		if (!this.archiveVideoQueueByDevId) {
			this.archiveVideoQueueByDevId = new Map();
		}

		const key = String(devId);
		const previous = this.archiveVideoQueueByDevId.get(key) || Promise.resolve();

		const { promise: current, resolve: release } = Promise.withResolvers();

		this.archiveVideoQueueByDevId.set(key, current);

		await previous;

		try {
			return await this.archiveVideoUnlocked(devId, res);
		} finally {
			if (this.archiveVideoQueueByDevId.get(key) === current) {
				this.archiveVideoQueueByDevId.delete(key);
			}

			release(undefined);
		}
	}

	async archiveVideoUnlocked(devId, res) {
		if (!this.cfg?.archiveEnabled) {
			return false;
		}

		try {
			const sourceFile = String(res?.file || '');
			if (!this.isUsableFile(sourceFile)) {
				throw new Error('Source video file is missing or empty');
			}

			const archiveDir = String(this.cfg.archiveDir || '').trim();
			if (!archiveDir) {
				throw new Error('Archive directory is empty');
			}

			const available = await this.updateArchiveAvailabilityState();
			if (!available) {
				return false;
			}

			const cam = this.camerasById.get(devId);
			const cameraName = this.safeArchiveSegment(cam?.name || '', '');
			const cameraDirName =
				cameraName && cameraName !== devId
					? `${this.safeArchiveSegment(devId)}_${cameraName}`
					: this.safeArchiveSegment(devId);

			const targetDir =
				this.cfg.archiveCreateCameraFolders !== false ? path.join(archiveDir, cameraDirName) : archiveDir;

			const resolvedRoot = path.resolve(archiveDir);
			const resolvedTargetDir = path.resolve(targetDir);

			if (resolvedTargetDir !== resolvedRoot && !resolvedTargetDir.startsWith(resolvedRoot + path.sep)) {
				throw new Error('Archive target escaped archive directory');
			}

			await fs.promises.mkdir(targetDir, { recursive: true });

			// Resolve symbolic links before writing archive files.
			// The configured archive root may itself be a symlink.
			const realArchiveRoot = await fs.promises.realpath(archiveDir);
			const realTargetDir = await fs.promises.realpath(targetDir);

			if (realTargetDir !== realArchiveRoot && !realTargetDir.startsWith(realArchiveRoot + path.sep)) {
				throw new Error('Archive target escaped archive directory via symbolic link');
			}

			const videoId = this.safeArchiveSegment(res?.id || res?.video_id || path.parse(sourceFile).name, 'clip');
			const ts = this.archiveTimestamp(res?.created_at);
			const existing = await this.findIdenticalArchivedVideo(targetDir, devId, videoId, sourceFile);

			if (existing) {
				this.log.debug(`Archive already contains identical video: ${existing}`);
				return false;
			}

			// Compact local timestamp with explicit UTC offset.
			const shortTimestamp = ts.replace(
				/^(\d{4}-\d{2}-\d{2})T(\d{2}-\d{2}-\d{2})(?:-\d{3})?([+-]\d{4})$/,
				'$1_$2$3',
			);
			const operationId = crypto.randomUUID();
			const temporaryFile = path.join(targetDir, `.${operationId}.blink-archive.tmp`);

			const sourceStat = await fs.promises.stat(sourceFile);
			const sourceHash = await this.archiveFileHash(sourceFile);

			let targetFile;

			try {
				// Write the temporary copy on the destination filesystem.
				await fs.promises.copyFile(sourceFile, temporaryFile, fs.constants.COPYFILE_EXCL);

				const temporaryStat = await fs.promises.stat(temporaryFile);

				if (!temporaryStat.isFile() || temporaryStat.size <= 0 || temporaryStat.size !== sourceStat.size) {
					throw new Error('Temporary archive copy has an invalid size');
				}

				if ((await this.archiveFileHash(temporaryFile)) !== sourceHash) {
					throw new Error('Temporary archive copy SHA-256 mismatch');
				}

				// The complete SHA-256 hash has already been
				// verified against the temporary archive copy.
				const cameraId = this.safeArchiveSegment(devId);
				const hashPrefix = sourceHash.slice(0, 8);
				const namePrefix = `${shortTimestamp}_${cameraId}_${hashPrefix}`;

				// A marker protects the target throughout publication.
				for (let attempt = 0; attempt < 10; attempt++) {
					const unique = attempt === 0 ? '' : `_unique-${crypto.randomUUID()}`;

					const candidate = path.join(targetDir, `${namePrefix}${unique}_${videoId}.mp4`);

					const markerFile = path.join(targetDir, `.${path.basename(candidate)}.blink-reservation`);

					let markerOwned = false;
					let preserveMarker = false;

					try {
						const markerHandle = await fs.promises.open(markerFile, 'wx');

						markerOwned = true;

						try {
							await markerHandle.writeFile(
								JSON.stringify({
									format: 'blink-archive-reservation-v1',
									file: path.basename(candidate),
									token: operationId,
								}),
							);
						} finally {
							await markerHandle.close();
						}

						// No empty MP4 reservation is created.
						// COPYFILE_EXCL refuses existing destinations.
						// Once copying starts, keep the marker on errors.
						preserveMarker = true;

						try {
							await fs.promises.copyFile(temporaryFile, candidate, fs.constants.COPYFILE_EXCL);
						} catch (e) {
							if (e.code === 'EEXIST') {
								preserveMarker = false;
								continue;
							}
							throw e;
						}

						// The target is not published until both
						// its length and full SHA-256 are verified.
						const targetStat = await fs.promises.lstat(candidate);

						if (!targetStat.isFile() || targetStat.size <= 0 || targetStat.size !== sourceStat.size) {
							throw new Error('Published archive copy has an invalid size');
						}

						if ((await this.archiveFileHash(candidate)) !== sourceHash) {
							throw new Error('Published archive copy SHA-256 mismatch');
						}

						// Removing the marker makes the MP4 visible
						// to Grid and the direct HTTP archive route.
						await fs.promises.unlink(markerFile);
						markerOwned = false;

						targetFile = candidate;
						break;
					} catch (e) {
						if (e.code === 'EEXIST') {
							continue;
						}
						throw e;
					} finally {
						// On partial-copy or verification failure,
						// preserve the marker and the MP4.
						if (markerOwned && !preserveMarker) {
							try {
								await fs.promises.unlink(markerFile);
							} catch (e) {
								if (e.code !== 'ENOENT') {
									this.log.warn(`Archive marker cleanup failed: ${e.message}`);
								}
							}
						}
					}
				}

				if (!targetFile) {
					throw new Error('Could not allocate a unique archive filename');
				}
			} finally {
				try {
					await fs.promises.unlink(temporaryFile);
				} catch (e) {
					if (e.code !== 'ENOENT') {
						this.log.warn(`Archive temporary file cleanup failed: ${e.message}`);
					}
				}
			}

			const stat = await fs.promises.stat(targetFile);
			if (!stat.isFile() || stat.size <= 0) {
				throw new Error('Archived video file is empty');
			}

			await this.setStateAsync('archive.available', true, true);
			await this.setStateAsync('archive.lastFile', sourceFile, true);
			await this.setStateAsync('archive.lastTarget', targetFile, true);
			await this.setStateAsync('archive.lastSuccess', new Date().toISOString(), true);
			await this.setStateAsync('archive.lastError', '', true);

			this.log.debug(`Video archived: ${targetFile}`);
			return true;
		} catch (e) {
			const msg = `Video archive failed: ${e?.message || e}`;
			await this.setStateAsync('archive.available', false, true);
			await this.setStateAsync('archive.lastError', msg, true);
			this.log.warn(msg);
			return false;
		}
	}

	async publishMotionSnapshotFromVideo(devId, videoFile) {
		try {
			const ffmpeg = this.cfg?.ffmpegPath || 'ffmpeg';
			let image = null;

			for (const seconds of ['2', '0']) {
				try {
					const { stdout } = await execFileAsync(
						ffmpeg,
						[
							'-nostdin',
							'-hide_banner',
							'-loglevel',
							'error',
							'-ss',
							seconds,
							'-i',
							videoFile,
							'-frames:v',
							'1',
							'-q:v',
							'3',
							'-f',
							'image2pipe',
							'-vcodec',
							'mjpeg',
							'pipe:1',
						],
						{
							encoding: 'buffer',
							maxBuffer: 8 * 1024 * 1024,
							timeout: 30000,
						},
					);

					if (Buffer.isBuffer(stdout) && stdout.length > 100 && stdout[0] === 0xff && stdout[1] === 0xd8) {
						image = stdout;
						break;
					}
				} catch {
					// Bei kurzen Clips das erste Bild versuchen.
				}
			}

			if (!image) {
				throw new Error('No JPEG frame extracted');
			}

			const storagePath = `snapshots/${devId}_motion.jpg`;

			await this.writeFileAsync(`${this.namespace}.storage`, storagePath, image);

			const url = `/${this.namespace}.storage/${storagePath}?t=${Date.now()}`;

			await this.setStateAsync(`cameras.${devId}.video.snapshot_url`, url, true);

			await this.setStateAsync(`cameras.${devId}.video.snapshot_timestamp`, new Date().toISOString(), true);
			return image;
		} catch (e) {
			this.log.warn(`Motion snapshot failed (${devId}): ${e?.message || e}`);
			return null;
		}
	}

	async syncLatestCloudVideos(cameras) {
		if (this.mjpegUnloading2290) {
			return;
		}
		const cfg = this.cfg;
		if (!cfg || this.videoSyncInProgress || !this.session) {
			return;
		}
		this.videoSyncInProgress = true;

		// Manifest-Cache pro Sync-Modul für diesen Lauf.
		// Bei USB/Local-Storage wird das Manifest zuerst geprüft und nur einmal pro Sync-Modul geladen.
		const manifestCacheBySyncId = new Map();

		try {
			for (const cam of cameras) {
				if (this.mjpegUnloading2290) {
					return;
				}
				const devId = this.sanitizeId(cam.id || cam.name);

				// Vorhandenes lokales Video einmalig als VIS-Bild bereitstellen.
				// Funktioniert auch dann, wenn Blink keinen Clip mehr meldet.
				const snapshotFile = path.join(cfg.snapshotDir, `${devId}_latest.mp4`);

				if (this.isUsableFile(snapshotFile) && !this.motionSnapshotBackfillAttempted.has(devId)) {
					const snapshotState = await this.getStateAsync(`cameras.${devId}.video.snapshot_url`);

					if (!snapshotState?.val) {
						this.motionSnapshotBackfillAttempted.add(devId);
						await this.publishMotionSnapshotFromVideo(devId, snapshotFile);
					}
				}
				if (this.isVideoBusyCooldownActive(devId)) {
					continue;
				}

				const lastCheck = this.lastVideoCheckByDevId.get(devId) || 0;
				if (Date.now() - lastCheck < this.videoCheckCooldownMs) {
					continue;
				}
				this.lastVideoCheckByDevId.set(devId, Date.now());

				try {
					let summary = null;
					let latestId = '';
					let latestTs = '';
					let localClip = null;
					let localManifest = null;
					let localSyncId = null;
					let source = '';

					// 1) Local Storage / USB-Stick zuerst.
					const local = await this.getLatestLocalClipForCamera(cam, manifestCacheBySyncId);
					if (this.mjpegUnloading2290) {
						return;
					}
					if (local?.localClip) {
						localClip = local.localClip;
						localManifest = local.localManifest;
						localSyncId = local.syncId;
						source = 'local_storage';

						latestId = this.getClipId(localClip);
						latestTs = this.getClipTimestamp(localClip);
						summary = {
							id: latestId,
							created_at: latestTs,
							source,
						};
					}

					// 2) Cloud nur als Fallback.
					let latest = null;
					if (!localClip) {
						try {
							latest = await this.requestAccountVideo2309(
								'getLatestVideoInfo',
								this.session,
								cam.network_id,
								cam.id,
							);
						} catch (e) {
							if (this.mjpegUnloading2290) {
								return;
							}
							if (e?.code === 'NO_VIDEO') {
								await this.setStateAsync(`cameras.${devId}.video.ready`, false, true);
								await this.setStateAsync(
									`cameras.${devId}.video.lastError`,
									'No video found in Local Storage or cloud',
									true,
								);
								continue;
							}
							throw e;
						}

						if (this.mjpegUnloading2290) {
							return;
						}
						if (!latest) {
							await this.setStateAsync(`cameras.${devId}.video.ready`, false, true);
							await this.setStateAsync(
								`cameras.${devId}.video.lastError`,
								'No video found in Local Storage or cloud',
								true,
							);
							continue;
						}

						source = 'cloud';
						summary = {
							id: latest?.id || latest?.video_id || null,
							created_at: latest?.created_at || '',
							...(await this.requestAccountVideo2309(
								'getLatestVideoSummary',
								this.session,
								cam.network_id,
								cam.id,
							)),
						};
						latestId = String(summary.id || latest?.created_at || latest?.url || '');
						latestTs = String(summary.created_at || '');
					}

					if (this.mjpegUnloading2290) {
						return;
					}
					const tsState = await this.getStateAsync(`cameras.${devId}.video.timestamp`);
					const fileState = await this.getStateAsync(`cameras.${devId}.video.file`);
					const idState = await this.getStateAsync(`cameras.${devId}.video.id`);

					const currentTs = String(tsState?.val || '');
					const currentId = String(idState?.val || '');
					const currentFile = String(fileState?.val || '');
					const haveLocalFile = this.isUsableFile(currentFile);

					const isSameVideo =
						(latestId && currentId && latestId === currentId) ||
						(latestTs && currentTs && latestTs === currentTs);

					if (this.mjpegUnloading2290) {
						return;
					}
					if (isSameVideo && haveLocalFile) {
						await this.setStateAsync(`cameras.${devId}.video.ready`, true, true);
						await this.setStateAsync(`cameras.${devId}.video.lastError`, '', true);
						await this.setStateAsync(`cameras.${devId}.video.size`, this.fileSize(currentFile), true);
						await this.updateDetectionStates(devId, summary);
						if (this.mjpegUnloading2290) {
							return;
						}

						try {
							await this.syncCameraHistory(cam, devId, localManifest, manifestCacheBySyncId);
						} catch (e) {
							this.log.debug(`History sync skipped (${cam.name || devId}): ${e?.message || e}`);
						}
						continue;
					}

					const file = path.join(cfg.snapshotDir, `${devId}_latest.mp4`);
					let res;
					if (source === 'local_storage') {
						try {
							res = await this.requestAccountVideo2309(
								'downloadLocalClip',
								this.session,
								cam.network_id,
								localSyncId,
								localManifest.manifestId,
								latestId,
								file,
							);
							res = {
								...res,
								source: 'local_storage',
								id: latestId,
								created_at: latestTs,
							};
						} catch (e) {
							if (!this.isBlinkSystemBusyError(e)) {
								throw e;
							}

							this.markLocalStorageBusy(localSyncId, cam.network_id, e);
							latest = await this.requestAccountVideo2309(
								'getLatestVideoInfo',
								this.session,
								cam.network_id,
								cam.id,
							);
							if (!latest) {
								await this.setStateAsync(`cameras.${devId}.video.ready`, false, true);
								await this.setStateAsync(
									`cameras.${devId}.video.lastError`,
									'No video found in Local Storage or cloud',
									true,
								);
								continue;
							}
							source = 'cloud';
							res = await this.requestAccountVideo2309(
								'downloadVideo',
								this.session,
								cam.network_id,
								cam.id,
								file,
								latest,
							);
						}
					} else {
						res = await this.requestAccountVideo2309(
							'downloadVideo',
							this.session,
							cam.network_id,
							cam.id,
							file,
							latest,
						);
					}

					await this.updateVideoStates(devId, res);
					if (this.mjpegUnloading2290) {
						return;
					}
					const motionSnapshot = await this.publishMotionSnapshotFromVideo(devId, res.file || file);

					if (this.mjpegUnloading2290) {
						return;
					}
					// Motion notification: Es wurde ein NEUES Video heruntergeladen
					// (isSameVideo war false), das entspricht einer neuen Aufnahme/Bewegung.
					try {
						await this.notifyMotion(devId, cam, latestTs, motionSnapshot);
					} catch (e) {
						this.log.debug(`Motion notification skipped (${cam.name || devId}): ${e?.message || e}`);
					}

					if (this.mjpegUnloading2290) {
						return;
					}
					// Galerie pflegen – Local-Storage zuerst, Cloud nur Fallback.
					try {
						await this.syncCameraHistory(cam, devId, localManifest, manifestCacheBySyncId);
					} catch (e) {
						this.log.debug(`History sync skipped (${cam.name || devId}): ${e?.message || e}`);
					}
				} catch (e) {
					if (this.mjpegUnloading2290) {
						return;
					}
					if (this.isBlinkSystemBusyError(e)) {
						await this.markVideoBusy(devId, cam, e);
						continue;
					}

					this.log.debug(`Video sync skipped (${cam.name || devId}): ${e?.message || e}`);
				}
			}
		} finally {
			this.videoSyncInProgress = false;
		}
	}

	/**
	 * Pflegt die Galerie der 10 neuesten Clips einer Kamera als Ring-Buffer.
	 * Slot 0 ist der neueste Clip, Slot 9 der älteste. Quelle: zuerst Cloud
	 * (schneller, kein Stick-Upload nötig), Fallback Local-Storage.
	 *
	 * @param {object} cam - Kamera-Objekt aus getDevices.
	 * @param {string} devId - sanitized Device-ID.
	 * @param {object} [localManifestHint] - Optionales bereits geholtes Local-Manifest.
	 * @param {Map<string, object|null>|null} [manifestCacheBySyncId] - Gemeinsamer Manifest-Cache des Synchronisationslaufs.
	 */
	async syncCameraHistory(cam, devId, localManifestHint = null, manifestCacheBySyncId = null) {
		const historyKey = String(devId);

		if (this.historySyncInProgressByDevId.has(historyKey)) {
			this.log.debug(`History sync already running for ${cam.name || devId}; skipping concurrent request.`);
			return;
		}

		this.historySyncInProgressByDevId.add(historyKey);

		try {
			const HISTORY_SIZE = 10;
			const base = `cameras.${devId}.video.history`;

			// Zurückgelassene Backups nach Absturz oder Rollback-Fehler
			// dürfen nicht durch einen neuen History-Abgleich überholt werden.
			const backupPrefix = `.blink-history-backup-${devId}-`;
			const historyDirectory = this.cfg?.snapshotDir;

			if (!historyDirectory) {
				this.log.error(
					`History backup check failed (${cam.name || devId}): snapshot directory unavailable; sync skipped.`,
				);
				return;
			}

			let pendingHistoryBackups;

			try {
				pendingHistoryBackups = fs
					.readdirSync(historyDirectory, { withFileTypes: true })
					.filter(entry => entry.isDirectory() && entry.name.startsWith(backupPrefix))
					.map(entry => path.join(historyDirectory, entry.name));
			} catch (e) {
				this.log.error(`History backup check failed (${cam.name || devId}): ${e.message}; sync skipped.`);
				return;
			}

			if (pendingHistoryBackups.length) {
				this.log.error(
					`History backup recovery required (${cam.name || devId}): ` +
						`${pendingHistoryBackups.join(', ')}; history sync blocked to protect existing data.`,
				);
				return;
			}

			const syncId = this.findSyncIdForNetwork(cam.network_id);
			let wanted = [];
			let source = '';
			let localManifest = localManifestHint || null;

			// 1) Local Storage / USB-Stick zuerst.
			if (syncId) {
				if (!localManifest) {
					localManifest = await this.getLocalStorageManifestCached(
						cam.network_id,
						syncId,
						manifestCacheBySyncId,
					);
				}

				if (localManifest) {
					wanted = this.findLocalClipsForCamera(localManifest, cam).slice(0, HISTORY_SIZE);
					if (wanted.length) {
						source = 'local_storage';
					}
				}
			}

			// 2) Cloud nur als Fallback.
			if (!wanted.length) {
				try {
					const result = await this.requestAccountVideo2309(
						'getHistoryClips',
						this.session,
						cam.network_id,
						cam.id,
						cam.name,
						{
							// Keine erneute Manifest-Anforderung nach
							// bereits erfolgter Prüfung oder Cooldown.
							syncId: localManifest ? syncId : null,
							localManifest,
							limit: HISTORY_SIZE,
						},
					);

					wanted = Array.isArray(result?.clips) ? result.clips.slice(0, HISTORY_SIZE) : [];
					source = result?.source || 'cloud';
				} catch (e) {
					if (this.isBlinkSystemBusyError(e)) {
						await this.markVideoBusy(devId, cam, e);
						return;
					}
					throw e;
				}
			}

			// Fehlerhafte Cloud-Clips während ihres Cooldowns auslassen.
			// Die verbleibenden Clips werden neu auf Slots verteilt.
			if (source === 'cloud') {
				const now = Date.now();

				for (const [key, until] of this.corruptCloudClipUntil) {
					if (until <= now) {
						this.corruptCloudClipUntil.delete(key);
					}
				}

				const countBefore = wanted.length;

				wanted = wanted.filter(clip => {
					const key = `${devId}:${this.getClipId(clip)}`;
					return !this.corruptCloudClipUntil.has(key);
				});

				if (wanted.length < countBefore) {
					this.log.debug(
						`History filtered ${countBefore - wanted.length} corrupt cloud clip(s) for ${cam.name || devId}`,
					);
				}
			}

			if (!wanted.length) {
				return;
			}

			// 2) Bekannte Clip IDs pro Slot einsammeln.
			const knownIds = [];
			for (let i = 0; i < HISTORY_SIZE; i++) {
				const st = await this.getStateAsync(`${base}.${i}.id`);
				knownIds.push(String(st?.val || ''));
			}

			const slotFile = i => path.join(historyDirectory, `${devId}_history_${i}.mp4`);
			const tmpFile = i => path.join(historyDirectory, `.${devId}_history_${i}.tmp.mp4`);

			const isValidHistoryFile = filePath => {
				try {
					const st = fs.statSync(filePath);
					return st.isFile() && st.size > 0;
				} catch {
					return false;
				}
			};

			// 3) History gilt nur als aktuell, wenn Clip IDs UND lokale MP4 fileen passen.
			const wantedIds = wanted.map(c => this.getClipId(c));
			const sameIds =
				wantedIds.every((id, idx) => id === knownIds[idx]) && knownIds.slice(wanted.length).every(id => !id);
			const sameFilesExist = wantedIds.every((_id, idx) => isValidHistoryFile(slotFile(idx)));

			if (sameIds && sameFilesExist) {
				return;
			}

			if (sameIds && !sameFilesExist) {
				this.log.info(
					`History files are missing or 0 bytes for ${cam.name || devId}; reloading affected slots.`,
				);
			}

			try {
				// 4) Für jeden Slot festlegen: Reuse aus altem Slot oder neu downloaden?
				const sources = new Array(HISTORY_SIZE).fill(null); // 'reuse:<oldIdx>' | 'download'
				for (let newIdx = 0; newIdx < wanted.length; newIdx++) {
					const oldIdx = knownIds.indexOf(wantedIds[newIdx]);
					sources[newIdx] =
						oldIdx >= 0 && isValidHistoryFile(slotFile(oldIdx)) ? `reuse:${oldIdx}` : 'download';
				}

				// 4a) Reuse: alte Slot-Datei → Temp-Datei.
				for (let i = 0; i < wanted.length; i++) {
					const src = sources[i];
					if (typeof src === 'string' && src.startsWith('reuse:')) {
						const oldIdx = Number(src.slice(6));
						const from = slotFile(oldIdx);
						const to = tmpFile(i);
						try {
							fs.copyFileSync(from, to);
						} catch (e) {
							sources[i] = 'download';
							this.log.debug(`History reuse failed for slot ${oldIdx}→${i}: ${e.message}`);
						}
					}
				}

				// 4b) Download: je nach Quelle Cloud oder Local Storage.
				for (let i = 0; i < wanted.length; i++) {
					if (sources[i] !== 'download') {
						continue;
					}
					const clip = wanted[i];
					try {
						if (source === 'cloud') {
							await this.requestAccountVideo2309('downloadCloudClip', this.session, clip, tmpFile(i));
						} else {
							if (!localManifest?.manifestId) {
								localManifest = await this.getLocalStorageManifestCached(
									cam.network_id,
									syncId,
									manifestCacheBySyncId,
								);
							}
							await this.requestAccountVideo2309(
								'downloadLocalClip',
								this.session,
								cam.network_id,
								syncId,
								localManifest.manifestId,
								this.getClipId(clip),
								tmpFile(i),
							);
						}
					} catch (e) {
						// Blink HTTP 400 / Code 723: beschädigter Cloud-Clip.
						const errorMessage = String(e?.message || e || '');
						const isCorruptCloudClip =
							source === 'cloud' &&
							(e?.statusCode === 400 || /HTTP\s+400/i.test(errorMessage)) &&
							(/"code"\s*:\s*723\b/.test(errorMessage) || /Media corrupt/i.test(errorMessage));

						if (isCorruptCloudClip) {
							const clipId = String(this.getClipId(clip));
							const key = `${devId}:${clipId}`;
							const until = Date.now() + this.corruptCloudClipCooldownMs;

							this.corruptCloudClipUntil.set(key, until);

							this.log.warn(
								`History cloud clip corrupt (${cam.name}, clip ${clipId}): ` +
									`download paused until ${new Date(until).toISOString()} ` +
									`(${errorMessage})`,
							);
							return;
						}

						if (this.isBlinkSystemBusyError(e)) {
							if (source === 'local_storage') {
								this.markLocalStorageBusy(syncId, cam.network_id, e);
							} else {
								await this.markVideoBusy(devId, cam, e);
							}
							return; // Nur diese Kamera/dieses Sync-Modul pausieren, andere Kameras laufen weiter.
						}

						this.log.warn(
							`History-Download failed (${cam.name} Slot ${i}, clip ${this.getClipId(clip)}): ${e.message}`,
						);
						return; // Slot-Lauf abbrechen, alte Daten bleiben erhalten
					}
				}

				// Alle vorbereiteten MP4-Dateien vor der Umstellung prüfen.
				// Bei einer fehlenden oder leeren Datei bleiben die alten
				// History-Slots und States unverändert.
				for (let i = 0; i < wanted.length; i++) {
					if (!isValidHistoryFile(tmpFile(i))) {
						this.log.warn(`History staging invalid (${cam.name} Slot ${i}): missing or empty MP4`);
						return;
					}
				}

				// 4c) Dateien und States vor der Aktualisierung sichern.
				const backupDir = fs.mkdtempSync(
					path.join(path.dirname(slotFile(0)), `.blink-history-backup-${devId}-`),
				);
				const originalFiles = new Array(HISTORY_SIZE).fill(false);
				const previousStates = [];
				const stateFields = ['file', 'timestamp', 'id', 'source'];
				let keepBackup = false;
				let filesTouched = false;

				try {
					// Bisherige State-Werte vollständig einlesen.
					for (let i = 0; i < HISTORY_SIZE; i++) {
						for (const field of stateFields) {
							const key = `${base}.${i}.${field}`;
							const state = await this.getStateAsync(key);
							previousStates.push({
								key,
								value: state?.val ?? '',
							});
						}
					}

					// Alle bisherigen MP4-Dateien sichern.
					for (let i = 0; i < HISTORY_SIZE; i++) {
						if (fs.existsSync(slotFile(i))) {
							fs.copyFileSync(slotFile(i), path.join(backupDir, `${i}.mp4`));
							originalFiles[i] = true;
						}
					}

					// History backup manifest: Zustand vor dem ersten
					// Dateiaustausch dauerhaft dokumentieren.
					const backupManifest = {
						version: 1,
						cameraId: String(devId),
						createdAt: new Date().toISOString(),
						historySize: HISTORY_SIZE,
						originalFiles,
						previousStates,
					};

					const manifestTempPath = path.join(backupDir, 'manifest.json.tmp');
					const manifestPath = path.join(backupDir, 'manifest.json');

					let manifestFd;
					try {
						manifestFd = fs.openSync(manifestTempPath, 'wx');
						fs.writeFileSync(manifestFd, JSON.stringify(backupManifest, null, 2), 'utf8');
						fs.fsyncSync(manifestFd);
					} finally {
						if (manifestFd !== undefined) {
							fs.closeSync(manifestFd);
						}
					}

					fs.renameSync(manifestTempPath, manifestPath);

					this.log.debug(`History backup manifest prepared (${cam.name || devId})`);

					try {
						filesTouched = true;

						// Neue MP4-Dateien übernehmen.
						for (let i = 0; i < wanted.length; i++) {
							fs.renameSync(tmpFile(i), slotFile(i));
						}

						// Nicht mehr benötigte Slots entfernen.
						for (let i = wanted.length; i < HISTORY_SIZE; i++) {
							try {
								fs.unlinkSync(slotFile(i));
							} catch (e) {
								if (e.code !== 'ENOENT') {
									throw e;
								}
							}
						}

						// Erst jetzt sämtliche ioBroker-States schreiben.
						for (let i = 0; i < HISTORY_SIZE; i++) {
							if (i < wanted.length) {
								const clip = wanted[i];

								await this.setStateAsync(`${base}.${i}.file`, slotFile(i), true);
								await this.setStateAsync(`${base}.${i}.timestamp`, this.getClipTimestamp(clip), true);
								await this.setStateAsync(`${base}.${i}.id`, this.getClipId(clip), true);
								await this.setStateAsync(`${base}.${i}.source`, source, true);
							} else {
								for (const field of stateFields) {
									await this.setStateAsync(`${base}.${i}.${field}`, '', true);
								}
							}
						}
					} catch (e) {
						this.log.warn(`History update failed (${cam.name}): ${e.message}`);

						let rollbackFailed = false;

						// Ursprüngliche MP4-Dateien zurücksichern.
						if (filesTouched) {
							for (let i = 0; i < HISTORY_SIZE; i++) {
								try {
									if (originalFiles[i]) {
										fs.copyFileSync(path.join(backupDir, `${i}.mp4`), slotFile(i));
									} else {
										try {
											fs.unlinkSync(slotFile(i));
										} catch (removeError) {
											if (removeError.code !== 'ENOENT') {
												throw removeError;
											}
										}
									}
								} catch (restoreError) {
									rollbackFailed = true;
									this.log.error(
										`History file rollback failed (${cam.name} Slot ${i}): ${restoreError.message}`,
									);
								}
							}
						}

						// Veränderte ioBroker-States zurücksetzen.
						for (const previous of previousStates) {
							try {
								const current = await this.getStateAsync(previous.key);

								if (current?.val !== previous.value) {
									await this.setStateAsync(previous.key, previous.value, true);
								}
							} catch (restoreError) {
								rollbackFailed = true;
								this.log.error(
									`History state rollback failed (${previous.key}): ${restoreError.message}`,
								);
							}
						}

						keepBackup = rollbackFailed;

						if (rollbackFailed) {
							this.log.error(`History rollback incomplete; backup retained: ${backupDir}`);
						}

						return;
					}

					this.log.debug(`History updated for ${cam.name}: ${wanted.length} slots (${source})`);
				} finally {
					// Backups erst nach erfolgreicher Verarbeitung oder
					// vollständiger Rücksicherung entfernen.
					if (!keepBackup) {
						try {
							fs.rmSync(backupDir, {
								recursive: true,
								force: true,
							});
						} catch (e) {
							this.log.warn(`History backup cleanup failed: ${e.message}`);
						}
					}
				}
			} finally {
				// Temporary history files must never survive an aborted update.
				for (let i = 0; i < HISTORY_SIZE; i++) {
					try {
						fs.unlinkSync(tmpFile(i));
					} catch (e) {
						if (e.code !== 'ENOENT') {
							this.log.debug(`History temp cleanup slot ${i} failed: ${e.message}`);
						}
					}
				}
			}
		} finally {
			this.historySyncInProgressByDevId.delete(historyKey);
		}
	}

	async updateDetectionStates(devId, summary) {
		await this.setStateAsync(`cameras.${devId}.status.smart_detection`, !!summary?.smart_detection, true);
		await this.setStateAsync(`cameras.${devId}.status.person_detected`, !!summary?.person_detected, true);
		await this.setStateAsync(`cameras.${devId}.status.vehicle_detected`, !!summary?.vehicle_detected, true);
		await this.setStateAsync(`cameras.${devId}.status.animal_detected`, !!summary?.animal_detected, true);
		await this.setStateAsync(`cameras.${devId}.status.package_detected`, !!summary?.package_detected, true);
		await this.setStateAsync(`cameras.${devId}.status.detection_type`, String(summary?.detection_type || ''), true);
		await this.setStateAsync(
			`cameras.${devId}.status.smart_detection_raw`,
			String(summary?.smart_detection_raw || ''),
			true,
		);
		await this.setStateAsync(`cameras.${devId}.status.motion_source`, String(summary?.motion_source || ''), true);
	}

	async updateVideoStates(devId, res) {
		const ts = String(res?.created_at || new Date().toISOString());
		const videoId = String(res?.id || res?.video_id || '');
		await this.setStateAsync(`cameras.${devId}.video.file`, String(res?.file || ''), true);
		await this.setStateAsync(`cameras.${devId}.video.timestamp`, ts, true);
		await this.setStateAsync(`cameras.${devId}.video.id`, videoId, true);
		await this.setStateAsync(`cameras.${devId}.video.size`, Number(res?.size || 0), true);
		await this.setStateAsync(`cameras.${devId}.video.ready`, true, true);
		await this.setStateAsync(`cameras.${devId}.video.lastError`, '', true);
		await this.updateDetectionStates(devId, res);
		await this.archiveVideo(devId, res);
	}

	/**
	 * Versendet eine Benachrichtigung über alle aktivierten Kanäle eines Auslösers.
	 *
	 * @param {object} channelCfg - Kanal-Konfiguration (z. B. this.cfg.notify.battery).
	 * @param {string} title - Titel/Betreff der Nachricht.
	 * @param {string} message - Nachrichtentext.
	 * @param {Buffer|null} [telegramPhoto] - Optionales JPEG-Bild für Telegram.
	 * @returns {Promise<string[]>} Liste der Kanäle, an die erfolgreich gesendet wurde.
	 */
	async sendNotification(channelCfg, title, message, telegramPhoto = null) {
		const sent = [];
		if (!channelCfg) {
			return sent;
		}

		// Telegram
		if (channelCfg.telegram?.enabled && channelCfg.telegram.instance) {
			try {
				const payload =
					Buffer.isBuffer(telegramPhoto) && channelCfg.telegram.photoEnabled === true
						? {
								text: telegramPhoto,
								type: 'photo',
								caption: `${title}\n\n${message}`.slice(0, 200),
							}
						: { text: `${title}\n\n${message}` };
				const users = channelCfg.telegram.users;
				if (users) {
					// Mehrere User kommagetrennt – an jeden einzeln senden.
					for (const user of users
						.split(',')
						.map(u => u.trim())
						.filter(Boolean)) {
						await this.sendNotificationAsync2415(channelCfg.telegram.instance, 'send', {
							...payload,
							user,
						});
					}
				} else {
					await this.sendNotificationAsync2415(channelCfg.telegram.instance, 'send', payload);
				}
				sent.push('telegram');
			} catch (e) {
				this.log.warn(`Telegram notification failed: ${e?.message || e}`);
			}
		}

		// Pushover
		if (channelCfg.pushover?.enabled && channelCfg.pushover.instance) {
			try {
				await this.sendNotificationAsync2415(channelCfg.pushover.instance, 'send', {
					title,
					message,
					priority: 0,
				});
				sent.push('pushover');
			} catch (e) {
				this.log.warn(`Pushover notification failed: ${e?.message || e}`);
			}
		}

		// E-Mail
		if (channelCfg.email?.enabled && channelCfg.email.instance) {
			try {
				const mail = { subject: title, text: message };
				if (channelCfg.email.to) {
					mail.to = channelCfg.email.to;
				}
				await this.sendNotificationAsync2415(channelCfg.email.instance, 'send', mail);
				sent.push('email');
			} catch (e) {
				this.log.warn(`Email notification failed: ${e?.message || e}`);
			}
		}

		return sent;
	}

	/**
	 * Promise-Wrapper um adapter.sendTo mit Fehlerbehandlung.
	 *
	 * @param {string} instance - Ziel-Instanz (z. B. 'email.0').
	 * @param {string} command - sendTo-Kommando (in der Regel 'send').
	 * @param {object} payload - Nachrichten-Payload.
	 * @returns {Promise<object>} Antwort der Ziel-Instanz.
	 */
	sendNotificationAsync2415(instance, command, payload) {
		return new Promise((resolve, reject) => {
			this.sendTo(instance, command, payload, res => {
				if (res && (typeof res === 'object' || typeof res === 'function') && 'error' in res && res.error) {
					reject(new Error(String(res.error)));
				} else {
					resolve(res);
				}
			});
		});
	}

	/**
	 * Löst eine Motion notification für eine Kamera aus, sofern aktiviert
	 * und der Cooldown nicht greift.
	 *
	 * @param {string} devId - Bereinigte Geräte-ID.
	 * @param {object} cam - Kamera-Objekt.
	 * @param {string} [videoTs] - Zeitstempel des neuen Videos.
	 * @param {Buffer|null} [telegramPhoto] - Optionales JPEG-Bild für Telegram.
	 * @returns {Promise<void>}
	 */
	async notifyMotion(devId, cam, videoTs, telegramPhoto = null) {
		const motionCfg = this.cfg?.notify?.motion;
		if (!motionCfg || !motionCfg.enabled) {
			return;
		}

		const cooldownMs = motionCfg.cooldownMinutes * 60 * 1000;
		const last = this.lastMotionNotifyByDevId.get(devId) || 0;
		if (last && Date.now() - last < cooldownMs) {
			this.log.debug(`Motion notification (${cam.name || devId}) is in cooldown; skipped.`);
			return;
		}

		const when = videoTs ? new Date(videoTs).toLocaleString('en-US') : new Date().toLocaleString('en-US');
		const title = 'Blink motion detected';
		const message = `Camera: ${cam.name || devId}\nTime: ${when}`;

		const sent = await this.sendNotification(motionCfg, title, message, telegramPhoto);
		if (sent.length) {
			this.lastMotionNotifyByDevId.set(devId, Date.now());
			this.log.debug(`Motion notification (${cam.name || devId}) sent via: ${sent.join(', ')}`);
		}
	}

	async checkBatteryWarning(devId, cam) {
		const base = `cameras.${devId}`;

		const apiType = String(cam.apiType || '').toLowerCase();
		const nameLc = String(cam.name || '').toLowerCase();
		const serialLc = String(cam.serial || '').toLowerCase();

		const noBatteryDevice =
			apiType === 'owl' ||
			apiType === 'mini' ||
			nameLc.includes('pantilt') ||
			nameLc.includes('pan tilt') ||
			nameLc.includes('blink mini') ||
			nameLc.includes('mini') ||
			serialLc.includes('mini');

		if (noBatteryDevice) {
			await this.setStateAsync(`${base}.battery.low`, false, true);
			await this.setStateAsync(`${base}.battery.warningSent`, false, true);
			await this.setStateAsync(`${base}.battery.lastMessage`, 'no built in battery', true);
			return;
		}

		const cfg = this.cfg;
		if (!cfg) {
			return;
		}

		const volt = this.toNum(cam.battery_volt ?? cam.battery);
		const thresh = this.toNum(cfg.batteryWarningThresholdVolt) ?? 1.1;

		if (volt === null) {
			await this.setStateAsync(`${base}.battery.low`, false, true);
			return;
		}

		const isLow = volt <= thresh;
		await this.setStateAsync(`${base}.battery.low`, isLow, true);

		if (!cfg.batteryWarningEnabled || !isLow) {
			if (!isLow) {
				await this.setStateAsync(`${base}.battery.warningSent`, false, true);
			}
			return;
		}

		const cooldownMs = cfg.batteryWarningCooldownHours * 3600 * 1000;
		const last = await this.getStateAsync(`${base}.battery.lastWarning`);
		const lastTs = last?.val ? Date.parse(String(last.val)) : 0;

		if (lastTs && Date.now() - lastTs < cooldownMs) {
			return;
		}

		const msg = `Blink battery low\n\nCamera: ${cam.name || devId}\nVoltage: ${volt.toFixed(2)} V\nThreshold: ${thresh.toFixed(2)} V`;
		await this.setStateAsync(`${base}.battery.lastMessage`, msg, true);

		const sent = await this.sendNotification(cfg.notify?.battery, 'Blink battery low', msg);
		if (sent.length) {
			await this.setStateAsync(`${base}.battery.warningSent`, true, true);
			await this.setStateAsync(`${base}.battery.lastWarning`, new Date().toISOString(), true);
			this.log.debug(`Battery warning (${cam.name || devId}) sent via: ${sent.join(', ')}`);
		} else {
			this.log.debug(`Battery warning (${cam.name || devId}): no channel active/successful.`);
		}
	}

	cleanupSnapshots() {
		const cfg = this.cfg;
		if (!cfg) {
			return;
		}
		const dir = cfg.snapshotDir;
		const maxAgeMs = cfg.maxSnapshotAgeHours * 3600 * 1000;
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		const now = Date.now();
		for (const e of entries) {
			if (!e.isFile()) {
				continue;
			}
			if (!/\.(jpg|jpeg|mp4)$/i.test(e.name)) {
				continue;
			}

			// History-Dateien werden durch die History-Synchronisierung
			// verwaltet und dürfen hier nicht nach Alter gelöscht werden.
			// Das gilt auch für temporäre Dateien laufender Updates.
			if (/_history_\d+\.mp4$/i.test(e.name) || /^\..+_history_\d+\.tmp\.mp4$/i.test(e.name)) {
				continue;
			}
			const full = path.join(dir, e.name);
			try {
				if (now - fs.statSync(full).mtimeMs > maxAgeMs) {
					fs.unlinkSync(full);
				}
			} catch {
				// Lösch-/Stat-Fehler ignorieren.
			}
		}
	}

	/**
	 * Ensure the required folder object exists.
	 *
	 * @param {string} id Object ID.
	 * @param {'folder'} objectType Object type.
	 * @param {string | ioBroker.Translated} name Object name.
	 */
	async ensureObjectType(id, objectType, name) {
		const obj = await this.getObjectAsync(id);
		if (!obj) {
			await this.setObjectNotExistsAsync(id, {
				type: objectType,
				common: { name },
				native: {},
			});
			return;
		}

		const currentName = JSON.stringify(obj.common?.name);
		const expectedName = JSON.stringify(name);
		if (obj.type !== objectType || currentName !== expectedName) {
			const { custom, ...common } = obj.common || {};
			if (custom !== undefined && custom !== null) {
				throw new Error(`Cannot update folder ${id}: existing common.custom must be preserved`);
			}
			await this.setObjectAsync(id, {
				...obj,
				type: objectType,
				common: {
					...common,
					name,
				},
				native: obj.native || {},
			});
		}
	}

	async ensureState(id, name, type, role, writable, commonExtra = {}) {
		const read = role !== 'button';
		const write = !!writable;
		const expectedCommon = { name, type, role, read, write, ...commonExtra };
		const obj = await this.getObjectAsync(id);

		if (!obj) {
			await this.setObjectNotExistsAsync(id, {
				type: 'state',
				common: expectedCommon,
				native: {},
			});
			return;
		}

		const common = obj.common || {};
		const needsCommonUpdate = Object.entries(expectedCommon).some(([key, value]) => {
			if (key === 'name') {
				return JSON.stringify(common.name) !== JSON.stringify(value);
			}
			return common[key] !== value;
		});

		if (obj.type !== 'state' || needsCommonUpdate) {
			const { acl, ...existing } = obj;
			if (
				acl !== undefined &&
				(!acl ||
					!('state' in acl) ||
					typeof acl.state !== 'number' ||
					!Number.isInteger(acl.state) ||
					acl.state < 0)
			) {
				throw new Error(`Cannot update state ${id}: existing ACL requires a valid state permission`);
			}
			const stateAcl = acl === undefined ? undefined : { ...acl, state: acl.state };
			await this.setObjectAsync(id, {
				...existing,
				...('acl' in obj ? { acl: stateAcl } : {}),
				type: 'state',
				common: {
					...common,
					...expectedCommon,
				},
				native: obj.native || {},
			});
		}
	}

	async initStateIfUnset(id, defaultValue) {
		const cur = await this.getStateAsync(id);
		if (!cur || cur.val === null || cur.val === undefined) {
			await this.setStateAsync(id, defaultValue, true);
		}
	}

	async setNumStateIfValid(id, value) {
		const n = this.toNum(value);
		if (n !== null) {
			await this.setStateAsync(id, n, true);
		}
	}

	async setBoolStateIfDefined(id, value) {
		if (value !== null && value !== undefined) {
			await this.setStateAsync(id, !!value, true);
		}
	}

	sanitizeId(id) {
		return String(id).replace(/[^a-zA-Z0-9_-]/g, '_');
	}

	toNum(v) {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}

	stripNs(fullId) {
		const ns = `${this.namespace}.`;
		return fullId.startsWith(ns) ? fullId.slice(ns.length) : fullId;
	}

	onUnload(cb) {
		this.mjpegUnloading2290 = true;
		try {
			this.stopLoginRelatedTimers();
			if (this.mjpegStatusTimer) {
				this.clearInterval(this.mjpegStatusTimer);
				this.mjpegStatusTimer = null;
			}

			for (const timer of this.liveStopTimers.values()) {
				this.clearTimeout(timer);
			}
			this.liveStopTimers.clear();

			for (const proc of this.liveProcesses.values()) {
				try {
					proc.kill('SIGTERM');
				} catch {
					// ignore
				}
			}
			this.rtspsUnloading2081 = true;

			const dunlinShutdown2191 = Promise.resolve()
				.then(() => this.dunlinProcessManager2191?.stopAll())
				.catch(() => {
					this.log.warn('DUNLIN_SHUTDOWN_INCOMPLETE');
				});

			const rtspsShutdown2081 = Promise.resolve()
				.then(() => this.rtspsLiveController2081?.stopAll())
				.catch(() => {
					this.log.warn('RTSPS_SHUTDOWN_INCOMPLETE');
				});

			// Auch verwaltete IMMI-Prozessgruppen beenden.
			const immiShutdown2514 = Promise.resolve()
				.then(() => this.immiProcessManager?.stopAll())
				.catch(() => {
					this.log.warn('IMMI_SHUTDOWN_INCOMPLETE');
				});

			this.liveProcesses.clear();
			this.liveSessions.clear();

			const finish = () => {
				Promise.all([rtspsShutdown2081, dunlinShutdown2191, immiShutdown2514])
					.then(() => this.stopHlsServer())
					.catch(() => {})
					.finally(() => cb());
			};

			if (
				this.mjpegServer ||
				this.mjpegStartingServer2290 ||
				this.mjpegStart2290 ||
				this.mjpegStop2290 ||
				this.mjpegStatusWrites2290.size
			) {
				this.stopMjpegServer2290()

					.catch(() => {})

					.finally(finish);

				return;
			}

			finish();
		} catch {
			cb();
		}
	}
}

if (require.main !== module) {
	module.exports = options => new BlinkAdapter(options);
} else {
	new BlinkAdapter();
}
