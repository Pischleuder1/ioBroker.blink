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

const blinkApi = require('../lib/blink-api');

function createAdapter() {
    const adapter = AdapterFactory();

    adapter.liveProcesses = new Map();
    adapter.liveSessions = new Map();
    adapter.liveStopTimers = new Map();

    adapter.session = {
        accessToken: 'mock-token',
        apiHost: 'example.invalid',
    };

    adapter.setRealLiveStates = async () => {};

    adapter.log = {
        debug() {},
        info() {},
        warn() {},
        error() {},
    };

    return adapter;
}

describe('Dunlin main.js LiveView cleanup', () => {

    it('stops Dunlin without Blink stop API', async () => {
        const adapter = createAdapter();

        let localStops = 0;
        let blinkStops = 0;

        const originalStop = blinkApi.stopLiveView;

        blinkApi.stopLiveView = async () => {
            blinkStops++;
        };

        try {
            adapter.liveProcesses.set('dunlin-test', {
                stop() {
                    localStops++;
                },
            });

            adapter.liveSessions.set('dunlin-test', {
                backend: 'dunlin_immi',
                networkId: 200,
                cameraId: 300,
            });

            await adapter.stopRealLive(
                'dunlin-test',
                'manual'
            );

            assert.equal(localStops, 1);
            assert.equal(blinkStops, 0);

            assert.equal(
                adapter.liveProcesses.size,
                0
            );

            assert.equal(
                adapter.liveSessions.size,
                0
            );
        } finally {
            blinkApi.stopLiveView = originalStop;
        }
    });

    it('preserves existing FFmpeg and Blink stop', async () => {
        const adapter = createAdapter();

        const signals = [];
        let blinkStops = 0;

        const originalStop = blinkApi.stopLiveView;

        blinkApi.stopLiveView = async () => {
            blinkStops++;
        };

        try {
            adapter.liveProcesses.set('owl-test', {
                kill(signal) {
                    signals.push(signal);
                },
            });

            adapter.liveSessions.set('owl-test', {
                backend: 'rtsp_hls',
                networkId: 200,
                cameraId: 301,
                apiType: 'owl',
            });

            await adapter.stopRealLive(
                'owl-test',
                'manual'
            );

            assert.deepEqual(signals, ['SIGTERM']);
            assert.equal(blinkStops, 1);

            assert.equal(
                adapter.liveProcesses.size,
                0
            );

            assert.equal(
                adapter.liveSessions.size,
                0
            );
        } finally {
            blinkApi.stopLiveView = originalStop;
        }
    });

    it('stops both process types on adapter unload', async () => {
        const adapter = createAdapter();

        let dunlinStops = 0;
        const ffmpegSignals = [];

        adapter.liveProcesses.set('dunlin-test', {
            stop() {
                dunlinStops++;
            },
        });

        adapter.liveProcesses.set('owl-test', {
            kill(signal) {
                ffmpegSignals.push(signal);
            },
        });

        adapter.stopHlsServer = async () => {};

        adapter.mjpegServer = null;
        adapter.pollTimer = null;
        adapter.liveTimer = null;
        adapter.mjpegStatusTimer = null;

        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error('onUnload callback timeout'));
            }, 2000);

            adapter.onUnload(() => {
                clearTimeout(timeout);
                resolve();
            });
        });

        assert.equal(dunlinStops, 1);

        assert.deepEqual(
            ffmpegSignals,
            ['SIGTERM']
        );

        assert.equal(
            adapter.liveProcesses.size,
            0
        );
    });
});
