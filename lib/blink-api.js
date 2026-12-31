'use strict';

// INSTANCE_API_INSTRUMENTATION_2265_BEGIN

const DIAGNOSTIC_OPERATIONS_2265 = Object.freeze({
	login: ['LOGIN_START', 'LOGIN_RESULT'],
	getSession: ['API_REQUEST', 'API_RESPONSE'],
	getDevices: ['API_REQUEST', 'API_RESPONSE'],
	snapshot: ['API_REQUEST', 'API_RESPONSE'],
	snapshotBuffer: ['API_REQUEST', 'API_RESPONSE'],
	setMotion: ['API_REQUEST', 'API_RESPONSE'],
	setArmed: ['API_REQUEST', 'API_RESPONSE'],
	getLatestVideoInfo: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	getLatestVideoSummary: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	downloadVideo: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	getLocalStorageClips: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	downloadLocalClip: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	getV4CloudClips: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	getCloudClips: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	downloadCloudClip: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	getHistoryClips: ['VIDEO_LOOKUP', 'VIDEO_RESULT'],
	startLiveView: ['LIVEVIEW_START', 'LIVEVIEW_RESULT'],
	stopLiveView: ['LIVEVIEW_STOP', 'LIVEVIEW_RESULT'],
});

function instrumentBlinkApi2265(api, logger) {
	if (!logger || logger.enabled !== true || typeof logger.write !== 'function') {
		return api;
	}

	function emit(event, details = {}) {
		try {
			logger.write(event, details);
		} catch {
			// Diagnostics must not interrupt API operations.
		}
	}

	function elapsed(startedAt) {
		return Math.max(0, Math.min(86400000, Date.now() - startedAt));
	}

	const asyncPrototype = Object.getPrototypeOf(async function () {});

	for (const [name, events] of Object.entries(DIAGNOSTIC_OPERATIONS_2265)) {
		const operation = api[name];

		if (typeof operation !== 'function' || Object.getPrototypeOf(operation) !== asyncPrototype) {
			continue;
		}

		const [startEvent, resultEvent] = events;

		api[name] = async function (...args) {
			const startedAt = Date.now();

			emit(startEvent);

			try {
				const result = await Reflect.apply(operation, this, args);

				emit(resultEvent, {
					durationMs: elapsed(startedAt),
				});

				return result;
			} catch (error) {
				emit('API_ERROR', {
					durationMs: elapsed(startedAt),
				});

				throw error;
			}
		};
	}

	emit('DEBUG_ENABLED');

	return api;
}

// INSTANCE_API_INSTRUMENTATION_2265_END

/**
 * @typedef {{
 *   createdAt: number,
 *   yesr: Record<string, string>,
 *   csrfToken: string,
 *   signinPath: string,
 *   hardwareId: string,
 *   verifier: string,
 *   step3location: string,
 *   retryAt?: number,
 *   verificationStarted?: boolean
 * }} PendingLogin
 */

/**
 * Creates an instance-scoped Blink API client.
 *
 * @param {object} [options] Optional instance services.
 * @param {ReturnType<typeof import('./instance-debug').createInstanceDebugLogger>} [options.debugLogger] Structured diagnostic logger.
 * @param {{load: (email: string) => {accessToken?: string, refreshToken?: string | null, expiresAt?: number, hardwareId?: string, apiHost?: string, email?: string} | null | Promise<{accessToken?: string, refreshToken?: string | null, expiresAt?: number, hardwareId?: string, apiHost?: string, email?: string} | null>, save: (email: string, state: object) => boolean | Promise<boolean>, clear: (email: string) => boolean | Promise<boolean>}} [options.sessionCache] Persistent session cache interface.
 * @param {{load: (email: string, password: string) => PendingLogin | null | Promise<PendingLogin | null>, save: (email: string, state: PendingLogin, password: string) => boolean | Promise<boolean>, clear: (email: string) => unknown}} [options.pendingLoginCache] Credential-bound pending OAuth cache.
 * @param {boolean} [options.requirePersistentSessionCache] Fail closed on session cache errors.
 */
function createBlinkApi({ debugLogger, sessionCache, pendingLoginCache, requirePersistentSessionCache = false } = {}) {
	if (requirePersistentSessionCache && !sessionCache) {
		throw new Error('INVALID_SESSION_CACHE_INTERFACE');
	}
	if (
		sessionCache !== undefined &&
		(!sessionCache ||
			typeof sessionCache.load !== 'function' ||
			typeof sessionCache.save !== 'function' ||
			typeof sessionCache.clear !== 'function')
	) {
		throw new Error('INVALID_SESSION_CACHE_INTERFACE');
	}

	if (
		pendingLoginCache !== undefined &&
		(!pendingLoginCache ||
			typeof pendingLoginCache.load !== 'function' ||
			typeof pendingLoginCache.save !== 'function' ||
			typeof pendingLoginCache.clear !== 'function')
	) {
		throw new Error('INVALID_PENDING_LOGIN_CACHE_INTERFACE');
	}

	const PENDING_LOGIN_MAX_AGE_MS = 10 * 60 * 1000;

	const { setTimeout: delay } = require('node:timers/promises');
	/**
	 * Blink API Client
	 * Optional instance-scoped structured diagnostics.
	 * Raw diagnostic messages are never written to a debug file.
	 */

	const https = require('node:https');
	const zlib = require('node:zlib');
	const crypto = require('node:crypto');
	const fs = require('node:fs');
	const path = require('node:path');
	const { URLSearchParams } = require('node:url');

	// Compatibility for older internal callers.
	// Raw diagnostic messages must never reach a log file.

	function setDebugEnabled(_enabled) {
		// The logger is selected when the API object is created.
	}

	function dbg(_message) {
		// Legacy raw diagnostic calls intentionally do not write.
	}

	// ─── Constants ─────────────────────────────────────────────

	const HTTP_TIMEOUT_MS = Number(process['env'].BLINK_API_HTTP_TIMEOUT_MS || 30000);
	const DOWNLOAD_TIMEOUT_MS = Number(process['env'].BLINK_API_DOWNLOAD_TIMEOUT_MS || 90000);

	function applyRequestTimeout(req, timeoutMs, label) {
		req.setTimeout(timeoutMs, () => {
			req.destroy(new Error(`${label} timed out after ${timeoutMs} ms`));
		});
	}

	function maskHeader(name, value) {
		const key = String(name || '').toLowerCase();
		if (key === 'cookie' || key === 'set-cookie' || key === 'authorization' || key === 'x-auth-token') {
			return '[redacted]';
		}
		return maskBody(value);
	}

	// ─── Constants ─────────────────────────────────────────────────────────────────

	const OAUTH_HOST = 'api.oauth.blink.com';
	const OAUTH_ORIGIN = 'https://api.oauth.blink.com';
	const CLIENT_ID = 'ios';
	const APP_BRAND = 'blink';
	const APP_VERSION = '50.1';
	const SCOPE = 'client';
	const REDIRECT_URI = 'immedia-blink://applinks.blink.com/signin/callback';
	const UA_HTML =
		'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
	const UA_TOKEN = 'Blink/2511191620 CFNetwork/3860.200.71 Darwin/25.1.0';
	const REST_HOST = 'rest-prod.immedia-semi.com';

	function toBase64UrlNoPad(buf) {
		return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
	}

	function newPkcePair() {
		const verifier = toBase64UrlNoPad(crypto.randomBytes(32));
		const challenge = toBase64UrlNoPad(crypto.createHash('sha256').update(verifier).digest());
		return { verifier, challenge };
	}

	function decodedBody(res, rawBuf) {
		const enc = (res.headers['content-encoding'] || '').toLowerCase();
		try {
			if (enc.includes('br')) {
				return zlib.brotliDecompressSync(rawBuf).toString('utf8');
			}
			if (enc.includes('gzip')) {
				return zlib.gunzipSync(rawBuf).toString('utf8');
			}
			if (enc.includes('deflate')) {
				return zlib.inflateSync(rawBuf).toString('utf8');
			}
		} catch (e) {
			dbg(`DECODE ERROR (${enc}): ${e.message}`);
		}
		return rawBuf.toString('utf8');
	}

	function maskBody(s) {
		return String(s)
			.replace(
				/((?:password|pin|2fa_code|auth_token|access_token|refresh_token|client_secret|code)=)[^&\s]*/gi,
				'$1***',
			)
			.replace(
				/("(?:password|pin|2fa_code|auth_token|access_token|refresh_token|client_secret|code)"\s*:\s*")[^"]*(")/gi,
				'$1***$2',
			)
			.replace(/("(?:token|liveview_token)"\s*:\s*")[^"]*(")/gi, '$1***$2')
			.replace(/((?:token|liveview_token)=)[^&\s]*/gi, '$1***');
	}

	function rawReq(label, opts, bodyStr) {
		return new Promise((resolve, reject) => {
			const fullUrl = `https://${opts.hostname}${opts.path}`;
			dbg('');
			dbg(`========== ${label} ==========`);
			dbg(`${opts.method} ${fullUrl}`);
			dbg(`REQUEST HEADERS:`);
			for (const [k, v] of Object.entries(opts.headers || {})) {
				dbg(`  ${k}: ${maskHeader(k, v)}`);
			}
			if (bodyStr) {
				dbg(`REQUEST BODY (${Buffer.byteLength(bodyStr)} bytes):`);
				dbg(`  ${maskBody(bodyStr)}`);
			}

			const req = https.request(opts, res => {
				const chunks = [];
				res.on('data', d => chunks.push(d));
				res.on('end', () => {
					const raw = Buffer.concat(chunks);
					const body = decodedBody(res, raw);
					dbg(`RESPONSE: HTTP ${res.statusCode} ${res.statusMessage || ''}`);
					dbg(`RESPONSE HEADERS:`);
					for (const [k, v] of Object.entries(res.headers)) {
						dbg(`  ${k}: ${maskHeader(k, Array.isArray(v) ? v.join(' ||| ') : v)}`);
					}
					const safeBody = maskBody(body);
					dbg(`RESPONSE BODY (${body.length} chars, encoding=${res.headers['content-encoding'] || 'none'}):`);
					dbg(safeBody.length > 3000 ? `${safeBody.slice(0, 3000)}\n...[TRUNCATED at 3000 chars]` : safeBody);
					resolve({ status: res.statusCode, headers: res.headers, body });
				});
			});
			applyRequestTimeout(req, HTTP_TIMEOUT_MS, label);
			req.on('error', e => {
				dbg(`REQUEST ERROR: ${e.message}`);
				reject(e);
			});
			if (bodyStr) {
				req.write(bodyStr);
			}
			req.end();
		});
	}

	function mergeCookies(yesr, headers) {
		for (const line of headers['set-cookie'] || []) {
			const seg = line.split(';')[0].trim();
			const i = seg.indexOf('=');
			if (i < 0) {
				continue;
			}
			yesr[seg.slice(0, i).trim()] = seg.slice(i + 1).trim();
		}
	}
	function cookieStr(yesr) {
		return Object.entries(yesr)
			.map(([k, v]) => `${k}=${v}`)
			.join('; ');
	}

	function extractCsrf(html) {
		const scriptMatch = html.match(
			/<script\s+id=["']oauth-args["']\s+type=["']application\/json["']>([\s\S]*?)<\/script>/i,
		);
		if (scriptMatch) {
			try {
				const parsed = JSON.parse(scriptMatch[1]);
				if (parsed && typeof parsed['csrf-token'] === 'string' && parsed['csrf-token']) {
					dbg(`CSRF found via script#oauth-args JSON`);
					return parsed['csrf-token'];
				}
			} catch (e) {
				dbg(`CSRF oauth-args JSON parse error: ${e.message}`);
			}
		}
		dbg(`CSRF: script#oauth-args with 'csrf-token' not found`);
		return null;
	}

	function buildQS(obj) {
		return new URLSearchParams(obj).toString();
	}
	function tryJSON(t) {
		try {
			return JSON.parse(t);
		} catch {
			return {};
		}
	}

	function maskPhoneForLog(value) {
		const s = String(value || '');
		if (!s) {
			return '';
		}
		return s.replace(/(\+?\d{2})\d+(\d{2})$/, '$1******$2');
	}

	function isTsvChallenge(status, parsedBody) {
		return (
			status === 202 &&
			parsedBody &&
			typeof parsedBody === 'object' &&
			(Array.isArray(parsedBody.tsv_methods) || parsedBody.tsv_state || parsedBody.next_time_in_secs)
		);
	}

	function tsvChallengeMessage(parsedBody) {
		const methods = Array.isArray(parsedBody?.tsv_methods) ? parsedBody.tsv_methods.join(', ') : '';
		const state = parsedBody?.tsv_state ? String(parsedBody.tsv_state) : '';
		const phone = parsedBody?.phone ? maskPhoneForLog(parsedBody.phone) : '';
		const delaySeconds = Number.isFinite(Number(parsedBody?.next_time_in_secs))
			? Number(parsedBody.next_time_in_secs)
			: null;
		return [
			'Blink TSV/2FA required.',
			state ? `Active channel: ${state}.` : '',
			methods ? `Available channels: ${methods}.` : '',
			phone ? `Destination: ${phone}.` : '',
			delaySeconds !== null ? `Next delivery in ${delaySeconds}s.` : '',
			'Enter the code in the adapter configuration under PIN / 2FA code and restart the adapter.',
		]
			.filter(Boolean)
			.join(' ');
	}

	function isTsvRateLimit(status, parsedBody) {
		const cause = String(parsedBody?.error_cause || parsedBody?.error || '').toLowerCase();
		const desc = String(parsedBody?.error_description || parsedBody?.message || '').toLowerCase();
		return (
			status === 429 &&
			parsedBody &&
			typeof parsedBody === 'object' &&
			(cause.includes('2fa_rate_limit_exceeded') ||
				cause.includes('too_many_requests') ||
				desc.includes('2fa rate limit'))
		);
	}

	function tsvRateLimitDelaySeconds(parsedBody, fallback = 600) {
		const n = Number(parsedBody?.next_time_in_secs);
		return Number.isFinite(n) && n > 0 ? Math.ceil(n) : fallback;
	}

	function makeTsvRateLimitError(parsedBody, statusCode = 429) {
		const delaySeconds = tsvRateLimitDelaySeconds(parsedBody);
		const until = new Date(Date.now() + delaySeconds * 1000).toISOString();
		const err = Object.assign(
			new Error(
				`Blink 2FA rate limit is active. Pause further 2FA/login attempts for ${delaySeconds}s ` +
					`(until approx. ${until}). Delete the old PIN/2FA code and then retry with a new code.`,
			),
			{
				code: 'BLINK_2FA_RATE_LIMIT',
				statusCode: statusCode,
				nextTimeInSecs: delaySeconds,
				retryAt: Date.now() + delaySeconds * 1000,
				body: parsedBody || null,
			},
		);
		return err;
	}

	const failedSessionCacheAccounts = new Set();

	/**
	 * Creates a sanitized authentication cache failure.
	 *
	 * @returns {Error} Cache failure without private details.
	 */
	function sessionCacheError() {
		return Object.assign(
			new Error(
				'Secure Blink session cache operation failed. Automatic authentication is stopped until restart.',
			),
			{ code: 'BLINK_SESSION_CACHE_FAILED' },
		);
	}

	async function loadSession(email) {
		try {
			return (await sessionCache?.load(email)) ?? null;
		} catch {
			if (requirePersistentSessionCache) {
				throw sessionCacheError();
			}
			return null;
		}
	}
	/**
	 * Writes session data to the cache.
	 * In strict mode persistence failures stop further authentication.
	 *
	 * @param {string} email - E-Mail-Adresse des Blink-Accounts.
	 * @param {object} s - Complete session object with tokens and metadata.
	 */
	async function saveSession(email, s) {
		try {
			const saved = await sessionCache?.save(email, s);

			if (requirePersistentSessionCache && saved !== true) {
				throw sessionCacheError();
			}
		} catch {
			if (requirePersistentSessionCache) {
				throw sessionCacheError();
			}
		}
	}
	/**
	 * Entfernt die im Cache hinterlegte Session zu der angegebenen E-Mail-Adresse.
	 *
	 * @param {string} email - E-Mail-Adresse des Blink-Accounts.
	 */
	async function clearSession(email) {
		try {
			const cleared = await sessionCache?.clear(email);

			if (requirePersistentSessionCache && cleared !== true) {
				throw sessionCacheError();
			}
		} catch {
			if (requirePersistentSessionCache) {
				throw sessionCacheError();
			}
		}
	}

	/**
	 * Removes an obsolete pending challenge without modifying the token cache.
	 *
	 * @param {string} email Blink account.
	 */
	async function clearPendingLogin(email) {
		try {
			if (!pendingLoginCache) {
				return true;
			}
			return (await pendingLoginCache.clear(email)) === true;
		} catch {
			return false;
		}
	}

	/**
	 * Checks the locally retained OAuth context before reuse.
	 *
	 * @param {PendingLogin} state Saved context.
	 * @returns {boolean} Whether the context is still eligible for verification.
	 */
	function pendingLoginUsable(state) {
		const now = Date.now();
		return Boolean(
			state &&
			Number.isFinite(state.createdAt) &&
			state.createdAt <= now &&
			now - state.createdAt < PENDING_LOGIN_MAX_AGE_MS &&
			state.yesr &&
			typeof state.yesr === 'object' &&
			!Array.isArray(state.yesr) &&
			Object.values(state.yesr).every(value => typeof value === 'string') &&
			typeof state.csrfToken === 'string' &&
			state.csrfToken &&
			typeof state.hardwareId === 'string' &&
			state.hardwareId &&
			typeof state.verifier === 'string' &&
			/^[A-Za-z0-9_-]{43}$/.test(state.verifier) &&
			typeof state.signinPath === 'string' &&
			state.signinPath.startsWith('/') &&
			!state.signinPath.startsWith('//') &&
			!/[\\\r\n]/.test(state.signinPath) &&
			typeof state.step3location === 'string',
		);
	}

	/**
	 * Retains a challenge using the optional credential-bound cache.
	 *
	 * @param {string} email Blink account.
	 * @param {string} password Current account credential; never stored in state.
	 * @param {PendingLogin} state OAuth context.
	 */
	async function savePendingLogin(email, password, state) {
		if (!pendingLoginCache) {
			return;
		}

		try {
			if ((await pendingLoginCache.save(email, state, password)) === true) {
				return;
			}
		} catch {
			// Do not expose cache contents or underlying errors.
		}

		throw Object.assign(
			new Error(
				'Blink 2FA context could not be saved securely. Check the authentication cache before restarting.',
			),
			{ code: 'NEED_2FA' },
		);
	}

	/**
	 * Continues an existing challenge without sending a fresh sign-in request.
	 *
	 * @param {string} email Blink account.
	 * @param {string} password Current account credential.
	 * @param {string} pin Explicitly configured 2FA code.
	 * @param {PendingLogin} state Original OAuth context.
	 * @returns {Promise<object>} Authenticated session.
	 */
	async function resumePendingLogin(email, password, pin, state) {
		if (typeof state.retryAt === 'number' && Number.isFinite(state.retryAt) && state.retryAt > Date.now()) {
			throw makeTsvRateLimitError({
				next_time_in_secs: Math.ceil((state.retryAt - Date.now()) / 1000),
			});
		}

		if (!pin) {
			throw Object.assign(
				new Error('Blink TSV/2FA required. Enter the previously requested code and restart the adapter.'),
				{ code: 'NEED_2FA' },
			);
		}

		if (state.verificationStarted === true) {
			throw Object.assign(
				new Error('Blink 2FA verification was already attempted. Remove the old PIN and restart the adapter.'),
				{ code: 'NEED_2FA' },
			);
		}

		state.verificationStarted = true;
		await savePendingLogin(email, password, state);

		try {
			await _step3b(state, pin);
		} catch (error) {
			if (error?.code === 'BLINK_2FA_RATE_LIMIT') {
				state.retryAt = error.retryAt;
				await savePendingLogin(email, password, state);
				throw error;
			}

			await savePendingLogin(email, password, state);

			throw Object.assign(
				new Error(
					'Blink 2FA verification failed. Check the code and restart the adapter. No new code was requested.',
				),
				{ code: 'NEED_2FA' },
			);
		}

		// Do not replay a verified challenge if token exchange fails.
		if (!(await clearPendingLogin(email))) {
			throw Object.assign(
				new Error('Blink 2FA context could not be removed securely. No further login was attempted.'),
				{ code: 'NEED_2FA' },
			);
		}

		try {
			return await _step4_5(state, email);
		} catch (error) {
			if (error?.code === 'BLINK_SESSION_CACHE_FAILED') {
				throw error;
			}
			throw Object.assign(
				new Error(
					'Blink 2FA response received, but login could not finish. Remove the old PIN and restart the adapter.',
				),
				{ code: 'NEED_2FA' },
			);
		}
	}

	function hdrsGet(yesr) {
		const h = {
			'User-Agent': UA_HTML,
			Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
			'Accept-Language': 'en-US,en;q=0.9',
			'Accept-Encoding': 'gzip, deflate, br',
			Connection: 'keep-alive',
		};
		if (yesr && Object.keys(yesr).length > 0) {
			h['Cookie'] = cookieStr(yesr);
		}
		return h;
	}

	function hdrsPost(yesr, refererPath) {
		const referer = refererPath ? `${OAUTH_ORIGIN}${refererPath}` : `${OAUTH_ORIGIN}/oauth/v2/signin`;
		const h = {
			'User-Agent': UA_HTML,
			'Content-Type': 'application/x-www-form-urlencoded',
			Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
			'Accept-Language': 'en-US,en;q=0.9',
			'Accept-Encoding': 'gzip, deflate, br',
			Origin: OAUTH_ORIGIN,
			Referer: referer,
			Connection: 'keep-alive',
		};
		if (yesr && Object.keys(yesr).length > 0) {
			h['Cookie'] = cookieStr(yesr);
		}
		return h;
	}

	function hdrsToken() {
		return {
			'User-Agent': UA_TOKEN,
			'Content-Type': 'application/x-www-form-urlencoded',
			Accept: '*/*',
			'Accept-Language': 'en-US,en;q=0.9',
			'Accept-Encoding': 'gzip, deflate, br',
			Connection: 'keep-alive',
		};
	}

	// ─── Login ────────────────────────────────────────────────────────────────────

	/**
	 * Performs the full OAuth login against api.oauth.blink.com
	 * (PKCE, optionally 2FA) and returns a valid session including an access token.
	 *
	 * @param {string} email - E-Mail-Adresse des Blink-Accounts.
	 * @param {string} password - Passwort des Blink-Accounts.
	 * @param {string} [pin] - Optional 2FA/PIN code if required.
	 * @param {string} [hardwareId] - Known hardware ID; generated if missing.
	 * @returns {Promise<object>} Session-Objekt mit accessToken, refreshToken, apiHost u. a.
	 * @throws {Error} If login fails, for example NEED_2FA, wrong password or network errors.
	 */
	async function login(email, password, pin, hardwareId) {
		if (!hardwareId) {
			hardwareId = crypto.randomUUID().toUpperCase();
		}
		dbg(`hardwareId final: ${hardwareId}`);

		const { verifier, challenge } = newPkcePair();
		dbg(`PKCE verifier length: ${verifier.length}`);
		dbg(`PKCE challenge: ${challenge}`);

		/** @type {Record<string, string>} */
		const yesr = {};

		const authQS = buildQS({
			app_brand: APP_BRAND,
			app_version: APP_VERSION,
			client_id: CLIENT_ID,
			code_challenge: challenge,
			code_challenge_method: 'S256',
			device_brand: 'Apple',
			device_model: 'iPhone16,1',
			device_os_version: '26.1',
			hardware_id: hardwareId,
			redirect_uri: REDIRECT_URI,
			response_type: 'code',
			scope: SCOPE,
		});

		const s1 = await rawReq('STEP 1: GET /oauth/v2/authorize', {
			hostname: OAUTH_HOST,
			path: `/oauth/v2/authorize?${authQS}`,
			method: 'GET',
			headers: hdrsGet(null),
		});
		mergeCookies(yesr, s1.headers);
		dbg(`Cookie yesr after STEP 1: [${Object.keys(yesr).join(', ')}]`);

		let signinPath = s1.headers['location'];
		if (signinPath) {
			dbg(`STEP 1 redirect to: ${signinPath}`);
			if (signinPath.startsWith('http')) {
				const u = new URL(signinPath);
				signinPath = u.pathname + u.search;
				dbg(`Redirect path extracted: ${signinPath}`);
			}
		} else {
			dbg(`STEP 1 has no redirect, using fallback /oauth/v2/signin`);
			signinPath = '/oauth/v2/signin';
		}

		const s2 = await rawReq(`STEP 2: GET ${signinPath}`, {
			hostname: OAUTH_HOST,
			path: signinPath,
			method: 'GET',
			headers: hdrsGet(yesr),
		});
		mergeCookies(yesr, s2.headers);
		dbg(`Cookie yesr after STEP 2: [${Object.keys(yesr).join(', ')}]`);

		let html = s2.body;
		let finalSigninPath = signinPath;

		if ((s2.status === 301 || s2.status === 302) && s2.headers['location']) {
			let loc = s2.headers['location'];
			if (loc.startsWith('http')) {
				const u = new URL(loc);
				loc = u.pathname + u.search;
			}
			dbg(`STEP 2 additional redirect to: ${loc}`);
			finalSigninPath = loc;
			const s2b = await rawReq(`STEP 2b: GET ${finalSigninPath}`, {
				hostname: OAUTH_HOST,
				path: finalSigninPath,
				method: 'GET',
				headers: hdrsGet(yesr),
			});
			mergeCookies(yesr, s2b.headers);
			html = s2b.body;
		}

		const csrfToken = extractCsrf(html);
		const csrfField = 'csrf-token';
		dbg(`CSRF from HTML: ${csrfToken ? `found (${csrfToken.length} chars)` : 'NOT found'}`);
		dbg(`CSRF field name fix: ${csrfField}`);

		if (!csrfToken) {
			dbg('CSRF token not found');
			throw new Error('CSRF token not found');
		}
		dbg('CSRF token found');

		// STEP 3: POST form-encoded mit csrf-token im Body.
		const s3body = buildQS({
			username: email,
			password: password,
			[csrfField]: csrfToken,
		});
		const s3hdrs = hdrsPost(yesr, finalSigninPath);
		s3hdrs['Accept'] = '*/*';
		s3hdrs['Content-Length'] = Buffer.byteLength(s3body);

		const s3 = await rawReq(
			`STEP 3: POST ${finalSigninPath} (form-encoded)`,
			{
				hostname: OAUTH_HOST,
				path: finalSigninPath,
				method: 'POST',
				headers: s3hdrs,
			},
			s3body,
		);
		mergeCookies(yesr, s3.headers);
		dbg(`Cookie yesr after STEP 3: [${Object.keys(yesr).join(', ')}]`);

		let step3location = s3.headers['location'] || '';
		dbg(`STEP 3 Location: ${step3location}`);

		const s3json = tryJSON(s3.body);

		if (isTsvRateLimit(s3.status, s3json)) {
			const delaySeconds = tsvRateLimitDelaySeconds(s3json);
			dbg(`STEP 3: Blink 2FA Rate-Limit HTTP 429: next=${delaySeconds}s body=${s3.body.slice(0, 300)}`);
			throw makeTsvRateLimitError(s3json, s3.status);
		}

		const tsvChallenge = isTsvChallenge(s3.status, s3json);
		if (tsvChallenge) {
			dbg(
				`STEP 3: TSV/2FA Challenge HTTP 202: state=${s3json.tsv_state || ''} ` +
					`methods=${Array.isArray(s3json.tsv_methods) ? s3json.tsv_methods.join(',') : ''} ` +
					`phone=${maskPhoneForLog(s3json.phone || '')} next=${s3json.next_time_in_secs || ''}`,
			);
		}

		if (s3.status === 412 || tsvChallenge) {
			if (pendingLoginCache) {
				const state = {
					createdAt: Date.now(),
					yesr,
					csrfToken,
					signinPath: finalSigninPath,
					hardwareId,
					verifier,
					step3location,
				};

				await savePendingLogin(email, password, state);

				if (pin) {
					return resumePendingLogin(email, password, pin, state);
				}
			}
			if (pin) {
				const step3State = { yesr, csrfToken, csrfField, signinPath: finalSigninPath, step3location };
				await _step3b(step3State, pin);
				step3location = step3State.step3location || step3location;
				dbg(`STEP 3b Location: ${step3location}`);
			} else {
				const err = Object.assign(
					new Error(
						tsvChallenge
							? tsvChallengeMessage(s3json)
							: '2FA/PIN required. Enter the PIN in the configuration and restart.',
					),
					{
						code: 'NEED_2FA',
						tsv: tsvChallenge
							? {
									methods: Array.isArray(s3json.tsv_methods) ? s3json.tsv_methods : [],
									state: s3json.tsv_state || null,
									nextTimeInSecs: s3json.next_time_in_secs || null,
									phoneMasked: maskPhoneForLog(s3json.phone || ''),
								}
							: null,
						state: { yesr, csrfToken, csrfField, signinPath: finalSigninPath, hardwareId, verifier },
					},
				);
				throw err;
			}
		} else if (!(s3.status >= 300 && s3.status < 400 && step3location)) {
			throw new Error(
				`Blink Login failed: HTTP ${s3.status} – Location="${step3location}" Body=${s3.body.slice(0, 300)}\n` +
					'Structured diagnostics are optional.',
			);
		}

		return _step4_5({ yesr, hardwareId, verifier, step3location }, email);
	}

	async function _step3b(state, pin) {
		const { yesr, csrfToken, signinPath } = state;
		const body = buildQS({
			'2fa_code': pin,
			'csrf-token': csrfToken,
			remember_me: 'false',
		});
		const hdrs = hdrsPost(yesr, signinPath || '/oauth/v2/signin');
		hdrs['Accept'] = '*/*';
		hdrs['Content-Length'] = Buffer.byteLength(body);

		const r = await rawReq(
			'STEP 3b: POST /oauth/v2/2fa/verify (form-encoded)',
			{
				hostname: OAUTH_HOST,
				path: '/oauth/v2/2fa/verify',
				method: 'POST',
				headers: hdrs,
			},
			body,
		);
		mergeCookies(state.yesr, r.headers);

		if (isTsvChallenge(r.status, tryJSON(r.body))) {
			throw Object.assign(new Error('Blink 2FA verification did not complete.'), { code: 'NEED_2FA' });
		}

		if (r.status >= 400) {
			const rjson = tryJSON(r.body);
			if (isTsvRateLimit(r.status, rjson)) {
				const delaySeconds = tsvRateLimitDelaySeconds(rjson);
				dbg(`STEP 3b: Blink 2FA Rate-Limit HTTP 429: next=${delaySeconds}s body=${r.body.slice(0, 300)}`);
				throw makeTsvRateLimitError(rjson, r.status);
			}
			throw new Error(`2FA failed: HTTP ${r.status} – ${r.body.slice(0, 200)}`);
		}
		if (r.headers['location']) {
			state.step3location = r.headers['location'];
		}
	}

	async function _step4_5(state, email) {
		const { yesr, hardwareId, verifier, step3location } = state;

		let authPath = step3location || '';
		if (authPath.startsWith('http')) {
			const u = new URL(authPath);
			if (u.hostname === OAUTH_HOST) {
				authPath = u.pathname + u.search;
			} else {
				const code = u.searchParams.get('code');
				if (code) {
					return _exchangeCode({ yesr, hardwareId, verifier, code }, email);
				}
			}
		}

		if (!authPath) {
			dbg(`STEP 4: no redirect from STEP 3/3b, trying another GET /oauth/v2/authorize`);
			const s4bare = await rawReq('STEP 4a: GET /oauth/v2/authorize (bare)', {
				hostname: OAUTH_HOST,
				path: '/oauth/v2/authorize',
				method: 'GET',
				headers: hdrsGet(yesr),
			});
			mergeCookies(yesr, s4bare.headers);
			const loc4bare = s4bare.headers['location'] || '';
			dbg(`STEP 4a Location: ${loc4bare}`);

			let codeBare = null;
			try {
				const u = loc4bare.startsWith('http') ? new URL(loc4bare) : new URL(`https://x${loc4bare}`);
				codeBare = u.searchParams.get('code');
				if (!authPath && u.hostname === OAUTH_HOST) {
					authPath = u.pathname + u.search;
				}
			} catch {
				const m = loc4bare.match(/[?&]code=([^&]+)/);
				codeBare = m ? m[1] : null;
			}
			if (codeBare) {
				return _exchangeCode({ yesr, hardwareId, verifier, code: codeBare }, email);
			}

			if (!authPath) {
				const challenge = toBase64UrlNoPad(crypto.createHash('sha256').update(verifier).digest());
				const authQS = buildQS({
					app_brand: APP_BRAND,
					app_version: APP_VERSION,
					client_id: CLIENT_ID,
					code_challenge: challenge,
					code_challenge_method: 'S256',
					device_brand: 'Apple',
					device_model: 'iPhone16,1',
					device_os_version: '26.1',
					hardware_id: hardwareId,
					redirect_uri: REDIRECT_URI,
					response_type: 'code',
					scope: SCOPE,
				});
				const fullPath = `/oauth/v2/authorize?${authQS}`;
				dbg(`STEP 4b: bare authorize returned no code, trying full authorize URL again`);
				const s4full = await rawReq('STEP 4b: GET /oauth/v2/authorize?…', {
					hostname: OAUTH_HOST,
					path: fullPath,
					method: 'GET',
					headers: hdrsGet(yesr),
				});
				mergeCookies(yesr, s4full.headers);
				const loc4full = s4full.headers['location'] || '';
				dbg(`STEP 4b Location: ${loc4full}`);

				let codeFull = null;
				try {
					const u = loc4full.startsWith('http') ? new URL(loc4full) : new URL(`https://x${loc4full}`);
					codeFull = u.searchParams.get('code');
					if (!authPath && u.hostname === OAUTH_HOST) {
						authPath = u.pathname + u.search;
					}
				} catch {
					const m = loc4full.match(/[?&]code=([^&]+)/);
					codeFull = m ? m[1] : null;
				}
				if (codeFull) {
					return _exchangeCode({ yesr, hardwareId, verifier, code: codeFull }, email);
				}
			}
		}

		if (!authPath) {
			throw new Error('OAuth Step4: no redirect target from STEP 3, 3b or repeated /authorize');
		}

		const s4 = await rawReq(`STEP 4: GET ${authPath}`, {
			hostname: OAUTH_HOST,
			path: authPath,
			method: 'GET',
			headers: hdrsGet(yesr),
		});
		mergeCookies(yesr, s4.headers);

		const loc4 = s4.headers['location'] || '';
		dbg(`STEP 4 Location: ${loc4}`);

		let code;
		try {
			const u = loc4.startsWith('http') ? new URL(loc4) : new URL(`https://x${loc4}`);
			code = u.searchParams.get('code');
		} catch {
			const m = loc4.match(/[?&]code=([^&]+)/);
			code = m ? m[1] : null;
		}

		if (!code) {
			throw new Error(`OAuth Step4: no auth_code. Status=${s4.status} Location="${loc4.slice(0, 300)}"`);
		}
		return _exchangeCode({ yesr, hardwareId, verifier, code }, email);
	}

	async function _exchangeCode(state, email) {
		const { hardwareId, verifier, code } = state;
		const tokBody = buildQS({
			app_brand: APP_BRAND,
			client_id: CLIENT_ID,
			code,
			code_verifier: verifier,
			grant_type: 'authorization_code',
			hardware_id: hardwareId,
			redirect_uri: REDIRECT_URI,
			scope: SCOPE,
		});
		const hdrs = hdrsToken();
		hdrs['Content-Length'] = Buffer.byteLength(tokBody);

		const s5 = await rawReq(
			'STEP 5: POST /oauth/token',
			{
				hostname: OAUTH_HOST,
				path: '/oauth/token',
				method: 'POST',
				headers: hdrs,
			},
			tokBody,
		);

		if (s5.status !== 200) {
			throw new Error(`OAuth Token: HTTP ${s5.status} – ${s5.body.slice(0, 200)}`);
		}
		const tok = tryJSON(s5.body);
		if (!tok.access_token) {
			throw new Error(`OAuth: no access_token. Body: ${s5.body.slice(0, 200)}`);
		}

		const apiHost = await _resolveApiHost(tok.access_token);
		const session = {
			accessToken: tok.access_token,
			refreshToken: tok.refresh_token || null,
			expiresAt: Date.now() + ((tok.expires_in || 3600) - 60) * 1000,
			hardwareId,
			apiHost,
			email,
		};
		await saveSession(email, session);
		await clearPendingLogin(email);
		dbg(`LOGIN SUCCESSFUL. apiHost=${apiHost}`);
		return session;
	}

	async function _refreshToken(session) {
		if (!session.refreshToken) {
			throw new Error('No refresh_token');
		}
		const body = buildQS({
			app_brand: APP_BRAND,
			client_id: CLIENT_ID,
			grant_type: 'refresh_token',
			refresh_token: session.refreshToken,
			hardware_id: session.hardwareId,
			scope: SCOPE,
		});
		const hdrs = hdrsToken();
		hdrs['Content-Length'] = Buffer.byteLength(body);

		const r = await rawReq(
			'Token-Refresh: POST /oauth/token',
			{
				hostname: OAUTH_HOST,
				path: '/oauth/token',
				method: 'POST',
				headers: hdrs,
			},
			body,
		);
		if (r.status !== 200) {
			throw new Error(`Token-Refresh: HTTP ${r.status}`);
		}
		const tok = tryJSON(r.body);
		if (!tok.access_token) {
			throw new Error('Token refresh: no access_token');
		}

		session.accessToken = tok.access_token;
		if (tok.refresh_token) {
			session.refreshToken = tok.refresh_token;
		}
		session.expiresAt = Date.now() + ((tok.expires_in || 3600) - 60) * 1000;
		await saveSession(session.email, session);
		return session;
	}

	async function _resolveApiHost(accessToken) {
		try {
			const r = await _restGet('/api/v1/users/tier_info', accessToken, REST_HOST);
			if (r?.tier) {
				return `rest-${r.tier}.immedia-semi.com`;
			}
		} catch {
			// Tier information could not be determined; use the default host as fallback.
		}
		return REST_HOST;
	}

	const authenticationInFlight2577 = new Map();

	/**
	 * Returns a valid Blink session: first uses the local cache, attempts
	 * a refresh when the token has expired, otherwise performs a full
	 * Login durch.
	 *
	 * @param {string} email - E-Mail-Adresse des Blink-Accounts.
	 * @param {string} password - Passwort des Blink-Accounts.
	 * @param {string} [pin] - Optional 2FA/PIN code if required for login.
	 * @returns {Promise<object>} Valid session with accessToken and apiHost.
	 */
	async function getSession(email, password, pin = '') {
		if (failedSessionCacheAccounts.has(email)) {
			throw sessionCacheError();
		}

		const running = authenticationInFlight2577.get(email);

		if (running) {
			return running;
		}

		const operation = getSessionInternal2577(email, password, pin);
		authenticationInFlight2577.set(email, operation);

		try {
			return await operation;
		} catch (error) {
			if (error?.code === 'BLINK_SESSION_CACHE_FAILED') {
				failedSessionCacheAccounts.add(email);
			}
			throw error;
		} finally {
			if (authenticationInFlight2577.get(email) === operation) {
				authenticationInFlight2577.delete(email);
			}
		}
	}

	/**
	 * Performs one account authentication operation.
	 *
	 * @param {string} email Blink account.
	 * @param {string} password Current account credential.
	 * @param {string} pin Optional verification code.
	 * @returns {Promise<object>} Authenticated session.
	 */
	async function getSessionInternal2577(email, password, pin) {
		let s = await loadSession(email);
		if (s?.accessToken) {
			if (Date.now() < (s.expiresAt || 0)) {
				return s;
			}
			if (s.refreshToken) {
				try {
					return await _refreshToken(s);
				} catch (error) {
					if (error?.code === 'BLINK_SESSION_CACHE_FAILED') {
						throw error;
					}
					await clearSession(email);
				}
			}
		}
		let pending = null;

		try {
			pending = (await pendingLoginCache?.load(email, password)) ?? null;
		} catch {
			throw Object.assign(
				new Error('Blink 2FA context could not be loaded securely. No new login was attempted.'),
				{ code: 'NEED_2FA' },
			);
		}

		if (pending) {
			if (
				typeof pending.retryAt === 'number' &&
				Number.isFinite(pending.retryAt) &&
				pending.retryAt > Date.now()
			) {
				throw makeTsvRateLimitError({
					next_time_in_secs: Math.ceil((pending.retryAt - Date.now()) / 1000),
				});
			}

			if (pending.verificationStarted === true) {
				if (pin) {
					throw Object.assign(
						new Error(
							'Blink 2FA verification was already attempted. Remove the old PIN and restart the adapter.',
						),
						{ code: 'NEED_2FA' },
					);
				}

				if (!(await clearPendingLogin(email))) {
					throw Object.assign(
						new Error(
							'Previous Blink 2FA context could not be removed securely. No new login was attempted.',
						),
						{ code: 'NEED_2FA' },
					);
				}

				return login(email, password, '', s?.hardwareId);
			}

			if (pendingLoginUsable(pending)) {
				return resumePendingLogin(email, password, pin, pending);
			}

			if (!(await clearPendingLogin(email))) {
				throw Object.assign(
					new Error('Expired Blink 2FA context could not be removed. No new login was attempted.'),
					{ code: 'NEED_2FA' },
				);
			}

			// Do not reuse a PIN belonging to an expired or invalid context.
			pin = '';
		}

		if (pendingLoginCache && pin) {
			throw Object.assign(
				new Error(
					'No matching Blink 2FA context exists. Remove the old PIN and restart the adapter to request a new code.',
				),
				{ code: 'NEED_2FA' },
			);
		}

		return login(email, password, pin, s?.hardwareId);
	}

	// ─── REST-API ─────────────────────────────────────────────────────────────────

	function _apiHdrs(tok) {
		return {
			Authorization: `Bearer ${tok}`,
			'Content-Type': 'application/json',
			'User-Agent': UA_TOKEN,
			Accept: '*/*',
			'Accept-Language': 'en-US,en;q=0.9',
			'Accept-Encoding': 'gzip, deflate, br',
		};
	}

	function _restGet(urlPath, tok, host) {
		return new Promise((resolve, reject) => {
			const req = https.request(
				{ hostname: host || REST_HOST, path: urlPath, method: 'GET', headers: _apiHdrs(tok) },
				res => {
					const ch = [];
					res.on('data', d => ch.push(d));
					res.on('end', () => {
						const t = decodedBody(res, Buffer.concat(ch));
						if (typeof res.statusCode !== 'number' || res.statusCode >= 400) {
							const e = Object.assign(new Error(`HTTP ${res.statusCode}: ${t.slice(0, 300)}`), {
								statusCode: res.statusCode,
							});
							return reject(e);
						}
						try {
							resolve(JSON.parse(t));
						} catch {
							resolve(t);
						}
					});
				},
			);
			applyRequestTimeout(req, HTTP_TIMEOUT_MS, `GET ${urlPath}`);
			req.on('error', reject);
			req.end();
		});
	}

	/**
	 * Parses a Blink v4 media response without rounding large
	 * numeric pagination keys through JavaScript Number.
	 *
	 * The numeric JSON token is converted to a string before
	 * JSON.parse processes it. Other fields remain unchanged.
	 *
	 * @param {string} raw - Raw JSON response.
	 * @returns {object} Parsed v4 media response.
	 */
	function parseV4MediaResponse(raw) {
		if (typeof raw !== 'string') {
			throw new TypeError('Blink v4 response must be JSON text');
		}

		const parsed = JSON.parse(raw);

		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error('Invalid Blink v4 response object');
		}

		if (!Array.isArray(parsed.media)) {
			throw new Error('Invalid Blink v4 media list');
		}

		const key = parsed.pagination_key;

		if (key === null || key === undefined || typeof key === 'string') {
			return parsed;
		}

		if (typeof key !== 'number') {
			throw new Error('Unsupported Blink v4 pagination key type');
		}

		const pattern = /("pagination_key"\s*:\s*)(0|[1-9]\d*)(?=\s*[,}])/g;
		const matches = [...raw.matchAll(pattern)];

		if (matches.length !== 1) {
			throw new Error('Ambiguous Blink v4 pagination key');
		}

		const replacement = raw.replace(pattern, (_match, prefix, digits) => prefix + JSON.stringify(digits));

		const result = JSON.parse(replacement);

		if (!result || !Array.isArray(result.media) || typeof result.pagination_key !== 'string') {
			throw new Error('Blink v4 pagination key conversion failed');
		}

		return result;
	}

	function _isSystemBusyError(err) {
		const msg = String(err?.message || err || '');
		return err?.statusCode === 409 && msg.includes('System is busy');
	}

	function _restPost(urlPath, tok, host, body) {
		const bs = body ? JSON.stringify(body) : '';
		const hdrs = { ..._apiHdrs(tok), 'Content-Length': Buffer.byteLength(bs) };
		return new Promise((resolve, reject) => {
			const req = https.request(
				{ hostname: host || REST_HOST, path: urlPath, method: 'POST', headers: hdrs },
				res => {
					const ch = [];
					res.on('data', d => ch.push(d));
					res.on('end', () => {
						const t = decodedBody(res, Buffer.concat(ch));
						if (typeof res.statusCode !== 'number' || res.statusCode >= 400) {
							const e = Object.assign(new Error(`HTTP ${res.statusCode}: ${t.slice(0, 300)}`), {
								statusCode: res.statusCode,
							});
							return reject(e);
						}
						if (/^\/api\/v4\/accounts\/\d+\/media(?:\?|$)/.test(urlPath)) {
							try {
								return resolve(parseV4MediaResponse(t));
							} catch (e) {
								return reject(e);
							}
						}

						try {
							resolve(JSON.parse(t));
						} catch {
							resolve(t);
						}
					});
				},
			);
			applyRequestTimeout(req, HTTP_TIMEOUT_MS, `POST ${urlPath}`);
			req.on('error', reject);
			if (bs) {
				req.write(bs);
			}
			req.end();
		});
	}

	function _decodeBinaryResponse(res, rawBuf) {
		const enc = (res.headers['content-encoding'] || '').toLowerCase();
		try {
			if (enc.includes('br')) {
				return zlib.brotliDecompressSync(rawBuf);
			}
			if (enc.includes('gzip')) {
				return zlib.gunzipSync(rawBuf);
			}
			if (enc.includes('deflate')) {
				return zlib.inflateSync(rawBuf);
			}
		} catch (e) {
			dbg(`BINARY DECODE ERROR (${enc}): ${e.message}`);
		}
		return rawBuf;
	}

	async function _downloadBinary(url, tok, redirectCount = 0) {
		return new Promise((resolve, reject) => {
			const { URL: NURL } = require('node:url');
			const u = new NURL(url.startsWith('http') ? url : `https://${REST_HOST}${url}`);

			// Never forward Blink credentials to an untrusted host.
			const trustedHost = /^rest(?:-[a-z0-9-]+)?\.immedia-semi\.com$/i.test(u.hostname);

			if (u.protocol !== 'https:' || !trustedHost || (u.port && u.port !== '443') || u.username || u.password) {
				return reject(new Error('Untrusted Blink download destination'));
			}

			if (redirectCount > 5) {
				return reject(new Error('Too many Blink download redirects'));
			}

			const req = https.request(
				{ hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers: _apiHdrs(tok) },
				res => {
					if (res.statusCode === 301 || res.statusCode === 302) {
						const loc = res.headers.location;
						if (!loc) {
							return reject(new Error(`HTTP ${res.statusCode}: Redirect without Location`));
						}
						const nextUrl = /^https?:\/\//i.test(loc) ? loc : new NURL(loc, u).toString();
						res.resume();
						return _downloadBinary(nextUrl, tok, redirectCount + 1)
							.then(resolve)
							.catch(reject);
					}
					const ch = [];
					res.on('data', d => ch.push(d));
					res.on('end', () => {
						const body = _decodeBinaryResponse(res, Buffer.concat(ch));
						if (typeof res.statusCode !== 'number' || res.statusCode >= 400) {
							const msg = body.toString('utf8');
							const e = Object.assign(new Error(`HTTP ${res.statusCode}: ${msg.slice(0, 300)}`), {
								statusCode: res.statusCode,
							});
							return reject(e);
						}
						return resolve(body);
					});
				},
			);
			applyRequestTimeout(req, DOWNLOAD_TIMEOUT_MS, `DOWNLOAD ${u.hostname}${u.pathname}`);
			req.on('error', reject);
			req.end();
		});
	}

	async function _getAccountId(session) {
		if (session._accountId) {
			return session._accountId;
		}
		try {
			const ti = await _restGet('/api/v1/users/tier_info', session.accessToken, session.apiHost);
			if (ti?.account_id) {
				session._accountId = ti.account_id;
				return ti.account_id;
			}
		} catch {
			// tier_info can fail, then we try /networks.
		}
		const nets = await _restGet('/networks', session.accessToken, session.apiHost);
		const id = nets?.networks?.[0]?.account_id || nets?.account_id;
		if (id) {
			session._accountId = id;
			return id;
		}
		throw new Error('Could not determine account_id');
	}

	function firstDefined(...values) {
		for (const value of values) {
			if (value !== undefined && value !== null && value !== '') {
				return value;
			}
		}
		return null;
	}

	function deepFindByKeys(obj, keys) {
		const wanted = new Set((keys || []).map(k => String(k).toLowerCase()));
		const seen = new Set();

		function visit(node) {
			if (!node || typeof node !== 'object') {
				return null;
			}
			if (seen.has(node)) {
				return null;
			}
			seen.add(node);

			if (Array.isArray(node)) {
				for (const item of node) {
					const hit = visit(item);
					if (hit !== null && hit !== undefined && hit !== '') {
						return hit;
					}
				}
				return null;
			}

			for (const [k, v] of Object.entries(node)) {
				if (wanted.has(String(k).toLowerCase()) && v !== undefined && v !== null && v !== '') {
					return v;
				}
			}

			for (const v of Object.values(node)) {
				const hit = visit(v);
				if (hit !== null && hit !== undefined && hit !== '') {
					return hit;
				}
			}
			return null;
		}

		return visit(obj);
	}

	// Owl devices may report Wi-Fi bars separately from the actual RSSI.
	function readOwlWifiDbm(...sources) {
		for (const key of ['wifi_rssi', 'wifi_strength', 'wifi_signal']) {
			const seen = new Set();
			function visit(node) {
				if (!node || typeof node !== 'object' || seen.has(node)) {
					return null;
				}
				seen.add(node);
				const raw = node[key];
				if (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')) {
					const value = Number(raw);
					if (Number.isFinite(value) && value >= -120 && value < 0) {
						return value;
					}
				}
				for (const child of Object.values(node)) {
					const value = visit(child);
					if (value !== null) {
						return value;
					}
				}
				return null;
			}
			for (const source of sources) {
				const value = visit(source);
				if (value !== null) {
					return value;
				}
			}
		}
		return null;
	}

	function _cameraConfigPath(accountId, apiType, networkId, cameraId) {
		if (!networkId || !cameraId) {
			return null;
		}
		switch (apiType) {
			case 'owl':
				return `/api/v1/accounts/${accountId}/networks/${networkId}/owls/${cameraId}/config`;
			case 'doorbell':
				return `/api/v1/accounts/${accountId}/networks/${networkId}/doorbells/${cameraId}/config`;
			default:
				return `/network/${networkId}/camera/${cameraId}/config`;
		}
	}

	async function _getCameraConfigCached(session, accountId, apiType, networkId, cameraId) {
		const path = _cameraConfigPath(accountId, apiType, networkId, cameraId);
		if (!path) {
			return null;
		}
		const now = Date.now();
		const key = `${apiType}:${networkId}:${cameraId}`;
		if (!session._cameraConfigCache) {
			session._cameraConfigCache = new Map();
		}
		const cached = session._cameraConfigCache.get(key);
		const ttl = apiType === 'owl' ? 15 * 60 * 1000 : 6 * 60 * 60 * 1000;
		if (cached && now - cached.ts < ttl) {
			return cached.data;
		}
		try {
			const data = await _restGet(path, session.accessToken, session.apiHost);
			session._cameraConfigCache.set(key, { ts: now, data });
			return data;
		} catch {
			session._cameraConfigCache.set(key, { ts: now, data: null });
			return null;
		}
	}

	function _cameraSignalsPaths(accountId, apiType, networkId, cameraId) {
		if (!networkId || !cameraId) {
			return [];
		}
		const generic = `/network/${networkId}/camera/${cameraId}/signals`;
		switch (String(apiType || 'camera').toLowerCase()) {
			case 'doorbell':
				return [
					`/api/v1/accounts/${accountId}/networks/${networkId}/doorbells/${cameraId}/signals`,
					`/api/v1/accounts/${accountId}/networks/${networkId}/doorbell/${cameraId}/signals`,
					generic,
				];
			case 'owl':
			case 'mini':
				return [
					`/api/v1/accounts/${accountId}/networks/${networkId}/owls/${cameraId}/signals`,
					`/api/v1/accounts/${accountId}/networks/${networkId}/owl/${cameraId}/signals`,
					generic,
				];
			default:
				return [generic];
		}
	}

	async function _getCameraSignalsCached(session, accountId, apiType, networkId, cameraId) {
		const paths = _cameraSignalsPaths(accountId, apiType, networkId, cameraId);
		if (!paths.length) {
			return null;
		}
		const now = Date.now();
		const key = `${apiType}:${networkId}:${cameraId}`;
		if (!session._cameraSignalsCache) {
			session._cameraSignalsCache = new Map();
		}
		const cached = session._cameraSignalsCache.get(key);
		if (cached && now - cached.ts < 15 * 60 * 1000) {
			return cached.data;
		}
		for (const path of paths) {
			try {
				const data = await _restGet(path, session.accessToken, session.apiHost);
				const hasUsefulData = !!(
					data &&
					typeof data === 'object' &&
					!Array.isArray(data) &&
					Object.keys(data).length > 0
				);
				if (!hasUsefulData) {
					dbg(`signals fallback apiType=${apiType} path=${path} empty`);
					continue;
				}
				session._cameraSignalsCache.set(key, { ts: now, data });
				return data;
			} catch (e) {
				dbg(`signals fallback apiType=${apiType} path=${path} failed: ${e.message}`);
			}
		}
		session._cameraSignalsCache.set(key, { ts: now, data: null });
		return null;
	}

	function _summarizeVideoEntry(v) {
		if (!v || typeof v !== 'object') {
			return String(v);
		}
		const pick = {};
		for (const k of [
			'id',
			'video_id',
			'created_at',
			'camera_id',
			'device_id',
			'network_id',
			'media',
			'clip',
			'address',
			'url',
			'download_url',
			'playback_url',
			'source',
			'metadata',
			'deleted',
		]) {
			if (v[k] !== undefined) {
				pick[k] = v[k];
			}
		}
		return JSON.stringify(pick);
	}

	function _videoHasPlayableUrl(v) {
		return !!(v?.media || v?.clip || v?.address || v?.url || v?.download_url || v?.playback_url);
	}

	function _videoPrimaryUrl(v) {
		return v?.media || v?.clip || v?.address || v?.url || v?.download_url || v?.playback_url || null;
	}

	function _debugVideoCandidate(prefix, v) {
		if (!v || typeof v !== 'object') {
			dbg(`${prefix} value=${String(v)}`);
			return;
		}
		const keys = Object.keys(v).slice(0, 40).join(',');
		const sample = {
			id: v.id,
			video_id: v.video_id,
			camera_id: v.camera_id,
			device_id: v.device_id,
			network_id: v.network_id,
			created_at: v.created_at,
			updated_at: v.updated_at,
			type: v.type,
			source: v.source,
			device: v.device,
			device_name: v.device_name,
			media: v.media,
			clip: v.clip,
			address: v.address,
			url: v.url,
			download_url: v.download_url,
			playback_url: v.playback_url,
			thumbnail: v.thumbnail,
			metadata: v.metadata,
		};
		dbg(`${prefix} keys=[${keys}] sample=${JSON.stringify(sample).slice(0, 3000)}`);
	}

	function _videoEndpointCandidates(accountId, networkId, cameraId) {
		return [
			{
				label: 'camera/videos v1 plural',
				path: `/api/v1/accounts/${accountId}/networks/${networkId}/cameras/${cameraId}/videos`,
			},
			{
				label: 'camera/videos v1 singular',
				path: `/api/v1/accounts/${accountId}/networks/${networkId}/camera/${cameraId}/videos`,
			},
			{
				label: 'camera/videos network singular',
				path: `/network/${networkId}/camera/${cameraId}/videos`,
			},
			{
				label: 'camera/videos network plural',
				path: `/network/${networkId}/cameras/${cameraId}/videos`,
			},
		];
	}

	function _mediaChangedEndpointCandidates(accountId, since, page, networkId, cameraId) {
		const encSince = encodeURIComponent(since);
		return [
			{
				label: 'media/changed v1',
				path: `/api/v1/accounts/${accountId}/media/changed?since=${encSince}&page=${page}`,
			},
			{
				label: 'media/changed v1 no-since',
				path: `/api/v1/accounts/${accountId}/media/changed?page=${page}`,
			},
			{
				label: 'media/changed v3 guessed',
				path: `/api/v3/accounts/${accountId}/media/changed?since=${encSince}&page=${page}`,
			},
			{
				label: 'media/changed with network',
				path: `/api/v1/accounts/${accountId}/media/changed?since=${encSince}&page=${page}&network_id=${networkId}`,
			},
			{
				label: 'media/changed with device',
				path: `/api/v1/accounts/${accountId}/media/changed?since=${encSince}&page=${page}&device_id=${cameraId}`,
			},
		];
	}

	function _findCandidateVideos(list, cameraId, networkId) {
		const arr = Array.isArray(list) ? list.filter(v => !v?.deleted) : [];
		if (!arr.length) {
			return [];
		}
		const camId = String(cameraId);
		const netId = networkId == null ? null : String(networkId);

		const direct = arr.filter(
			v =>
				String(firstDefined(v?.camera_id, v?.camera, v?.device_id, v?.device, v?.cameraId, v?.deviceId)) ===
				camId,
		);
		if (direct.length) {
			return direct;
		}

		if (netId != null) {
			const sameNetwork = arr.filter(
				v => String(firstDefined(v?.network_id, v?.network, v?.networkId)) === netId,
			);
			if (sameNetwork.length === 1) {
				return sameNetwork;
			}
			const sameNetworkWithUrl = sameNetwork.filter(v => _videoHasPlayableUrl(v));
			if (sameNetworkWithUrl.length === 1) {
				return sameNetworkWithUrl;
			}
		}

		const withUrl = arr.filter(v => _videoHasPlayableUrl(v));
		if (withUrl.length === 1) {
			return withUrl;
		}

		return [];
	}

	function _pickBestVideoHit(list, cameraId, networkId) {
		const arr = Array.isArray(list) ? list.filter(v => !v?.deleted) : [];
		if (!arr.length) {
			return null;
		}

		const matches = _findCandidateVideos(arr, cameraId, networkId);
		if (!matches.length) {
			// No clip can be clearly assigned to this camera; return nothing
			// instead of accidentally showing a clip from another camera.
			return null;
		}

		matches.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());

		const withPlayableUrl = matches.find(v => _videoHasPlayableUrl(v));
		return withPlayableUrl || matches[0] || null;
	}

	/**
	 * Finds the newest available clip object for a camera. Tries
	 * multiple endpoints for this, including camera-specific endpoints and media/changed pagination.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network ID of the camera.
	 * @param {string|number} cameraId - Camera ID for which a clip is requested.
	 * @returns {Promise<object>} Roh-Eintrag des neuesten Clips inkl. URL/Metadaten.
	 * @throws {Error} With code 'NO_VIDEO' if no clip was found.
	 */
	async function getLatestVideoInfo(session, networkId, cameraId) {
		// Blink v4 is the default source for current cloud clips.
		// Keep the legacy implementation temporarily available
		// only when explicitly selected for compatibility testing.
		if (session?.legacyMediaApi !== true) {
			const v4Result = await getV4CloudClips(session, networkId, cameraId, '', 1);

			const clip = v4Result.clips[0];

			if (!clip) {
				const err = Object.assign(new Error('No current cloud video available for this camera'), {
					code: 'NO_VIDEO',
				});
				throw err;
			}

			return {
				id: clip.id,
				created_at: clip.created_at,
				media: clip._cloudUrl,
				source: clip.source,
				type: clip.type,
				event_type: clip.event_type,
				metadata: clip.metadata,
				cv_detection: clip.cv_detection,
				ai_vd: clip.ai_vd,
			};
		}

		const accountId = await _getAccountId(session);
		let cameraScopedCount = 0;
		let mediaChangedCount = 0;
		const tried = [];

		for (const ep of _videoEndpointCandidates(accountId, networkId, cameraId)) {
			tried.push(ep.path);
			try {
				const res = await _restGet(ep.path, session.accessToken, session.apiHost);
				const allVideos = (res?.videos || (Array.isArray(res) ? res : [])).filter(v => !v?.deleted);
				cameraScopedCount += allVideos.length;

				const matches = _findCandidateVideos(allVideos, cameraId, networkId);
				dbg(
					`VIDEO DEBUG camera=${cameraId} network=${networkId} endpoint=${ep.label} total=${allVideos.length} matches=${matches.length}`,
				);

				if (allVideos.length) {
					dbg(
						`VIDEO DEBUG ${ep.label} sample=${allVideos.slice(0, 3).map(_summarizeVideoEntry).join(' | ')}`,
					);
					for (const v of allVideos.slice(0, 2)) {
						_debugVideoCandidate(`VIDEO DETAIL ${ep.label}`, v);
					}
				}

				const hit = _pickBestVideoHit(allVideos, cameraId, networkId);
				if (hit) {
					dbg(`VIDEO DEBUG hit via ${ep.label} url=${_videoPrimaryUrl(hit) || '(none)'}`);
					return hit;
				}
			} catch (e) {
				dbg(
					`VIDEO DEBUG camera=${cameraId} network=${networkId} endpoint=${ep.label} error=${e?.message || e}`,
				);
			}
		}

		const since = '2015-04-19T23:11:20+0000';
		for (let page = 1; page <= 3; page++) {
			let pageHadAnyData = false;

			for (const ep of _mediaChangedEndpointCandidates(accountId, since, page, networkId, cameraId)) {
				tried.push(ep.path);
				try {
					const res = await _restGet(ep.path, session.accessToken, session.apiHost);
					const media = (res?.media || res?.videos || (Array.isArray(res) ? res : [])).filter(
						v => !v?.deleted,
					);
					mediaChangedCount += media.length;
					pageHadAnyData = pageHadAnyData || media.length > 0;

					const matches = _findCandidateVideos(media, cameraId, networkId);
					dbg(
						`VIDEO DEBUG camera=${cameraId} network=${networkId} endpoint=${ep.label} page=${page} total=${media.length} matches=${matches.length}`,
					);

					if (media.length) {
						dbg(
							`VIDEO DEBUG ${ep.label} sample=${media.slice(0, 3).map(_summarizeVideoEntry).join(' | ')}`,
						);
						for (const v of media.slice(0, 2)) {
							_debugVideoCandidate(`VIDEO DETAIL ${ep.label}`, v);
						}
					}

					const hit = _pickBestVideoHit(media, cameraId, networkId);
					if (hit) {
						dbg(`VIDEO DEBUG hit via ${ep.label} page=${page} url=${_videoPrimaryUrl(hit) || '(none)'}`);
						return hit;
					}
				} catch (e) {
					dbg(
						`VIDEO DEBUG camera=${cameraId} network=${networkId} endpoint=${ep.label} page=${page} error=${e?.message || e}`,
					);
				}
			}

			if (!pageHadAnyData) {
				break;
			}
		}

		const err = Object.assign(
			new Error(
				`No video available (camera/videos=${cameraScopedCount}, media/changed=${mediaChangedCount}, tried=${tried.length})`,
			),
			{
				code: 'NO_VIDEO',
				tried,
			},
		);
		throw err;
	}

	function normalizeMediaUrl(videoUrl, apiHost) {
		if (!videoUrl) {
			return null;
		}
		const raw = String(videoUrl).trim();
		if (!raw) {
			return null;
		}
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
			return raw;
		}
		return `https://${apiHost}${raw.startsWith('/') ? raw : `/${raw}`}`;
	}

	/**
	 * Downloads the newest recording of a camera as MP4 and stores it locally.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network ID of the camera.
	 * @param {string|number} cameraId - Camera ID.
	 * @param {string} outFile - Zielpfad der heruntergeladenen Datei.
	 * @param {object|null} [latestVideo] - Optional pre-detected clip object.
	 * @returns {Promise<object>} Download metadata, including path, size, timestamp, ID and URL.
	 */
	async function downloadVideo(session, networkId, cameraId, outFile, latestVideo = null) {
		const latest = latestVideo || (await getLatestVideoInfo(session, networkId, cameraId));

		let videoUrl =
			latest?.media ||
			latest?.clip ||
			latest?.address ||
			latest?.url ||
			latest?.download_url ||
			latest?.playback_url;
		if (!videoUrl) {
			_debugVideoCandidate(`VIDEO DOWNLOAD no-url camera=${cameraId} network=${networkId}`, latest);
			throw new Error('No video URL');
		}

		let fullUrl = normalizeMediaUrl(videoUrl, session.apiHost);
		let data;
		let lastErr = null;

		const tryUrls = [];
		for (const raw of [
			latest?.media,
			latest?.clip,
			latest?.address,
			latest?.url,
			latest?.download_url,
			latest?.playback_url,
		]) {
			const u = normalizeMediaUrl(raw, session.apiHost);
			if (u && !tryUrls.includes(u)) {
				tryUrls.push(u);
			}
		}

		dbg(`VIDEO DOWNLOAD camera=${cameraId} network=${networkId} tryUrls=${JSON.stringify(tryUrls)}`);

		for (const url of tryUrls) {
			try {
				dbg(`VIDEO DOWNLOAD TRY ${url}`);
				data = await _downloadBinary(url, session.accessToken);
				fullUrl = url;
				break;
			} catch (e) {
				lastErr = e;
				dbg(`VIDEO DOWNLOAD FAIL ${url}: ${e?.message || e}`);
			}
		}

		if (!data) {
			throw lastErr || new Error('Video-Download failed');
		}

		fs.mkdirSync(path.dirname(outFile), { recursive: true });
		fs.writeFileSync(outFile, data);
		return {
			ok: true,
			file: outFile,
			size: data.length,
			created_at: latest?.created_at || null,
			id: latest?.id || latest?.video_id || null,
			url: fullUrl,
		};
	}

	// ─── Local Storage (Sync Module 2 / XR) ──────────────────────────────────────

	/**
	 * Waits until an async command of the Sync Module is complete and
	 * returns the response data at the end.
	 *
	 * Funktionsweise (FW 16.0.36, sm2):
	 * Solange das Sync Module noch arbeitet, antwortet der Status-Endpoint mit
	 * HTTP 409 + code 2113 ("command is in process"). Sobald es fertig ist,
	 * it returns HTTP 200 with the result body, for example the manifest itself.
	 *
	 * @param {() => Promise<object>} fn - Function that performs the status request.
	 * @param {object} [opts] - Optionen-Objekt.
	 * @param {number} [opts.timeoutMs] - Maximale Wartezeit.
	 * @param {number} [opts.intervalMs] - Wartezeit zwischen den Versuchen.
	 * @returns {Promise<object>} Erfolgs-Response (HTTP 200).
	 */
	async function _pollUntilReady(fn, { timeoutMs = 60000, intervalMs = 5000 } = {}) {
		const start = Date.now();
		let lastErr;
		while (Date.now() - start < timeoutMs) {
			try {
				return await fn();
			} catch (e) {
				lastErr = e;
				// Nur Code 2113 / "in process" weiter pollen.
				// "System is busy" muss zum Adapter-Cooldown gelangen.
				const msg = String(e?.message || '');
				const stillRunning =
					e?.statusCode === 409 &&
					!/system is busy/i.test(msg) &&
					(/in process/i.test(msg) || /2113/.test(msg));
				if (!stillRunning) {
					throw e;
				}
				dbg(`POLL still running: ${msg.slice(0, 120)}`);
				await delay(intervalMs);
			}
		}
		throw new Error(`Local storage command timed out after ${timeoutMs}ms: ${lastErr?.message || ''}`);
	}

	/**
	 * Holt das Manifest aller lokal auf dem USB-Stick / SD-Karte gespeicherten
	 * clips of a Sync Module. Works only if a Sync Module 2 (USB) or
	 * Sync Module XR (microSD) angeschlossen ist und ein erkanntes Speichermedium
	 * compatible local storage device is attached.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network-ID des Systems.
	 * @param {string|number} syncId - Sync-Module-ID (aus getDevices().syncModules[i].id).
	 * @returns {Promise<{manifestId: string, clips: object[]}>}
	 *   manifestId is required for clip download; clips contains
	 *   { id, camera_name, created_at, size } pro Eintrag (alle als Strings).
	 */
	async function getLocalStorageClips(session, networkId, syncId) {
		const accountId = await _getAccountId(session);
		const base = `/api/v1/accounts/${accountId}/networks/${networkId}/sync_modules/${syncId}/local_storage`;

		// 1) Trigger manifest creation.
		const reqRes = await _restPost(`${base}/manifest/request`, session.accessToken, session.apiHost);
		const manifestRequestId = reqRes?.id || reqRes?.command_id;
		if (!manifestRequestId) {
			throw new Error(`No manifest_request_id in response: ${JSON.stringify(reqRes).slice(0, 200)}`);
		}
		dbg(`LOCAL STORAGE manifest_request_id=${manifestRequestId}`);

		// 2) Auf das fertige Manifest pollen – fertig = HTTP 200 mit Body.
		const manifestRes = await _pollUntilReady(
			() => _restGet(`${base}/manifest/request/${manifestRequestId}`, session.accessToken, session.apiHost),
			{ timeoutMs: 60000, intervalMs: 5000 },
		);
		const manifestId = manifestRes?.manifest_id;
		const clips = manifestRes?.clips || [];
		if (!manifestId) {
			throw new Error(`No manifest_id in response: ${JSON.stringify(manifestRes).slice(0, 200)}`);
		}
		dbg(`LOCAL STORAGE manifest_id=${manifestId} clips=${clips.length}`);
		return { manifestId, clips };
	}

	/**
	 * Downloads a clip from the local storage of the Sync Module. The clip
	 * is first uploaded from the Sync Module to Blink cloud and can
	 * then be retrieved as MP4.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network-ID.
	 * @param {string|number} syncId - Sync-Module-ID.
	 * @param {string} manifestId - manifestId aus {@link getLocalStorageClips}.
	 * @param {string|number} clipId - clip.id aus dem Manifest.
	 * @param {string} outFile - Zielpfad der MP4-Datei.
	 * @returns {Promise<{ok: true, file: string, size: number, clipId: string, url: string}>} Download result with metadata.
	 */
	async function downloadLocalClip(session, networkId, syncId, manifestId, clipId, outFile) {
		const accountId = await _getAccountId(session);
		const base = `/api/v1/accounts/${accountId}/networks/${networkId}/sync_modules/${syncId}/local_storage`;
		const clipPath = `${base}/manifest/${manifestId}/clip/request/${clipId}`;

		// 1) Trigger USB/local-storage upload to cloud. Response: { id: <command_id>, network_id }
		const upReq = await _restPost(clipPath, session.accessToken, session.apiHost);
		const commandId = upReq?.id || upReq?.command_id;
		dbg(`LOCAL STORAGE upload-request clipId=${clipId} commandId=${commandId}`);
		if (!commandId) {
			throw new Error(`No command_id in upload response: ${JSON.stringify(upReq).slice(0, 200)}`);
		}

		// 2) Poll upload completion via the generic command status endpoint.
		//    Responds with { complete: false, ... } during upload and { complete: true, ... }
		//    sobald der Clip in der Cloud bereitsteht.
		await _pollUntilComplete(
			() => _restGet(`/network/${networkId}/command/${commandId}`, session.accessToken, session.apiHost),
			{ timeoutMs: 120000, intervalMs: 1000 },
		);
		dbg(`LOCAL STORAGE upload command ${commandId} complete`);

		// 3) Clip jetzt aus der Cloud holen – derselbe Pfad wie der Upload-Request.
		const url = `https://${session.apiHost}${clipPath}`;
		dbg(`LOCAL STORAGE download TRY ${url}`);
		const data = await _downloadBinary(url, session.accessToken);

		fs.mkdirSync(path.dirname(outFile), { recursive: true });
		fs.writeFileSync(outFile, data);
		return { ok: true, file: outFile, size: data.length, clipId: String(clipId), url };
	}

	/**
	 * Pollt den /network/{id}/command/{id}-Endpoint, bis das Command-Objekt
	 * `complete: true` meldet (oder ein Failure-Status erscheint).
	 *
	 * @param {() => Promise<object>} fn - Status-Request-Funktion.
	 * @param {object} [opts] - Optionen-Objekt.
	 * @param {number} [opts.timeoutMs] - Maximale Wartezeit in Millisekunden.
	 * @param {number} [opts.intervalMs] - Wartezeit zwischen Versuchen in Millisekunden.
	 * @returns {Promise<object>} Erfolgs-Response.
	 */
	async function _pollUntilComplete(fn, { timeoutMs = 120000, intervalMs = 1000 } = {}) {
		const start = Date.now();
		let last;
		while (Date.now() - start < timeoutMs) {
			try {
				last = await fn();
			} catch (e) {
				dbg(`POLL command transient: ${e?.message || e}`);
				await delay(intervalMs);
				continue;
			}
			if (last?.complete === true) {
				return last;
			}
			// Failure detection: status != 0 indicates an error, see blinkpy.
			const statusCode = last?.status;
			if (statusCode != null && statusCode !== 0 && last?.complete === false) {
				throw new Error(`Command failed: status=${statusCode} msg="${last?.status_msg || ''}"`);
			}
			await delay(intervalMs);
		}
		throw new Error(`Command timed out after ${timeoutMs}ms: ${JSON.stringify(last || {}).slice(0, 200)}`);
	}

	/**
	 * Fetches the newest available recording of a camera. First tries
	 * cloud access for subscription users and uses local storage of the Sync
	 * Module 2 / XR if nothing is available from the cloud.
	 *
	 * The Sync Module manifest is cached per call and can be supplied
	 * from outside to avoid repeated requests for multiple cameras.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network-ID.
	 * @param {string|number} cameraId - Camera ID.
	 * @param {string} cameraName - Display name of the camera as listed in the manifest.
	 * @param {string} outFile - Zielpfad der MP4.
	 * @param {object} [opts] - Optionen-Objekt.
	 * @param {string|number} [opts.syncId] - Sync Module ID; without this, no local fallback is possible.
	 * @param {{manifestId: string, clips: object[]}} [opts.manifestCache]
	 *   If present, no new manifest is requested.
	 * @returns {Promise<object>} Download result, same shape as {@link downloadVideo}/{@link downloadLocalClip}.
	 */

	/**
	 * Liefert eine kompakte Zusammenfassung der Smart-Detection-Metadaten des
	 * newest cloud videos of a camera. Used by the adapter for detection
	 * States verwendet (Person/Fahrzeug/Tier/Paket).
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network-ID.
	 * @param {string|number} cameraId - Camera ID.
	 * @returns {Promise<object>} Zusammenfassung mit Detection-Flags.
	 */
	async function getLatestVideoSummary(session, networkId, cameraId) {
		let latest;
		try {
			latest = await getLatestVideoInfo(session, networkId, cameraId);
		} catch (e) {
			if (e?.code === 'NO_VIDEO') {
				return {};
			}
			throw e;
		}
		if (!latest) {
			return {};
		}

		// Smart detection data may be stored in different fields.
		// Extract defensively; if a field is missing, it remains false or empty.
		const raw = latest?.smart_detection || latest?.detection || {};
		const types = Array.isArray(latest?.detection_types)
			? latest.detection_types
			: typeof raw === 'object' && Array.isArray(raw?.detected)
				? raw.detected
				: [];
		const has = name => {
			if (types.some(t => String(t).toLowerCase().includes(name))) {
				return true;
			}
			if (raw && typeof raw === 'object') {
				const v = raw[name] ?? raw[`${name}_detected`] ?? raw[`is_${name}`];
				if (v === true || v === 'true' || v === 1) {
					return true;
				}
			}
			const source = String(latest?.source || '').toLowerCase();
			return source.includes(name);
		};

		return {
			id: latest?.id || latest?.video_id || null,
			created_at: latest?.created_at || '',
			smart_detection: !!(latest?.smart_detection || (types && types.length)),
			person_detected: has('person'),
			vehicle_detected: has('vehicle') || has('car'),
			animal_detected: has('animal') || has('pet'),
			package_detected: has('package'),
			detection_type: types.join(',') || String(latest?.source || ''),
			smart_detection_raw: typeof raw === 'object' ? JSON.stringify(raw).slice(0, 500) : String(raw),
			motion_source: String(latest?.source || ''),
		};
	}

	/**
	 * Lists recent Blink cloud clips using the v4 media API.
	 * Pagination keys are preserved as strings by parseV4MediaResponse.
	 *
	 * @param {object} session - Authenticated Blink session.
	 * @param {string|number} networkId - Network ID.
	 * @param {string|number} cameraId - Camera ID.
	 * @param {string} cameraName - Camera display name.
	 * @param {number} [limit] - Maximum number of clips.
	 * @returns {Promise<{clips: object[], source: 'cloud'}>} Recent cloud clips for the requested camera.
	 */
	async function getV4CloudClips(session, networkId, cameraId, cameraName, limit = 10) {
		const accountId = await _getAccountId(session);
		const since = new Date(Date.now() - 30 * 86400000).toISOString();
		const requestedLimit = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10;
		const collected = [];
		const seenKeys = new Set();
		let paginationKey = null;

		for (let page = 1; page <= 5; page++) {
			const params = new URLSearchParams({ start_time: since });

			if (paginationKey !== null) {
				params.set('pagination_key', paginationKey);
			}

			const endpoint = `/api/v4/accounts/${accountId}/media?${params.toString()}`;

			const body = await _restPost(endpoint, session.accessToken, session.apiHost);

			if (!body || !Array.isArray(body.media)) {
				throw new Error('Invalid Blink v4 cloud media response');
			}

			const matches = body.media.filter(
				v =>
					v &&
					!v.deleted &&
					v.media &&
					String(v.device_id) === String(cameraId) &&
					String(v.network_id) === String(networkId),
			);

			collected.push(...matches);

			dbg(`CLOUD V4 DIAG page=${page}` + ` total=${body.media.length}` + ` cameraMatches=${matches.length}`);

			const nextKey = body.pagination_key;

			if (nextKey === null || nextKey === undefined || nextKey === '') {
				break;
			}

			if (typeof nextKey !== 'string' && !(typeof nextKey === 'number' && Number.isSafeInteger(nextKey))) {
				throw new Error('Unsafe Blink v4 pagination key');
			}

			const key = String(nextKey);

			if (!/^\d+$/.test(key) || seenKeys.has(key)) {
				throw new Error('Invalid or repeated Blink v4 pagination key');
			}

			seenKeys.add(key);
			paginationKey = key;
		}

		collected.sort((a, b) => Date.parse(b.created_at || '') - Date.parse(a.created_at || ''));

		const clips = collected.slice(0, requestedLimit).map(v => ({
			id: String(v.id ?? ''),
			camera_name: cameraName,
			created_at: v.created_at || '',
			size: v.size || 0,
			_cloudUrl: v.media,
			source: v.source,
			type: v.type,
			event_type: v.event_type,
			metadata: v.metadata,
			cv_detection: v.cv_detection,
			ai_vd: v.ai_vd,
		}));

		return { clips, source: 'cloud' };
	}

	/**
	 * Lists the N newest cloud clips of a camera via media/changed. Returns
	 * eine Liste im selben Schema wie die Local-Storage-Clips, plus eine direkte
	 * the `media` URL for downloading. For accounts without a subscription, the result is empty.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network-ID.
	 * @param {string|number} cameraId - Camera ID.
	 * @param {string} cameraName - Display name for consistency with the local manifest.
	 * @param {number} [limit] - Maximale Anzahl Clips.
	 * @returns {Promise<{clips: object[], source: 'cloud'}>} Liste neuester Clips.
	 */
	async function getCloudClips(session, networkId, cameraId, cameraName, limit = 10) {
		const accountId = await _getAccountId(session);
		const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days back
		const collected = [];

		// Primarily try the v1 endpoint with since and paginate as far as needed.
		// bis wir genug Treffer haben oder eine emptye Seite kommt.
		for (let page = 1; page <= 5 && collected.length < limit; page++) {
			const path = `/api/v1/accounts/${accountId}/media/changed?since=${encodeURIComponent(since)}&page=${page}`;
			let body;
			try {
				body = await _restGet(path, session.accessToken, session.apiHost);
			} catch (e) {
				dbg(`CLOUD CLIPS page=${page} error=${e?.message || e}`);
				break;
			}
			const media = Array.isArray(body?.media) ? body.media : [];
			dbg(`CLOUD CLIPS page=${page} total=${media.length}`);
			if (!media.length) {
				break;
			}
			// Filter for this camera.
			const camMatches = media.filter(v => {
				if (v?.deleted) {
					return false;
				}
				const matchCam =
					String(firstDefined(v?.camera_id, v?.device_id, v?.camera, v?.device)) === String(cameraId) ||
					String(v?.device_name || v?.camera_name || '') === String(cameraName);
				return matchCam;
			});
			const timestamps = media
				.map(v => Date.parse(v?.created_at || ''))
				.filter(Number.isFinite)
				.sort((a, b) => a - b);

			const newest = timestamps.length ? new Date(timestamps[timestamps.length - 1]).toISOString() : 'unknown';

			const oldest = timestamps.length ? new Date(timestamps[0]).toISOString() : 'unknown';

			const responseKeys =
				body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).slice(0, 30) : [];

			dbg(
				`CLOUD CLIPS DIAG page=${page}` +
					` total=${media.length}` +
					` cameraMatches=${camMatches.length}` +
					` oldest=${oldest}` +
					` newest=${newest}` +
					` responseKeys=${JSON.stringify(responseKeys)}`,
			);

			collected.push(...camMatches);
		}

		// Neueste zuerst, auf Limit kappen, in das Standard-Schema mappen.
		collected.sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
		const clips = collected.slice(0, limit).map(v => ({
			id: String(v?.id || v?.video_id || ''),
			camera_name: cameraName,
			created_at: v?.created_at || '',
			size: v?.size || 0,
			_cloudUrl: firstDefined(v?.media, v?.url, v?.address, v?.media_url),
		}));
		return { clips, source: 'cloud' };
	}

	/**
	 * Downloads a cloud clip directly via the `media` URL from media/changed. Much
	 * faster than the local-storage path because no upload command is required.
	 *
	 * @param {object} session - Valid session.
	 * @param {object} clip - Clip-Objekt aus {@link getCloudClips}.
	 * @param {string} outFile - Zielpfad der MP4-Datei.
	 */
	async function downloadCloudClip(session, clip, outFile) {
		if (!clip?._cloudUrl) {
			throw new Error('Cloud-Clip ohne media-URL');
		}
		const url = clip._cloudUrl.startsWith('http') ? clip._cloudUrl : `https://${session.apiHost}${clip._cloudUrl}`;
		dbg(`CLOUD CLIPS download TRY ${url}`);
		const data = await _downloadBinary(url, session.accessToken);
		fs.mkdirSync(path.dirname(outFile), { recursive: true });
		fs.writeFileSync(outFile, data);
		return { ok: true, file: outFile, size: data.length, clipId: String(clip.id), url };
	}

	/**
	 * Returns a unified list of the N newest clips of a camera.
	 * Tries cloud first, which is faster for subscription users because no USB upload
	 * is required. If the cloud returns no clips, it uses the local-storage
	 * manifest of the Sync Module.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network-ID.
	 * @param {string|number} cameraId - Camera ID.
	 * @param {string} cameraName - Anzeigename.
	 * @param {object} [opts] - Optionen-Objekt.
	 * @param {string|number} [opts.syncId] - Sync Module ID for local fallback.
	 * @param {{manifestId: string, clips: object[]}} [opts.localManifest]
	 *   Vorgefertigtes Local-Manifest (z. B. aus dem Polling-Cache).
	 * @param {number} [opts.limit] - Maximale Anzahl Clips.
	 * @returns {Promise<{clips: object[], source: 'cloud'|'local_storage'|'none', manifestId?: string}>} History result.
	 */
	async function getHistoryClips(session, networkId, cameraId, cameraName, opts = {}) {
		const limit = opts.limit || 10;

		// 1) Cloud zuerst.
		try {
			const cloud = await getV4CloudClips(session, networkId, cameraId, cameraName, limit);
			if (cloud.clips.length) {
				return { clips: cloud.clips, source: 'cloud' };
			}
		} catch (e) {
			dbg(`HISTORY cloud failed: ${e?.message || e}`);
		}

		// 2) Local-Storage-Fallback.
		const syncId = opts.syncId;
		if (!syncId) {
			return { clips: [], source: 'none' };
		}
		const manifest = opts.localManifest || (await getLocalStorageClips(session, networkId, syncId));
		const matches = manifest.clips
			.filter(c => String(c.camera_name) === String(cameraName))
			.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
			.slice(0, limit);
		return { clips: matches, source: 'local_storage', manifestId: manifest.manifestId };
	}

	// CAMERA_MODEL_MAPPING_1952_BEGIN

	function resolveReportedCameraModel1952(cam, dev, status, cfg) {
		const aliases = new Map([
			['xt', 'xt'],
			['blinkxt', 'xt'],
			['xt2', 'xt2'],
			['blinkxt2', 'xt2'],
			['white', 'white'],
			['indoor', 'indoor'],
			['blinkindoor', 'indoor'],
			['outdoor', 'outdoor'],
			['blinkoutdoor', 'outdoor'],
			['outdoor3', 'outdoor3'],
			['blinkoutdoor3', 'outdoor3'],
			['outdoor3rdgen', 'outdoor3'],
			['blinkoutdoor3rdgen', 'outdoor3'],
			['outdoor3rdgeneration', 'outdoor3'],
			['outdoor4', 'outdoor4'],
			['sedona', 'outdoor4'],
			['blinkoutdoor4', 'outdoor4'],
			['outdoor4thgen', 'outdoor4'],
			['blinkoutdoor4thgen', 'outdoor4'],
			['mini', 'mini'],
			['blinkmini', 'mini'],
			['mini2', 'mini2'],
			['blinkmini2', 'mini2'],
			['videodoorbell', 'video_doorbell'],
			['blinkvideodoorbell', 'video_doorbell'],
		]);

		const fields = [
			'model',
			'model_name',
			'modelName',
			'device_model',
			'deviceModel',
			'camera_model',
			'cameraModel',
			'product_name',
			'productName',
			'product_type',
			'productType',
			'device_type',
			'deviceType',
			'camera_type',
			'cameraType',
			'type',
		];

		const sources = [cam, dev, status, cfg, cfg?.device];

		for (const key of ['camera', 'owl', 'doorbell']) {
			const item = cfg?.[key];

			const entity = Array.isArray(item) ? item[0] : item;

			sources.push(entity, entity?.device);
		}

		const models = new Set();

		for (const entity of sources) {
			if (!entity || typeof entity !== 'object' || Array.isArray(entity)) {
				continue;
			}

			for (const field of fields) {
				const value = entity[field];

				if (typeof value !== 'string' || !/^[A-Za-z0-9 ()_-]{1,64}$/.test(value.trim())) {
					continue;
				}

				const key = value
					.trim()
					.toLowerCase()
					.replace(/[ ()_-]+/g, '');

				const model = aliases.get(key);

				if (model) {
					models.add(model);
				}
			}
		}

		return models.size === 1 ? models.values().next().value : '';
	}

	// CAMERA_MODEL_MAPPING_1952_END

	// PRODUCT_TYPE_1954_BEGIN

	function resolveProductType1954(cam, dev, status, cfg) {
		const known = new Set([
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

		const sources = [cam, dev, status, cfg, cfg?.device];

		for (const key of ['camera', 'owl', 'doorbell']) {
			const item = cfg?.[key];

			const entity = Array.isArray(item) ? item[0] : item;

			sources.push(entity, entity?.device);
		}

		const found = new Set();

		for (const entity of sources) {
			if (!entity || typeof entity !== 'object' || Array.isArray(entity)) {
				continue;
			}

			for (const field of ['product_type', 'productType', 'type', 'model', 'device_type', 'camera_type']) {
				const raw = entity[field];

				if (typeof raw !== 'string') {
					continue;
				}

				const value = raw.trim().toLowerCase();

				if (known.has(value)) {
					found.add(value);
				}
			}
		}

		return found.size === 1 ? found.values().next().value : '';
	}

	// PRODUCT_TYPE_1954_END

	const dunlinV4SessionCache = new WeakMap();
	// Session objects are recreated by regular polls; keep only known identities across them.
	const knownDunlinAccounts = new Map();

	function hasDunlinType(item) {
		const device = item?.device || item || {};
		return [
			item?.type,
			device?.type,
			item?.ring_device_type,
			device?.ring_device_type,
			item?.device_type,
			device?.device_type,
		].some(value => ['dunlin', 'dunlin_camera'].includes(String(value || '').toLowerCase()));
	}

	function dunlinIdentity(item) {
		const device = item?.device || item || {};
		const id = device.id ?? device.camera_id ?? item?.id ?? item?.camera_id;
		const networkId = device.network_id ?? item?.network_id;
		return id != null && networkId != null ? `${networkId}:${id}` : null;
	}

	/**
	 * Returns the current device list, including cameras, doorbells, owls and Sync Modules.
	 * mitsamt aufbereiteten Sensorwerten wie Batterie, Temperatur und WLAN.
	 *
	 * @param {object} session - Valid session from {@link getSession} or {@link login}.
	 * @returns {Promise<{cameras: object[], syncModules: object[], accountId: Awaited<ReturnType<typeof _getAccountId>>}>} Normalized device list.
	 */
	async function getDevices(session) {
		const accountId = await _getAccountId(session);
		const hs = await _restGet(`/api/v3/accounts/${accountId}/homescreen`, session.accessToken, session.apiHost);

		// Neuere Dunlin-Kameras liefern ihre korrekten Geraetedaten
		// ueber den v4-Homescreen. v3 bleibt die Grundlage.
		let hsV4 = null;
		let hsV4Fresh = false;

		// Cache gilt nur fuer diese Sitzung, Account-ID und API-Host.
		const v4CacheKey = `${session.apiHost || ''}:${accountId}`;
		const v4Now = Date.now();
		const previousV4 = dunlinV4SessionCache.get(session);
		const v4Cached = previousV4?.key === v4CacheKey ? previousV4 : null;
		// Retain confirmed identities within this account/session, not their motion values.
		const knownDunlinKeys = knownDunlinAccounts.get(v4CacheKey) || new Set();
		knownDunlinAccounts.set(v4CacheKey, knownDunlinKeys);
		for (const item of Array.isArray(hs?.owls) ? hs.owls : []) {
			const key = dunlinIdentity(item);
			if (key && hasDunlinType(item)) {
				knownDunlinKeys.add(key);
			}
		}

		if (v4Cached && v4Now < v4Cached.expiresAt && (!v4Cached.data || knownDunlinKeys.size === 0)) {
			hsV4 = v4Cached.data;
		} else {
			try {
				hsV4 = await _restGet(`/api/v4/accounts/${accountId}/homescreen`, session.accessToken, session.apiHost);
				if (!hsV4 || typeof hsV4 !== 'object' || Array.isArray(hsV4)) {
					throw new Error('Invalid v4 homescreen response');
				}
				hsV4Fresh = true;
				dunlinV4SessionCache.set(session, {
					key: v4CacheKey,
					expiresAt: Date.now() + 5 * 60 * 1000,
					data: hsV4,
				});
			} catch {
				// Fehler nur kurz cachen, damit v3 nutzbar bleibt.
				hsV4 = null;
				dunlinV4SessionCache.set(session, {
					key: v4CacheKey,
					expiresAt: Date.now() + 60 * 1000,
					data: null,
				});
			}
		}

		const dunlinByKey = new Map();
		const ambiguousDunlinKeys = new Set();

		for (const item of Array.isArray(hsV4?.owls) ? hsV4.owls : []) {
			if (!item || typeof item !== 'object' || Array.isArray(item)) {
				continue;
			}
			if (!hasDunlinType(item)) {
				continue;
			}
			const key = dunlinIdentity(item);
			if (!key) {
				continue;
			}
			knownDunlinKeys.add(key);

			// Auch bei drei oder mehr Dubletten bleibt
			// eine Zuordnung dauerhaft gesperrt.
			if (dunlinByKey.has(key)) {
				ambiguousDunlinKeys.add(key);
				continue;
			}

			dunlinByKey.set(key, item);
		}

		for (const key of ambiguousDunlinKeys) {
			dunlinByKey.delete(key);
		}

		const cameras = [],
			syncModules = [];

		const syncList = Array.isArray(hs?.sync_modules) ? hs.sync_modules : [];
		const syncByNetworkId = new Map();
		const syncById = new Map();
		for (const item of syncList) {
			const rawSync = item?.sync_module || item || {};
			const networkId = firstDefined(rawSync?.network_id, item?.network_id, rawSync?.network, item?.network);
			const syncId = firstDefined(rawSync?.id, rawSync?.sync_module_id, item?.id, item?.sync_module_id);
			if (networkId != null) {
				syncByNetworkId.set(String(networkId), rawSync);
			}
			if (syncId != null) {
				syncById.set(String(syncId), rawSync);
			}
		}

		for (const net of hs?.networks || []) {
			const rawNet = net?.network || net || {};
			const netId = firstDefined(rawNet?.network_id, rawNet?.id, net?.network_id, net?.id);
			const linkedSync =
				firstDefined(
					net?.sync_module,
					rawNet?.sync_module,
					net?.sync_module_info,
					rawNet?.sync_module_info,
					net?.syncModule,
					rawNet?.syncModule,
					netId != null ? syncByNetworkId.get(String(netId)) : undefined,
					rawNet?.sync_module_id != null ? syncById.get(String(rawNet.sync_module_id)) : undefined,
					net?.sync_module_id != null ? syncById.get(String(net.sync_module_id)) : undefined,
				) || {};
			const syncObj = firstDefined(linkedSync, net, rawNet) || {};
			const syncSerial = firstDefined(
				linkedSync?.serial,
				linkedSync?.serial_number,
				linkedSync?.device_serial,
				linkedSync?.sync_serial,
				linkedSync?.sync_module_serial,
				linkedSync?.unit_serial,
				linkedSync?.module_serial,
				net?.sync_module?.serial,
				net?.sync_module?.serial_number,
				net?.sync_module?.device_serial,
				net?.sync_module?.sync_serial,
				rawNet?.sync_module?.serial,
				rawNet?.sync_module?.serial_number,
				rawNet?.sync_module?.device_serial,
				rawNet?.sync_module?.sync_serial,
				net?.sync_module_info?.serial,
				net?.sync_module_info?.serial_number,
				rawNet?.sync_module_info?.serial,
				rawNet?.sync_module_info?.serial_number,
				rawNet?.serial,
				rawNet?.serial_number,
				rawNet?.device_serial,
				rawNet?.sync_serial,
				rawNet?.sync_module_serial,
				deepFindByKeys(syncObj, [
					'serial',
					'serial_number',
					'device_serial',
					'sync_serial',
					'sync_module_serial',
					'unit_serial',
					'module_serial',
				]),
			);
			if (syncSerial == null) {
				dbg(
					`SYNC SERIAL is missing for network ${netId}; keys(rawNet)=[${Object.keys(rawNet).join(',')}] keys(syncObj)=[${Object.keys(syncObj || {}).join(',')}] topLevelSyncs=${syncList.length}`,
				);
			}
			const localStorageEnabled = firstDefined(linkedSync?.local_storage_enabled, rawNet?.local_storage_enabled);
			const localStorageStatus = firstDefined(linkedSync?.local_storage_status, rawNet?.local_storage_status);
			// Real Sync Module ID, not network_id, for local-storage calls.
			const realSyncId = firstDefined(
				linkedSync?.id,
				linkedSync?.sync_module_id,
				net?.sync_module?.id,
				net?.sync_module_id,
			);
			syncModules.push({
				id: netId,
				sync_id: realSyncId != null ? Number(realSyncId) : null,
				name: firstDefined(rawNet?.name, linkedSync?.name, net?.sync_module?.name, String(netId)),
				serial: syncSerial != null ? String(syncSerial) : null,
				armed:
					firstDefined(rawNet?.armed, linkedSync?.armed, net?.armed) != null
						? Boolean(firstDefined(rawNet?.armed, linkedSync?.armed, net?.armed))
						: null,
				network_id: netId,
				local_storage_enabled: localStorageEnabled != null ? Boolean(localStorageEnabled) : null,
				local_storage_status: localStorageStatus != null ? String(localStorageStatus) : null,
				updated: new Date().toISOString(),
			});
		}

		const allCams = [
			...(hs?.cameras || []).map(cam => ({ cam, apiType: 'camera' })),
			...(hs?.owls || []).map(cam => ({ cam, apiType: 'owl' })),
			...(hs?.doorbells || []).map(cam => ({ cam, apiType: 'doorbell' })),
		];

		for (const entry of allCams) {
			let cam = entry.cam;
			let dev = cam?.device || cam || {};
			let dunlinV4 = null;

			if (entry.apiType === 'owl') {
				const id = dev.id ?? dev.camera_id ?? cam.id ?? cam.camera_id;
				const networkId = dev.network_id ?? cam.network_id;
				const key = `${networkId}:${id}`;
				const v4 = dunlinByKey.get(key);

				if (id != null && networkId != null && v4) {
					dunlinV4 = v4;
					const v4Device = v4.device || v4;

					// Nur bekannte Geraetefelder uebernehmen.
					// Keine Aenderung an API-Typ oder Steuerbefehlen.
					cam = {
						...cam,
						name: v4Device.name || v4.name || cam.name,
						thumbnail: v4Device.thumbnail || v4.camera_status?.thumbnail || v4.thumbnail || cam.thumbnail,
						fw_version: v4Device.fw_version || v4.fw_version || cam.fw_version,
						device: {
							...dev,
							name: v4Device.name || v4.name || dev.name,
							thumbnail: v4Device.thumbnail || v4.thumbnail || dev.thumbnail,
						},
					};
					dev = cam.device;
				}
			}
			const status = cam?.camera_status || cam?.status || {};
			const signals = status?.signals || dev?.signals || cam?.signals || {};
			const camId = dev.id || dev.camera_id || cam.id || cam.camera_id;
			const netId = firstDefined(dev?.network_id, cam?.network_id, status?.network_id);
			const sync = syncModules.find(s => String(s.network_id) === String(netId));

			// Dunlin bereits vor optionalen alten Owl-Zusatzabfragen erkennen.
			// Eine v4-Zuordnung oder eine explizite v3-Kennung reicht aus.
			const isKnownDunlin =
				entry.apiType === 'owl' &&
				(Boolean(dunlinV4) || hasDunlinType(cam) || knownDunlinKeys.has(dunlinIdentity(cam)));

			let batteryVoltageRaw = firstDefined(
				status?.battery_voltage,
				status?.battery_volt,
				dev?.battery_voltage,
				dev?.battery_volt,
				cam?.battery_voltage,
				cam?.battery_volt,
				signals?.battery_voltage,
			);
			let batteryLevelRaw = firstDefined(
				signals?.battery,
				status?.battery_level,
				dev?.battery_level,
				cam?.battery_level,
			);

			let cfg = null;
			if (
				!isKnownDunlin &&
				(batteryVoltageRaw == null || batteryLevelRaw == null) &&
				camId != null &&
				netId != null
			) {
				cfg = await _getCameraConfigCached(session, accountId, entry.apiType, netId, camId);
				const cfgEntity =
					firstDefined(
						cfg?.camera?.[0],
						cfg?.camera,
						cfg?.doorbell?.[0],
						cfg?.doorbell,
						cfg?.owl?.[0],
						cfg?.owl,
						cfg?.mini?.[0],
						cfg?.mini,
						cfg?.device?.[0],
						cfg?.device,
						cfg,
					) || {};
				const cfgSignals = firstDefined(cfgEntity?.signals, cfg?.signals) || {};
				batteryVoltageRaw = firstDefined(
					batteryVoltageRaw,
					cfg?.battery_voltage,
					cfg?.battery_volt,
					cfgEntity?.battery_voltage,
					cfgEntity?.battery_volt,
					cfgSignals?.battery_voltage,
					deepFindByKeys(cfg, ['battery_voltage', 'battery_volt']),
				);
				batteryLevelRaw = firstDefined(
					batteryLevelRaw,
					cfgSignals?.battery,
					cfg?.battery_level,
					cfgEntity?.battery_level,
					deepFindByKeys(cfg, ['battery_level', 'battery']),
				);
			}

			const battVolt = batteryVoltageRaw != null ? batteryToVolt(batteryVoltageRaw) : null;
			const battRaw =
				batteryVoltageRaw != null && Number.isFinite(Number(batteryVoltageRaw))
					? Number(batteryVoltageRaw)
					: batteryLevelRaw != null && Number.isFinite(Number(batteryLevelRaw))
						? Number(batteryLevelRaw)
						: null;

			let tempF = firstDefined(
				signals?.temp,
				status?.temperature,
				dev?.temperature,
				cam?.temperature,
				deepFindByKeys(cam, ['temp', 'temperature', 'temp_f', 'temperature_f']),
			);
			let tempC = firstDefined(
				signals?.temp_c,
				signals?.temperature_c,
				status?.temperature_c,
				dev?.temperature_c,
				cam?.temperature_c,
				deepFindByKeys(cam, ['temp_c', 'temperature_c', 'temp_celsius', 'temperature_celsius', 'celsius']),
			);
			if (!isKnownDunlin && tempF == null && tempC == null && camId != null && netId != null) {
				cfg = cfg || (await _getCameraConfigCached(session, accountId, entry.apiType, netId, camId));
				const cfgEntity =
					firstDefined(
						cfg?.camera?.[0],
						cfg?.camera,
						cfg?.doorbell?.[0],
						cfg?.doorbell,
						cfg?.owl?.[0],
						cfg?.owl,
						cfg?.mini?.[0],
						cfg?.mini,
						cfg?.device?.[0],
						cfg?.device,
						cfg,
					) || {};
				const cfgSignals = firstDefined(cfgEntity?.signals, cfg?.signals) || {};
				tempF = firstDefined(
					tempF,
					cfgSignals?.temp,
					cfgEntity?.temperature,
					cfg?.temperature,
					deepFindByKeys(cfg, ['temp', 'temperature', 'temp_f', 'temperature_f']),
				);
				tempC = firstDefined(
					tempC,
					cfgSignals?.temp_c,
					cfgSignals?.temperature_c,
					cfgEntity?.temperature_c,
					cfg?.temperature_c,
					deepFindByKeys(cfg, ['temp_c', 'temperature_c', 'temp_celsius', 'temperature_celsius', 'celsius']),
				);
			}
			if (!isKnownDunlin && tempF == null && tempC == null && camId != null && netId != null) {
				const sig = await _getCameraSignalsCached(session, accountId, entry.apiType, netId, camId);
				tempF = firstDefined(
					tempF,
					sig?.temp,
					sig?.temperature,
					deepFindByKeys(sig, ['temp', 'temperature', 'temp_f', 'temperature_f']),
				);
				tempC = firstDefined(
					tempC,
					sig?.temp_c,
					sig?.temperature_c,
					deepFindByKeys(sig, ['temp_c', 'temperature_c', 'temp_celsius', 'temperature_celsius', 'celsius']),
				);
				if (entry.apiType === 'doorbell') {
					dbg(
						`DOORBELL TEMP signals id=${camId} net=${netId} keys=[${Object.keys(sig || {}).join(',')}] temp=${sig?.temp} temp_c=${sig?.temp_c}`,
					);
				}
			}
			let tempFNum = tempF != null && Number.isFinite(Number(tempF)) ? Number(tempF) : null;
			if (tempFNum == null && tempC != null && Number.isFinite(Number(tempC))) {
				tempFNum = Math.round(((Number(tempC) * 9) / 5 + 32) * 10) / 10;
			}

			if (entry.apiType === 'doorbell' && (battRaw == null || tempFNum == null)) {
				dbg(`DOORBELL SENSOR fallback: id=${camId} net=${netId} battRaw=${battRaw} tempF=${tempFNum}`);
			}

			// Dunlin-Metadaten ausschliesslich aus eindeutig zugeordneten
			// v4-Eintraegen uebernehmen.
			const v4Device = dunlinV4?.device || dunlinV4 || {};
			const dunlinFirmware = dunlinV4 ? String(v4Device.fw_version || dunlinV4.fw_version || '') : null;
			// Eine ausdrueckliche Dunlin-Kennung aus v3 bleibt
			// auch bei einem Ausfall des v4-Homescreens gueltig.

			const dunlinDeviceType = dunlinV4
				? String(v4Device.ring_device_type || dunlinV4.ring_device_type || 'dunlin')
				: isKnownDunlin
					? 'dunlin'
					: null;

			// Einen zwischengespeicherten Status nicht als aktuell melden.
			const rawDunlinStatus =
				dunlinV4 && hsV4Fresh
					? [
							v4Device.status,
							dunlinV4.status,
							v4Device.camera_status?.status,
							dunlinV4.camera_status?.status,
						].find(value => typeof value === 'string')
					: null;

			const dunlinStatus = String(rawDunlinStatus || '').toLowerCase();
			const dunlinOnline = dunlinStatus === 'online' ? true : dunlinStatus === 'offline' ? false : null;

			let wifiStrength = null;
			if (entry.apiType === 'owl') {
				wifiStrength = readOwlWifiDbm(hsV4Fresh ? dunlinV4 : null, status, dev, cam, signals);
				if (wifiStrength === null && camId != null && netId != null) {
					const wifiConfig =
						cfg || (await _getCameraConfigCached(session, accountId, entry.apiType, netId, camId));
					wifiStrength = readOwlWifiDbm(wifiConfig);
				}
			} else {
				const wifiKeys = ['wifi_strength', 'lfr_strength', 'wifi_signal', 'signal_strength', 'rssi'];
				const wifiCandidates = [
					status?.wifi_strength,
					dev?.wifi_strength,
					cam?.wifi_strength,
					signals?.wifi_strength,
					signals?.lfr_strength,
					signals?.wifi_signal,
					signals?.signal_strength,
					signals?.rssi,
					status?.lfr_strength,
					status?.wifi_signal,
					status?.signal_strength,
					status?.rssi,
					dev?.lfr_strength,
					dev?.wifi_signal,
					dev?.signal_strength,
					dev?.rssi,
					cam?.lfr_strength,
					cam?.wifi_signal,
					cam?.signal_strength,
					cam?.rssi,
					cfg?.wifi_strength,
					cfg?.lfr_strength,
					cfg?.wifi_signal,
					cfg?.signal_strength,
					cfg?.rssi,
					deepFindByKeys(status, wifiKeys),
					deepFindByKeys(dev, wifiKeys),
					deepFindByKeys(cam, wifiKeys),
					deepFindByKeys(signals, wifiKeys),
					deepFindByKeys(cfg, wifiKeys),
				];

				let wifiZeroSeen = false;

				for (const raw of wifiCandidates) {
					if (raw === undefined || raw === null || raw === '') {
						continue;
					}
					const n = Number(raw);
					if (!Number.isFinite(n)) {
						continue;
					}
					if (n !== 0) {
						wifiStrength = n;
						break;
					}
					wifiZeroSeen = true;
				}

				if (wifiStrength === null && wifiZeroSeen) {
					wifiStrength = 0;
				}
			}

			cameras.push({
				id: camId,
				ringDeviceId: require('./dunlin/ring-device-id').resolveRingId(
					camId,
					entry.apiType,
					cam,
					dev,
					dunlinV4,
				),
				name: dev.name || cam.name,
				serial: dev.serial || cam.serial || null,
				apiType: entry.apiType,

				// CAMERA_MODEL_FIELD_1952_BEGIN
				model: resolveReportedCameraModel1952(cam, dev, status, cfg),
				// CAMERA_MODEL_FIELD_1952_END

				productType: resolveProductType1954(cam, dev, status, cfg),
				isDunlin: isKnownDunlin,
				device_type: dunlinDeviceType,
				firmware: dunlinFirmware,
				online: dunlinOnline,
				network_id: netId,
				battery: battVolt,
				battery_raw: battRaw,
				battery_volt: battVolt,
				temperature: tempFNum != null ? Math.round((((tempFNum - 32) * 5) / 9) * 10) / 10 : null,
				temperature_f: tempFNum,
				wifi_strength: wifiStrength,
				// v3 reports a stale motion value for Dunlin. Never acknowledge it as current.
				motion_detect_enabled: isKnownDunlin
					? hsV4Fresh && typeof dunlinV4?.enabled === 'boolean'
						? dunlinV4.enabled
						: null
					: firstDefined(status?.motion_alert, status?.enabled, dev?.enabled, cam?.enabled),
				armed: sync ? sync.armed : null,
				thumbnail: dunlinV4
					? firstDefined(
							dunlinV4?.device?.thumbnail,
							dunlinV4?.camera_status?.thumbnail,
							dunlinV4?.thumbnail,
							status?.thumbnail,
							dev?.thumbnail,
							cam?.thumbnail,
						)
					: firstDefined(status?.thumbnail, dev?.thumbnail, cam?.thumbnail),
				updated: new Date().toISOString(),
			});
		}
		return { cameras, syncModules, accountId };
	}

	/**
	 * Triggers a new snapshot/thumbnail refresh and downloads the resulting
	 * Bild herunter.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network ID of the camera.
	 * @param {string|number} cameraId - ID of the camera, doorbell or owl.
	 * @param {string} thumbnailUrl - Current thumbnail path used as fallback if no new one is returned.
	 * @param {string} outFile - Target path where the image should be stored.
	 * @param {string} [apiType] - Device type: 'camera', 'doorbell', 'owl' or 'mini'.
	 * @param {object|null} [snapshotInfo] - Optional output object receiving the confirmed image timestamp in capturedAt.
	 * @returns {Promise<string>} Pfad der gespeicherten JPG-Datei.
	 */
	async function snapshot(
		session,
		networkId,
		cameraId,
		thumbnailUrl,
		outFile,
		apiType = 'camera',
		snapshotInfo = null,
	) {
		const kind = String(apiType || 'camera').toLowerCase();
		const accountId = await _getAccountId(session);
		const candidates =
			kind === 'doorbell'
				? [
						`/api/v1/accounts/${accountId}/networks/${networkId}/doorbells/${cameraId}/thumbnail`,
						`/api/v1/accounts/${accountId}/networks/${networkId}/doorbell/${cameraId}/thumbnail`,
						`/network/${networkId}/doorbells/${cameraId}/thumbnail`,
						`/network/${networkId}/doorbell/${cameraId}/thumbnail`,
						`/network/${networkId}/camera/${cameraId}/thumbnail`,
					]
				: kind === 'owl' || kind === 'mini'
					? [
							`/api/v1/accounts/${accountId}/networks/${networkId}/owls/${cameraId}/thumbnail`,
							`/api/v1/accounts/${accountId}/networks/${networkId}/owl/${cameraId}/thumbnail`,
							`/network/${networkId}/owls/${cameraId}/thumbnail`,
							`/network/${networkId}/owl/${cameraId}/thumbnail`,
							`/network/${networkId}/camera/${cameraId}/thumbnail`,
						]
					: [
							`/network/${networkId}/camera/${cameraId}/thumbnail`,
							`/network/${networkId}/cameras/${cameraId}/thumbnail`,
							`/api/v1/accounts/${accountId}/networks/${networkId}/cameras/${cameraId}/thumbnail`,
						];

		// Den tatsächlichen Stand unmittelbar vor dem
		// Snapshot-Befehl ermitteln.
		const readThumbnail = async () => {
			const hs = await _restGet(`/api/v3/accounts/${accountId}/homescreen`, session.accessToken, session.apiHost);

			const devices = [...(hs?.cameras || []), ...(hs?.owls || []), ...(hs?.doorbells || [])];

			const found = devices.find(c => {
				const dev = c.device || c;
				const id = dev.id ?? dev.camera_id ?? c.id ?? c.camera_id;

				return String(id) === String(cameraId);
			});

			if (!found) {
				return null;
			}

			const status = found.camera_status || found.status || {};

			return status.thumbnail || (found.device || found).thumbnail || found.thumbnail || null;
		};

		const previousThumbnail = await readThumbnail();

		if (!previousThumbnail) {
			throw new Error(`Snapshot ${cameraId}: no baseline thumbnail available`);
		}

		if (thumbnailUrl && thumbnailUrl !== previousThumbnail) {
			dbg(`snapshot ${cameraId}: refreshed baseline from homescreen`);
		}

		// Das bisherige Bild vor dem neuen Snapshot laden.
		// Nur der Vergleich mit dem tatsächlichen Bildinhalt
		// erkennt einen noch nicht aktualisierten JPEG-Download.
		const thumbnailDownloadUrl = thumbnail => {
			const result = new URL(thumbnail, `https://${session.apiHost}`);

			if (!/\.(jpg|jpeg)$/i.test(result.pathname)) {
				result.pathname += '.jpg';
			}

			return result.toString();
		};

		const previousImage = await _downloadBinary(thumbnailDownloadUrl(previousThumbnail), session.accessToken);

		if (!previousImage.length) {
			throw new Error(`Snapshot ${cameraId}: baseline JPEG is empty`);
		}

		let lastErr;
		let lastBusyErr;
		for (const delayMs of [0, 6000, 12000]) {
			if (delayMs) {
				await delay(delayMs);
			}
			lastErr = null;
			for (const p of candidates) {
				try {
					dbg(`snapshot TRY apiType=${kind} path=${p}`);
					await _restPost(p, session.accessToken, session.apiHost);
					lastErr = null;
					lastBusyErr = null;
					break;
				} catch (e) {
					if (_isSystemBusyError(e)) {
						lastBusyErr = e;
						lastErr = e;
						dbg(`snapshot BUSY apiType=${kind} path=${p}: ${e.message}`);
						break;
					}
					lastErr = e;
					dbg(`snapshot Fallback: apiType=${kind} path=${p} failed: ${e.message}`);
				}
			}
			if (!lastErr) {
				break;
			}
			if (!lastBusyErr || delayMs === 12000) {
				throw lastErr;
			}
		}
		if (lastErr) {
			throw lastErr;
		}

		// URL und Bildinhalt müssen beide aktualisiert sein.
		// Ein geänderter ts-Wert allein reicht nicht aus.
		const timeoutMs = 60000;
		const intervalMs = 2000;
		const deadline = Date.now() + timeoutMs;

		let currentThumbnail = null;
		let data = null;
		let lastPollError = null;
		let attempts = 0;

		while (Date.now() < deadline) {
			await delay(intervalMs);
			attempts++;

			try {
				const candidate = await readThumbnail();

				if (!candidate || candidate === previousThumbnail) {
					continue;
				}

				const downloaded = await _downloadBinary(thumbnailDownloadUrl(candidate), session.accessToken);

				if (downloaded.equals(previousImage)) {
					dbg(
						`snapshot ${cameraId}: thumbnail URL changed, ` +
							`but JPEG content is still unchanged ` +
							`(attempt ${attempts})`,
					);
					continue;
				}

				if (downloaded.length === 0) {
					dbg(`snapshot ${cameraId}: empty JPEG, retrying`);
					continue;
				}

				// Erst jetzt ist das neue Bild bestätigt.
				currentThumbnail = candidate;
				data = downloaded;
				break;
			} catch (e) {
				lastPollError = e;

				dbg(`snapshot ${cameraId}: poll ${attempts} failed: ${String(e?.message || e)}`);
			}
		}

		if (!currentThumbnail || !data) {
			const detail = lastPollError ? `; last error: ${lastPollError.message}` : '';

			throw new Error(
				`Snapshot ${cameraId}: thumbnail did not change ` +
					`within ${timeoutMs / 1000}s or JPEG content ` +
					`remained unchanged${detail}`,
			);
		}

		// Aufnahmezeitpunkt ausschließlich aus der
		// bestätigten neuen Thumbnail-URL ableiten.
		let capturedAt = null;

		try {
			const thumbnail = new URL(currentThumbnail, `https://${session.apiHost}`);

			const ts = thumbnail.searchParams.get('ts') || '';
			let epochMs = NaN;

			if (/^\d{10}$/.test(ts)) {
				epochMs = Number(ts) * 1000;
			} else if (/^\d{13}$/.test(ts)) {
				epochMs = Number(ts);
			} else if (/^\d{4}-\d{2}-\d{2}T/.test(ts)) {
				epochMs = Date.parse(ts);
			}

			const earliest = Date.UTC(2020, 0, 1);
			const latest = Date.now() + 300000;

			if (Number.isFinite(epochMs) && epochMs >= earliest && epochMs <= latest) {
				capturedAt = new Date(epochMs).toISOString();
			}
		} catch (e) {
			dbg(`snapshot ${cameraId}: timestamp unavailable: ${String(e?.message || e)}`);
		}

		fs.mkdirSync(path.dirname(outFile), { recursive: true });
		fs.writeFileSync(outFile, data);

		if (snapshotInfo && typeof snapshotInfo === 'object') {
			snapshotInfo.capturedAt = capturedAt;
		}

		dbg(`snapshot ${cameraId}: new thumbnail confirmed ` + `after ${attempts} checks`);

		return outFile;
	}

	/**
	 * Like {@link snapshot}, but returns the image directly as a buffer for streams,
	 * MJPEG-Server etc.) statt eine permanente Datei zu erzeugen.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network ID of the camera.
	 * @param {string|number} cameraId - Camera ID.
	 * @param {string} thumbnailUrl - Aktueller Thumbnail-Pfad.
	 * @param {string} [apiType] - Device type: 'camera', 'doorbell', 'owl' or 'mini'.
	 * @returns {Promise<Buffer>} Bilddaten als Buffer.
	 */
	async function snapshotBuffer(session, networkId, cameraId, thumbnailUrl, apiType = 'camera') {
		const directory = fs.mkdtempSync(path.join('/tmp', 'blink-snapshot-'));

		const outFile = path.join(directory, 'snapshot.jpg');

		let fd;
		let data;
		let cleanupFailed = false;

		try {
			// mkdtemp creates a separate directory for
			// every invocation, including concurrent calls.

			fs.chmodSync(directory, 0o700);

			const directoryInfo = fs.lstatSync(directory);

			if (!directoryInfo.isDirectory() || (directoryInfo.mode & 0o7777) !== 0o700) {
				throw new Error('SNAPSHOT_TEMP_DIRECTORY_UNSAFE');
			}

			// Pre-create the private image file.
			// snapshot() retains its existing writer.

			fd = fs.openSync(outFile, 'wx+', 0o600);

			const initial = fs.fstatSync(fd);

			if (!initial.isFile() || initial.nlink !== 1 || (initial.mode & 0o7777) !== 0o600) {
				throw new Error('SNAPSHOT_TEMP_FILE_UNSAFE');
			}

			await snapshot(session, networkId, cameraId, thumbnailUrl, outFile, apiType);

			const current = fs.fstatSync(fd);

			const named = fs.lstatSync(outFile);

			if (
				!current.isFile() ||
				!named.isFile() ||
				current.nlink !== 1 ||
				named.nlink !== 1 ||
				current.dev !== initial.dev ||
				current.ino !== initial.ino ||
				named.dev !== current.dev ||
				named.ino !== current.ino ||
				(current.mode & 0o7777) !== 0o600 ||
				(named.mode & 0o7777) !== 0o600
			) {
				throw new Error('SNAPSHOT_TEMP_FILE_CHANGED');
			}

			// Read the original open file, not a
			// potentially replaced filename.

			data = fs.readFileSync(fd);
		} finally {
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch {
					cleanupFailed = true;
				}
			}

			try {
				fs.rmSync(directory, {
					recursive: true,
					force: true,
				});
			} catch {
				cleanupFailed = true;
			}
		}

		// An original snapshot error propagates automatically.
		// Report cleanup failure only after successful capture.
		if (cleanupFailed) {
			throw new Error('SNAPSHOT_TEMP_CLEANUP_FAILED');
		}

		return data;
	}

	/**
	 * Update exactly one motion setting via the verified Dunlin DUOS service.
	 * Do not follow redirects, retry writes, or expose response bodies.
	 *
	 * @param {object} session Authenticated Blink session.
	 * @param {number} ringDeviceId Confirmed modern device identifier.
	 * @param {boolean} enabled Requested motion state.
	 */
	function putDunlinMotion(session, ringDeviceId, enabled) {
		const body = JSON.stringify({ entity: { motion_settings: { motion_detection_enabled: enabled } } });
		return new Promise((resolve, reject) => {
			const req = https.request(
				{
					hostname: 'api.blink.com',
					path: `/blink/duos/v1/devices/${ringDeviceId}/update`,
					method: 'PUT',
					headers: {
						Authorization: `Bearer ${session.accessToken}`,
						'Content-Type': 'application/json',
						'Content-Length': Buffer.byteLength(body),
						Accept: 'application/json',
						'User-Agent': `ioBroker.blink/${require('../package.json').version}`,
					},
				},
				res => {
					res.on('error', () => reject(new Error('DUNLIN_MOTION_REQUEST_FAILED')));
					res.on('aborted', () => reject(new Error('DUNLIN_MOTION_REQUEST_FAILED')));
					res.on('end', () => {
						const status = res.statusCode;
						if (typeof status !== 'number' || status < 200 || status >= 300) {
							reject(
								Object.assign(new Error(`DUNLIN_MOTION_HTTP_${status || 'UNKNOWN'}`), {
									statusCode: status,
								}),
							);
						} else {
							resolve(undefined);
						}
					});
					res.resume();
				},
			);
			applyRequestTimeout(req, HTTP_TIMEOUT_MS, 'DUNLIN_MOTION_REQUEST');
			req.on('error', () => reject(new Error('DUNLIN_MOTION_REQUEST_FAILED')));
			req.end(body);
		});
	}

	async function setDunlinMotion(session, networkId, cameraId, enabled, options) {
		const assertCurrent = () => {
			if (options.isCurrent && !options.isCurrent()) {
				throw new Error('DUNLIN_MOTION_SESSION_CHANGED');
			}
		};
		const readTarget = async expectedRingId => {
			assertCurrent();
			const { cameras } = await getDevices(session);
			assertCurrent();
			const matches = cameras.filter(cam => String(cam.id) === String(cameraId));
			const cam = matches[0];
			const ringId = cam?.ringDeviceId;
			if (
				matches.length !== 1 ||
				cam.isDunlin !== true ||
				cam.apiType !== 'owl' ||
				String(cam.network_id) !== String(networkId) ||
				!Number.isSafeInteger(ringId) ||
				ringId <= 0 ||
				String(ringId) === String(cameraId) ||
				(expectedRingId != null && ringId !== expectedRingId) ||
				cameras.some(other => other !== cam && other.ringDeviceId === ringId)
			) {
				throw new Error('DUNLIN_MOTION_MAPPING_INVALID');
			}
			return cam;
		};
		const cam = await readTarget(options.ringDeviceId);
		if (typeof cam.motion_detect_enabled !== 'boolean') {
			throw new Error('DUNLIN_MOTION_STATUS_UNAVAILABLE');
		}
		if (cam.motion_detect_enabled === enabled) {
			return { enabled };
		}
		assertCurrent();
		await putDunlinMotion(session, cam.ringDeviceId, enabled);
		// Confirm the actual state using fresh v4 data, never the PUT acknowledgement alone.
		for (let attempt = 0; attempt < 3; attempt++) {
			await delay(750);
			const current = await readTarget(cam.ringDeviceId);
			if (current.motion_detect_enabled === enabled) {
				return { enabled };
			}
		}
		throw new Error('DUNLIN_MOTION_STATUS_NOT_CONFIRMED');
	}

	/**
	 * Enables or disables motion detection for a camera, doorbell
	 * or Mini/Owl. Tries several known endpoints as fallbacks.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network ID of the camera.
	 * @param {string|number} cameraId - ID of the camera, doorbell or owl.
	 * @param {boolean} enable - true aktiviert, false deaktiviert die Bewegungserkennung.
	 * @param {string} [apiType] - Device type: 'camera', 'doorbell' or 'owl'.
	 * @param {{isDunlin?: boolean, ringDeviceId?: number|null, isCurrent?: () => boolean}} [options] Modern device routing.
	 * @returns {Promise<object>} Response from the successful API call.
	 */
	async function setMotion(session, networkId, cameraId, enable, apiType = 'camera', options = {}) {
		const action = enable ? 'enable' : 'disable';
		const enabled = !!enable;
		const kind = String(apiType || 'camera').toLowerCase();
		if (options.isDunlin === true) {
			if (kind !== 'owl' || typeof enable !== 'boolean') {
				throw new Error('DUNLIN_MOTION_MAPPING_INVALID');
			}
			return setDunlinMotion(session, networkId, cameraId, enabled, options);
		}
		const accountId = await _getAccountId(session);

		const cameraCandidates = [
			{ path: `/network/${networkId}/camera/${cameraId}/${action}` },
			{ path: `/network/${networkId}/cameras/${cameraId}/${action}` },
			{ path: `/api/v1/accounts/${accountId}/networks/${networkId}/cameras/${cameraId}/${action}` },
			{ path: `/network/${networkId}/camera/${cameraId}/update`, body: { enabled } },
			{
				path: `/api/v1/accounts/${accountId}/networks/${networkId}/cameras/${cameraId}/config`,
				body: { enabled },
			},
		];
		const doorbellCandidates = [
			{ path: `/api/v1/accounts/${accountId}/networks/${networkId}/doorbells/${cameraId}/${action}` },
			{ path: `/api/v1/accounts/${accountId}/networks/${networkId}/doorbell/${cameraId}/${action}` },
			{ path: `/network/${networkId}/doorbell/${cameraId}/${action}` },
			{ path: `/network/${networkId}/doorbells/${cameraId}/${action}` },
			{
				path: `/api/v1/accounts/${accountId}/networks/${networkId}/doorbells/${cameraId}/config`,
				body: { enabled },
			},
			{
				path: `/api/v1/accounts/${accountId}/networks/${networkId}/doorbell/${cameraId}/config`,
				body: { enabled },
			},
			{
				path: `/api/v1/accounts/${accountId}/networks/${networkId}/doorbells/${cameraId}/update`,
				body: { enabled },
			},
		];
		const owlCandidates = [
			{ path: `/api/v1/accounts/${accountId}/networks/${networkId}/owls/${cameraId}/${action}` },
			{ path: `/api/v1/accounts/${accountId}/networks/${networkId}/owl/${cameraId}/${action}` },
			{ path: `/network/${networkId}/owl/${cameraId}/${action}` },
			{ path: `/network/${networkId}/owls/${cameraId}/${action}` },
			{ path: `/api/v1/accounts/${accountId}/networks/${networkId}/owls/${cameraId}/config`, body: { enabled } },
			{ path: `/api/v1/accounts/${accountId}/networks/${networkId}/owl/${cameraId}/config`, body: { enabled } },
			{ path: `/api/v1/accounts/${accountId}/networks/${networkId}/owls/${cameraId}/update`, body: { enabled } },
		];

		const ordered =
			kind === 'doorbell'
				? [...doorbellCandidates, ...owlCandidates, ...cameraCandidates]
				: kind === 'owl'
					? [...owlCandidates, ...doorbellCandidates, ...cameraCandidates]
					: [...cameraCandidates, ...doorbellCandidates, ...owlCandidates];

		const seen = new Set();
		const candidates = ordered.filter(c => {
			const key = `${c.path}::${c.body ? JSON.stringify(c.body) : ''}`;
			if (seen.has(key)) {
				return false;
			}
			seen.add(key);
			return true;
		});

		let lastErr;
		for (let i = 0; i < candidates.length; i++) {
			const c = candidates[i];
			try {
				dbg(`setMotion TRY apiType=${kind} path=${c.path}${c.body ? ` body=${JSON.stringify(c.body)}` : ''}`);
				return await _restPost(c.path, session.accessToken, session.apiHost, c.body);
			} catch (e) {
				lastErr = e;
				const msg = String(e?.message || e || '');
				const retryable404 = e?.statusCode === 404 || /not found/i.test(msg) || /camera not found/i.test(msg);
				if (!retryable404 || i === candidates.length - 1) {
					throw e;
				}
				dbg(
					`setMotion Fallback: apiType=${kind} path=${c.path}${c.body ? ` body=${JSON.stringify(c.body)}` : ''} failed: ${msg}`,
				);
			}
		}
		throw lastErr;
	}

	function _normalizeLiveViewResponse(raw, session) {
		if (!raw || typeof raw !== 'object') {
			throw new Error('Invalid LiveView response');
		}

		const sessionId =
			firstDefined(
				raw?.session_id,
				raw?.sessionId,
				raw?.id,
				raw?.command_id,
				raw?.commandId,
				raw?.liveview_id,
				raw?.liveviewId,
				raw?.transaction,
				raw?.player_transaction,
				deepFindByKeys(raw, [
					'session_id',
					'sessionId',
					'command_id',
					'commandId',
					'liveview_id',
					'liveviewId',
					'id',
					'transaction',
					'player_transaction',
				]),
			) || '';

		let sourceUrl =
			firstDefined(
				raw?.server,
				raw?.source_url,
				raw?.sourceUrl,
				raw?.stream_url,
				raw?.streamUrl,
				raw?.playback_url,
				raw?.playbackUrl,
				raw?.hls_url,
				raw?.hlsUrl,
				raw?.m3u8_url,
				raw?.m3u8Url,
				raw?.rtsp_url,
				raw?.rtspUrl,
				raw?.rtsps_url,
				raw?.rtspsUrl,
				raw?.webrtc_url,
				raw?.webrtcUrl,
				raw?.url,
				deepFindByKeys(raw, [
					'server',
					'source_url',
					'sourceUrl',
					'stream_url',
					'streamUrl',
					'playback_url',
					'playbackUrl',
					'hls_url',
					'hlsUrl',
					'm3u8_url',
					'm3u8Url',
					'rtsp_url',
					'rtspUrl',
					'rtsps_url',
					'rtspsUrl',
					'webrtc_url',
					'webrtcUrl',
					'url',
				]),
			) || '';

		if (typeof sourceUrl === 'string' && sourceUrl) {
			sourceUrl = normalizeMediaUrl(sourceUrl, session?.apiHost);
		}

		if (!sourceUrl) {
			throw new Error(`LiveView-Antwort ohne Stream-URL: ${JSON.stringify(raw).slice(0, 1000)}`);
		}

		let backend = 'blink_direct';
		if (/^rtsp:\/\//i.test(sourceUrl) || /^rtsps:\/\//i.test(sourceUrl)) {
			backend = 'rtsp_hls';
		}

		// IMMI wird durch den eigenen IMMI-Client verarbeitet.
		const immiToken = firstDefined(raw?.liveview_token, raw?.liveViewToken);

		if (/^immis:\/\//i.test(sourceUrl)) {
			if (typeof immiToken !== 'string' || !immiToken.trim()) {
				throw new Error('IMMI_LIVEVIEW_TOKEN_MISSING');
			}
			backend = 'immi';
		}

		const ttlSec = Number(
			firstDefined(
				raw?.continue_interval,
				raw?.continueInterval,
				raw?.duration,
				deepFindByKeys(raw, ['continue_interval', 'continueInterval', 'duration']),
			) || 30,
		);
		const expiresAt =
			firstDefined(
				raw?.expires_at,
				raw?.expiresAt,
				raw?.expiration,
				raw?.valid_until,
				raw?.validUntil,
				deepFindByKeys(raw, ['expires_at', 'expiresAt', 'expiration', 'valid_until', 'validUntil']),
			) || new Date(Date.now() + (Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : 30) * 1000).toISOString();

		return {
			sessionId: String(sessionId || ''),
			backend,
			sourceUrl: String(sourceUrl),
			expiresAt: String(expiresAt),
			transaction: String(firstDefined(raw?.transaction, deepFindByKeys(raw, ['transaction'])) || ''),
			playerTransaction: String(
				firstDefined(
					raw?.player_transaction,
					raw?.playerTransaction,
					deepFindByKeys(raw, ['player_transaction', 'playerTransaction']),
				) || '',
			),
			duration: Number(ttlSec || 0),
			immiSession:
				backend === 'immi'
					? {
							server: String(sourceUrl),
							liveview_token: immiToken,
							transaction: raw?.transaction || null,
							device_id: raw?.device_id || null,
							command_id: raw?.command_id || null,
						}
					: null,
			raw,
		};
	}

	function _liveViewBaseCandidates(accountId, networkId, cameraId, apiType = 'camera') {
		const kind = String(apiType || 'camera').toLowerCase();

		if (kind === 'doorbell') {
			return [
				`/api/v1/accounts/${accountId}/networks/${networkId}/doorbells/${cameraId}`,
				`/api/v1/accounts/${accountId}/networks/${networkId}/doorbell/${cameraId}`,
				`/network/${networkId}/doorbells/${cameraId}`,
				`/network/${networkId}/doorbell/${cameraId}`,
			];
		}

		if (kind === 'owl' || kind === 'mini') {
			return [
				`/api/v1/accounts/${accountId}/networks/${networkId}/owls/${cameraId}`,
				`/api/v1/accounts/${accountId}/networks/${networkId}/owl/${cameraId}`,
				`/network/${networkId}/owls/${cameraId}`,
				`/network/${networkId}/owl/${cameraId}`,
			];
		}

		return [
			`/api/v1/accounts/${accountId}/networks/${networkId}/cameras/${cameraId}`,
			`/api/v1/accounts/${accountId}/networks/${networkId}/camera/${cameraId}`,
			`/network/${networkId}/cameras/${cameraId}`,
			`/network/${networkId}/camera/${cameraId}`,
		];
	}

	function _uniqueCandidateObjects(list) {
		const seen = new Set();
		return list.filter(item => {
			const key = JSON.stringify(item);
			if (seen.has(key)) {
				return false;
			}
			seen.add(key);
			return true;
		});
	}

	function _liveViewStartCandidates(accountId, networkId, cameraId, apiType = 'camera') {
		const bases = _liveViewBaseCandidates(accountId, networkId, cameraId, apiType);
		const out = [];

		for (const base of bases) {
			out.push({ method: 'POST', path: `${base}/liveview`, body: {}, label: `${base}/liveview POST {}` });
			out.push({
				method: 'POST',
				path: `${base}/liveview/start`,
				body: {},
				label: `${base}/liveview/start POST {}`,
			});
			out.push({ method: 'POST', path: `${base}/live_stream`, body: {}, label: `${base}/live_stream POST {}` });
			out.push({ method: 'POST', path: `${base}/live`, body: {}, label: `${base}/live POST {}` });

			out.push({
				method: 'POST',
				path: `${base}/liveview`,
				body: { command: 'start' },
				label: `${base}/liveview POST command=start`,
			});
			out.push({
				method: 'POST',
				path: `${base}/liveview/start`,
				body: { command: 'start' },
				label: `${base}/liveview/start POST command=start`,
			});
			out.push({
				method: 'POST',
				path: `${base}/live_stream`,
				body: { command: 'start' },
				label: `${base}/live_stream POST command=start`,
			});

			out.push({ method: 'GET', path: `${base}/liveview`, label: `${base}/liveview GET` });
			out.push({ method: 'GET', path: `${base}/liveview/start`, label: `${base}/liveview/start GET` });
			out.push({ method: 'GET', path: `${base}/live_stream`, label: `${base}/live_stream GET` });
			out.push({ method: 'GET', path: `${base}/live`, label: `${base}/live GET` });
		}

		return _uniqueCandidateObjects(out);
	}

	function _liveViewStatusCandidates(accountId, networkId, cameraId, apiType = 'camera', sessionId = '') {
		const bases = _liveViewBaseCandidates(accountId, networkId, cameraId, apiType);
		const out = [];

		for (const base of bases) {
			out.push({ method: 'GET', path: `${base}/liveview`, label: `${base}/liveview status GET` });
			out.push({ method: 'GET', path: `${base}/live`, label: `${base}/live status GET` });
			if (sessionId) {
				out.push({
					method: 'GET',
					path: `${base}/liveview/${sessionId}`,
					label: `${base}/liveview/${sessionId} GET`,
				});
				out.push({ method: 'GET', path: `${base}/live/${sessionId}`, label: `${base}/live/${sessionId} GET` });
			}
		}

		if (sessionId) {
			out.push({
				method: 'GET',
				path: `/api/v1/accounts/${accountId}/liveview/${sessionId}`,
				label: `account liveview/${sessionId} GET`,
			});
			out.push({
				method: 'GET',
				path: `/api/v1/accounts/${accountId}/liveviews/${sessionId}`,
				label: `account liveviews/${sessionId} GET`,
			});
			out.push({ method: 'GET', path: `/liveview/${sessionId}`, label: `liveview/${sessionId} GET` });
			out.push({ method: 'GET', path: `/liveviews/${sessionId}`, label: `liveviews/${sessionId} GET` });
		}

		return _uniqueCandidateObjects(out);
	}

	function _liveViewPlayerCandidates(accountId, networkId, cameraId, apiType = 'camera', raw = {}) {
		const bases = _liveViewBaseCandidates(accountId, networkId, cameraId, apiType);
		const sessionId =
			firstDefined(
				raw?.id,
				raw?.session_id,
				raw?.sessionId,
				raw?.command_id,
				raw?.commandId,
				raw?.liveview_id,
				raw?.liveviewId,
				raw?.transaction,
			) || '';
		const transaction = firstDefined(raw?.transaction, raw?.player_transaction, raw?.playerTransaction) || '';
		const playerTransaction = firstDefined(raw?.player_transaction, raw?.playerTransaction, raw?.transaction) || '';
		const server = firstDefined(raw?.server, raw?.stream_url, raw?.source_url, raw?.url) || '';

		const out = [];

		for (const base of bases) {
			// direkte Objekt-/Statuspfade
			if (sessionId) {
				out.push({
					method: 'GET',
					path: `${base}/liveview/${sessionId}`,
					label: `${base}/liveview/${sessionId} GET`,
				});
				out.push({ method: 'GET', path: `${base}/live/${sessionId}`, label: `${base}/live/${sessionId} GET` });
				out.push({
					method: 'GET',
					path: `${base}/commands/${sessionId}`,
					label: `${base}/commands/${sessionId} GET`,
				});
				out.push({
					method: 'GET',
					path: `${base}/command/${sessionId}`,
					label: `${base}/command/${sessionId} GET`,
				});
			}

			// vermutete Player-/Relay-Endpunkte
			out.push({
				method: 'POST',
				path: `${base}/liveview/player`,
				body: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/player POST tx`,
			});
			out.push({
				method: 'POST',
				path: `${base}/liveview/session`,
				body: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/session POST tx`,
			});
			out.push({
				method: 'POST',
				path: `${base}/liveview/relay`,
				body: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/relay POST tx`,
			});
			out.push({
				method: 'POST',
				path: `${base}/liveview/stream`,
				body: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/stream POST tx`,
			});
			out.push({
				method: 'POST',
				path: `${base}/liveview/start`,
				body: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/start POST tx`,
			});

			out.push({
				method: 'GET',
				path: `${base}/liveview/player`,
				query: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/player GET tx`,
			});
			out.push({
				method: 'GET',
				path: `${base}/liveview/session`,
				query: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/session GET tx`,
			});
			out.push({
				method: 'GET',
				path: `${base}/liveview/relay`,
				query: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/relay GET tx`,
			});
			out.push({
				method: 'GET',
				path: `${base}/liveview/stream`,
				query: { transaction, player_transaction: playerTransaction },
				label: `${base}/liveview/stream GET tx`,
			});

			if (sessionId) {
				out.push({
					method: 'GET',
					path: `${base}/liveview/${sessionId}/player`,
					label: `${base}/liveview/${sessionId}/player GET`,
				});
				out.push({
					method: 'GET',
					path: `${base}/liveview/${sessionId}/stream`,
					label: `${base}/liveview/${sessionId}/stream GET`,
				});
				out.push({
					method: 'POST',
					path: `${base}/liveview/${sessionId}/player`,
					body: { transaction, player_transaction: playerTransaction },
					label: `${base}/liveview/${sessionId}/player POST tx`,
				});
				out.push({
					method: 'POST',
					path: `${base}/liveview/${sessionId}/stream`,
					body: { transaction, player_transaction: playerTransaction },
					label: `${base}/liveview/${sessionId}/stream POST tx`,
				});
			}
		}

		// accountweite Kandidaten
		if (sessionId) {
			out.push({
				method: 'GET',
				path: `/api/v1/accounts/${accountId}/liveview/${sessionId}`,
				label: `account liveview/${sessionId} GET`,
			});
			out.push({
				method: 'GET',
				path: `/api/v1/accounts/${accountId}/liveviews/${sessionId}`,
				label: `account liveviews/${sessionId} GET`,
			});
			out.push({
				method: 'GET',
				path: `/api/v1/accounts/${accountId}/liveview/${sessionId}/player`,
				label: `account liveview/${sessionId}/player GET`,
			});
			out.push({
				method: 'GET',
				path: `/api/v1/accounts/${accountId}/liveview/${sessionId}/stream`,
				label: `account liveview/${sessionId}/stream GET`,
			});
		}

		if (transaction || playerTransaction) {
			out.push({
				method: 'GET',
				path: `/api/v1/accounts/${accountId}/liveview/player`,
				query: { transaction, player_transaction: playerTransaction },
				label: `account liveview/player GET tx`,
			});
			out.push({
				method: 'POST',
				path: `/api/v1/accounts/${accountId}/liveview/player`,
				body: { transaction, player_transaction: playerTransaction },
				label: `account liveview/player POST tx`,
			});
			out.push({
				method: 'GET',
				path: `/api/v1/accounts/${accountId}/liveview/session`,
				query: { transaction, player_transaction: playerTransaction },
				label: `account liveview/session GET tx`,
			});
			out.push({
				method: 'POST',
				path: `/api/v1/accounts/${accountId}/liveview/session`,
				body: { transaction, player_transaction: playerTransaction },
				label: `account liveview/session POST tx`,
			});
		}

		if (server) {
			out.push({ method: 'RAW_RTSPS', url: String(server), label: `raw server ${server}` });
		}

		return _uniqueCandidateObjects(out);
	}

	function _liveViewStopCandidates(accountId, networkId, cameraId, apiType = 'camera', liveSession = {}) {
		const sessionId = liveSession?.sessionId || liveSession?.id || '';
		const bases = _liveViewBaseCandidates(accountId, networkId, cameraId, apiType);
		const out = [];

		for (const base of bases) {
			if (sessionId) {
				out.push({
					method: 'POST',
					path: `${base}/liveview/${sessionId}/stop`,
					body: {},
					label: `${base}/liveview/${sessionId}/stop POST`,
				});
				out.push({
					method: 'POST',
					path: `${base}/live/${sessionId}/stop`,
					body: {},
					label: `${base}/live/${sessionId}/stop POST`,
				});
			}
			out.push({ method: 'POST', path: `${base}/liveview/stop`, body: {}, label: `${base}/liveview/stop POST` });
			out.push({ method: 'POST', path: `${base}/live/stop`, body: {}, label: `${base}/live/stop POST` });
		}

		if (sessionId) {
			out.push({
				method: 'POST',
				path: `/api/v1/accounts/${accountId}/liveview/${sessionId}/stop`,
				body: {},
				label: `account liveview/${sessionId}/stop POST`,
			});
			out.push({
				method: 'POST',
				path: `/api/v1/accounts/${accountId}/liveviews/${sessionId}/stop`,
				body: {},
				label: `account liveviews/${sessionId}/stop POST`,
			});
			out.push({
				method: 'POST',
				path: `/liveview/${sessionId}/stop`,
				body: {},
				label: `liveview/${sessionId}/stop POST`,
			});
			out.push({
				method: 'POST',
				path: `/liveviews/${sessionId}/stop`,
				body: {},
				label: `liveviews/${sessionId}/stop POST`,
			});
		}

		return _uniqueCandidateObjects(out);
	}

	async function _liveViewTryCandidate(session, candidate) {
		if (candidate.method === 'RAW_RTSPS') {
			return { server: candidate.url };
		}
		let path = candidate.path;
		if (candidate.query && typeof candidate.query === 'object') {
			const usp = new URLSearchParams();
			for (const [k, v] of Object.entries(candidate.query)) {
				if (v !== undefined && v !== null && String(v) !== '') {
					usp.set(k, String(v));
				}
			}
			const qs = usp.toString();
			if (qs) {
				path = `${path}${path.includes('?') ? '&' : '?'}${qs}`;
			}
		}
		if (candidate.method === 'GET') {
			return _restGet(path, session.accessToken, session.apiHost);
		}
		return _restPost(path, session.accessToken, session.apiHost, candidate.body || {});
	}

	/**
	 * Starts a LiveView session for a camera.
	 *
	 * @param {object} session - Die aktive Blink-Session mit accessToken und apiHost.
	 * @param {string|number} networkId - Network ID of the device.
	 * @param {string|number} cameraId - Camera ID.
	 * @param {string} [apiType] - Der Kameratyp (z.B. 'camera', 'owl', 'doorbell').
	 */
	async function startLiveView(session, networkId, cameraId, apiType = 'camera') {
		const accountId = await _getAccountId(session);

		// OWL/Mini: use the established LiveView endpoint.
		const liveViewKind = String(apiType || '')
			.toLowerCase()
			.trim();

		if (liveViewKind === 'owl' || liveViewKind === 'mini') {
			const candidate = {
				method: 'POST',
				path: `/api/v2/accounts/${accountId}/networks/${networkId}/owls/${cameraId}/liveview`,
				body: {
					intent: 'liveview',
					motion_event_start_time: null,
				},
				label: 'OWL LiveView v2',
			};

			const raw = await _liveViewTryCandidate(session, candidate);

			return _normalizeLiveViewResponse(raw, session);
		}

		// CAMERA_V6_1930:
		// Experimental route already present in the
		// existing standalone helper.
		// Use only the existing authenticated API session.
		if (liveViewKind === 'camera') {
			const candidate = {
				method: 'POST',
				path: `/api/v6/accounts/${accountId}/networks/${networkId}/cameras/${cameraId}/liveview`,
				body: {
					intent: 'liveview',
					motion_event_start_time: null,
				},
				label: 'CAMERA LiveView v6',
			};

			let raw;

			try {
				raw = await _liveViewTryCandidate(session, candidate);
			} catch (error) {
				const status = Number(error?.statusCode ?? error?.status ?? error?.response?.status);

				const message = String(error?.message || '');

				const match = message.match(/\bHTTP\s*[:=]?\s*([45][0-9]{2})\b/i);

				const httpStatus =
					Number.isInteger(status) && status >= 400 && status <= 599 ? status : match ? Number(match[1]) : 0;

				let category = 'REQUEST_FAILED';

				if (httpStatus) {
					category = `HTTP_${httpStatus}`;
				} else if (/timeout|timed.out|ETIMEDOUT/i.test(message)) {
					category = 'TIMEOUT';
				} else if (/TLS|certificate|CERT_/i.test(message)) {
					category = 'TLS_ERROR';
				}

				throw new Error(`CAMERA_LIVEVIEW_V6_${category}`);
			}

			let normalized;

			try {
				normalized = _normalizeLiveViewResponse(raw, session);
			} catch {
				throw new Error('CAMERA_LIVEVIEW_V6_NO_USABLE_SESSION');
			}

			// Only the already tested IMMI transport
			// is accepted by this development candidate.
			if (normalized?.backend !== 'immi') {
				// RTSPS_NATIVE_2081_BEGIN
				// Select the verified native RTSPS receiver
				// from the authenticated API response.

				if (
					require('./liveview-routing').canUseNativeRtsps(cameraId, liveViewKind) &&
					typeof normalized?.sourceUrl === 'string' &&
					/^rtsps:\/\//i.test(normalized.sourceUrl)
				) {
					const { parseLocation } = require('./blink-rtsps-endpoint');

					try {
						parseLocation(normalized.sourceUrl);
					} catch {
						throw new Error('CAMERA_LIVEVIEW_V6_RTSPS_ENDPOINT_REJECTED');
					}

					return {
						...normalized,
						backend: 'rtsp_hls',
					};
				}

				// RTSPS_NATIVE_2081_END

				const protocolMatch1959 = /^([a-z][a-z0-9+.-]*):\/\//i.exec(
					typeof normalized?.sourceUrl === 'string' ? normalized.sourceUrl : '',
				);

				const protocol1959 = protocolMatch1959 ? protocolMatch1959[1].toUpperCase() : '';

				const allowed1959 = new Set(['RTSP', 'RTSPS', 'HTTPS', 'HTTP', 'WEBRTC']);

				const diagnostic1959 = Object.assign(new Error('CAMERA_LIVEVIEW_V6_BACKEND_UNCONFIRMED'), {
					backendCategory: allowed1959.has(protocol1959) ? protocol1959 : 'OTHER',
				});

				// RTSPS_ENDPOINT_METADATA_1972_BEGIN

				if (protocol1959 === 'RTSPS') {
					let shape = 'UNPARSEABLE';

					try {
						const url = new URL(normalized.sourceUrl);

						const host = url.hostname;

						let kind = 'OTHER';

						if (
							/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(host) &&
							host.split('.').every(part => Number(part) <= 255)
						) {
							kind = 'IPV4';
						} else if (host.startsWith('[') && host.endsWith(']')) {
							kind = 'IPV6';
						} else if (/^[a-z0-9.-]+$/i.test(host) && host.includes('.')) {
							kind = 'DNS';
						}

						const port = url.port || 'IMPLICIT';

						const userinfo = url.username || url.password ? 'USERINFO' : 'NO_USERINFO';

						shape = `${kind}_PORT_${port}_${userinfo}`;
					} catch {
						// Keine rohen Fehlerdetails ausgeben.
					}

					Object.assign(diagnostic1959, { endpointShape: shape });
				}

				// RTSPS_ENDPOINT_METADATA_1972_END

				throw diagnostic1959;
				// BACKEND_DIAGNOSTIC_1959_END
			}

			return normalized;
		}

		const candidates = _liveViewStartCandidates(accountId, networkId, cameraId, apiType);
		dbg(
			`LIVEVIEW START DEBUG account=${accountId} network=${networkId} camera=${cameraId} apiType=${apiType} candidates=${candidates.length}`,
		);

		let lastErr = null;

		for (const candidate of candidates) {
			try {
				dbg(`LIVEVIEW START TRY ${candidate.label}`);
				const raw = await _liveViewTryCandidate(session, candidate);
				dbg(`LIVEVIEW START RAW ${candidate.label} => ${JSON.stringify(raw).slice(0, 3000)}`);

				try {
					const normalized = _normalizeLiveViewResponse(raw, session);
					dbg(
						`LIVEVIEW START HIT ${candidate.label} backend=${normalized.backend} url=${normalized.sourceUrl} session=${normalized.sessionId}`,
					);

					// Gueltige IMMI-Sitzung unveraendert weitergeben.
					if (normalized.backend === 'immi') {
						return normalized;
					}

					const playerCandidates = _liveViewPlayerCandidates(accountId, networkId, cameraId, apiType, raw);
					if (playerCandidates.length) {
						for (const playerCandidate of playerCandidates) {
							try {
								dbg(`LIVEVIEW PLAYER TRY ${playerCandidate.label}`);
								const playerRaw = await _liveViewTryCandidate(session, playerCandidate);
								dbg(
									`LIVEVIEW PLAYER RAW ${playerCandidate.label} => ${JSON.stringify(playerRaw).slice(0, 3000)}`,
								);
								const playerNormalized = _normalizeLiveViewResponse(playerRaw, session);
								dbg(
									`LIVEVIEW PLAYER HIT ${playerCandidate.label} backend=${playerNormalized.backend} url=${playerNormalized.sourceUrl} session=${playerNormalized.sessionId}`,
								);
								return playerNormalized;
							} catch (playerErr) {
								dbg(
									`LIVEVIEW PLAYER FAIL ${playerCandidate.label}: ${playerErr?.message || playerErr}`,
								);
							}
						}
						dbg(`LIVEVIEW PLAYER NO-HIT ${candidate.label} -> fallback to start result`);
					}

					return normalized;
				} catch (normalizeErr) {
					const sid =
						firstDefined(
							raw?.session_id,
							raw?.sessionId,
							raw?.id,
							raw?.command_id,
							raw?.commandId,
							raw?.liveview_id,
							raw?.liveviewId,
							deepFindByKeys(raw, [
								'session_id',
								'sessionId',
								'id',
								'command_id',
								'commandId',
								'liveview_id',
								'liveviewId',
							]),
						) || '';
					dbg(
						`LIVEVIEW START NO-URL ${candidate.label} session=${sid || '(none)'} reason=${normalizeErr.message}`,
					);

					const playerCandidates = _liveViewPlayerCandidates(accountId, networkId, cameraId, apiType, raw);
					for (const playerCandidate of playerCandidates) {
						try {
							dbg(`LIVEVIEW PLAYER TRY ${playerCandidate.label}`);
							const playerRaw = await _liveViewTryCandidate(session, playerCandidate);
							dbg(
								`LIVEVIEW PLAYER RAW ${playerCandidate.label} => ${JSON.stringify(playerRaw).slice(0, 3000)}`,
							);
							const normalized = _normalizeLiveViewResponse(playerRaw, session);
							dbg(
								`LIVEVIEW PLAYER HIT ${playerCandidate.label} backend=${normalized.backend} url=${normalized.sourceUrl} session=${normalized.sessionId}`,
							);
							return normalized;
						} catch (playerErr) {
							dbg(`LIVEVIEW PLAYER FAIL ${playerCandidate.label}: ${playerErr?.message || playerErr}`);
						}
					}

					if (sid) {
						const statusCandidates = _liveViewStatusCandidates(
							accountId,
							networkId,
							cameraId,
							apiType,
							sid,
						);
						for (const delayMs of [500, 1500, 3000]) {
							await delay(delayMs);
							for (const statusCandidate of statusCandidates) {
								try {
									dbg(`LIVEVIEW STATUS TRY ${statusCandidate.label} delay=${delayMs}`);
									const statusRaw = await _liveViewTryCandidate(session, statusCandidate);
									dbg(
										`LIVEVIEW STATUS RAW ${statusCandidate.label} delay=${delayMs} => ${JSON.stringify(statusRaw).slice(0, 3000)}`,
									);
									const normalized = _normalizeLiveViewResponse(statusRaw, session);
									dbg(
										`LIVEVIEW STATUS HIT ${statusCandidate.label} backend=${normalized.backend} url=${normalized.sourceUrl} session=${normalized.sessionId}`,
									);
									return normalized;
								} catch (statusErr) {
									dbg(
										`LIVEVIEW STATUS FAIL ${statusCandidate.label} delay=${delayMs}: ${statusErr?.message || statusErr}`,
									);
								}
							}
						}
					}
				}
			} catch (e) {
				lastErr = e;
				dbg(`LIVEVIEW START FAIL ${candidate.label}: ${e?.message || e}`);
			}
		}

		throw lastErr || new Error('No LiveView endpoint succeeded');
	}

	// STRICT_CLOUD_SESSION_STOP_2327_BEGIN

	function explicitCloudIdentifier2327(value) {
		if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
			value = String(value);
		}

		return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : null;
	}

	function explicitCloudSessionId2327(live) {
		if (!live || typeof live !== 'object' || !live.raw || typeof live.raw !== 'object' || Array.isArray(live.raw)) {
			return null;
		}

		const ids = [];

		for (const key of ['session_id', 'sessionId']) {
			const property = Object.getOwnPropertyDescriptor(live.raw, key);

			if (!property) {
				continue;
			}

			if (!Object.hasOwn(property, 'value')) {
				return null;
			}

			const id = explicitCloudIdentifier2327(property.value);

			if (!id) {
				return null;
			}

			ids.push(id);
		}

		if (ids.length === 0 || new Set(ids).size !== 1 || explicitCloudIdentifier2327(live.sessionId) !== ids[0]) {
			return null;
		}

		return ids[0];
	}

	async function stopUnpublishedLiveView2327(session, liveSession = {}) {
		const failure = reason => ({
			ok: false,
			reason,
		});

		try {
			if (!session || typeof session !== 'object') {
				return failure('SESSION_UNAVAILABLE');
			}

			const sessionId = explicitCloudSessionId2327(liveSession);

			if (!sessionId) {
				return failure('EXPLICIT_SESSION_ID_REQUIRED');
			}

			const networkId = explicitCloudIdentifier2327(liveSession.networkId);

			const cameraId = explicitCloudIdentifier2327(liveSession.cameraId);

			const apiType = liveSession.apiType || 'camera';

			if (!networkId || !cameraId || !['camera', 'owl', 'mini', 'doorbell'].includes(apiType)) {
				return failure('CAMERA_CONTEXT_INVALID');
			}

			let accountId;

			try {
				accountId = explicitCloudIdentifier2327(await _getAccountId(session));
			} catch {
				return failure('ACCOUNT_LOOKUP_FAILED');
			}

			if (!accountId) {
				return failure('ACCOUNT_CONTEXT_INVALID');
			}

			const candidates = _liveViewStopCandidates(accountId, networkId, cameraId, apiType, { sessionId });

			const suffixes = [`/liveview/${sessionId}/stop`, `/liveviews/${sessionId}/stop`, `/live/${sessionId}/stop`];

			const visited = new Set();

			let attempted = 0;

			for (const candidate of candidates) {
				if (
					!candidate ||
					candidate.method !== 'POST' ||
					typeof candidate.path !== 'string' ||
					!/^\/[A-Za-z0-9_/-]+$/.test(candidate.path) ||
					candidate.path.includes('//') ||
					candidate.query != null ||
					!suffixes.some(suffix => candidate.path.endsWith(suffix)) ||
					visited.has(candidate.path)
				) {
					continue;
				}

				visited.add(candidate.path);

				attempted++;

				try {
					await _liveViewTryCandidate(session, {
						method: 'POST',
						path: candidate.path,
						body: {},
					});

					return {
						ok: true,
						reason: 'REQUEST_COMPLETED',
					};
				} catch {
					// Do not expose private response data.
					// Never fall back to camera-wide stop paths.
				}
			}

			return failure(attempted === 0 ? 'NO_SESSION_SPECIFIC_CANDIDATE' : 'ALL_STOP_REQUESTS_FAILED');
		} catch {
			return failure('SESSION_STOP_FAILED');
		}
	}

	// STRICT_CLOUD_SESSION_STOP_2327_END

	/**
	 * Beendet eine laufende LiveView-Session.
	 *
	 * @param {object} session - Die aktive Blink-Session mit accessToken und apiHost.
	 * @param {object} [liveSession] - Die LiveView-Session-Daten (networkId, cameraId, apiType).
	 */
	async function stopLiveView(session, liveSession = {}) {
		const accountId = await _getAccountId(session);
		const networkId = liveSession?.networkId;
		const cameraId = liveSession?.cameraId;
		const apiType = liveSession?.apiType || 'camera';
		const candidates = _liveViewStopCandidates(accountId, networkId, cameraId, apiType, liveSession);

		dbg(
			`LIVEVIEW STOP DEBUG account=${accountId} session=${JSON.stringify(liveSession || {}).slice(0, 500)} candidates=${candidates.length}`,
		);

		let lastErr = null;
		for (const candidate of candidates) {
			try {
				dbg(`LIVEVIEW STOP TRY ${candidate.label}`);
				const raw = await _liveViewTryCandidate(session, candidate);
				dbg(`LIVEVIEW STOP RAW ${candidate.label} => ${JSON.stringify(raw).slice(0, 2000)}`);
				return { ok: true, raw };
			} catch (e) {
				lastErr = e;
				dbg(`LIVEVIEW STOP FAIL ${candidate.label}: ${e?.message || e}`);
			}
		}

		if (lastErr) {
			dbg(`LIVEVIEW STOP giving up: ${lastErr?.message || lastErr}`);
		}
		return { ok: true };
	}

	/**
	 * Arms or disarms a Blink network.
	 *
	 * @param {object} session - Valid session.
	 * @param {string|number} networkId - Network ID to arm or disarm.
	 * @param {boolean} armed - true ruft den arm-, false den disarm-Endpunkt auf.
	 * @returns {Promise<object>} Response from the Blink API.
	 */
	async function setArmed(session, networkId, armed) {
		const accountId = await _getAccountId(session);
		return _restPost(
			`/api/v1/accounts/${accountId}/networks/${networkId}/state/${armed ? 'arm' : 'disarm'}`,
			session.accessToken,
			session.apiHost,
		);
	}

	/**
	 * Wandelt Batterie-Rohwerte (entweder ganzzahlige Centivolt-Angaben wie 145
	 * or existing volt values such as 1.45) to volts with two decimal places.
	 *
	 * @param {number|string|null|undefined} raw - Rohwert aus der Blink-API.
	 * @returns {?number} Voltage in volts, or null if the value is not numeric.
	 */
	function batteryToVolt(raw) {
		if (raw == null) {
			return null;
		}
		const v = Number(raw);
		if (!Number.isFinite(v)) {
			return null;
		}
		return Math.abs(v) >= 10 ? Math.round((v / 100) * 100) / 100 : Math.round(v * 100) / 100;
	}
	const api = {
		getSession,
		login,
		clearSession,
		getDevices,
		snapshot,
		snapshotBuffer,
		setMotion,
		setArmed,
		getLatestVideoInfo,
		getLatestVideoSummary,
		downloadVideo,
		getLocalStorageClips,
		downloadLocalClip,
		getV4CloudClips,
		getCloudClips,
		downloadCloudClip,
		getHistoryClips,
		batteryToVolt,
		DEBUG_LOG: null,
		setDebugEnabled,
		startLiveView,
		stopLiveView,
		stopUnpublishedLiveView2327,
	};

	return instrumentBlinkApi2265(api, debugLogger);
}

module.exports = createBlinkApi();
module.exports.createBlinkApi = createBlinkApi;
