'use strict';

const crypto = require('node:crypto');
const { createInstanceSessionCache } = require('./instance-session-cache');

const MAX_CONTEXT_BYTES = 64 * 1024;
const VERSION = 1;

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
 * Validates only the fields needed to resume the original OAuth transaction.
 *
 * @param {unknown} value Candidate context.
 * @returns {value is PendingLogin} Whether the context has the expected shape.
 */
function validContext(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}

	const state = /** @type {Partial<PendingLogin>} */ (value);

	return Boolean(
		typeof state.createdAt === 'number' &&
		Number.isSafeInteger(state.createdAt) &&
		state.createdAt > 0 &&
		state.yesr &&
		typeof state.yesr === 'object' &&
		!Array.isArray(state.yesr) &&
		Object.values(state.yesr).every(item => typeof item === 'string') &&
		typeof state.csrfToken === 'string' &&
		state.csrfToken &&
		typeof state.signinPath === 'string' &&
		state.signinPath.startsWith('/') &&
		!state.signinPath.startsWith('//') &&
		!/[\\\r\n]/.test(state.signinPath) &&
		typeof state.hardwareId === 'string' &&
		state.hardwareId &&
		typeof state.verifier === 'string' &&
		/^[A-Za-z0-9_-]{43}$/.test(state.verifier) &&
		typeof state.step3location === 'string' &&
		(state.verificationStarted === undefined || typeof state.verificationStarted === 'boolean') &&
		(state.retryAt === undefined ||
			(typeof state.retryAt === 'number' && Number.isSafeInteger(state.retryAt) && state.retryAt > 0)),
	);
}

/**
 * Decodes bounded, canonical Base64 without accepting malformed data.
 *
 * @param {unknown} value Encoded field.
 * @param {number} maxBytes Maximum decoded size.
 * @returns {Buffer} Decoded bytes.
 */
function decodeField(value, maxBytes) {
	if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4) {
		throw new Error('INVALID_PENDING_LOGIN_ENVELOPE');
	}

	const buffer = Buffer.from(value, 'base64');

	if (!buffer.length || buffer.length > maxBytes || buffer.toString('base64') !== value) {
		throw new Error('INVALID_PENDING_LOGIN_ENVELOPE');
	}

	return buffer;
}

/**
 * Uses separate protected file storage and authenticated encryption.
 * The controller secret and current Blink password are never saved here.
 *
 * @param {ReturnType<typeof import('./instance-paths').resolveInstancePaths>} instancePaths Resolved instance paths.
 * @param {string} secret Controller secret obtained from system.config.
 * @returns Pending OAuth cache operations.
 */
function createPendingLoginCache(instancePaths, secret) {
	if (typeof secret !== 'string' || Buffer.byteLength(secret, 'utf8') < 16) {
		throw new Error('INVALID_PENDING_LOGIN_SECRET');
	}

	const store = createInstanceSessionCache(instancePaths, 'pending-login');

	const namespace = instancePaths.namespace;

	/**
	 * Derives a credential-bound encryption key.
	 *
	 * @param {string} email Blink account.
	 * @param {string} password Current account credential.
	 * @returns {Buffer} Derived key.
	 */
	function deriveKey(email, password) {
		if (typeof email !== 'string' || !email || typeof password !== 'string' || !password) {
			throw new Error('INVALID_PENDING_LOGIN_CREDENTIALS');
		}

		return crypto
			.createHmac('sha256', secret)
			.update(JSON.stringify(['blink-pending-login-key-v1', namespace, email, password]))
			.digest();
	}

	/**
	 * Binds encrypted records to the account and instance.
	 *
	 * @param {string} email Blink account.
	 * @returns {Buffer} Authenticated associated data.
	 */
	function associatedData(email) {
		return Buffer.from(JSON.stringify(['blink-pending-login-v1', namespace, email]), 'utf8');
	}

	/**
	 * Saves only encrypted OAuth context data.
	 *
	 * @param {string} email Blink account.
	 * @param {PendingLogin} state Pending OAuth context.
	 * @param {string} password Current account credential.
	 * @returns {boolean} Whether the record was saved.
	 */
	function save(email, state, password) {
		let key;
		let plaintext;

		try {
			if (!validContext(state)) {
				return false;
			}

			// Explicit allowlist: no PIN, password or extra properties.
			plaintext = Buffer.from(
				JSON.stringify({
					createdAt: state.createdAt,
					yesr: state.yesr,
					csrfToken: state.csrfToken,
					signinPath: state.signinPath,
					hardwareId: state.hardwareId,
					verifier: state.verifier,
					step3location: state.step3location,
					retryAt: state.retryAt,
					verificationStarted: state.verificationStarted,
				}),
				'utf8',
			);

			if (!plaintext.length || plaintext.length > MAX_CONTEXT_BYTES) {
				return false;
			}

			key = deriveKey(email, password);

			const iv = crypto.randomBytes(12);

			const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });

			cipher.setAAD(associatedData(email));

			const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

			return store.save(email, {
				version: VERSION,
				iv: iv.toString('base64'),
				tag: cipher.getAuthTag().toString('base64'),
				ciphertext: ciphertext.toString('base64'),
			});
		} catch {
			return false;
		} finally {
			key?.fill(0);
			plaintext?.fill(0);
		}
	}

	/**
	 * Loads and authenticates a saved OAuth context.
	 *
	 * @param {string} email Blink account.
	 * @param {string} password Current account credential.
	 * @param {boolean} [strict] Reject unreadable or invalid stored contexts.
	 * @returns {PendingLogin | null} Valid decoded context or null.
	 */
	function load(email, password, strict = false) {
		let key;
		let plaintext;

		try {
			const envelope = strict ? store.loadStrict(email) : store.load(email);

			if (!envelope) {
				return null;
			}

			if (envelope.version !== VERSION) {
				throw new Error('INVALID_PENDING_LOGIN_ENVELOPE');
			}

			const iv = decodeField(envelope.iv, 12);
			const tag = decodeField(envelope.tag, 16);

			const ciphertext = decodeField(envelope.ciphertext, MAX_CONTEXT_BYTES);

			if (iv.length !== 12 || tag.length !== 16) {
				throw new Error('INVALID_PENDING_LOGIN_ENVELOPE');
			}

			key = deriveKey(email, password);

			const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });

			decipher.setAAD(associatedData(email));
			decipher.setAuthTag(tag);

			plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

			const state = JSON.parse(plaintext.toString('utf8'));

			if (!validContext(state)) {
				throw new Error('INVALID_PENDING_LOGIN_CONTEXT');
			}
			return state;
		} catch {
			// Never disclose credentials or decrypted data in logs.
			if (strict) {
				throw new Error('PENDING_LOGIN_CACHE_READ_FAILED');
			}
			return null;
		} finally {
			key?.fill(0);
			plaintext?.fill(0);
		}
	}

	return Object.freeze({
		save,
		load,
		loadStrict: (email, password) => load(email, password, true),
		clear: store.clear,
	});
}

module.exports = {
	createPendingLoginCache,
	validatePendingLoginContext: validContext,
};
