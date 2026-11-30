'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { describe, it } = require('mocha');

const source = fs.readFileSync(
    path.join(__dirname, '../lib/dunlin-live-process.js'),
    'utf8',
);

const session = {
    server: 'immis://example.invalid:443/transaction?client_id=250',
    liveview_token: 'TEST_ONLY_SECRET',
    device_id: 123,
};

function fixture(clock = {}) {
    const calls = [];
    let child;

    const fakeSpawn = (command, args, options) => {
        child = new EventEmitter();
        child.pid = 12345;
        child.exitCode = null;
        child.killed = false;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = signal => {
            child.killed = true;
            child.signal = signal;
            return true;
        };

        calls.push({ command, args, options });
        return child;
    };

    const module = { exports: {} };

    vm.runInNewContext(source, {
        module,
        exports: module.exports,
        __dirname: path.join(__dirname, '../lib'),
        process,
        setTimeout: clock.setTimeout || setTimeout,
        clearTimeout: clock.clearTimeout || clearTimeout,
        require: name =>
            name === 'node:child_process'
                ? { spawn: fakeSpawn }
                : require(name === './dunlin-live-session'
                    ? '../lib/dunlin-live-session'
                    : name),
    }, {
        filename: 'dunlin-live-process.js',
    });

    return {
        start: module.exports.startDunlinLiveProcess,
        calls,
        getChild: () => child,
    };
}

describe('Dunlin IMMI process controller', () => {
    it('rejects invalid ports without starting a process', () => {
        const f = fixture();

        assert.throws(() =>
            f.start(session, 'TEST123456', 80)
        );

        assert.equal(f.calls.length, 0);
    });

    it('creates a protected session and starts the bridge', () => {
        const f = fixture();
        const controller = f.start(session, 'TEST123456', 18099);

        try {
            assert.equal(f.calls.length, 1);
            assert.equal(controller.port, 18099);
            assert.equal(controller.isRunning(), true);

            const call = f.calls[0];
            const sessionFile = call.args[1];
            const root = path.dirname(sessionFile);

            assert.equal(
                fs.statSync(root).mode & 0o777,
                0o700
            );

            assert.equal(
                fs.statSync(sessionFile).mode & 0o777,
                0o600
            );

            assert.equal(
                call.options.env.IMMI_HTTP_HOST,
                '127.0.0.1'
            );

            assert.equal(
                call.options.env.IMMI_START_LIVEVIEW,
                '0'
            );

            assert.ok(
                fs.readFileSync(sessionFile, 'utf8')
                    .includes('TEST_ONLY_SECRET')
            );

            assert.ok(
                !JSON.stringify(controller)
                    .includes('TEST_ONLY_SECRET')
            );
        } finally {
            controller.stop();
            f.getChild().emit('exit', 0);
			f.getChild().emit('close', 0);
        }
    });

    it('stops the child process and cleans temporary files', () => {
        const f = fixture();
        const controller = f.start(session, 'TEST123456', 18100);

        const root = path.dirname(f.calls[0].args[1]);

        assert.equal(fs.existsSync(root), true);

        controller.stop();

        assert.equal(f.getChild().signal, 'SIGTERM');

        f.getChild().exitCode = 0;
        f.getChild().emit('exit', 0);
			f.getChild().emit('close', 0);

        assert.equal(fs.existsSync(root), false);
    });


    it('escalates SIGTERM to SIGKILL after timeout', () => {
        let timeoutCallback;
        let timeoutDelay;
        let cleared = false;

        const f = fixture({
            setTimeout(callback, delay) {
                timeoutCallback = callback;
                timeoutDelay = delay;
                return { unref() {} };
            },
            clearTimeout() {
                cleared = true;
            },
        });

        const controller = f.start(
            session, 'TEST123456', 18102
        );

        const child = f.getChild();
        const signals = [];

        child.kill = signal => {
            signals.push(signal);
            child.killed = true;
            return true;
        };

        const root = path.dirname(f.calls[0].args[1]);

        controller.stop();
        controller.stop();

        assert.deepEqual(signals, ['SIGTERM']);
        assert.equal(timeoutDelay, 3000);
        assert.equal(controller.isRunning(), true);

        timeoutCallback();

        assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);

        child.exitCode = null;
        child.emit('exit', null, 'SIGKILL');
        child.emit('close', null, 'SIGKILL');

        assert.equal(fs.existsSync(root), false);
        assert.equal(cleared, true);
    });


    it('recognizes signal termination with null exitCode', () => {
        const f = fixture();
        const controller = f.start(
            session, 'TEST123456', 18103
        );

        const child = f.getChild();
        const root = path.dirname(f.calls[0].args[1]);

        assert.equal(controller.isRunning(), true);
        assert.equal(fs.existsSync(root), true);

        child.exitCode = null;
        child.emit('exit', null, 'SIGTERM');

        assert.equal(controller.isRunning(), false);
        assert.equal(fs.existsSync(root), true);

        child.emit('close', null, 'SIGTERM');

        assert.equal(controller.isRunning(), false);
        assert.equal(fs.existsSync(root), false);

        controller.stop();

        assert.equal(child.signal, undefined);
    });

    it('cleans session after a process spawn error', () => {
        const f = fixture();
        const controller = f.start(
            session, 'TEST123456', 18104
        );

        const child = f.getChild();
        const root = path.dirname(f.calls[0].args[1]);

        assert.equal(fs.existsSync(root), true);

        // Simulates a child that never received a valid PID.
        child.pid = undefined;
        child.emit('error', new Error('spawn ENOENT'));

        assert.equal(fs.existsSync(root), false);
        assert.equal(controller.isRunning(), false);
    });


    it('handles a child error after PID assignment', () => {
        const f = fixture();
        const controller = f.start(
            session, 'TEST123456', 18105
        );

        const child = f.getChild();
        const root = path.dirname(f.calls[0].args[1]);

        child.emit('error', new Error('simulated process error'));

        assert.equal(child.signal, 'SIGTERM');
        assert.equal(fs.existsSync(root), true);

        child.emit('exit', null, 'SIGTERM');
        assert.equal(controller.isRunning(), false);
        assert.equal(fs.existsSync(root), true);

        child.emit('close', null, 'SIGTERM');
        assert.equal(fs.existsSync(root), false);
    });

    it('cleans resources on close without exit', () => {
        const f = fixture();
        const controller = f.start(
            session, 'TEST123456', 18106
        );

        const child = f.getChild();
        const root = path.dirname(f.calls[0].args[1]);

        assert.equal(fs.existsSync(root), true);

        child.emit('close', 1);

        assert.equal(controller.isRunning(), false);
        assert.equal(fs.existsSync(root), false);

        controller.stop();
    });

    it('does not start a process with an invalid session', () => {
        const f = fixture();

        assert.throws(() =>
            f.start({
                ...session,
                liveview_token: '',
            }, 'TEST123456', 18101)
        );

        assert.equal(f.calls.length, 0);
    });
});
