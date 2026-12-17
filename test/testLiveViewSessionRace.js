'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

function loadModule(name, override) {
    const filename = require.resolve(name);
    const localRequire = createRequire(filename);
    const mod = { exports: /** @type {any} */ ({}) };

    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module: mod,
        require: dependency => override(dependency, localRequire),
        Buffer, process, URL, setTimeout, clearTimeout,
    }, { filename });

    return mod.exports;
}

const blinkApi = loadModule('../lib/blink-api', (name, localRequire) => {
    if (name === 'node:https') {
        return {
            request() {
                throw new Error('UNEXPECTED_NETWORK_REQUEST');
            },
        };
    }
    return localRequire(name);
});

async function runScenario(backend, change) {
    const email = 'fixture@example.invalid';

    const cached = {
        accessToken: 'fixture-token-1',
        refreshToken: 'fixture-refresh',
        expiresAt: Date.now() + 3600000,
        apiHost: 'example.invalid',
        hardwareId: 'fixture-hardware',
        email,
        _accountId: '123',
    };

    const { getSession } = blinkApi.createBlinkApi({
        sessionCache: {
            load: () => JSON.parse(JSON.stringify(cached)),
            save: () => {
                throw new Error('UNEXPECTED_CACHE_SAVE');
            },
            clear: () => {
                throw new Error('UNEXPECTED_CACHE_CLEAR');
            },
        },
    });

    const api = {
        getSession,
        startLiveView: async () => ({
            backend: 'immi',
            sessionId: 'fixture-live',
        }),
        stopLiveView: async () => ({ ok: true }),
        stopUnpublishedLiveView2327: async () => ({ ok: true }),
    };

    class MockAdapter extends EventEmitter {
        constructor() {
            super();
            this.namespace = 'blink.0';
        }
    }

    const createAdapter = loadModule('../main', (name, localRequire) => {
        if (name === '@iobroker/adapter-core') {
            return { Adapter: MockAdapter };
        }
        if (name === './lib/blink-api') {
            return { createBlinkApi: () => api };
        }
        if (name === './lib/mjpeg-server') {
            return { MjpegServer: class {} };
        }
        return localRequire(name);
    });

    const adapter = createAdapter();

    adapter.cfg = { email };
    adapter.log = { info() {}, warn() {}, debug() {}, error() {} };

    adapter.getObjectViewAsync = async () => ({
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

    let polls = 0;
    let starts = 0;

    /** @type {{active?: boolean, last_error?: string}} */
    const state = {};

    adapter.pollOnce = async () => { polls++; };
    adapter.setRealLiveStates = async (id, values) => Object.assign(state, values);
    adapter.getStateAsync = async () => null;
    adapter.setStateAsync = async () => {};
    adapter.setTimeout = () => ({});

    const dunlin = backend === 'dunlin_webrtc';

    adapter.camerasById.set('101', {
        id: '101',
        network_id: '201',
        apiType: 'owl',
        isDunlin: dunlin,
        ringDeviceId: dunlin ? 301 : undefined,
    });

    await adapter.connectAndPollOnce(email, 'fixture-password', '');

    const startBackend = async () => {
        starts++;

        if (change !== 'no-poll') {
            if (change === 'new-refresh') cached.refreshToken = 'fixture-refresh-2';
            if (change === 'new-host') cached.apiHost = 'changed.example.invalid';
            if (change === 'new-hardware') cached.hardwareId = 'fixture-hardware-2';
            if (change === 'new-expiry') cached.expiresAt += 1000;
            if (change === 'new-account') cached._accountId = '456';
            if (change === 'derived-account') Reflect.deleteProperty(cached, '_accountId');
            if (change === 'clear-session') adapter.session = null;
            if (change === 'token-roundtrip') cached.accessToken = 'fixture-token-2';
            if (change === 'new-token') {
                cached.accessToken = 'fixture-token-2';
            }

            await adapter.connectAndPollOnce(email, 'fixture-password', '');

            if (change === 'same-token-twice' || change === 'token-roundtrip') {
                if (change === 'token-roundtrip') cached.accessToken = 'fixture-token-1';
                await adapter.connectAndPollOnce(email, 'fixture-password', '');
            }
        }

        return '/fixture/index.m3u8';
    };

    adapter.startImmiHls = startBackend;
    adapter.startNativeDunlin2191 = startBackend;

    await adapter.startRealLive('101');

    assert.equal(starts, 1);
    const expectedPolls = change === 'no-poll' ? 1 :
        ['same-token-twice', 'token-roundtrip'].includes(change) ? 3 : 2;
    assert.equal(polls, expectedPolls);

    return { state, live: adapter.liveSessions.get('101') };
}

describe('LiveView session race', () => {
    for (const backend of ['immi', 'dunlin_webrtc']) {
        it(backend + ' starts without parallel polling', async () => {
            const { state, live } = await runScenario(backend, 'no-poll');
            assert.equal(state.active, true);
            assert.equal(live?.backend, backend);
        });

        it(backend + ' starts during unchanged session polling', async () => {
            const { state, live } = await runScenario(backend, 'same-token');
            assert.equal(state.last_error, '');
            assert.equal(state.active, true);
            assert.equal(live?.backend, backend);
        });

        for (const change of ['same-token-twice', 'derived-account']) {
            it(backend + ' preserves continuity: ' + change, async () => {
                const { state, live } = await runScenario(backend, change);
                assert.equal(state.last_error, '');
                assert.equal(state.active, true);
                assert.equal(live?.backend, backend);
            });
        }

        for (const change of [
            'new-refresh', 'new-host', 'new-hardware', 'new-expiry',
            'new-account', 'clear-session', 'token-roundtrip',
        ]) {
            it(backend + ' rejects invalidated session: ' + change, async () => {
                const { state, live } = await runScenario(backend, change);
                assert.equal(state.last_error, 'INSTANCE_ACCOUNT_LIVE_UNAVAILABLE');
                assert.equal(state.active, false);
                assert.equal(live, undefined);
            });
        }

        it(backend + ' rejects a genuinely changed session', async () => {
            const { state, live } = await runScenario(backend, 'new-token');
            assert.equal(state.last_error, 'INSTANCE_ACCOUNT_LIVE_UNAVAILABLE');
            assert.equal(state.active, false);
            assert.equal(live, undefined);
        });
    }
});
