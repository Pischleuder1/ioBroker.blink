'use strict';

const assert = require('node:assert/strict');

const {
    startDunlinImmiLive,
} = require('../lib/dunlin-live-orchestrator');

function deferred() {
    let resolve;

    const promise = new Promise(done => {
        resolve = done;
    });

    return { promise, resolve };
}

describe('Dunlin orchestrator cancellation', function () {
    const session = {
        server: 'mock-immi-server',
    };

    const apiResult = {
        session,
        commandId: '123',
    };

    it('does not call API when already cancelled', async function () {
        let apiCalls = 0;
        let launchCalls = 0;

        await assert.rejects(
            startDunlinImmiLive({
                enabled: true,
                isCancelled: () => true,
                startApi: async () => {
                    apiCalls++;
                    return apiResult;
                },
                launch: async () => {
                    launchCalls++;
                },
            }),
            error => error.code === 'DUNLIN_START_CANCELLED'
        );

        assert.equal(apiCalls, 0);
        assert.equal(launchCalls, 0);
    });

    it('does not launch if cancelled during API request', async function () {
        const entered = deferred();
        const release = deferred();

        let cancelled = false;
        let launchCalls = 0;

        const start = startDunlinImmiLive({
            enabled: true,
            isCancelled: () => cancelled,
            startApi: async () => {
                entered.resolve();
                await release.promise;
                return apiResult;
            },
            launch: async () => {
                launchCalls++;
            },
        });

        await entered.promise;

        cancelled = true;
        release.resolve();

        await assert.rejects(
            start,
            error => error.code === 'DUNLIN_START_CANCELLED'
        );

        assert.equal(launchCalls, 0);
    });

    it('stops a process returned after cancellation', async function () {
        const entered = deferred();
        const release = deferred();

        let cancelled = false;
        let stopCalls = 0;

        const controller = {
            isRunning: () => true,
            stop() {
                stopCalls++;
            },
        };

        const start = startDunlinImmiLive({
            enabled: true,
            isCancelled: () => cancelled,
            serial: 'TESTSERIAL123',
            startApi: async () => apiResult,
            launch: async () => {
                entered.resolve();
                await release.promise;
                return controller;
            },
        });

        await entered.promise;

        cancelled = true;
        release.resolve();

        await assert.rejects(
            start,
            error => error.code === 'DUNLIN_START_CANCELLED'
        );

        assert.equal(stopCalls, 1);
    });

    it('rejects invalid cancellation callbacks', async function () {
        await assert.rejects(
            startDunlinImmiLive({
                enabled: true,
                isCancelled: true,
            }),
            /Invalid Dunlin cancellation callback/
        );
    });
});
