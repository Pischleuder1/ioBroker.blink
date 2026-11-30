'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
let AdapterFactory;

const observedSignals = [];
const waiting = [];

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
                startDunlinImmiLive: ({ signal }) => {
                    observedSignals.push(signal);

                    const entered = waiting.shift();
                    if (entered) {
                        entered.resolve();
                    }

                    return new Promise((resolve, reject) => {
                        const cancel = () => {
                            const error = new Error(
                                'Simulated Dunlin abort'
                            );
                            error.code = 'DUNLIN_START_CANCELLED';
                            reject(error);
                        };

                        if (signal.aborted) {
                            cancel();
                        } else {
                            signal.addEventListener(
                                'abort',
                                cancel,
                                { once: true }
                            );
                        }
                    });
                },
            };
        }

        return originalLoad.call(this, request, parent, isMain);
    };

    // Separat laden, damit andere Mocha-Tests
    // ihre eigenen Modul-Mocks behalten.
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

    adapter.getStateAsync = async () => ({
        val: 123,
        ack: true,
    });

    adapter.setRealLiveStates = async () => {};
    adapter.startHlsServer = async () => {};
    adapter.stopHlsServer = async () => {};
    adapter.resolveStreamHost = () => '127.0.0.1';

    adapter.log = {
        debug() {},
        info() {},
        warn() {},
        error() {},
    };

    return adapter;
}

function startBackend(adapter, devId) {
    const entered = deferred();
    waiting.push(entered);

    const cam = {
        id: 789,
        network_id: 456,
        device_type: 'dunlin_camera',
        serial: 'TESTSERIAL123',
    };

    const generation =
        adapter.getLiveStartGeneration(devId);

    const operation = adapter.startDunlinImmiBackend(
        devId,
        cam,
        generation
    );

    return { entered: entered.promise, operation };
}

describe('Dunlin main AbortController integration', function () {
    beforeEach(function () {
        observedSignals.length = 0;
        waiting.length = 0;
    });

    it('aborts an in-flight start on manual stop', async function () {
        const adapter = createAdapter();
        const devId = 'dunlin-manual-test';

        const { entered, operation } =
            startBackend(adapter, devId);

        await entered;

        assert.equal(observedSignals.length, 1);
        assert.equal(observedSignals[0].aborted, false);

        await adapter.stopRealLive(devId, 'manual');

        assert.equal(observedSignals[0].aborted, true);

        await assert.rejects(
            operation,
            error => error.code === 'DUNLIN_START_CANCELLED'
        );

        assert.equal(
            adapter.liveStartAbortControllers.size,
            0
        );
    });

    it('aborts an in-flight start after its startup timer', async function () {
        const originalSetTimeout = global.setTimeout;

        let startupCallback;
        let startupDelay;

        global.setTimeout = function (callback, delay, ...args) {
            if (delay === 20000) {
                startupCallback = callback;
                startupDelay = delay;

                // Kein echter 20-Sekunden-Testtimer.
                return { simulatedStartupTimer: true };
            }

            return originalSetTimeout(callback, delay, ...args);
        };

        try {
            const adapter = createAdapter();
            const devId = 'dunlin-timeout-test';

            const { entered, operation } =
                startBackend(adapter, devId);

            await entered;

            assert.equal(startupDelay, 20000);
            assert.equal(typeof startupCallback, 'function');
            assert.equal(observedSignals[0].aborted, false);

            startupCallback();

            assert.equal(observedSignals[0].aborted, true);

            await assert.rejects(
                operation,
                error => error.code === 'DUNLIN_START_CANCELLED'
            );

            assert.equal(
                adapter.liveStartAbortControllers.size,
                0
            );
        } finally {
            global.setTimeout = originalSetTimeout;
        }
    });

    it('aborts pending starts during adapter unload', async function () {
        const adapter = createAdapter();
        const devId = 'dunlin-shutdown-test';

        const { entered, operation } =
            startBackend(adapter, devId);

        await entered;

        assert.equal(observedSignals[0].aborted, false);

        const unloaded = deferred();

        adapter.onUnload(() => {
            unloaded.resolve();
        });

        assert.equal(adapter.liveShuttingDown, true);
        assert.equal(observedSignals[0].aborted, true);

        await assert.rejects(
            operation,
            error => error.code === 'DUNLIN_START_CANCELLED'
        );

        await unloaded.promise;

        assert.equal(
            adapter.liveStartAbortControllers.size,
            0
        );
    });
});
