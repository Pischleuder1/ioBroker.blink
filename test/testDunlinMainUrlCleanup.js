'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;

let factory;
let launches = 0;
let stops = 0;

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
                startDunlinImmiLive: async () => {
                    launches++;

                    return {
                        backend: 'dunlin_immi',
                        commandId: '987',
                        controller: {
                            stop() {
                                stops++;
                            },
                            isRunning() {
                                return true;
                            },
                        },
                    };
                },
            };
        }

        return originalLoad.call(this, request, parent, isMain);
    };

    // main.js kann bereits von anderen Mocha-Tests
    // geladen worden sein. Für diesen Test muss
    // die simulierte Orchestrator-Abhängigkeit greifen.
    const mainPath = require.resolve('../main.js');
    const previousMainModule = require.cache[mainPath];

    delete require.cache[mainPath];

    try {
        factory = require('../main.js');
    } finally {
        delete require.cache[mainPath];

        if (previousMainModule) {
            require.cache[mainPath] = previousMainModule;
        }
    }
} finally {
    Module._load = originalLoad;
}

describe('Dunlin HLS URL failure cleanup', function () {
    it('stops the controller when public URL creation fails', async function () {
        launches = 0;
        stops = 0;

        const adapter = factory();

        adapter.cfg = {
            dunlinLiveViewEnabled: true,
            streamToken: 'test-token-only',
            hlsPort: 8090,
        };

        adapter.getStateAsync = async () => ({
            val: 123,
            ack: true,
        });

        adapter.startHlsServer = async () => {};

        adapter.resolveStreamHost = () => {
            throw new Error('simulated public host failure');
        };

        const cam = {
            id: 789,
            network_id: 456,
            device_type: 'dunlin_camera',
            serial: 'TESTSERIAL123',
        };

        const generation =
            adapter.getLiveStartGeneration('test-camera');

        await assert.rejects(
            adapter.startDunlinImmiBackend(
                'test-camera',
                cam,
                generation
            ),
            /simulated public host failure/
        );

        assert.equal(launches, 1);
        assert.equal(stops, 1);
        assert.equal(adapter.liveProcesses.size, 0);
        assert.equal(adapter.liveSessions.size, 0);
    });
});
