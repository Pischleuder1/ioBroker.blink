'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;

let AdapterFactory;

try {
    Module._load = function (request, parent, isMain) {
        if (request === '@iobroker/adapter-core') {
            return {
                Adapter: class {
                    constructor() {}
                    on() {
                        return this;
                    }
                },
            };
        }

        return originalLoad.call(this, request, parent, isMain);
    };

    AdapterFactory = require('../main.js');
} finally {
    Module._load = originalLoad;
}

function deferred() {
    let resolve;

    const promise = new Promise(done => {
        resolve = done;
    });

    return { promise, resolve };
}

function createAdapter() {
    const adapter = AdapterFactory();

    adapter.camerasById.set('test-camera', {
        id: 123,
        network_id: 456,
        device_type: 'test_camera',
        liveViewCapable: false,
        apiType: 'camera',
        name: 'Test Camera',
    });

    adapter.mjpegServer = {
        streamUrl() {
            return 'http://127.0.0.1/mock-stream';
        },
    };

    adapter.requestLive = () => {};

    adapter.getStateAsync = async () => ({
        val: false,
    });

    adapter.setStateAsync = async () => {};

    adapter.log = {
        debug() {},
        info() {},
        warn() {},
        error() {},
    };

    adapter.setTimeout = () => ({
        simulated: true,
    });

    return adapter;
}

describe('main.js LiveView cancellation', function () {
    it('cancels a start when stop arrives during an async operation', async function () {
        const adapter = createAdapter();

        const entered = deferred();
        const release = deferred();

        adapter.getStateAsync = async () => {
            entered.resolve();
            await release.promise;
            return { val: false };
        };

        const start = adapter.startRealLive('test-camera');

        await entered.promise;

        await adapter.stopRealLive(
            'test-camera',
            'manual'
        );

        release.resolve();
        await start;

        assert.equal(adapter.liveSessions.size, 0);
        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(adapter.liveStopTimers.size, 0);
        assert.equal(adapter.liveStartInProgress.size, 0);
    });

    it('does not publish a session after shutdown begins', async function () {
        const adapter = createAdapter();

        const entered = deferred();
        const release = deferred();

        adapter.getStateAsync = async () => {
            entered.resolve();
            await release.promise;
            return { val: false };
        };

        const start = adapter.startRealLive('test-camera');

        await entered.promise;

        // Simuliert den Beginn von onUnload().
        // Der echte Unload-Aufruf wird hier nicht ausgeführt,
        // damit keine ioBroker-Server benötigt werden.
        adapter.liveShuttingDown = true;

        release.resolve();
        await start;

        assert.equal(adapter.liveSessions.size, 0);
        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(adapter.liveStopTimers.size, 0);
        assert.equal(adapter.liveStartInProgress.size, 0);
    });

    it('does not reactivate LiveView after stop during running state write', async function () {
        const adapter = createAdapter();

        const entered = deferred();
        const release = deferred();

        const states = [];

        adapter.setRealLiveStates = async (devId, patch) => {
            if (patch.mode === 'running') {
                entered.resolve();
                await release.promise;
            }

            states.push(patch.mode);
        };

        const start = adapter.startRealLive('test-camera');

        await entered.promise;

        await adapter.stopRealLive(
            'test-camera',
            'manual'
        );

        release.resolve();
        await start;

        assert.equal(adapter.liveSessions.size, 0);
        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(adapter.liveStopTimers.size, 0);
        assert.equal(adapter.liveStartInProgress.size, 0);

        assert.equal(
            states[states.length - 1],
            'idle'
        );
    });
});
