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

function createAdapter(enabled = true) {
    const adapter = AdapterFactory();

    adapter.cfg = {
        dunlinLiveViewEnabled: enabled,
        hlsPort: 8090,
        streamToken: 'test-token-only',
    };

    adapter.camerasById.set('dunlin-test', {
        id: 123,
        network_id: 456,
        device_type: 'dunlin_camera',
        liveViewCapable: false,
        apiType: 'owl',
        serial: 'TESTSERIAL123',
        name: 'Dunlin Test',
    });

    adapter.mjpegServer = {
        streamUrl() {
            return 'http://127.0.0.1/mock-mjpeg';
        },
    };

    adapter.requestLive = () => {};
    adapter.getStateAsync = async () => ({
        val: false,
    });
    adapter.setStateAsync = async () => {};

    adapter.setRealLiveStates = async () => {};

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

function fakeController() {
    let running = true;
    let stops = 0;

    return {
        port: 39001,

        stop() {
            stops++;
            running = false;
        },

        isRunning() {
            return running;
        },

        get stopCount() {
            return stops;
        },
    };
}

function fakeResult(controller) {
    return {
        backend: 'dunlin_immi',
        commandId: '987',
        controller,
        publicUrl:
            'http://127.0.0.1:8090/live/dunlin-test/index.m3u8' +
            '?token=test-token-only',
    };
}

describe('main.js Dunlin LiveView integration', function () {
    it('registers a successful Dunlin IMMI controller', async function () {
        const adapter = createAdapter(true);
        const controller = fakeController();

        let calls = 0;

        adapter.startDunlinImmiBackend = async (
            devId,
            cam,
            generation
        ) => {
            calls++;

            assert.equal(devId, 'dunlin-test');
            assert.equal(cam.device_type, 'dunlin_camera');

            assert.equal(
                adapter.isLiveStartCurrent(devId, generation),
                true
            );

            return fakeResult(controller);
        };

        await adapter.startRealLive('dunlin-test');

        assert.equal(calls, 1);

        assert.equal(
            adapter.liveProcesses.get('dunlin-test'),
            controller
        );

        const session = adapter.liveSessions.get('dunlin-test');

        assert.equal(session.backend, 'dunlin_immi');
        assert.equal(session.sessionId, 'dunlin-987');

        assert.match(
            session.publicUrl,
            /index\.m3u8\?token=/
        );

        await adapter.stopRealLive('dunlin-test', 'manual');

        assert.equal(controller.stopCount, 1);
        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(adapter.liveSessions.size, 0);
    });

    it('does not start Dunlin IMMI when disabled', async function () {
        const adapter = createAdapter(false);

        let calls = 0;

        adapter.startDunlinImmiBackend = async () => {
            calls++;
            throw new Error('must not be called');
        };

        await adapter.startRealLive('dunlin-test');

        assert.equal(calls, 0);

        assert.equal(
            adapter.liveSessions.get('dunlin-test').backend,
            'mjpeg_fallback'
        );

        assert.equal(adapter.liveProcesses.size, 0);
    });

    it('falls back to MJPEG after Dunlin start failure', async function () {
        const adapter = createAdapter(true);

        let calls = 0;

        adapter.startDunlinImmiBackend = async () => {
            calls++;
            throw new Error('simulated Dunlin API failure');
        };

        await adapter.startRealLive('dunlin-test');

        assert.equal(calls, 1);

        assert.equal(
            adapter.liveSessions.get('dunlin-test').backend,
            'mjpeg_fallback'
        );

        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(adapter.liveStartInProgress.size, 0);
    });

    it('stops a returned IMMI controller after cancellation', async function () {
        const adapter = createAdapter(true);
        const controller = fakeController();

        adapter.startDunlinImmiBackend = async (
            devId,
            cam,
            generation
        ) => {
            // Der Stop-Befehl trifft unmittelbar vor
            // der Rückgabe des Controllers ein.
            adapter.invalidateLiveStart(devId);

            assert.equal(
                adapter.isLiveStartCurrent(devId, generation),
                false
            );

            return fakeResult(controller);
        };

        await adapter.startRealLive('dunlin-test');

        assert.equal(controller.stopCount, 1);
        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(adapter.liveSessions.size, 0);
        assert.equal(adapter.liveStopTimers.size, 0);
        assert.equal(adapter.liveStartInProgress.size, 0);
    });
});
