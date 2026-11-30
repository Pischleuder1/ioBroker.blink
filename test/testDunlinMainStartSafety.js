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

    // Keine echten Timer erzeugen.
    adapter.setTimeout = () => ({
        simulated: true,
    });

    return adapter;
}

describe('main.js LiveView start safety', function () {
    it('blocks concurrent starts for the same camera', async function () {
        const adapter = createAdapter();

        let release;
        let stopCalls = 0;
        let stateReads = 0;

        const gate = new Promise(resolve => {
            release = resolve;
        });

        adapter.getStateAsync = async () => {
            stateReads++;
            await gate;
            return { val: false };
        };

        const originalStop = adapter.stopRealLive.bind(adapter);

        adapter.stopRealLive = async (...args) => {
            stopCalls++;
            return originalStop(...args);
        };

        const first = adapter.startRealLive('test-camera');

        // Den ersten Start bis zur Kameraprüfung laufen lassen.
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(
            adapter.liveStartInProgress.has('test-camera'),
            true
        );

        const second = adapter.startRealLive('test-camera');

        await second;

        assert.equal(stopCalls, 1);
        assert.equal(stateReads, 1);

        release();
        await first;

        assert.equal(
            adapter.liveStartInProgress.size,
            0
        );

        assert.equal(
            adapter.liveSessions.get('test-camera').backend,
            'mjpeg_fallback'
        );
    });

    it('cleans an already registered process after a state error', async function () {
        const adapter = createAdapter();

        let stopped = 0;
        let errorState = false;

        adapter.setRealLiveStates = async (devId, patch) => {
            if (patch.mode === 'running') {
                // Simuliert einen bereits gestarteten
                // und registrierten IMMI-Prozess.
                adapter.liveProcesses.set(devId, {
                    stop() {
                        stopped++;
                    },
                });

                throw new Error('simulated state write failure');
            }

            if (patch.mode === 'error') {
                errorState = true;
            }
        };

        await adapter.startRealLive('test-camera');

        assert.equal(stopped, 1);
        assert.equal(errorState, true);
        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(adapter.liveSessions.size, 0);
        assert.equal(adapter.liveStopTimers.size, 0);
        assert.equal(adapter.liveStartInProgress.size, 0);
    });

    it('releases the start lock after failure', async function () {
        const adapter = createAdapter();

        let attempts = 0;

        adapter.setRealLiveStates = async (devId, patch) => {
            if (patch.mode === 'running') {
                attempts++;

                if (attempts === 1) {
                    throw new Error('first start failed');
                }
            }
        };

        await adapter.startRealLive('test-camera');

        assert.equal(
            adapter.liveStartInProgress.has('test-camera'),
            false
        );

        await adapter.startRealLive('test-camera');

        assert.equal(attempts, 2);

        assert.equal(
            adapter.liveSessions.get('test-camera').backend,
            'mjpeg_fallback'
        );

        assert.equal(adapter.liveStartInProgress.size, 0);
    });
});
