'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createInstanceSessionCache } = require('../lib/instance-session-cache');
const { createPendingLoginCache } = require('../lib/instance-pending-login-cache');
const { resolveInstancePaths } = require('../lib/instance-paths');

const EMAIL = 'test@example.invalid';
const PASSWORD = 'fixture-password-only';
const SECRET = 'fixture-controller-secret-only';

function context() {
    return {
        createdAt: Date.now(),
        yesr: { flow: 'fixture-private-cookie' },
        csrfToken: 'fixture-private-csrf',
        signinPath: '/oauth/v2/signin',
        hardwareId: 'fixture-hardware-id',
        verifier: 'V'.repeat(43),
        step3location: '',
        retryAt: Date.now() + 120000,
    };
}

const describeLinux =
    process.platform === 'linux'
        ? describe
        : describe.skip;

describeLinux('Encrypted pending Blink login cache', () => {
    let root;
    let paths;
    let raw;
    let cache;

    function instance(namespace) {
        return resolveInstancePaths(namespace, {}, {
            getAbsoluteDefaultDataDir: () => root,
            getAbsoluteInstanceDataDir: name => path.join(root, name),
        });
    }

    function filename(email = EMAIL) {
        return path.join(
            root,
            'blink.0',
            'pending-login-cache',
            crypto.createHash('sha256').update(email).digest('hex') + '.json',
        );
    }

    beforeEach(() => {
        root = fs.realpathSync(
            fs.mkdtempSync(path.join(os.tmpdir(), 'blink-pending-test-')),
        );

        paths = instance('blink.0');
        raw = createInstanceSessionCache(paths, 'pending-login');
        cache = createPendingLoginCache(paths, SECRET);
    });

    afterEach(() => fs.rmSync(root, {
        force: true,
        recursive: true,
    }));

    it('restores a context after recreation using an encrypted private file', () => {
        const state = context();

        assert.equal(cache.save(EMAIL, state, PASSWORD), true);

        assert.deepEqual(
            createPendingLoginCache(paths, SECRET).load(EMAIL, PASSWORD),
            state,
        );

        assert.equal(fs.statSync(filename()).mode & 0o777, 0o600);

        assert.equal(
            fs.statSync(path.dirname(filename())).mode & 0o777,
            0o700,
        );

        const onDisk = fs.readFileSync(filename(), 'utf8');

        for (const secret of [
            EMAIL,
            PASSWORD,
            SECRET,
            state.yesr.flow,
            state.csrfToken,
            state.verifier,
        ]) {
            assert.equal(onDisk.includes(secret), false);
        }

        assert.deepEqual(
            Object.keys(JSON.parse(onDisk)).sort(),
            ['ciphertext', 'iv', 'tag', 'version'],
        );
    });

    it('uses a fresh nonce and excludes extra credential properties', () => {
        const state = {
            ...context(),
            pin: '123456',
            password: PASSWORD,
        };

        assert.equal(cache.save(EMAIL, state, PASSWORD), true);

        const first = raw.load(EMAIL);
        assert.ok(first);

        assert.equal(cache.save(EMAIL, state, PASSWORD), true);

        const second = raw.load(EMAIL);
        assert.ok(second);

        assert.notEqual(second.iv, first.iv);

        const decoded = cache.load(EMAIL, PASSWORD);
        assert.ok(decoded);

        assert.equal(Object.hasOwn(decoded, 'pin'), false);
        assert.equal(Object.hasOwn(decoded, 'password'), false);
    });

    it('binds context to its account, credential, controller and instance', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        assert.equal(cache.load(EMAIL, 'wrong-password'), null);

        assert.equal(
            createPendingLoginCache(paths, 'different-controller-secret')
                .load(EMAIL, PASSWORD),
            null,
        );

        const envelope = raw.load(EMAIL);
        assert.ok(envelope);

        const other = 'other@example.invalid';

        assert.equal(raw.save(other, envelope), true);
        assert.equal(cache.load(other, PASSWORD), null);

        const otherPaths = instance('blink.1');

        const otherRaw = createInstanceSessionCache(
            otherPaths,
            'pending-login',
        );

        assert.equal(otherRaw.save(EMAIL, envelope), true);

        assert.equal(
            createPendingLoginCache(otherPaths, SECRET).load(EMAIL, PASSWORD),
            null,
        );
    });

    it('rejects tampered encrypted content', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        const envelope = raw.load(EMAIL);
        assert.ok(envelope);

        const bytes = Buffer.from(envelope.ciphertext, 'base64');

        bytes[0] ^= 1;

        envelope.ciphertext = bytes.toString('base64');

        assert.equal(raw.save(EMAIL, envelope), true);
        assert.equal(cache.load(EMAIL, PASSWORD), null);
    });

    it('keeps the existing session cache independent', () => {
        const sessions = createInstanceSessionCache(paths);

        const session = {
            accessToken: 'fixture-access-token',
        };

        assert.equal(sessions.save(EMAIL, session), true);
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);
        assert.deepEqual(sessions.load(EMAIL), session);

        assert.equal(cache.clear(EMAIL), true);
        assert.equal(cache.load(EMAIL, PASSWORD), null);
        assert.deepEqual(sessions.load(EMAIL), session);

        assert.equal(fs.existsSync(filename()), false);
    });

    it('refuses symlink and hardlink cache files without touching their targets', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        const target = path.join(root, 'unrelated.txt');

        fs.writeFileSync(target, 'protected', { mode: 0o600 });

        fs.unlinkSync(filename());
        fs.symlinkSync(target, filename());

        assert.equal(cache.load(EMAIL, PASSWORD), null);
        assert.equal(cache.save(EMAIL, context(), PASSWORD), false);
        assert.equal(cache.clear(EMAIL), false);
        assert.equal(fs.readFileSync(target, 'utf8'), 'protected');

        fs.unlinkSync(filename());
        fs.linkSync(target, filename());

        assert.equal(cache.load(EMAIL, PASSWORD), null);
        assert.equal(cache.save(EMAIL, context(), PASSWORD), false);
        assert.equal(cache.clear(EMAIL), false);
        assert.equal(fs.readFileSync(target, 'utf8'), 'protected');
    });

    it('refuses a symlink replacing the pending cache directory', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        const directory = path.dirname(filename());
        const moved = directory + '-moved';

        fs.renameSync(directory, moved);
        fs.symlinkSync(moved, directory);

        assert.equal(cache.load(EMAIL, PASSWORD), null);
        assert.equal(cache.save(EMAIL, context(), PASSWORD), false);
        assert.equal(cache.clear(EMAIL), false);
    });

    it('rejects invalid credentials, malformed contexts and weak controller secrets', () => {
        assert.throws(
            () => createPendingLoginCache(paths, ''),
            /INVALID_PENDING_LOGIN_SECRET/,
        );

        assert.equal(cache.save(EMAIL, context(), ''), false);

        assert.equal(
            cache.save(EMAIL, {
                ...context(),
                verifier: 'invalid',
            }, PASSWORD),
            false,
        );

        assert.equal(
            cache.save(EMAIL, {
                ...context(),
                signinPath: '//example.invalid/',
            }, PASSWORD),
            false,
        );

        assert.equal(
            cache.save(EMAIL, {
                ...context(),
                csrfToken: 'x'.repeat(70000),
            }, PASSWORD),
            false,
        );

        assert.equal(cache.load(EMAIL, PASSWORD), null);
    });

    it('distinguishes missing contexts from invalid contexts', () => {
        assert.equal(cache.loadStrict(EMAIL, PASSWORD), null);

        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        assert.ok(cache.loadStrict(EMAIL, PASSWORD));

        assert.equal(cache.clear(EMAIL), true);

        assert.equal(cache.loadStrict(EMAIL, PASSWORD), null);
    });

    it('reports incorrect credentials in strict mode', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        assert.throws(
            () => cache.loadStrict(EMAIL, 'wrong-password'),
            /PENDING_LOGIN_CACHE_READ_FAILED/,
        );

        assert.equal(cache.load(EMAIL, 'wrong-password'), null);
    });

    it('reports malformed cache files in strict mode', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        fs.writeFileSync(filename(), '{invalid-json');

        assert.throws(
            () => cache.loadStrict(EMAIL, PASSWORD),
            /PENDING_LOGIN_CACHE_READ_FAILED/,
        );

        assert.equal(cache.load(EMAIL, PASSWORD), null);
    });

    it('reports tampered ciphertext in strict mode', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        const envelope = raw.load(EMAIL);
        assert.ok(envelope);

        const bytes = Buffer.from(envelope.ciphertext, 'base64');
        bytes[0] ^= 1;
        envelope.ciphertext = bytes.toString('base64');

        assert.equal(raw.save(EMAIL, envelope), true);

        assert.throws(
            () => cache.loadStrict(EMAIL, PASSWORD),
            /PENDING_LOGIN_CACHE_READ_FAILED/,
        );
    });

    it('reports unsafe file permissions in strict mode', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        fs.chmodSync(filename(), 0o644);

        assert.throws(
            () => cache.loadStrict(EMAIL, PASSWORD),
            /PENDING_LOGIN_CACHE_READ_FAILED/,
        );

        assert.equal(cache.load(EMAIL, PASSWORD), null);
    });

    it('reports symbolic links in strict mode', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        const target = path.join(root, 'strict-target.txt');

        fs.writeFileSync(target, 'protected', { mode: 0o600 });

        fs.unlinkSync(filename());
        fs.symlinkSync(target, filename());

        assert.throws(
            () => cache.loadStrict(EMAIL, PASSWORD),
            /PENDING_LOGIN_CACHE_READ_FAILED/,
        );

        assert.equal(fs.readFileSync(target, 'utf8'), 'protected');
    });

    it('reports unsafe cache directories in strict mode', () => {
        assert.equal(cache.save(EMAIL, context(), PASSWORD), true);

        fs.chmodSync(path.dirname(filename()), 0o755);

        assert.throws(
            () => cache.loadStrict(EMAIL, PASSWORD),
            /PENDING_LOGIN_CACHE_READ_FAILED/,
        );
    });

});
