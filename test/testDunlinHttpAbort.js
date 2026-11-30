'use strict';

const assert = require('node:assert/strict');
const https = require('node:https');
const EventEmitter = require('node:events');

const blinkApi = require('../lib/blink-api');

describe('Dunlin authenticated HTTP cancellation', function () {
    let originalRequest;
    let requests;

    beforeEach(function () {
        originalRequest = https.request;
        requests = [];

        https.request = function (options, callback) {
            const req = new EventEmitter();

            req.setTimeout = () => req;
            req.write = () => true;

            req.end = () => {
                // Keine Netzwerkverbindung herstellen.
            };

            req.destroy = error => {
                req.destroyed = true;

                process.nextTick(() => {
                    req.emit(
                        'error',
                        error || new Error('Request destroyed')
                    );
                });

                return req;
            };

            req.destroyed = false;

            if (options.signal) {
                if (options.signal.aborted) {
                    process.nextTick(() => {
                        req.destroy(
                            new Error('Request aborted')
                        );
                    });
                } else {
                    options.signal.addEventListener(
                        'abort',
                        () => req.destroy(
                            new Error('Request aborted')
                        ),
                        { once: true }
                    );
                }
            }

            requests.push({
                options,
                callback,
                req,
            });

            return req;
        };
    });

    afterEach(function () {
        https.request = originalRequest;
    });

    function session() {
        return {
            accessToken: 'mock-access-token',
            apiHost: 'mock.invalid',
            _accountId: 123,
        };
    }

    it('passes AbortSignal to Dunlin POST', async function () {
        const controller = new AbortController();

        const operation = blinkApi.requestDunlinLiveView(
            session(),
            {
                enabled: true,
                method: 'POST',
                path:
                    '/api/v6/accounts/123/networks/456/' +
                    'cameras/789/liveview',
                body: {
                    intent: 'liveview',
                    motion_event_start_time: null,
                },
                signal: controller.signal,
                timeoutMs: 20000,
            }
        );

        // Die Accountprüfung ist asynchron.
        await new Promise(resolve => setImmediate(resolve));

        assert.equal(requests.length, 1);
        assert.equal(
            requests[0].options.signal,
            controller.signal
        );

        controller.abort();

        await assert.rejects(operation, /aborted/i);

        assert.equal(requests[0].req.destroyed, true);
    });

    it('passes AbortSignal to Dunlin polling GET', async function () {
        const controller = new AbortController();

        const operation = blinkApi.requestDunlinLiveView(
            session(),
            {
                enabled: true,
                method: 'GET',
                path:
                    '/accounts/123/networks/456/' +
                    'commands/987',
                signal: controller.signal,
                timeoutMs: 20000,
            }
        );

        await new Promise(resolve => setImmediate(resolve));

        assert.equal(requests.length, 1);
        assert.equal(
            requests[0].options.signal,
            controller.signal
        );

        controller.abort();

        await assert.rejects(operation, /aborted/i);

        assert.equal(requests[0].req.destroyed, true);
    });

    it('blocks an already aborted request', async function () {
        const controller = new AbortController();

        controller.abort();

        await assert.rejects(
            blinkApi.requestDunlinLiveView(
                session(),
                {
                    enabled: true,
                    method: 'GET',
                    path:
                        '/accounts/123/networks/456/' +
                        'commands/987',
                    signal: controller.signal,
                }
            ),
            /cancelled/i
        );

        assert.equal(requests.length, 0);
    });

    it('rejects invalid HTTP timeout settings', async function () {
        await assert.rejects(
            blinkApi.requestDunlinLiveView(
                session(),
                {
                    enabled: true,
                    method: 'GET',
                    path:
                        '/accounts/123/networks/456/' +
                        'commands/987',
                    timeoutMs: 0,
                }
            ),
            /Invalid Dunlin HTTP timeout/
        );

        assert.equal(requests.length, 0);
    });
});
