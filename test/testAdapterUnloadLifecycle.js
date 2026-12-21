'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

const filename = require.resolve('../main');
const localRequire = createRequire(filename);

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-unload-test-'));
    const email = 'fixture@example.invalid';
    const logs = [];
    const states = [];
    const intervals = [];
    const timeouts = [];
    const calls = { archive: 0, mjpeg: 0, poll: 0 };

    const unexpected = () => {
        throw new Error('UNEXPECTED_REAL_CALL');
    };

    class MockAdapter extends EventEmitter {
        constructor() {
            super();
            this.namespace = 'blink.0';
        }
    }

    const mod = { exports: /** @type {any} */ ({}) };

    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module: mod,
        require(name) {
            if (name === '@iobroker/adapter-core') {
                return {
                    Adapter: MockAdapter,
                    getAbsoluteDefaultDataDir: () => dir,
                    getAbsoluteInstanceDataDir: () =>
                        path.join(dir, 'instance'),
                };
            }

            if (name === './lib/instance-directory-conflicts') {
                return {
                    checkHostInstanceResources: async () => [],
                };
            }

            if (name === './lib/blink-api') {
                return {
                    createBlinkApi: () => ({
                        getSession: unexpected,
                        getDevices: unexpected,
                        clearSession: unexpected,
                    }),
                };
            }

            if (name === './lib/mjpeg-server') {
                return { MjpegServer: class {} };
            }

            if (name === './lib/immi-hls-readiness') return class {};
            return localRequire(name);
        },
        Buffer, process, URL, setTimeout, clearTimeout,
    }, { filename });

    const a = mod.exports();

    a.config = {
        email,
        password: 'fixture-password',
        pin: '',
        streamEnabled: true,
        streamToken: 'fixture',
        liveSnapshotEnabled: true,
        cleanupOldSnapshots: false,
    };

    a.log = Object.fromEntries(
        ['info', 'warn', 'debug', 'error'].map(level => [
            level,
            message => logs.push({
                level,
                message,
                unloading: a.isAdapterUnloading2414(),
            }),
        ]),
    );

    a.setState = (...args) => states.push({
        args,
        unloading: a.isAdapterUnloading2414(),
    });

    a.setStateAsync = async (...args) => a.setState(...args);

    a.setInterval = fn => {
        intervals.push(fn);
        return fn;
    };

    a.setTimeout = fn => {
        timeouts.push(fn);
        return fn;
    };

    a.clearInterval = () => {};
    a.clearTimeout = () => {};
    a.adminRuntimeHandler2216 = () => {};
    a.refreshRuntimeDependencies2213 = async () => {};

    a.getObjectViewAsync = async () => ({
        rows: [{
            id: 'system.adapter.blink.0',
            value: {
                _id: 'system.adapter.blink.0',
                type: 'instance',
                common: { enabled: true },
                native: { email },
            },
        }],
    });

    a.initializeHlsDirectory2318 = () => {};
    a.initializeBlinkApi2266 = async () => true;
    a.ensureRootObjects = async () => {};
    a.updateArchiveAvailabilityState = async () => {};
    a.setObjectNotExistsAsync = async () => {};
    a.subscribeStates = () => {};

    a.archiveExistingVideoFiles = async () => {
        calls.archive++;
    };

    a.startMjpegServer = async () => {
        calls.mjpeg++;
    };

    a.stopHlsServer = async () => {};

    a.connectAndPollWithSessionRecovery = async () => {
        calls.poll++;
    };

    a.updateLiveSnapshots = async () => {};
    a.cfg = { email, snapshotDir: dir };
    a.session = { email };

    return {
        a, logs, states, intervals, timeouts, calls,
        unload: () => new Promise(resolve => a.onUnload(resolve)),
        cleanup: () => fs.rmSync(dir, {
            recursive: true,
            force: true,
        }),
    };
}

function pause() {
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();

    return {
        entered: entered.promise,
        release: released.resolve,
        fail: released.reject,
        wait: async () => {
            entered.resolve(undefined);
            return released.promise;
        },
    };
}

function assertQuiet(f) {
    assert.deepEqual(
        f.logs.filter(entry => entry.unloading),
        [],
    );

    assert.deepEqual(
        f.states.filter(entry => entry.unloading),
        [],
    );
}

describe('Adapter unload lifecycle', () => {
    let f;

    beforeEach(() => {
        f = fixture();
    });

    afterEach(() => f.cleanup());

    for (const failed of [false, true]) {
        it(
            `does not resume initial startup after unload (${failed ? 'failure' : 'success'})`,
            async () => {
                const gate = pause();

                f.a.connectAndPollWithSessionRecovery = gate.wait;

                const ready = f.a.onReady();

                await Promise.race([
                    gate.entered,
                    ready.then(() => {
                        throw new Error('INITIAL_POLL_NOT_REACHED');
                    }),
                ]);

                await f.unload();

                if (failed) {
                    gate.fail(
                        new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE'),
                    );
                } else {
                    gate.release(undefined);
                }

                await ready;

                assert.equal(f.intervals.length, 0);
                assert.equal(f.timeouts.length, 0);
                assert.equal(f.calls.archive, 0);
                assert.equal(f.calls.mjpeg, 0);

                assertQuiet(f);
            },
        );
    }

    it('does not report a poll failure after unload', async () => {
        await f.a.onReady();

        const gate = pause();

        f.a.connectAndPollWithSessionRecovery = gate.wait;

        const running = f.intervals[0]();

        await gate.entered;
        await f.unload();

        gate.fail(
            new Error('INSTANCE_ACCOUNT_POLL_UNAVAILABLE'),
        );

        await running;

        assertQuiet(f);
    });

    it('does not reschedule an in-flight snapshot after unload', async () => {
        await f.a.onReady();

        const gate = pause();

        f.a.updateLiveSnapshots = gate.wait;

        const running = f.timeouts[0]();

        await gate.entered;
        await f.unload();

        gate.fail(
            new Error('INSTANCE_ACCOUNT_SNAPSHOT_UNAVAILABLE'),
        );

        await running;

        assert.equal(f.timeouts.length, 1);

        assertQuiet(f);
    });

    it('does not start a poll with a login result returned after unload', async () => {
        const gate = pause();

        f.a.getBlinkSessionSafe = gate.wait;

        f.a.pollOnce = async () => {
            f.calls.poll++;
        };

        const running = f.a.connectAndPollOnce(
            f.a.cfg.email,
            'fixture',
            '',
        ).catch(() => {});

        await gate.entered;

        const previous = f.a.session;

        await f.unload();

        gate.release({
            email: f.a.cfg.email,
            accessToken: 'late',
        });

        await running;

        assert.equal(f.calls.poll, 0);
        assert.equal(f.a.session, previous);
    });

    it('does not attempt further cameras when video sync is interrupted by unload', async () => {
        const gate = pause();

        let requests = 0;

        f.a.isUsableFile = () => false;
        f.a.getLatestLocalClipForCamera = async () => null;

        f.a.requestAccountVideo2309 = async () => {
            requests++;

            if (requests === 1) {
                return gate.wait();
            }

            throw new Error('INSTANCE_ACCOUNT_VIDEO_UNAVAILABLE');
        };

        const running = f.a.syncLatestCloudVideos([
            { id: '101', network_id: '201', name: 'one' },
            { id: '102', network_id: '201', name: 'two' },
        ]);

        await gate.entered;
        await f.unload();

        gate.fail(
            new Error('INSTANCE_ACCOUNT_VIDEO_UNAVAILABLE'),
        );

        await running;

        assert.equal(requests, 1);
        assert.equal(f.a.videoSyncInProgress, false);

        assertQuiet(f);
    });

    it('does not execute callbacks queued before unload', async () => {
        await f.a.onReady();
        let snapshots = 0;
        f.a.updateLiveSnapshots = async () => { snapshots++; };

        await f.unload();
        await f.intervals[0]();
        await f.timeouts[0]();

        assert.equal(f.calls.poll, 1);
        assert.equal(snapshots, 0);
        assert.equal(f.a.pollTimer, null);
        assert.equal(f.a.liveTimer, null);
        assertQuiet(f);
    });

    it('does not publish a late device list after unload', async () => {
        const gate = pause();
        f.a.assertAccountAvailable2303 = async () => {};
        f.a.blinkApi2266.getDevices = gate.wait;

        const running = f.a.pollOnce().catch(error => error);
        await gate.entered;
        await f.unload();
        gate.release({ cameras: [], syncModules: [], accountId: 123 });
        const error = await running;

        assert.equal(error?.message, 'INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
        assertQuiet(f);
    });

    it('releases the real snapshot guard without shutdown warnings', async () => {
        const gate = pause();
        Reflect.deleteProperty(f.a, 'updateLiveSnapshots');
        f.a.camerasById.set('101', { id: '101', network_id: '201' });
        f.a.requestAccountSnapshot2308 = gate.wait;

        const running = f.a.updateLiveSnapshots();
        await gate.entered;
        await f.unload();
        gate.fail(new Error('INSTANCE_ACCOUNT_SNAPSHOT_UNAVAILABLE'));
        await running;

        assert.equal(f.a.liveInProgress, false);
        assertQuiet(f);
    });

    it('does not clear the session cache or retry HTTP 401 after unload', async () => {
        const gate = pause();
        let clears = 0;
        Reflect.deleteProperty(f.a, 'connectAndPollWithSessionRecovery');
        f.a.connectAndPollOnce = gate.wait;
        f.a.blinkApi2266.clearSession = () => { clears++; };

        const running = f.a.connectAndPollWithSessionRecovery(
            f.a.cfg.email, 'fixture', '', 'Poll',
        ).catch(error => error);

        await gate.entered;
        await f.unload();
        gate.fail(new Error('HTTP 401'));
        const error = await running;

        assert.equal(error?.message, 'HTTP 401');
        assert.equal(clears, 0);
        assertQuiet(f);
    });

    it('does not start a poll when PIN removal triggers an adapter restart', async () => {
        const gate = pause();
        f.a.assertAccountAvailable2303 = async () => {};
        f.a.blinkApi2266.getSession = async () => ({ email: f.a.cfg.email });
        f.a.clearStoredPinAfterSuccessfulLogin = gate.wait;
        f.a.pollOnce = async () => { f.calls.poll++; };

        const running = f.a.connectAndPollOnce(
            f.a.cfg.email, 'fixture', '123456',
        ).catch(error => error);

        await gate.entered;
        await f.unload();
        gate.release(undefined);
        const error = await running;

        assert.equal(error?.message, 'INSTANCE_ACCOUNT_POLL_UNAVAILABLE');
        assert.equal(f.calls.poll, 0);
        assertQuiet(f);
    });

    it('preserves one-time HTTP 401 session recovery while running', async () => {
        let attempts = 0;
        let clears = 0;
        Reflect.deleteProperty(f.a, 'connectAndPollWithSessionRecovery');

        f.a.connectAndPollOnce = async () => {
            attempts++;
            if (attempts === 1) throw new Error('HTTP 401');
        };

        f.a.blinkApi2266.clearSession = () => { clears++; };

        await f.a.connectAndPollWithSessionRecovery(
            f.a.cfg.email, 'fixture', '', 'Poll',
        );

        assert.equal(attempts, 2);
        assert.equal(clears, 1);
    });

    function configureImmi() {
        let starts = 0;
        f.a.cfg.hlsBindHost = '127.0.0.1';
        f.a.cfg.hlsPort = 8090;
        f.a.liveStartGeneration.set('101', 1);
        f.a.resolveImmiPlaybackUrl = () => 'fixture-playback';
        f.a.resolveStreamHost = () => '127.0.0.1';

        f.a.hlsServer = {
            listening: true,
            address: () => ({ address: '127.0.0.1', port: 8090 }),
        };

        f.a.startHlsServer = async () => {};
        f.a.immiProcessManager = { stopAll: async () => {} };

        f.a.immiLiveController = {
            start: async () => {
                starts++;
                return { ready: true };
            },
        };

        return {
            starts: () => starts,
            start: () => f.a.startImmiHls(
                '101',
                { serial: 'fixture-serial' },
                { immiSession: { server: 'fixture' } },
            ),
        };
    }

    it('does not spawn IMMI after shutdown starts during HLS setup', async () => {
        const immi = configureImmi();
        const hls = pause();
        const otherBackend = pause();

        f.a.startHlsServer = hls.wait;
        f.a.dunlinProcessManager2191 = {
            stopAll: otherBackend.wait,
        };

        const starting = immi.start().catch(error => error);
        await hls.entered;

        const unloading = f.unload();
        await otherBackend.entered;

        let result;

        try {
            hls.release(undefined);
            result = await starting;
        } finally {
            otherBackend.release(undefined);
            await unloading;
        }

        assert.equal(immi.starts(), 0);
        assert.equal(result?.message, 'IMMI_START_CANCELLED');
    });

    it('does not spawn IMMI after the start generation is invalidated during HLS setup', async () => {
        const immi = configureImmi();
        const hls = pause();

        f.a.startHlsServer = hls.wait;

        const starting = immi.start().catch(error => error);

        await hls.entered;

        f.a.liveStartGeneration.set('101', 2);
        hls.release(undefined);

        const result = await starting;

        assert.equal(immi.starts(), 0);
        assert.equal(result?.message, 'IMMI_START_CANCELLED');
    });

    it('does not return playback readiness for an invalidated IMMI generation', async () => {
        const immi = configureImmi();
        const ready = pause();

        f.a.immiLiveController.start = ready.wait;

        const starting = immi.start().catch(error => error);

        await ready.entered;

        f.a.liveStartGeneration.set('101', 2);
        ready.release({ ready: true });

        const result = await starting;

        assert.equal(result?.message, 'IMMI_START_CANCELLED');
    });

    it('still starts IMMI after normal HLS setup', async () => {
        const immi = configureImmi();

        assert.equal(await immi.start(), 'fixture-playback');
        assert.equal(immi.starts(), 1);
    });


    it('does not start polling or streaming after authentication reset', async () => {
        f.a.initializeBlinkApi2266 = async () => false;

        await f.a.onReady();

        assert.equal(f.calls.poll, 0);
        assert.equal(f.calls.archive, 0);
        assert.equal(f.calls.mjpeg, 0);
        assert.equal(f.intervals.length, 0);
        assert.equal(f.timeouts.length, 0);
    });

    it('does not start polling or streaming when authentication reset fails', async () => {
        f.a.config.resetAuthCache = true;

        f.a.initializeBlinkApi2266 = async () => {
            throw new Error('BLINK_AUTH_RESET_FAILED');
        };

        await f.a.onReady();

        assert.equal(f.calls.poll, 0);
        assert.equal(f.calls.archive, 0);
        assert.equal(f.calls.mjpeg, 0);
        assert.equal(f.intervals.length, 0);
        assert.equal(f.timeouts.length, 0);

        assert.ok(f.logs.some(entry =>
            entry.level === 'error' &&
            entry.message ===
                'Blink authentication reset could not be completed. No login attempted.'
        ));
    });

    it('preserves normal startup and snapshot scheduling', async () => {
        await f.a.onReady();

        assert.equal(f.calls.archive, 1);
        assert.equal(f.calls.mjpeg, 1);
        assert.equal(f.intervals.length, 1);
        assert.equal(f.timeouts.length, 1);

        await f.timeouts[0]();

        assert.equal(f.timeouts.length, 2);

        await f.intervals[0]();

        assert.equal(f.calls.poll, 2);
    });

    it('still reports real startup and polling failures while running', async () => {
        f.a.connectAndPollWithSessionRecovery = async () => {
            throw new Error('FIXTURE_FAILURE');
        };

        await f.a.onReady();

        assert.equal(f.intervals.length, 1);

        await f.intervals[0]();

        assert.ok(f.logs.some(entry =>
            entry.level === 'error' &&
            entry.message === 'Initial connect/poll failed: FIXTURE_FAILURE',
        ));

        assert.ok(f.logs.some(entry =>
            entry.level === 'warn' &&
            entry.message === 'Poll error: FIXTURE_FAILURE',
        ));
    });
});
