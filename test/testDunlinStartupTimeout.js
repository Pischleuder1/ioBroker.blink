'use strict';

const assert = require('node:assert/strict');

const {
    startDunlinImmiLive,
} = require('../lib/dunlin-live-orchestrator');

describe('Dunlin startup deadline', function () {
    const session = {
        server: 'mock-immi-server',
    };

    const apiResult = {
        session,
        commandId: '123',
    };

    it('rejects invalid timeout settings', async function () {
        await assert.rejects(
            startDunlinImmiLive({
                enabled: true,
                startupTimeoutMs: 0,
            }),
            /Invalid Dunlin startup timeout configuration/
        );
    });

    it('blocks an API call after an expired deadline', async function () {
        let clock = 0;
        let apiCalls = 0;

        await assert.rejects(
            startDunlinImmiLive({
                enabled: true,
                startupTimeoutMs: 20000,
                now: () => {
                    clock += 21000;
                    return clock;
                },
                startApi: async () => {
                    apiCalls++;
                    return apiResult;
                },
            }),
            error => error.code === 'DUNLIN_START_TIMEOUT'
        );

        assert.equal(apiCalls, 0);
    });

    it('does not launch after an overdue API response', async function () {
        let clock = 1000;
        let launchCalls = 0;

        const promise = startDunlinImmiLive({
            enabled: true,
            startupTimeoutMs: 20000,
            now: () => clock,
            startApi: async () => {
                clock = 22000;
                return apiResult;
            },
            launch: async () => {
                launchCalls++;
            },
        });

        await assert.rejects(
            promise,
            error => error.code === 'DUNLIN_START_TIMEOUT'
        );

        assert.equal(launchCalls, 0);
    });

    it('stops an IMMI controller returned after the deadline', async function () {
        let clock = 1000;
        let stopCalls = 0;

        const controller = {
            isRunning: () => true,
            stop() {
                stopCalls++;
            },
        };

        await assert.rejects(
            startDunlinImmiLive({
                enabled: true,
                startupTimeoutMs: 20000,
                now: () => clock,
                serial: 'TESTSERIAL123',
                startApi: async () => apiResult,
                launch: async () => {
                    clock = 22000;
                    return controller;
                },
            }),
            error => error.code === 'DUNLIN_START_TIMEOUT'
        );

        assert.equal(stopCalls, 1);
    });

    it('accepts a completed start within the deadline', async function () {
        let clock = 1000;

        const controller = {
            isRunning: () => true,
            stop() {},
        };

        const result = await startDunlinImmiLive({
            enabled: true,
            startupTimeoutMs: 20000,
            now: () => clock,
            serial: 'TESTSERIAL123',
            startApi: async () => {
                clock = 5000;
                return apiResult;
            },
            launch: async () => {
                clock = 12000;
                return controller;
            },
        });

        assert.equal(result.controller, controller);
        assert.equal(result.backend, 'dunlin_immi');
    });
});
