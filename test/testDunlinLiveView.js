'use strict';

// @ts-nocheck

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('mocha');

const source = fs.readFileSync(
    path.join(__dirname, '../main.js'),
    'utf8',
);

const start = source.indexOf('async startRealLive(devId) {');
const end = source.indexOf('async stopRealLive(', start);

assert.ok(start >= 0, 'startRealLive fehlt');
assert.ok(end > start, 'Methodenende fehlt');

const method = source.slice(start, end).trim();

assert.ok(
    method.endsWith('}'),
    'startRealLive nicht vollstaendig',
);

const calls = [];

const blinkApi = {
    startLiveView: async (...args) => {
        calls.push(args);

        return {
            backend: 'blink_direct',
            sourceUrl: 'https://example.invalid/live',
            sessionId: 'test-session',
            expiresAt: '2026-12-01T12:00:00Z',
        };
    },
};

const execute = vm.runInNewContext(
    '(' +
        method.replace(
            /^async startRealLive\(/,
            'async function (',
        ) +
        ')',
    { blinkApi },
);

function fixture(deviceType) {
    calls.length = 0;

    const states = [];
    const liveRequests = [];

    const cam = {
        id: 101,
        network_id: 10,
        apiType: 'owl',
        device_type: deviceType,
        name: 'Testkamera',
        liveViewCapable: true,
    };

    const adapter = {
        camerasById: new Map([['101', cam]]),
        liveSessions: new Map(),
        liveStopTimers: new Map(),
        liveProcesses: new Map(),
        liveStartInProgress: new Set(),
        liveStartGenerations: new Map(),
        liveStartAbortControllers: new Map(),
        liveShuttingDown: false,

        cfg: {
            dunlinLiveViewEnabled: false,
        },

        getLiveStartGeneration(devId) {
            return this.liveStartGenerations.get(devId) || 0;
        },

        isLiveStartCurrent(devId, generation) {
            return (
                !this.liveShuttingDown &&
                this.getLiveStartGeneration(devId) === generation
            );
        },

        session: { accessToken: 'TEST' },

        mjpegServer: {
            streamUrl: id => `http://localhost/stream/${id}`,
        },

        log: {
            warn: () => {},
            debug: () => {},
            info: () => {},
        },

        stopRealLive: async () => {},
        getStateAsync: async () => null,
        setStateAsync: async () => {},

        setRealLiveStates: async (id, value) => {
            states.push(value);
        },

        requestLive: id => {
            liveRequests.push(id);
        },

        setTimeout: () => ({ fakeTimer: true }),

        isLiveViewUnsupportedError: () => false,
    };

    return { adapter, states, liveRequests };
}

describe('Dunlin LiveView protection', () => {
    it('uses MJPEG for dunlin_camera without old API', async () => {
        const f = fixture('dunlin_camera');

        await execute.call(f.adapter, '101');

        assert.equal(calls.length, 0);
        assert.deepEqual(f.liveRequests, ['101']);

        const session = f.adapter.liveSessions.get('101');

        assert.equal(session.backend, 'mjpeg_fallback');
        assert.equal(
            session.publicUrl,
            'http://localhost/stream/101',
        );
    });

    it('uses MJPEG for dunlin without old API', async () => {
        const f = fixture('dunlin');

        await execute.call(f.adapter, '101');

        assert.equal(calls.length, 0);
        assert.equal(
            f.adapter.liveSessions.get('101').backend,
            'mjpeg_fallback',
        );
    });

    it('preserves normal Owl LiveView', async () => {
        const f = fixture(null);

        await execute.call(f.adapter, '101');

        assert.equal(calls.length, 1);
        assert.equal(calls[0][1], 10);
        assert.equal(calls[0][2], 101);
        assert.equal(calls[0][3], 'owl');

        assert.equal(
            f.adapter.liveSessions.get('101').backend,
            'blink_direct',
        );

        assert.equal(f.liveRequests.length, 0);
    });
});
