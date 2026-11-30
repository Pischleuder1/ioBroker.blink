'use strict';

const assert = require('node:assert/strict');

const {
    startDunlinLiveView,
} = require('../lib/dunlin-live-start');

function deferred() {
    let resolve;
    const promise = new Promise(done => {
        resolve = done;
    });
    return { promise, resolve };
}

function options(request, signal) {
    return {
        enabled: true,
        request,
        accountId: 123,
        networkId: 456,
        cameraId: 789,
        deviceType: 'dunlin_camera',
        serial: 'TESTSERIAL123',
        pollAttempts: 3,
        pollIntervalMs: 2000,
        signal,
        timeoutMs: 20000,
    };
}

describe('Dunlin polling AbortSignal', function () {
    it('aborts during the wait between polling requests', async function () {
        const controller = new AbortController();
        const firstPollCompleted = deferred();

        let postCalls = 0;
        let getCalls = 0;

        const request = async ({ method }) => {
            if (method === 'POST') {
                postCalls++;
                return { command_id: 987 };
            }

            getCalls++;

            firstPollCompleted.resolve();

            // Absichtlich keine IMMI-Daten:
            // Es muss eine weitere Abfrage folgen.
            return { commands: [{}] };
        };

        const startedAt = Date.now();

        const operation = startDunlinLiveView(
            options(request, controller.signal)
        );

        await firstPollCompleted.promise;

        // Der erste GET ist fertig, der nächste GET
        // dürfte erst nach 2000 ms erfolgen.
        await new Promise(resolve => setImmediate(resolve));

        controller.abort();

        await assert.rejects(
            operation,
            error => error.code === 'DUNLIN_START_CANCELLED'
        );

        assert.equal(postCalls, 1);
        assert.equal(getCalls, 1);

        // Der Abbruch darf nicht erst das gesamte
        // Polling-Intervall abwarten.
        assert.ok(
            Date.now() - startedAt < 1500,
            'Polling-Wartezeit wurde nicht sofort abgebrochen'
        );
    });

    it('passes the signal into an in-flight API request', async function () {
        const controller = new AbortController();
        const entered = deferred();

        let getCalls = 0;

        const request = ({ method, signal }) => {
            assert.equal(signal, controller.signal);

            if (method === 'POST') {
                return Promise.resolve({
                    command_id: 987,
                });
            }

            getCalls++;
            entered.resolve();

            return new Promise((resolve, reject) => {
                if (signal.aborted) {
                    reject(
                        Object.assign(
                            new Error('aborted'),
                            { code: 'ABORT_ERR' }
                        )
                    );
                    return;
                }

                signal.addEventListener(
                    'abort',
                    () => reject(
                        Object.assign(
                            new Error('aborted'),
                            { code: 'ABORT_ERR' }
                        )
                    ),
                    { once: true }
                );
            });
        };

        const operation = startDunlinLiveView(
            options(request, controller.signal)
        );

        await entered.promise;

        controller.abort();

        await assert.rejects(
            operation,
            error => error.code === 'ABORT_ERR'
        );

        assert.equal(getCalls, 1);
    });

    it('sends no API requests when already aborted', async function () {
        const controller = new AbortController();
        controller.abort();

        let calls = 0;

        await assert.rejects(
            startDunlinLiveView(
                options(
                    async () => {
                        calls++;
                        throw new Error('Unexpected request');
                    },
                    controller.signal
                )
            ),
            error => error.code === 'DUNLIN_START_CANCELLED'
        );

        assert.equal(calls, 0);
    });
});
