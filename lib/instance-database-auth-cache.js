'use strict';

const crypto = require('node:crypto');
const { validateNamespace } = require('./instance-paths');
const { validatePendingLoginContext } = require('./instance-pending-login-cache');

const MAX_BYTES = 64 * 1024;
const MAX_ENVELOPE = 2 * MAX_BYTES;

/**
 * @typedef {{
 *   accessToken: string,
 *   refreshToken: string | null,
 *   expiresAt: number,
 *   hardwareId: string,
 *   apiHost: string,
 *   email: string
 * }} CachedSession
 */

/**
 * @param {unknown} value Candidate session.
 * @param {string} email Expected account.
 * @returns {CachedSession | null} Validated session.
 */
function selectSession(value, email) {
	if (!value || typeof value !== 'object') {
		return null;
	}
	const s = /** @type {Partial<CachedSession>} */ (value);

	if (
		s.email !== email ||
		typeof s.accessToken !== 'string' ||
		!s.accessToken ||
		(s.refreshToken !== null && (typeof s.refreshToken !== 'string' || !s.refreshToken)) ||
		typeof s.expiresAt !== 'number' ||
		!Number.isFinite(s.expiresAt) ||
		s.expiresAt <= 0 ||
		typeof s.hardwareId !== 'string' ||
		!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s.hardwareId) ||
		typeof s.apiHost !== 'string' ||
		!/^rest-[a-z0-9-]+\.immedia-semi\.com$/i.test(s.apiHost)
	) {
		return null;
	}

	return {
		accessToken: s.accessToken,
		refreshToken: s.refreshToken,
		expiresAt: s.expiresAt,
		hardwareId: s.hardwareId,
		apiHost: s.apiHost,
		email,
	};
}

/**
 * @param {unknown} value Candidate challenge.
 * @returns Validated context without additional properties.
 */
function selectPending(value) {
	if (!validatePendingLoginContext(value)) {
		return null;
	}

	return {
		createdAt: value.createdAt,
		yesr: value.yesr,
		csrfToken: value.csrfToken,
		signinPath: value.signinPath,
		hardwareId: value.hardwareId,
		verifier: value.verifier,
		step3location: value.step3location,
		...(value.retryAt === undefined ? {} : { retryAt: value.retryAt }),
		...(value.verificationStarted === undefined ? {} : { verificationStarted: value.verificationStarted }),
	};
}

/**
 * @param {unknown} value Base64 input.
 * @param {number} limit Maximum decoded length.
 * @returns {Buffer} Decoded bytes.
 */
function decode(value, limit) {
	if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4) {
		throw new Error('BLINK_AUTH_CACHE_INVALID');
	}

	const result = Buffer.from(value, 'base64');

	if (!result.length || result.length > limit || result.toString('base64') !== value) {
		throw new Error('BLINK_AUTH_CACHE_INVALID');
	}

	return result;
}

/**
 * Creates separate encrypted caches using ioBroker states.
 *
 * @param adapter Blink adapter instance.
 * @param {string} secret Controller secret.
 * @param {string} configuredPassword Current Blink password.
 * @returns Asynchronous cache interfaces.
 */
function createDatabaseAuthCache(adapter, secret, configuredPassword) {
	const namespace = validateNamespace(adapter.namespace);

	if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 16) {
		throw new Error('BLINK_AUTH_CACHE_SECRET');
	}

	function idFor(kind, email) {
		if (typeof email !== 'string' || !email.trim() || Buffer.byteLength(email, 'utf8') > 4096) {
			throw new Error('BLINK_AUTH_CACHE_ACCOUNT');
		}

		const digest = crypto.createHash('sha256').update(email, 'utf8').digest('hex');

		return `internalAuthCache.${kind}.${digest}`;
	}

	function keyFor(kind, email, password) {
		if (typeof password !== 'string' || !password) {
			throw new Error('BLINK_AUTH_CACHE_CREDENTIALS');
		}

		return crypto
			.createHmac('sha256', secret)
			.update(JSON.stringify(['blink-db-key-v1', namespace, kind, email, password]))
			.digest();
	}

	function aad(kind, email) {
		return Buffer.from(JSON.stringify(['blink-db-v1', namespace, kind, email]), 'utf8');
	}

	async function save(kind, email, value, password) {
		let key;
		let plaintext;

		try {
			const id = idFor(kind, email);

			const selected = kind === 'session' ? selectSession(value, email) : selectPending(value);

			if (!selected) {
				return false;
			}

			plaintext = Buffer.from(JSON.stringify(selected), 'utf8');

			if (plaintext.length > MAX_BYTES) {
				return false;
			}

			key = keyFor(kind, email, password);

			const iv = crypto.randomBytes(12);
			const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });

			cipher.setAAD(aad(kind, email));

			const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

			const envelope = JSON.stringify({
				version: 1,
				iv: iv.toString('base64'),
				tag: cipher.getAuthTag().toString('base64'),
				ciphertext: ciphertext.toString('base64'),
			});

			await adapter.setObjectNotExistsAsync(id, {
				type: 'state',
				common: {
					name: 'Encrypted internal Blink cache',
					type: 'string',
					role: 'state',
					read: false,
					write: false,
				},
				native: {},
				acl: {
					owner: 'system.user.admin',
					ownerGroup: 'system.group.administrator',
					object: 0x600,
					state: 0x600,
				},
			});

			const obj = await adapter.getObjectAsync(id);

			if (
				obj?.type !== 'state' ||
				obj.common?.type !== 'string' ||
				obj.acl?.owner !== 'system.user.admin' ||
				obj.acl?.ownerGroup !== 'system.group.administrator' ||
				obj.acl?.object !== 0x600 ||
				obj.acl?.state !== 0x600
			) {
				return false;
			}

			await adapter.setStateAsync(id, {
				val: envelope,
				ack: true,
			});

			return true;
		} catch {
			return false;
		} finally {
			key?.fill(0);
			plaintext?.fill(0);
		}
	}

	async function load(kind, email, password) {
		let key;
		let plaintext;
		let state;

		try {
			state = await adapter.getStateAsync(idFor(kind, email));
		} catch {
			throw new Error('BLINK_AUTH_CACHE_UNAVAILABLE');
		}

		if (state == null || (state.val === '' && state.ack === true)) {
			return null;
		}

		try {
			if (state.ack !== true || typeof state.val !== 'string' || state.val.length > MAX_ENVELOPE) {
				throw new Error('BLINK_AUTH_CACHE_INVALID');
			}

			const envelope = JSON.parse(state.val);

			if (envelope.version !== 1) {
				throw new Error('BLINK_AUTH_CACHE_INVALID');
			}

			const iv = decode(envelope.iv, 12);
			const tag = decode(envelope.tag, 16);

			if (iv.length !== 12 || tag.length !== 16) {
				throw new Error('BLINK_AUTH_CACHE_INVALID');
			}

			key = keyFor(kind, email, password);

			const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });

			decipher.setAAD(aad(kind, email));
			decipher.setAuthTag(tag);

			plaintext = Buffer.concat([decipher.update(decode(envelope.ciphertext, MAX_BYTES)), decipher.final()]);

			const value = JSON.parse(plaintext.toString('utf8'));

			const selected = kind === 'session' ? selectSession(value, email) : selectPending(value);

			if (!selected) {
				throw new Error('BLINK_AUTH_CACHE_INVALID');
			}

			return selected;
		} catch {
			throw new Error('BLINK_AUTH_CACHE_INVALID');
		} finally {
			key?.fill(0);
			plaintext?.fill(0);
		}
	}

	async function clear(kind, email) {
		try {
			const id = idFor(kind, email);
			const state = await adapter.getStateAsync(id);

			if (state != null) {
				await adapter.setStateAsync(id, {
					val: '',
					ack: true,
				});
			}

			return true;
		} catch {
			return false;
		}
	}

	return Object.freeze({
		sessionCache: Object.freeze({
			save: (email, value) => save('session', email, value, configuredPassword),
			load: async email => {
				const value = await load('session', email, configuredPassword);
				return selectSession(value, email);
			},
			clear: email => clear('session', email),
		}),
		pendingLoginCache: Object.freeze({
			save: (email, value, password) => save('pendingLogin', email, value, password),
			load: async (email, password) => {
				const value = await load('pendingLogin', email, password);
				return selectPending(value);
			},
			clear: email => clear('pendingLogin', email),
		}),
	});
}

module.exports = { createDatabaseAuthCache };
