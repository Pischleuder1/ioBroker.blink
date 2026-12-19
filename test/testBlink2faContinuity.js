'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const EMAIL = 'fixture@example.invalid';
const PASSWORD = 'fixture-password';
const PIN = '123456';
const callback =
    'https://applinks.blink.com/signin/callback?code=fixture-code';

function memoryCache() {
    const entries = new Map();

    return {
        load: key => entries.has(key)
            ? JSON.parse(entries.get(key))
            : null,

        save: (key, value) => {
            entries.set(key, JSON.stringify(value));
            return true;
        },

        clear: key => entries.delete(key),
    };
}

function fixture(challengeStatus = 202) {
    const sessionCache = memoryCache();
    const pendingLoginCache = memoryCache();
    const requests = [];

    const fakeHttps = {
        request(options, respond) {
            const req = /** @type {any} */ (new EventEmitter());
            let body = '';

            req.setTimeout = () => req;

            req.write = data => {
                body += String(data);
            };

            req.end = () => {
                const url = new URL(
                    options.path,
                    'https://' + options.hostname,
                );

                const route =
                    options.method + ' ' + url.pathname;

                requests.push(route);

                const step = steps.shift();

                assert.ok(step, 'Unexpected request: ' + route);

                assert.equal(
                    route,
                    step[0],
                    'OAuth request sequence',
                );

                const [status, headers, content] = step[1](
                    url,
                    options,
                    new URLSearchParams(body),
                );

                const res = /** @type {any} */ (new EventEmitter());

                res.statusCode = status;
                res.headers = headers;

                respond(res);

                res.emit(
                    'data',
                    Buffer.from(content || ''),
                );

                res.emit('end');
            };

            return req;
        },
    };

    let challenge;
    let hardwareId;

    /** @type {Array<[string, (url: URL, options: {headers: Record<string, string>}, form: URLSearchParams) => [number, Record<string, string | string[]>, string]]>} */
    const steps = [
        ['GET /oauth/v2/authorize', url => {
            challenge = url.searchParams.get('code_challenge');
            hardwareId = url.searchParams.get('hardware_id');

            assert.ok(challenge && hardwareId);

            return [
                302,
                {
                    location: '/oauth/v2/signin',
                    'set-cookie': ['flow=first; Path=/'],
                },
                '',
            ];
        }],

        ['GET /oauth/v2/signin', (_url, options) => {
            assert.match(options.headers.Cookie, /flow=first/);

            return [
                200,
                {},
                '<script id="oauth-args" type="application/json">{"csrf-token":"fixture-csrf"}</script>',
            ];
        }],

        ['POST /oauth/v2/signin', (_url, options, form) => {
            assert.equal(form.get('username'), EMAIL);
            assert.equal(form.get('password'), PASSWORD);
            assert.equal(form.get('csrf-token'), 'fixture-csrf');
            assert.match(options.headers.Cookie, /flow=first/);

            if (challengeStatus === 302) {
                return [302, { location: callback }, ''];
            }

            return [
                challengeStatus,
                { 'set-cookie': ['tsv=pending; Path=/'] },
                JSON.stringify({
                    tsv_state: 'sms',
                    tsv_methods: ['sms'],
                    next_time_in_secs: 60,
                }),
            ];
        }],
    ];

    if (challengeStatus !== 302) {
        steps.push([
            'POST /oauth/v2/2fa/verify',
            (_url, options, form) => {
                assert.equal(form.get('2fa_code'), PIN);
                assert.equal(form.get('csrf-token'), 'fixture-csrf');

                assert.match(options.headers.Cookie, /flow=first/);
                assert.match(options.headers.Cookie, /tsv=pending/);

                return [302, { location: callback }, ''];
            },
        ]);
    }

    steps.push(
        ['POST /oauth/token', (_url, _options, form) => {
            assert.equal(form.get('code'), 'fixture-code');
            assert.equal(form.get('hardware_id'), hardwareId);

            assert.equal(
                crypto.createHash('sha256')
                    .update(form.get('code_verifier') || '')
                    .digest('base64url'),
                challenge,
            );

            return [
                200,
                {},
                JSON.stringify({
                    access_token: 'fixture-access',
                    refresh_token: 'fixture-refresh',
                    expires_in: 3600,
                }),
            ];
        }],

        ['GET /api/v1/users/tier_info', () => [
            200,
            {},
            '{"tier":"fixture"}',
        ]],
    );

    function client() {
        const filename = require.resolve('../lib/blink-api');
        const mod = { exports: /** @type {any} */ ({}) };

        vm.runInNewContext(
            fs.readFileSync(filename, 'utf8'),
            {
                module: mod,

                require(name) {
                    if (
                        name === 'node:https' ||
                        name === 'https'
                    ) {
                        return fakeHttps;
                    }

                    assert.ok([
                        'node:timers/promises',
                        'node:zlib',
                        'node:crypto',
                        'node:fs',
                        'node:path',
                        'node:url',
                    ].includes(name), 'Unexpected module: ' + name);

                    return require(name);
                },

                Buffer,
                URL,
                process,
                setTimeout,
                clearTimeout,
            },
            { filename },
        );

        return mod.exports.createBlinkApi({
            sessionCache,
            pendingLoginCache,
        });
    }

    return { client, requests, steps, sessionCache, pendingLoginCache };
}

describe('Blink 2FA session continuity', () => {
    it('supports ordinary login without 2FA and reuses a valid session', async () => {
        const f = fixture(302);

        const session = await f.client().getSession(
            EMAIL, PASSWORD, '',
        );

        assert.equal(session.accessToken, 'fixture-access');
        assert.equal(f.steps.length, 0);

        const before = f.requests.length;

        const cached = await f.client().getSession(
            EMAIL, PASSWORD, '',
        );

        assert.equal(cached.accessToken, session.accessToken);
        assert.equal(f.requests.length, before);
    });

    it('rejects a stale PIN without a matching OAuth context', async function () {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            /No matching Blink 2FA context exists/,
        );

        assert.strictEqual(f.requests.length, 0);
        assert.strictEqual(f.pendingLoginCache.load(EMAIL), null);
    });


    it('requests a first 2FA challenge if the PIN is missing', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        assert.equal(f.requests.length, 3);
    });

    it('does not request another challenge after a restart without PIN', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        assert.equal(f.requests.length, 3);
    });

    it('removes the pending context after successful verification', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        const saved = f.pendingLoginCache.load(EMAIL);

        assert.ok(saved);
        assert.equal(Object.hasOwn(saved, 'password'), false);
        assert.equal(Object.hasOwn(saved, 'pin'), false);

        await f.client().getSession(EMAIL, PASSWORD, PIN);

        assert.equal(f.pendingLoginCache.load(EMAIL), null);
    });

    it('never sends a second sign-in when verification fails', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        f.steps[0] = [
            'POST /oauth/v2/2fa/verify',
            () => [400, {}, '{}'],
        ];

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            { code: 'NEED_2FA' },
        );

        assert.equal(f.requests.length, 4);

        assert.equal(
            f.requests.filter(r => r === 'POST /oauth/v2/signin').length,
            1,
        );
    });

    it('does not continue a fresh 2FA challenge returned by verification', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        f.steps[0] = [
            'POST /oauth/v2/2fa/verify',
            () => [202, {}, '{"tsv_state":"sms"}'],
        ];

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            { code: 'NEED_2FA' },
        );

        assert.equal(f.requests.length, 4);
    });

    it('discards an expired context without reusing its PIN', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        const saved = f.pendingLoginCache.load(EMAIL);

        saved.createdAt = Date.now() - 11 * 60 * 1000;

        f.pendingLoginCache.save(EMAIL, saved);

        const fresh = fixture();

        f.steps.splice(0, f.steps.length, ...fresh.steps);

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            { code: 'NEED_2FA' },
        );

        assert.equal(f.requests.length, 6);

        assert.equal(
            f.requests.filter(r => r === 'POST /oauth/v2/2fa/verify').length,
            0,
        );
    });

    it('retains the verification rate limit across client restarts', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        f.steps[0] = ['POST /oauth/v2/2fa/verify', () => [
            429,
            {},
            '{"error_cause":"2fa_rate_limit_exceeded","next_time_in_secs":120}',
        ]];

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            { code: 'BLINK_2FA_RATE_LIMIT' },
        );

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            { code: 'BLINK_2FA_RATE_LIMIT' },
        );

        assert.equal(f.requests.length, 4);
    });

    for (const status of [202, 412]) {
        it('resumes the original OAuth challenge after restart: HTTP ' + status, async () => {
            const f = fixture(status);

            await assert.rejects(
                f.client().getSession(EMAIL, PASSWORD, ''),
                { code: 'NEED_2FA' },
            );

            const session = await f.client().getSession(
                EMAIL, PASSWORD, PIN,
            );

            assert.equal(session.accessToken, 'fixture-access');
            assert.equal(f.steps.length, 0);

            assert.equal(
                f.requests.filter(
                    r => r === 'POST /oauth/v2/signin',
                ).length,
                1,
            );
        });
    }
});


describe('Blink authentication cache failure handling', () => {
    it('stops when pending context cannot be saved', async () => {
        const f = fixture();

        f.pendingLoginCache.save = () => false;

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD),
            {
                code: 'NEED_2FA',
                message: /could not be saved securely/,
            },
        );

        assert.equal(f.requests.length, 3);
    });

    it('sanitizes exceptions during pending context storage', async () => {
        const f = fixture();

        f.pendingLoginCache.save = () => {
            throw new Error('fixture-private-storage-error');
        };

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD),
            {
                code: 'NEED_2FA',
                message: /could not be saved securely/,
            },
        );

        assert.equal(f.requests.length, 3);
    });

    it('does not contact Blink when pending context loading fails', async () => {
        const f = fixture();

        f.pendingLoginCache.load = () => {
            throw new Error('fixture-private-read-error');
        };

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            {
                code: 'NEED_2FA',
                message: /could not be loaded securely/,
            },
        );

        assert.equal(f.requests.length, 0);
    });

    it('stops when an expired context cannot be removed', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        const saved = f.pendingLoginCache.load(EMAIL);
        saved.createdAt = Date.now() - 11 * 60 * 1000;

        f.pendingLoginCache.save(EMAIL, saved);
        f.pendingLoginCache.clear = () => false;

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            {
                code: 'NEED_2FA',
                message: /could not be removed/,
            },
        );

        assert.equal(f.requests.length, 3);
    });

    it('stops token exchange when verified context cannot be removed', async () => {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        f.pendingLoginCache.clear = () => false;

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            {
                code: 'NEED_2FA',
                message: /could not be removed securely/,
            },
        );

        assert.equal(f.requests.length, 4);
        assert.equal(
            f.requests.includes('POST /oauth/token'),
            false,
        );
    });

    it('awaits asynchronous pending context storage', async () => {
        const f = fixture();

        const original = f.pendingLoginCache.save;
        let completed = false;

        Object.assign(f.pendingLoginCache, {
            save: async (email, value) => {
                await new Promise(resolve => setTimeout(resolve, 10));
                completed = true;
                return original(email, value);
            },
        });

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        assert.equal(completed, true);
        assert.ok(f.pendingLoginCache.load(EMAIL));
        assert.equal(f.requests.length, 3);
    });

    it('resumes authentication using asynchronous caches', async () => {
        const f = fixture();

        for (const cache of [
            f.sessionCache,
            f.pendingLoginCache,
        ]) {
            const original = { ...cache };

            Object.assign(cache, {
                load: async email => original.load(email),
                save: async (email, value) =>
                    original.save(email, value),
                clear: async email => original.clear(email),
            });
        }

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, ''),
            { code: 'NEED_2FA' },
        );

        const session = await f.client().getSession(
            EMAIL, PASSWORD, PIN,
        );

        assert.equal(session.accessToken, 'fixture-access');
        assert.equal(f.steps.length, 0);

        const before = f.requests.length;

        const cached = await f.client().getSession(
            EMAIL, PASSWORD, '',
        );

        assert.equal(cached.accessToken, session.accessToken);
        assert.equal(f.requests.length, before);

        assert.equal(
            await f.pendingLoginCache.load(EMAIL),
            null,
        );
    });

    it('does not continue when asynchronous context storage rejects', async () => {
        const f = fixture();

        Object.assign(f.pendingLoginCache, {
            save: async () => {
                throw new Error('fixture-private-db-error');
            },
        });

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD),
            {
                code: 'NEED_2FA',
                message: /could not be saved securely/,
            },
        );

        assert.equal(f.requests.length, 3);
    });
});


describe('Blink verification restart protection', function () {
    it('blocks PIN replay after a previous verification attempt', async function () {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD),
        );

        const pending = f.pendingLoginCache.load(EMAIL);
        assert.ok(pending);

        pending.verificationStarted = true;
        f.pendingLoginCache.save(EMAIL, pending);

        const before = f.requests.length;

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            /verification was already attempted/,
        );

        assert.strictEqual(f.requests.length, before);
    });

    it('blocks PIN replay even when the previous context has expired', async function () {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD),
        );

        const pending = f.pendingLoginCache.load(EMAIL);
        assert.ok(pending);

        pending.verificationStarted = true;
        pending.createdAt = Date.now() - 60 * 60 * 1000;

        f.pendingLoginCache.save(EMAIL, pending);

        const before = f.requests.length;

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            /verification was already attempted/,
        );

        assert.strictEqual(f.requests.length, before);
    });

    it('does not submit a PIN when the verification marker cannot be saved', async function () {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD),
        );

        const before = f.requests.length;

        f.pendingLoginCache.save = () => false;

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            /could not be saved securely/,
        );

        assert.strictEqual(f.requests.length, before);
    });

    it('does not repeat verification after context removal fails', async function () {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD),
        );

        f.pendingLoginCache.clear = () => false;

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            /could not be removed securely/,
        );

        const pending = f.pendingLoginCache.load(EMAIL);

        assert.ok(pending);
        assert.strictEqual(pending.verificationStarted, true);

        const before = f.requests.length;

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD, PIN),
            /verification was already attempted/,
        );

        assert.strictEqual(f.requests.length, before);
    });
});


describe('Blink concurrent authentication protection', function () {
    it('requests only one challenge for concurrent session requests', async function () {
        const f = fixture();
        const client = f.client();

        const results = await Promise.allSettled([
            client.getSession(EMAIL, PASSWORD),
            client.getSession(EMAIL, PASSWORD),
            client.getSession(EMAIL, PASSWORD),
        ]);

        assert.ok(results.every(result => result.status === 'rejected'));
        assert.strictEqual(f.requests.length, 3);
        assert.ok(f.pendingLoginCache.load(EMAIL));
    });

    it('performs only one verification for concurrent PIN submissions', async function () {
        const f = fixture();

        await assert.rejects(
            f.client().getSession(EMAIL, PASSWORD),
        );

        const client = f.client();

        const results = await Promise.all([
            client.getSession(EMAIL, PASSWORD, PIN),
            client.getSession(EMAIL, PASSWORD, PIN),
            client.getSession(EMAIL, PASSWORD, PIN),
        ]);

        assert.strictEqual(f.requests.length, 6);
        assert.deepStrictEqual(results[0], results[1]);
        assert.deepStrictEqual(results[0], results[2]);
        assert.strictEqual(f.pendingLoginCache.load(EMAIL), null);
    });

    it('releases the authentication lock after a rejected request', async function () {
        const f = fixture();
        const client = f.client();

        await assert.rejects(
            client.getSession(EMAIL, PASSWORD),
        );

        assert.strictEqual(f.requests.length, 3);

        await client.getSession(EMAIL, PASSWORD, PIN);

        assert.strictEqual(f.requests.length, 6);
        assert.strictEqual(f.pendingLoginCache.load(EMAIL), null);
    });
});
