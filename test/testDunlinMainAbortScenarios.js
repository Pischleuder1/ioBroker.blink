'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;

let AdapterFactory;
const pendingStarts = [];

function deferred() {
    let resolve;
    const promise = new Promise(done => {
        resolve = done;
    });
    return { promise, resolve };
}

try {
    Module._load = function (request, parent, isMain) {
        if (request === '@iobroker/adapter-core') {
            return {
                Adapter: class {
                    constructor() {}
                    on() { return this; }
                },
            };
        }

        if (request === './lib/dunlin-live-orchestrator') {
            return {
                startDunlinImmiLive: ({ signal, cameraId }) => {
                    const entered = pendingStarts.find(
                        item => item.cameraId === cameraId
                    );

                    if (entered) {
                        entered.signal = signal;
                        entered.ready.resolve();
                    }

                    return new Promise((resolve, reject) => {
                        const abort = () => {
                            const error = new Error(
                                'Simulated Dunlin abort'
                            );
                            error.code = 'DUNLIN_START_CANCELLED';
                            reject(error);
                        };

                        if (signal.aborted) {
                            abort();
                        } else {
                            signal.addEventListener(
                                'abort',
                                abort,
                                { once: true }
                            );
                        }
                    });
                },
            };
        }

        return originalLoad.call(this, request, parent, isMain);
    };

    const mainPath = require.resolve('../main.js');
    const previous = require.cache[mainPath];

    delete require.cache[mainPath];

    try {
        AdapterFactory = require('../main.js');
    } finally {
        delete require.cache[mainPath];
        if (previous) {
            require.cache[mainPath] = previous;
        }
    }
} finally {
    Module._load = originalLoad;
}

function createAdapter() {
    const adapter = AdapterFactory();

    adapter.cfg = {
        dunlinLiveViewEnabled: true,
        streamToken: 'test-token-only',
        hlsPort: 8090,
    };

    adapter.getStateAsync = async id => {
        if (id === 'info.account_id') {
            return { val: 123, ack: true };
        }
        return { val: false, ack: true };
    };

    adapter.setRealLiveStates = async () => {};
    adapter.startHlsServer = async () => {};
    adapter.resolveStreamHost = () => '127.0.0.1';

    adapter.mjpegServer = {
        streamUrl: id =>
            `http://127.0.0.1/mock-mjpeg/${id}`,
    };

    adapter.fallbackCalls = [];

    adapter.requestLive = id => {
        adapter.fallbackCalls.push(id);
    };

    // Der Wiedergabetimer wird nicht benötigt.
    adapter.setTimeout = () => ({ playbackTimer: true });

    adapter.log = {
        debug() {},
        info() {},
        warn() {},
        error() {},
    };

    return adapter;
}

function addCamera(adapter, devId, cameraId) {
    adapter.camerasById.set(devId, {
        id: cameraId,
        network_id: 456,
        device_type: 'dunlin_camera',
        liveViewCapable: false,
        apiType: 'owl',
        serial: `TESTSERIAL${cameraId}`,
        name: devId,
    });

    const item = {
        cameraId,
        ready: deferred(),
        signal: null,
    };

    pendingStarts.push(item);
    return item;
}

describe('Dunlin main abort scenarios', function () {
    beforeEach(function () {
        pendingStarts.length = 0;
    });

    it('uses MJPEG fallback after startup timeout', async function () {
        const originalSetTimeout = global.setTimeout;
        let timeoutCallback;

        global.setTimeout = function (callback, delay, ...args) {
            if (delay === 20000) {
                timeoutCallback = callback;
                return { simulatedStartupTimer: true };
            }
            return originalSetTimeout(callback, delay, ...args);
        };

        try {
            const adapter = createAdapter();
            const devId = 'timeout-camera';
            const item = addCamera(adapter, devId, 789);

            const operation = adapter.startRealLive(devId);

            await item.ready.promise;

            assert.equal(typeof timeoutCallback, 'function');
            assert.equal(item.signal.aborted, false);

            timeoutCallback();

            await operation;

            assert.equal(item.signal.aborted, true);
            assert.deepEqual(adapter.fallbackCalls, [devId]);

            assert.equal(
                adapter.liveSessions.get(devId)?.backend,
                'mjpeg_fallback'
            );

            assert.equal(
                adapter.liveStartAbortControllers.size,
                0
            );

            await adapter.stopRealLive(devId, 'manual');
        } finally {
            global.setTimeout = originalSetTimeout;
        }
    });

    it('does not start MJPEG after manual cancellation', async function () {
        const adapter = createAdapter();
        const devId = 'manual-camera';
        const item = addCamera(adapter, devId, 790);

        const operation = adapter.startRealLive(devId);

        await item.ready.promise;

        await adapter.stopRealLive(devId, 'manual');
        await operation;

        assert.equal(item.signal.aborted, true);
        assert.equal(adapter.fallbackCalls.length, 0);
        assert.equal(adapter.liveSessions.has(devId), false);
        assert.equal(adapter.liveProcesses.has(devId), false);
        assert.equal(
            adapter.liveStartAbortControllers.size,
            0
        );
    });

    it('keeps another camera running when one is cancelled', async function () {
        const adapter = createAdapter();

        const first = addCamera(adapter, 'camera-a', 791);
        const second = addCamera(adapter, 'camera-b', 792);

        const firstOperation =
            adapter.startRealLive('camera-a');

        const secondOperation =
            adapter.startRealLive('camera-b');

        await Promise.all([
            first.ready.promise,
            second.ready.promise,
        ]);

        assert.equal(
            adapter.liveStartAbortControllers.size,
            2
        );

        await adapter.stopRealLive('camera-a', 'manual');

        assert.equal(first.signal.aborted, true);
        assert.equal(second.signal.aborted, false);

        await firstOperation;

        assert.equal(
            adapter.liveStartAbortControllers.has('camera-b'),
            true
        );

        await adapter.stopRealLive('camera-b', 'manual');
        await secondOperation;

        assert.equal(second.signal.aborted, true);
        assert.equal(adapter.liveSessions.size, 0);
        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(
            adapter.liveStartAbortControllers.size,
            0
        );
        assert.equal(adapter.fallbackCalls.length, 0);
    });
});
