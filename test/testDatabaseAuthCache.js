'use strict';

const assert = require('node:assert/strict');

const {
	createDatabaseAuthCache,
} = require('../lib/instance-database-auth-cache');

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
			getStateAsync: async id =>
				states.get(full(id)) ?? null,
			getObjectAsync: async id =>
				objects.get(full(id)) ?? null,
			setObjectNotExistsAsync: async (id, object) => {
				if (!objects.has(full(id))) {
					objects.set(
						full(id),
						structuredClone(object),
					);
				}
			},
			setStateAsync: async (id, state) => {
				states.set(
					full(id),
					structuredClone(state),
				);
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
		const a = createDatabaseAuthCache(
			f.adapter(), SECRET, PASSWORD,
		);

		const s = session();
		const p = context();

		assert.equal(await a.sessionCache.save(EMAIL, s), true);
		assert.equal(await a.pendingLoginCache.save(
			EMAIL, p, PASSWORD,
		), true);

		const b = createDatabaseAuthCache(
			f.adapter(), SECRET, PASSWORD,
		);

		assert.deepEqual(await b.sessionCache.load(EMAIL), s);
		assert.deepEqual(await b.pendingLoginCache.load(
			EMAIL, PASSWORD,
		), p);

		assert.equal(await b.pendingLoginCache.clear(EMAIL), true);
		assert.equal(await b.pendingLoginCache.load(
			EMAIL, PASSWORD,
		), null);

		assert.deepEqual(await b.sessionCache.load(EMAIL), s);
		assert.equal(await b.sessionCache.clear(EMAIL), true);
		assert.equal(await b.sessionCache.load(EMAIL), null);
	});

	it('stores only ciphertext, changes nonce and excludes extra fields', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(
			f.adapter(), SECRET, PASSWORD,
		);

		const p = context();

		assert.equal(await a.pendingLoginCache.save(
			EMAIL,
			{ ...p, pin: '123456', password: PASSWORD },
			PASSWORD,
		), true);

		const id = [...f.states.keys()][0];
		const first = JSON.parse(f.states.get(id).val);

		assert.equal(await a.pendingLoginCache.save(
			EMAIL, p, PASSWORD,
		), true);

		const second = JSON.parse(f.states.get(id).val);

		assert.notEqual(first.iv, second.iv);
		assert.deepEqual(Object.keys(second).sort(), [
			'ciphertext', 'iv', 'tag', 'version',
		]);

		assert.deepEqual(await a.pendingLoginCache.load(
			EMAIL, PASSWORD,
		), p);

		assert.equal(await a.sessionCache.save(
			EMAIL,
			{ ...session(), password: PASSWORD },
		), true);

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
		const a = createDatabaseAuthCache(
			f.adapter(), SECRET, PASSWORD,
		);

		assert.equal(await a.pendingLoginCache.save(
			EMAIL, context(), PASSWORD,
		), true);

		const [id, state] = [...f.states.entries()][0];
		const invalid = { message: 'BLINK_AUTH_CACHE_INVALID' };

		await assert.rejects(a.pendingLoginCache.load(
			EMAIL, 'wrong-password',
		), invalid);

		await assert.rejects(createDatabaseAuthCache(
			f.adapter(),
			'different-controller-secret',
			PASSWORD,
		).pendingLoginCache.load(EMAIL, PASSWORD), invalid);

		f.states.set(
			id.replace('blink.0.', 'blink.1.'),
			state,
		);

		await assert.rejects(createDatabaseAuthCache(
			f.adapter('blink.1'), SECRET, PASSWORD,
		).pendingLoginCache.load(EMAIL, PASSWORD), invalid);

		f.states.set(
			id.replace('.pendingLogin.', '.session.'),
			state,
		);

		await assert.rejects(a.sessionCache.load(EMAIL), invalid);

		const other = 'other@example.invalid';

		assert.equal(await a.pendingLoginCache.load(
			other, PASSWORD,
		), null);

		const before = new Set(f.states.keys());

		assert.equal(await a.pendingLoginCache.save(
			other, context(), PASSWORD,
		), true);

		const otherId = [...f.states.keys()]
			.find(key => !before.has(key));

		assert.ok(otherId);
		f.states.set(otherId, state);

		await assert.rejects(a.pendingLoginCache.load(
			other, PASSWORD,
		), invalid);
	});

	it('rejects tampering and unacknowledged values', async () => {
		const f = fixture();
		const a = createDatabaseAuthCache(
			f.adapter(), SECRET, PASSWORD,
		);

		assert.equal(await a.sessionCache.save(
			EMAIL, session(),
		), true);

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
		const a = createDatabaseAuthCache(
			f.adapter(), SECRET, PASSWORD,
		);

		assert.equal(await a.sessionCache.save(
			EMAIL, session(),
		), true);

		const id = [...f.objects.keys()][0];
		const obj = f.objects.get(id);

		assert.equal(obj.acl.object, 0x600);
		assert.equal(obj.acl.state, 0x600);

		obj.acl.state = 0x664;
		const original = f.states.get(id);

		assert.equal(await a.sessionCache.save(
			EMAIL, session(),
		), false);

		assert.deepEqual(f.states.get(id), original);
	});

	it('rejects invalid credentials and malformed contexts', async () => {
		const f = fixture();

		assert.throws(() => createDatabaseAuthCache(
			f.adapter(), 'short', PASSWORD,
		));

		const a = createDatabaseAuthCache(
			f.adapter(), SECRET, PASSWORD,
		);

		assert.equal(await a.pendingLoginCache.save(
			EMAIL, {}, PASSWORD,
		), false);

		assert.equal(await a.pendingLoginCache.save(
			EMAIL, context(), '',
		), false);

		assert.equal(await a.sessionCache.save(EMAIL, {
			...session(),
			apiHost: 'other.example.invalid',
		}), false);

		assert.equal(f.states.size, 0);
	});

	it('distinguishes database failure from a missing context', async () => {
		const f = fixture();
		const adapter = f.adapter();
		const a = createDatabaseAuthCache(
			adapter, SECRET, PASSWORD,
		);

		assert.equal(await a.pendingLoginCache.load(
			EMAIL, PASSWORD,
		), null);

		adapter.getStateAsync = async () => {
			throw new Error('fixture-private-db-error');
		};

		await assert.rejects(a.pendingLoginCache.load(
			EMAIL, PASSWORD,
		), {
			message: 'BLINK_AUTH_CACHE_UNAVAILABLE',
		});

		assert.equal(await a.pendingLoginCache.clear(EMAIL), false);

		adapter.setStateAsync = async () => {
			throw new Error('fixture-private-db-error');
		};

		assert.equal(await a.sessionCache.save(
			EMAIL, session(),
		), false);
	});
});
