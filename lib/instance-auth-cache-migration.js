'use strict';

/**
 * Migrates protected file-based authentication caches during exclusive
 * adapter initialization. Once a database destination exists, the legacy
 * files are no longer consulted.
 *
 * @param {ReturnType<typeof import('./instance-database-auth-cache').createDatabaseAuthCache>} database Database authentication cache.
 * @param {string} email Blink account.
 * @param {string} password Current account password.
 * @param {{ session: () => unknown | Promise<unknown>, pendingLogin: () => unknown | Promise<unknown> }} readers Protected legacy readers.
 * @returns {Promise<{session: string, pendingLogin: string}>} Migration outcomes.
 */
async function migrateFileAuthCaches(database, email, password, readers) {
	if (await database.hasMigrationDestination(email)) {
		return {
			session: 'SKIPPED',
			pendingLogin: 'SKIPPED',
		};
	}

	const pendingLogin = await database.pendingLoginCache.importIfAbsent(email, password, readers.pendingLogin);

	if (pendingLogin === 'EXISTS') {
		return {
			session: 'SKIPPED',
			pendingLogin,
		};
	}

	if (pendingLogin !== 'IMPORTED' && pendingLogin !== 'NO_SOURCE') {
		throw new Error('BLINK_PENDING_CACHE_MIGRATION_FAILED');
	}

	const session = await database.sessionCache.importIfAbsent(email, readers.session);

	if (session !== 'IMPORTED' && session !== 'NO_SOURCE' && session !== 'SOURCE_REJECTED' && session !== 'EXISTS') {
		throw new Error('BLINK_SESSION_CACHE_MIGRATION_FAILED');
	}

	return {
		session,
		pendingLogin,
	};
}

/**
 * Consumes an explicitly requested authentication reset.
 * The current startup must stop after this function returns true.
 *
 * @param adapter Blink adapter instance.
 * @param {ReturnType<typeof import('./instance-database-auth-cache').createDatabaseAuthCache>} database Authentication database.
 * @param {string} email Current account.
 * @param {string} password Current password.
 * @returns {Promise<boolean>} Whether the reset was consumed.
 */
async function consumeAuthReset(adapter, database, email, password) {
	if (adapter.config?.resetAuthCache !== true) {
		return false;
	}

	try {
		if (!email || !password) {
			throw new Error('BLINK_AUTH_RESET_FAILED');
		}

		const id = `system.adapter.${adapter.namespace}`;

		const instance = await adapter.getForeignObjectAsync(id);

		// Confirm that the request is still present in the database
		// and belongs to the configured account.
		if (
			instance?.native?.resetAuthCache !== true ||
			typeof instance.native.email !== 'string' ||
			instance.native.email.trim() !== email
		) {
			throw new Error('BLINK_AUTH_RESET_FAILED');
		}

		if (!(await database.resetForAccount(email))) {
			throw new Error('BLINK_AUTH_RESET_FAILED');
		}

		// Consume the request only after both caches are reset.
		// Never keep or reuse a previously configured PIN.
		await adapter.extendForeignObjectAsync(`system.adapter.${adapter.namespace}`, {
			native: {
				resetAuthCache: false,
				pin: '',
			},
		});

		const persisted = await adapter.getForeignObjectAsync(id);

		if (
			persisted?.native?.resetAuthCache !== false ||
			persisted.native.pin !== '' ||
			typeof persisted.native.email !== 'string' ||
			persisted.native.email.trim() !== email
		) {
			throw new Error('BLINK_AUTH_RESET_FAILED');
		}

		// The caller must stop this startup. A subsequent adapter
		// start may establish a new authentication context.
		return true;
	} catch {
		throw new Error('BLINK_AUTH_RESET_FAILED');
	}
}

/**
 * Retires only file caches successfully imported and verified during
 * the current startup. Never changes permissions or removes directories.
 *
 * @param {{session: string, pendingLogin: string}} migration Migration outcomes.
 * @param {{session: () => boolean, pendingLogin: () => boolean}} cleaners Protected cache removers.
 * @returns {{session: string, pendingLogin: string}} Cleanup outcomes.
 */
function retireMigratedFileAuthCaches(migration, cleaners) {
	function retire(result, clear) {
		if (result !== 'IMPORTED') {
			return 'SKIPPED';
		}

		try {
			return clear() === true ? 'REMOVED' : 'NOT_REMOVED';
		} catch {
			return 'NOT_REMOVED';
		}
	}

	return {
		session: retire(migration.session, cleaners.session),
		pendingLogin: retire(migration.pendingLogin, cleaners.pendingLogin),
	};
}

module.exports = {
	migrateFileAuthCaches,
	consumeAuthReset,
	retireMigratedFileAuthCaches,
};
