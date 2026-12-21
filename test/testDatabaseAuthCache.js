'use strict';

const assert = require('node:assert/strict');

const { createDatabaseAuthCache } = require('../lib/instance-database-auth-cache');

const EMAIL = 'fixture@example.invalid';
const PASSWORD = 'fixture-password-only';
const SECRET = 'fixture-controller-secret-only';

function fixture() {
	const states = new Map();
	const objects = new Map();

	function adapter(namespace = 'blink.0') {
		const full = id => `${namespace}.${id}`;

		return {
			namespace,
			getStateAsync: async id => states.get(full(id)) ?? null,
			getObjectAsync: async id => objects.get(full(id)) ?? null,
			setObjectNotExistsAsync: async (id, object) => {
				if (!objects.has(full(id))) {
					objects.set(full(id), structuredClone(object));
				}
			},
			setStateAsync: async (id, state) => {
				states.set(full(id), structuredClone(state));
			},
		};
	}

	return { states, objects, adapter };
}

function session() {
	return {
		email: EMAIL,
		accessToken: 'fixture-private-access-token',
		refreshToken: 'fixture-private-refresh-token',
		expiresAt: Date.now() + 3600000,
		apiHost: 'rest-prod.immedia-semi.com',
		hardwareId: '01234567-89ab-cdef-0123-456789abcdef',
	};
}

function context() {
	return {
		createdAt: Date.now(),
		yesr: { flow: 'fixture-private-cookie' },
		csrfToken: 'fixture-private-csrf',
		signinPath: '/oauth/v2/signin',
		hardwareId: 'fixture-hardware-id',
		verifier: 'V'.repeat(43),
		step3location: '',
	};
}

describe('Encrypted database authentication cache', () => {
	it('restores both caches independently after client recreation', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		const s = session();
		const p = context();

		assert.equal(await a.sessionCache.save(EMAIL, s), true);
		assert.equal(await a.pendingLoginCache.save(EMAIL, p, PASSWORD), true);

		const b = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.deepEqual(await b.sessionCache.load(EMAIL), s);
		assert.deepEqual(await b.pendingLoginCache.load(EMAIL, PASSWORD), p);

		assert.equal(await b.pendingLoginCache.clear(EMAIL), true);
		assert.equal(await b.pendingLoginCache.load(EMAIL, PASSWORD), null);

		assert.deepEqual(await b.sessionCache.load(EMAIL), s);
		assert.equal(await b.sessionCache.clear(EMAIL), true);
		assert.equal(await b.sessionCache.load(EMAIL), null);
	});

	it('stores only ciphertext, changes nonce and excludes extra fields', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		const p = context();

		assert.equal(
			await a.pendingLoginCache.save(EMAIL, { ...p, pin: '123456', password: PASSWORD }, PASSWORD),
			true,
		);

		const id = [...f.states.keys()][0];
		const first = JSON.parse(f.states.get(id).val);

		assert.equal(await a.pendingLoginCache.save(EMAIL, p, PASSWORD), true);

		const second = JSON.parse(f.states.get(id).val);

		assert.notEqual(first.iv, second.iv);
		assert.deepEqual(Object.keys(second).sort(), ['ciphertext', 'iv', 'tag', 'version']);

		assert.deepEqual(await a.pendingLoginCache.load(EMAIL, PASSWORD), p);

		assert.equal(await a.sessionCache.save(EMAIL, { ...session(), password: PASSWORD }), true);

		const raw = JSON.stringify([...f.states.entries()]);

		for (const value of [
			EMAIL,
			PASSWORD,
			SECRET,
			p.yesr.flow,
			p.csrfToken,
			p.verifier,
			session().accessToken,
			session().refreshToken,
		]) {
			assert.equal(raw.includes(value), false);
		}
	});

	it('binds contents to account, instance, controller and purpose', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.pendingLoginCache.save(EMAIL, context(), PASSWORD), true);

		const [id, state] = [...f.states.entries()][0];
		const invalid = { message: 'BLINK_AUTH_CACHE_INVALID' };

		await assert.rejects(a.pendingLoginCache.load(EMAIL, 'wrong-password'), invalid);

		await assert.rejects(
			createDatabaseAuthCache(f.adapter(), 'different-controller-secret', PASSWORD).pendingLoginCache.load(
				EMAIL,
				PASSWORD,
			),
			invalid,
		);

		f.objects.set(id.replace('blink.0.', 'blink.1.'), structuredClone(f.objects.get(id)));
		f.states.set(id.replace('blink.0.', 'blink.1.'), state);

		await assert.rejects(
			createDatabaseAuthCache(f.adapter('blink.1'), SECRET, PASSWORD).pendingLoginCache.load(EMAIL, PASSWORD),
			invalid,
		);

		f.objects.set(id.replace('.pendingLogin.', '.session.'), structuredClone(f.objects.get(id)));
		f.states.set(id.replace('.pendingLogin.', '.session.'), state);

		await assert.rejects(a.sessionCache.load(EMAIL), invalid);

		const other = 'other@example.invalid';

		assert.equal(await a.pendingLoginCache.load(other, PASSWORD), null);

		const before = new Set(f.states.keys());

		assert.equal(await a.pendingLoginCache.save(other, context(), PASSWORD), true);

		const otherId = [...f.states.keys()].find(key => !before.has(key));

		assert.ok(otherId);
		f.states.set(otherId, state);

		await assert.rejects(a.pendingLoginCache.load(other, PASSWORD), invalid);
	});

	it('rejects tampering and unacknowledged values', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);

		const id = [...f.states.keys()][0];
		const state = f.states.get(id);
		const envelope = JSON.parse(state.val);

		const tag = Buffer.from(envelope.tag, 'base64');
		tag[0] ^= 1;
		envelope.tag = tag.toString('base64');

		f.states.set(id, {
			val: JSON.stringify(envelope),
			ack: true,
		});

		await assert.rejects(a.sessionCache.load(EMAIL), {
			message: 'BLINK_AUTH_CACHE_INVALID',
		});

		f.states.set(id, { ...state, ack: false });

		await assert.rejects(a.sessionCache.load(EMAIL), {
			message: 'BLINK_AUTH_CACHE_INVALID',
		});
	});

	it('requires restricted object and state permissions', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);

		const id = [...f.objects.keys()][0];
		const obj = f.objects.get(id);

		assert.equal(obj.acl.object, 0x600);
		assert.equal(obj.acl.state, 0x600);

		obj.acl.state = 0x664;
		const original = f.states.get(id);

		assert.equal(await a.sessionCache.save(EMAIL, session()), false);

		assert.deepEqual(f.states.get(id), original);
	});

	it('rejects invalid credentials and malformed contexts', async () => {
		const f = fixture();

		assert.throws(() => createDatabaseAuthCache(f.adapter(), 'short', PASSWORD));

		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.pendingLoginCache.save(EMAIL, {}, PASSWORD), false);

		assert.equal(await a.pendingLoginCache.save(EMAIL, context(), ''), false);

		assert.equal(
			await a.sessionCache.save(EMAIL, {
				...session(),
				apiHost: 'other.example.invalid',
			}),
			false,
		);

		assert.equal(f.states.size, 0);
	});

	it('distinguishes database failure from a missing context', async () => {
		const f = fixture();
		const adapter = f.adapter();
		const a = createDatabaseAuthCache(adapter, SECRET, PASSWORD);

		assert.equal(await a.pendingLoginCache.load(EMAIL, PASSWORD), null);

		adapter.getStateAsync = async () => {
			throw new Error('fixture-private-db-error');
		};

		await assert.rejects(a.pendingLoginCache.load(EMAIL, PASSWORD), {
			message: 'BLINK_AUTH_CACHE_UNAVAILABLE',
		});

		assert.equal(await a.pendingLoginCache.clear(EMAIL), false);

		adapter.setStateAsync = async () => {
			throw new Error('fixture-private-db-error');
		};

		assert.equal(await a.sessionCache.save(EMAIL, session()), false);
	});
});

describe('Blink database cache permission protection', () => {
	it('rejects reading and clearing a cache with widened permissions', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);

		const id = [...f.objects.keys()][0];
		const obj = f.objects.get(id);
		const original = structuredClone(f.states.get(id));

		obj.acl.state = 0x664;

		await assert.rejects(a.sessionCache.load(EMAIL), {
			message: 'BLINK_AUTH_CACHE_INVALID',
		});

		assert.equal(await a.sessionCache.clear(EMAIL), false);
		assert.deepEqual(f.states.get(id), original);
	});

	it('rejects a pending context without its protected object', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.pendingLoginCache.save(EMAIL, context(), PASSWORD), true);

		const id = [...f.objects.keys()][0];

		f.objects.delete(id);

		await assert.rejects(a.pendingLoginCache.load(EMAIL, PASSWORD), {
			message: 'BLINK_AUTH_CACHE_INVALID',
		});

		assert.equal(await a.pendingLoginCache.clear(EMAIL), false);
		assert.equal(f.states.has(id), true);
	});

	it('rejects an invalid cache object even without a stored value', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);

		const id = [...f.objects.keys()][0];

		f.states.delete(id);
		f.objects.get(id).common.write = true;

		await assert.rejects(a.sessionCache.load(EMAIL), {
			message: 'BLINK_AUTH_CACHE_INVALID',
		});

		assert.equal(await a.sessionCache.clear(EMAIL), false);
	});
});

describe('Blink database authentication migration', () => {
	it('imports and verifies a legacy session', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);
		const value = session();

		assert.equal(await a.sessionCache.importIfAbsent(EMAIL, () => value), 'IMPORTED');

		assert.deepEqual(await a.sessionCache.load(EMAIL), value);
	});

	it('imports an asynchronous pending login context', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);
		const value = context();

		assert.equal(await a.pendingLoginCache.importIfAbsent(EMAIL, PASSWORD, async () => value), 'IMPORTED');

		assert.deepEqual(await a.pendingLoginCache.load(EMAIL, PASSWORD), value);
	});

	it('never overwrites an existing database session', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);
		const value = session();

		assert.equal(await a.sessionCache.save(EMAIL, value), true);

		let reads = 0;

		assert.equal(
			await a.sessionCache.importIfAbsent(EMAIL, () => {
				reads++;
				return session();
			}),
			'EXISTS',
		);

		assert.equal(reads, 0);
		assert.deepEqual(await a.sessionCache.load(EMAIL), value);
	});

	it('does not reimport a cleared database session', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);
		assert.equal(await a.sessionCache.clear(EMAIL), true);

		let reads = 0;

		assert.equal(
			await a.sessionCache.importIfAbsent(EMAIL, () => {
				reads++;
				return session();
			}),
			'EXISTS',
		);

		assert.equal(reads, 0);
		assert.equal(await a.sessionCache.load(EMAIL), null);
	});

	it('rejects invalid legacy sessions', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(
			await a.sessionCache.importIfAbsent(EMAIL, () => ({
				...session(),
				email: 'other@example.invalid',
			})),
			'SOURCE_REJECTED',
		);

		assert.equal(f.states.size, 0);
	});

	it('distinguishes missing and inaccessible legacy sources', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.importIfAbsent(EMAIL, () => null), 'NO_SOURCE');

		assert.equal(
			await a.sessionCache.importIfAbsent(EMAIL, () => {
				throw new Error('fixture-private-error');
			}),
			'SOURCE_REJECTED',
		);

		assert.equal(f.states.size, 0);
	});

	it('does not access legacy data when the database is unavailable', async () => {
		const f = fixture();
		const adapter = f.adapter();
		const a = createDatabaseAuthCache(adapter, SECRET, PASSWORD);

		adapter.getObjectAsync = async () => {
			throw new Error('fixture-private-database-error');
		};

		let reads = 0;

		assert.equal(
			await a.sessionCache.importIfAbsent(EMAIL, () => {
				reads++;
				return session();
			}),
			'DATABASE_UNAVAILABLE',
		);

		assert.equal(reads, 0);
	});
});

describe('Blink database migration restart protection', () => {
	it('recognizes a completely uninitialized destination', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.hasMigrationDestination(EMAIL), false);
	});

	it('blocks repeated migration after a session has been cleared', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);
		assert.equal(await a.sessionCache.clear(EMAIL), true);
		assert.equal(await a.hasMigrationDestination(EMAIL), true);
	});

	it('recognizes an existing pending login independently of the session', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.pendingLoginCache.save(EMAIL, context(), PASSWORD), true);
		assert.equal(await a.hasMigrationDestination(EMAIL), true);
	});

	it('rejects an incomplete protected cache object', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.pendingLoginCache.save(EMAIL, context(), PASSWORD), true);

		const id = [...f.objects.keys()][0];
		f.states.delete(id);

		assert.equal(await a.hasMigrationDestination(EMAIL), true);

		await assert.rejects(a.pendingLoginCache.load(EMAIL, PASSWORD), {
			message: 'BLINK_AUTH_CACHE_INVALID',
		});

		assert.equal(await a.pendingLoginCache.clear(EMAIL), false);
	});

	it('recognizes an orphaned state as an existing destination', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);

		const id = [...f.objects.keys()][0];
		f.objects.delete(id);

		assert.equal(await a.hasMigrationDestination(EMAIL), true);
	});

	it('fails closed when destination detection cannot access the database', async () => {
		const f = fixture();
		const adapter = f.adapter();
		const a = createDatabaseAuthCache(adapter, SECRET, PASSWORD);

		adapter.getStateAsync = async () => {
			throw new Error('fixture-private-db-error');
		};

		await assert.rejects(a.hasMigrationDestination(EMAIL), {
			message: 'BLINK_AUTH_CACHE_UNAVAILABLE',
		});
	});
});

describe('Blink coordinated authentication migration', () => {
	const { migrateFileAuthCaches } = require('../lib/instance-auth-cache-migration');

	it('imports the pending context before the existing session', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);
		const calls = [];
		const value = session();
		const pending = {
			...context(),
			verificationStarted: true,
			retryAt: Date.now() + 60000,
		};

		const result = await migrateFileAuthCaches(a, EMAIL, PASSWORD, {
			pendingLogin: () => {
				calls.push('pending');
				return pending;
			},
			session: () => {
				calls.push('session');
				return value;
			},
		});

		assert.deepEqual(calls, ['pending', 'session']);
		assert.deepEqual(result, {
			session: 'IMPORTED',
			pendingLogin: 'IMPORTED',
		});
		assert.deepEqual(await a.sessionCache.load(EMAIL), value);
		assert.deepEqual(await a.pendingLoginCache.load(EMAIL, PASSWORD), pending);
	});

	it('supports an ordinary session without a pending login', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		const result = await migrateFileAuthCaches(a, EMAIL, PASSWORD, {
			pendingLogin: () => null,
			session,
		});

		assert.deepEqual(result, {
			session: 'IMPORTED',
			pendingLogin: 'NO_SOURCE',
		});
	});

	it('does not consult the file cache after database initialization', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);

		const unexpected = () => {
			throw new Error('Unexpected legacy access');
		};

		assert.deepEqual(
			await migrateFileAuthCaches(a, EMAIL, PASSWORD, {
				session: unexpected,
				pendingLogin: unexpected,
			}),
			{
				session: 'SKIPPED',
				pendingLogin: 'SKIPPED',
			},
		);
	});

	it('does not reimport sessions after restart with an imported pending context', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);
		const b = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.pendingLoginCache.importIfAbsent(EMAIL, PASSWORD, context), 'IMPORTED');

		let reads = 0;
		const reader = () => {
			reads++;
			return null;
		};

		assert.deepEqual(
			await migrateFileAuthCaches(b, EMAIL, PASSWORD, {
				session: reader,
				pendingLogin: reader,
			}),
			{
				session: 'SKIPPED',
				pendingLogin: 'SKIPPED',
			},
		);

		assert.equal(reads, 0);
	});

	it('stops migration when the pending context cannot be recovered securely', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		let reads = 0;

		await assert.rejects(
			migrateFileAuthCaches(a, EMAIL, PASSWORD, {
				pendingLogin: () => {
					throw new Error('fixture-private-read-error');
				},
				session: () => {
					reads++;
					return session();
				},
			}),
			{
				message: 'BLINK_PENDING_CACHE_MIGRATION_FAILED',
			},
		);

		assert.equal(reads, 0);
		assert.equal(f.states.size, 0);
	});

	it('reports an unsafe legacy session without importing it', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.deepEqual(
			await migrateFileAuthCaches(a, EMAIL, PASSWORD, {
				pendingLogin: () => null,
				session: () => {
					throw new Error('fixture-unsafe-file');
				},
			}),
			{
				session: 'SOURCE_REJECTED',
				pendingLogin: 'NO_SOURCE',
			},
		);

		assert.equal(f.states.size, 0);
	});

	it('stops migration when database storage fails', async () => {
		const f = fixture();
		const adapter = f.adapter();
		const a = createDatabaseAuthCache(adapter, SECRET, PASSWORD);

		adapter.setStateAsync = async () => {
			throw new Error('fixture-private-save-error');
		};

		await assert.rejects(
			migrateFileAuthCaches(a, EMAIL, PASSWORD, {
				pendingLogin: () => null,
				session,
			}),
			{
				message: 'BLINK_SESSION_CACHE_MIGRATION_FAILED',
			},
		);
	});
});

describe('Explicit database authentication reset', () => {
	it('resets both authentication contexts after a password change', async () => {
		const f = fixture();

		const original = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await original.sessionCache.save(EMAIL, session()), true);

		assert.equal(await original.pendingLoginCache.save(EMAIL, context(), PASSWORD), true);

		const changedPassword = 'new-fixture-password';

		const changed = createDatabaseAuthCache(f.adapter(), SECRET, changedPassword);

		await assert.rejects(() => changed.sessionCache.load(EMAIL));

		assert.equal(await changed.resetForAccount(EMAIL), true);

		assert.equal(await changed.sessionCache.load(EMAIL), null);

		assert.equal(await changed.pendingLoginCache.load(EMAIL, changedPassword), null);

		assert.equal(await changed.hasMigrationDestination(EMAIL), true);

		assert.equal(await changed.sessionCache.save(EMAIL, session()), true);

		assert.ok(await changed.sessionCache.load(EMAIL));
	});

	it('creates protected migration tombstones for an empty account', async () => {
		const f = fixture();

		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.resetForAccount(EMAIL), true);

		assert.equal(f.objects.size, 2);
		assert.equal(f.states.size, 2);

		assert.equal(await a.hasMigrationDestination(EMAIL), true);

		let reads = 0;

		const result = await a.sessionCache.importIfAbsent(EMAIL, () => {
			reads++;
			return session();
		});

		assert.equal(result, 'EXISTS');
		assert.equal(reads, 0);
	});

	it('refuses reset when either cache has widened permissions', async () => {
		const f = fixture();

		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);

		assert.equal(await a.pendingLoginCache.save(EMAIL, context(), PASSWORD), true);

		const id = [...f.objects.keys()].find(key => key.includes('.pendingLogin.'));

		assert.ok(id);

		const object = f.objects.get(id);

		object.acl.state = 0x664;

		const before = JSON.stringify([...f.states.entries()]);

		assert.equal(await a.resetForAccount(EMAIL), false);

		assert.equal(JSON.stringify([...f.states.entries()]), before);
	});

	it('recovers a protected cache object with a missing state', async () => {
		const f = fixture();

		const a = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		assert.equal(await a.sessionCache.save(EMAIL, session()), true);

		f.states.clear();

		assert.equal(await a.resetForAccount(EMAIL), true);

		assert.equal(await a.sessionCache.load(EMAIL), null);

		assert.equal(await a.hasMigrationDestination(EMAIL), true);
	});

	it('reports database write failure without authorizing authentication', async () => {
		const f = fixture();
		const adapter = f.adapter();

		const a = createDatabaseAuthCache(adapter, SECRET, PASSWORD);

		adapter.setStateAsync = async () => {
			throw new Error('fixture-database-write-failed');
		};

		assert.equal(await a.resetForAccount(EMAIL), false);
	});
});

describe('Blink authentication reset startup guard', () => {
	const { consumeAuthReset } = require('../lib/instance-auth-cache-migration');

	function resetFixture() {
		const f = fixture();

		const native = {
			email: EMAIL,
			pin: '123456',
			resetAuthCache: true,
		};

		const calls = {
			read: 0,
			write: 0,
		};

		const adapter = {
			...f.adapter(),

			config: {
				resetAuthCache: true,
			},

			getForeignObjectAsync: async () => {
				calls.read++;
				return { native: structuredClone(native) };
			},

			extendForeignObjectAsync: async (id, patch) => {
				assert.equal(id, 'system.adapter.blink.0');
				calls.write++;
				Object.assign(native, patch.native);
			},
		};

		const database = createDatabaseAuthCache(adapter, SECRET, PASSWORD);

		return { f, adapter, database, native, calls };
	}

	it('does nothing when reset was not requested', async () => {
		const x = resetFixture();

		x.adapter.config.resetAuthCache = false;

		assert.equal(await consumeAuthReset(x.adapter, x.database, EMAIL, PASSWORD), false);

		assert.equal(x.calls.read, 0);
		assert.equal(x.calls.write, 0);
		assert.equal(x.f.states.size, 0);
	});

	it('resets both caches and consumes the stored PIN and request', async () => {
		const x = resetFixture();

		assert.equal(await x.database.sessionCache.save(EMAIL, session()), true);

		assert.equal(await x.database.pendingLoginCache.save(EMAIL, context(), PASSWORD), true);

		assert.equal(await consumeAuthReset(x.adapter, x.database, EMAIL, PASSWORD), true);

		assert.equal(x.native.pin, '');
		assert.equal(x.native.resetAuthCache, false);
		assert.equal(x.calls.write, 1);

		assert.equal(await x.database.sessionCache.load(EMAIL), null);

		assert.equal(await x.database.pendingLoginCache.load(EMAIL, PASSWORD), null);

		assert.equal(await x.database.hasMigrationDestination(EMAIL), true);
	});

	it('does not execute an outdated reset request', async () => {
		const x = resetFixture();

		x.native.resetAuthCache = false;

		await assert.rejects(() => consumeAuthReset(x.adapter, x.database, EMAIL, PASSWORD), {
			message: 'BLINK_AUTH_RESET_FAILED',
		});

		assert.equal(x.calls.write, 0);
		assert.equal(x.f.states.size, 0);
	});

	it('refuses reset for a mismatched account', async () => {
		const x = resetFixture();

		x.native.email = 'other@example.invalid';

		await assert.rejects(() => consumeAuthReset(x.adapter, x.database, EMAIL, PASSWORD), {
			message: 'BLINK_AUTH_RESET_FAILED',
		});

		assert.equal(x.calls.write, 0);
		assert.equal(x.f.states.size, 0);
	});

	it('does not consume the request when cache reset fails', async () => {
		const x = resetFixture();

		x.adapter.setStateAsync = async () => {
			throw new Error('synthetic-database-error');
		};

		await assert.rejects(() => consumeAuthReset(x.adapter, x.database, EMAIL, PASSWORD), {
			message: 'BLINK_AUTH_RESET_FAILED',
		});

		assert.equal(x.native.resetAuthCache, true);
		assert.equal(x.calls.write, 0);
	});

	it('blocks startup when reset configuration cannot be saved', async () => {
		const x = resetFixture();

		x.adapter.extendForeignObjectAsync = async () => {
			throw new Error('synthetic-config-write-error');
		};

		await assert.rejects(() => consumeAuthReset(x.adapter, x.database, EMAIL, PASSWORD), {
			message: 'BLINK_AUTH_RESET_FAILED',
		});

		assert.equal(x.native.resetAuthCache, true);
	});

	it('requires persisted confirmation of PIN removal', async () => {
		const x = resetFixture();

		x.adapter.extendForeignObjectAsync = async () => {};

		await assert.rejects(() => consumeAuthReset(x.adapter, x.database, EMAIL, PASSWORD), {
			message: 'BLINK_AUTH_RESET_FAILED',
		});

		assert.equal(x.native.pin, '123456');
	});

	it('refuses reset without configured credentials', async () => {
		const x = resetFixture();

		await assert.rejects(() => consumeAuthReset(x.adapter, x.database, EMAIL, ''), {
			message: 'BLINK_AUTH_RESET_FAILED',
		});

		assert.equal(x.calls.write, 0);
		assert.equal(x.f.states.size, 0);
	});
});

describe('Verified authentication file retirement', () => {
	const { retireMigratedFileAuthCaches } = require('../lib/instance-auth-cache-migration');

	it('retires both successfully migrated caches', () => {
		const calls = [];

		const result = retireMigratedFileAuthCaches(
			{
				session: 'IMPORTED',
				pendingLogin: 'IMPORTED',
			},
			{
				session: () => {
					calls.push('session');
					return true;
				},
				pendingLogin: () => {
					calls.push('pendingLogin');
					return true;
				},
			},
		);

		assert.deepEqual(result, {
			session: 'REMOVED',
			pendingLogin: 'REMOVED',
		});

		assert.deepEqual(calls, ['session', 'pendingLogin']);
	});

	it('does not retire rejected or skipped sources', () => {
		const results = [
			'SKIPPED',
			'NO_SOURCE',
			'SOURCE_REJECTED',
			'EXISTS',
			'SAVE_FAILED',
			'VERIFY_FAILED',
			'DATABASE_UNAVAILABLE',
		];

		for (const status of results) {
			let calls = 0;

			const clear = () => {
				calls++;
				return true;
			};

			assert.deepEqual(
				retireMigratedFileAuthCaches(
					{
						session: status,
						pendingLogin: status,
					},
					{
						session: clear,
						pendingLogin: clear,
					},
				),
				{
					session: 'SKIPPED',
					pendingLogin: 'SKIPPED',
				},
			);

			assert.equal(calls, 0);
		}
	});

	it('retires only the individually migrated cache', () => {
		let sessionCalls = 0;
		let pendingCalls = 0;

		const result = retireMigratedFileAuthCaches(
			{
				session: 'IMPORTED',
				pendingLogin: 'NO_SOURCE',
			},
			{
				session: () => {
					sessionCalls++;
					return true;
				},

				pendingLogin: () => {
					pendingCalls++;
					return true;
				},
			},
		);

		assert.equal(result.session, 'REMOVED');
		assert.equal(result.pendingLogin, 'SKIPPED');
		assert.equal(sessionCalls, 1);
		assert.equal(pendingCalls, 0);
	});

	it('handles unsafe or unavailable source removal without retrying', () => {
		const result = retireMigratedFileAuthCaches(
			{
				session: 'IMPORTED',
				pendingLogin: 'IMPORTED',
			},
			{
				session: () => false,
				pendingLogin: () => {
					throw new Error('synthetic-private-error');
				},
			},
		);

		assert.deepEqual(result, {
			session: 'NOT_REMOVED',
			pendingLogin: 'NOT_REMOVED',
		});
	});
});

const describeFileRetirementLinux = process.platform === 'linux' ? describe : describe.skip;

describeFileRetirementLinux('Verified real file cache retirement', () => {
	const fs = require('node:fs');
	const os = require('node:os');
	const path = require('node:path');
	const crypto = require('node:crypto');

	const { createInstanceSessionCache } = require('../lib/instance-session-cache');

	const { createPendingLoginCache } = require('../lib/instance-pending-login-cache');

	const { resolveInstancePaths } = require('../lib/instance-paths');

	const { migrateFileAuthCaches, retireMigratedFileAuthCaches } = require('../lib/instance-auth-cache-migration');

	let root;

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blink-retirement-test-')));
	});

	afterEach(() => {
		fs.rmSync(root, {
			force: true,
			recursive: true,
		});
	});

	function filename(directory, email = EMAIL) {
		const hash = crypto.createHash('sha256').update(email).digest('hex');

		return path.join(root, 'blink.0', directory, hash + '.json');
	}

	async function prepare() {
		const paths = resolveInstancePaths(
			'blink.0',
			{},
			{
				getAbsoluteDefaultDataDir: () => root,
				getAbsoluteInstanceDataDir: name => path.join(root, name),
			},
		);

		const f = fixture();

		const database = createDatabaseAuthCache(f.adapter(), SECRET, PASSWORD);

		const sessions = createInstanceSessionCache(paths);

		const pending = createPendingLoginCache(paths, SECRET);

		const s = session();
		const p = context();

		assert.equal(sessions.save(EMAIL, s), true);

		assert.equal(pending.save(EMAIL, p, PASSWORD), true);

		const readers = {
			session: () => sessions.loadStrict(EMAIL),
			pendingLogin: () => pending.loadStrict(EMAIL, PASSWORD),
		};

		const cleaners = {
			session: () => sessions.clear(EMAIL),
			pendingLogin: () => pending.clear(EMAIL),
		};

		return {
			database,
			sessions,
			pending,
			s,
			p,
			readers,
			cleaners,
		};
	}

	it('removes only verified migrated files and preserves other files', async () => {
		const x = await prepare();

		const otherEmail = 'other@example.invalid';

		assert.equal(
			x.sessions.save(otherEmail, {
				...session(),
				email: otherEmail,
			}),
			true,
		);

		const sessionFile = filename('session-cache');
		const pendingFile = filename('pending-login-cache');

		const unrelated = path.join(path.dirname(sessionFile), 'unrelated.txt');

		fs.writeFileSync(unrelated, 'keep-this-file', {
			mode: 0o600,
		});

		const migration = await migrateFileAuthCaches(x.database, EMAIL, PASSWORD, x.readers);

		assert.equal(migration.session, 'IMPORTED');
		assert.equal(migration.pendingLogin, 'IMPORTED');

		assert.deepEqual(await x.database.sessionCache.load(EMAIL), x.s);

		assert.deepEqual(await x.database.pendingLoginCache.load(EMAIL, PASSWORD), x.p);

		const result = retireMigratedFileAuthCaches(migration, x.cleaners);

		assert.equal(result.session, 'REMOVED');
		assert.equal(result.pendingLogin, 'REMOVED');

		assert.equal(fs.existsSync(sessionFile), false);
		assert.equal(fs.existsSync(pendingFile), false);

		assert.equal(fs.existsSync(filename('session-cache', otherEmail)), true);

		assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep-this-file');

		for (const file of [sessionFile, pendingFile]) {
			assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
		}

		assert.deepEqual(await x.database.sessionCache.load(EMAIL), x.s);

		assert.deepEqual(await x.database.pendingLoginCache.load(EMAIL, PASSWORD), x.p);

		console.log('Migrierte Dateien entfernt; andere Dateien erhalten');
	});

	it('preserves cache files when permissions become unsafe after migration', async () => {
		const x = await prepare();

		const migration = await migrateFileAuthCaches(x.database, EMAIL, PASSWORD, x.readers);

		const files = [filename('session-cache'), filename('pending-login-cache')];

		for (const file of files) {
			fs.chmodSync(path.dirname(file), 0o770);
		}

		const result = retireMigratedFileAuthCaches(migration, x.cleaners);

		assert.deepEqual(result, {
			session: 'NOT_REMOVED',
			pendingLogin: 'NOT_REMOVED',
		});

		for (const file of files) {
			assert.equal(fs.existsSync(file), true);

			assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o770);
		}

		assert.deepEqual(await x.database.sessionCache.load(EMAIL), x.s);

		console.log('Unsichere Dateien und Verzeichnisrechte unveraendert');
	});

	it('refuses a symbolic link substituted after migration', async () => {
		const x = await prepare();

		const migration = await migrateFileAuthCaches(x.database, EMAIL, PASSWORD, x.readers);

		const file = filename('session-cache');
		const target = path.join(root, 'protected-target.txt');

		fs.writeFileSync(target, 'protected-test-content', {
			mode: 0o600,
		});

		fs.unlinkSync(file);
		fs.symlinkSync(target, file);

		const result = retireMigratedFileAuthCaches(migration, x.cleaners);

		assert.equal(result.session, 'NOT_REMOVED');

		assert.equal(fs.lstatSync(file).isSymbolicLink(), true);

		assert.equal(fs.readFileSync(target, 'utf8'), 'protected-test-content');

		assert.deepEqual(await x.database.sessionCache.load(EMAIL), x.s);

		console.log('Symbolischer Link und Zieldatei unveraendert');
	});

	it('preserves original files when migration cannot be verified', async () => {
		const x = await prepare();

		const sessionFile = filename('session-cache');
		const pendingFile = filename('pending-login-cache');

		const originalSession = fs.readFileSync(sessionFile);
		const originalPending = fs.readFileSync(pendingFile);

		// A separate database fixture in which writes fail.
		const f = fixture();
		const adapter = f.adapter();

		adapter.setStateAsync = async () => {
			throw new Error('synthetic-db-failure');
		};

		const database = createDatabaseAuthCache(adapter, SECRET, PASSWORD);

		await assert.rejects(() => migrateFileAuthCaches(database, EMAIL, PASSWORD, x.readers));

		assert.deepEqual(fs.readFileSync(sessionFile), originalSession);

		assert.deepEqual(fs.readFileSync(pendingFile), originalPending);

		console.log('Fehlgeschlagene Migration: Originaldateien erhalten');
	});
});
