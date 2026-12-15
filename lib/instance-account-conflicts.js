'use strict';

const { validateNamespace } = require('./instance-paths');

const PREFIX = 'system.adapter.';
const MAX_ACCOUNT_BYTES = 4096;

const ERROR = 'INSTANCE_ACCOUNT_CHECK_FAILED';

function fail() {
	throw new Error(ERROR);
}

function isRecord(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readAccount(value, allowEmpty = false) {
	if (value === undefined || value === null) {
		if (allowEmpty) {
			return null;
		}

		fail();
	}

	if (
		typeof value !== 'string' ||
		Buffer.byteLength(value, 'utf8') > MAX_ACCOUNT_BYTES ||
		Array.from(value).some(character => {
			const code = character.charCodeAt(0);
			return code <= 31 || (code >= 127 && code <= 159);
		})
	) {
		fail();
	}

	const trimmed = value.trim();

	if (!trimmed) {
		if (allowEmpty) {
			return null;
		}

		fail();
	}

	// Conservative format check, not an RFC-complete
	// email address validator.

	if (!/^[^\s@]+@[^\s@]+$/u.test(trimmed)) {
		fail();
	}

	return trimmed;
}

/**
 * Normalizes an account identity for case-insensitive comparison.
 * Unicode normalization is applied before and after case conversion.
 *
 * @param value Account identity to validate and normalize.
 * @returns Normalized account identity for comparison.
 */
function normalizeAccountIdentity(value) {
	return readAccount(value).normalize('NFC').toLowerCase().normalize('NFC');
}

/**
 * Compare accounts without changing login credentials
 * or session-cache keys.
 *
 * Every configured Blink account is reserved, including
 * disabled instances and instances on different hosts.
 *
 * Returns only conflicting instance namespaces.
 * Never returns account addresses, hashes or credentials.
 */

/**
 * Checks configured Blink instances for account conflicts.
 * Disabled instances and instances on other hosts remain reserved.
 * Conflict results identify instance namespaces without exposing credentials.
 *
 * @param namespace Current adapter instance namespace.
 * @param currentAccount Current configured account identity.
 * @param rows Instance records supplied by the object view.
 * @returns Account conflict validation result.
 */
function checkInstanceAccountConflicts(namespace, currentAccount, rows) {
	try {
		namespace = validateNamespace(namespace);

		const current = readAccount(currentAccount);

		const identity = normalizeAccountIdentity(current);

		if (!Array.isArray(rows)) {
			fail();
		}

		const seen = new Set();

		const conflicts = [];

		let currentFound = false;

		for (const row of rows) {
			if (!isRecord(row) || typeof row.id !== 'string' || !row.id.startsWith(PREFIX) || !isRecord(row.value)) {
				fail();
			}

			const object = row.value;

			if (
				object._id !== row.id ||
				object.type !== 'instance' ||
				!isRecord(object.native) ||
				!isRecord(object.common)
			) {
				fail();
			}

			const otherNamespace = validateNamespace(row.id.slice(PREFIX.length));

			if (seen.has(otherNamespace)) {
				fail();
			}

			seen.add(otherNamespace);

			const other = readAccount(object.native.email, otherNamespace !== namespace);

			if (otherNamespace === namespace) {
				// Detect configuration changes, including
				// changes affecting the existing cache key.

				if (other !== current) {
					fail();
				}

				currentFound = true;

				continue;
			}

			// Ignore newly created, unconfigured instances.
			if (other === null) {
				continue;
			}

			// Deliberately do not filter by host or enabled.
			if (normalizeAccountIdentity(other) === identity) {
				conflicts.push(otherNamespace);
			}
		}

		if (!currentFound) {
			fail();
		}

		return Object.freeze(conflicts.sort());
	} catch {
		// Do not attach underlying errors: malformed input
		// may include private account data.

		throw new Error(ERROR);
	}
}

module.exports = {
	normalizeAccountIdentity,
	checkInstanceAccountConflicts,
};
