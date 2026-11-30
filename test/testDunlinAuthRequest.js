'use strict';

const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');

const {
    requestDunlinLiveView,
} = require('../lib/blink-api');

describe('Dunlin authenticated request integration', function () {
    const originalRequest = https.request;

    const accessToken = 'mock-access-token';

    const session = {
        accessToken,
        apiHost: 'example.invalid',
        _accountId: 123,
    };

    const calls = [];
    const responses = [];

    beforeEach(function () {
        calls.length = 0;
        responses.length = 0;

        https.request = function (options, callback) {
            const req = new EventEmitter();

            let writtenBody = '';

            req.setTimeout = function () {
                return req;
            };

            req.destroy = function () {
                return req;
            };

            req.write = function (data) {
                writtenBody += String(data);
                return true;
            };

            req.end = function () {
                calls.push({
                    options,
                    body: writtenBody,
                });

                const responseData = responses.shift();

                if (!responseData) {
                    process.nextTick(() => {
                        req.emit(
                            'error',
                            new Error('Unexpected mocked HTTPS request')
                        );
                    });

                    return;
                }

                process.nextTick(() => {
                    const res = new EventEmitter();

                    res.statusCode = responseData.status;
                    res.headers = {};

                    callback(res);

                    res.emit(
                        'data',
                        Buffer.from(
                            JSON.stringify(responseData.body)
                        )
                    );

                    res.emit('end');
                });
            };

            return req;
        };
    });

    afterEach(function () {
        https.request = originalRequest;
    });

    it('sends authenticated Dunlin LiveView POST', async function () {
        responses.push({
            status: 200,
            body: {
                command_id: 987,
            },
        });

        const result = await requestDunlinLiveView(
            session,
            {
                enabled: true,
                method: 'POST',
                path:
                    '/api/v6/accounts/123' +
                    '/networks/456' +
                    '/cameras/789/liveview',
                body: {
                    intent: 'liveview',
                    motion_event_start_time: null,
                },
            }
        );

        assert.equal(result.command_id, 987);
        assert.equal(calls.length, 1);

        const call = calls[0];

        assert.equal(call.options.method, 'POST');
        assert.equal(
            call.options.hostname,
            'example.invalid'
        );

        assert.equal(
            call.options.path,
            '/api/v6/accounts/123/networks/456/cameras/789/liveview'
        );

        assert.deepEqual(
            JSON.parse(call.body),
            {
                intent: 'liveview',
                motion_event_start_time: null,
            }
        );

        // Token vorhanden, aber nicht ausgeben.
        assert.ok(
            Object.values(call.options.headers).some(
                value =>
                    typeof value === 'string' &&
                    value.includes(accessToken)
            ),
            'Existing Blink access token must be used'
        );
    });

    it('sends authenticated command polling GET', async function () {
        responses.push({
            status: 200,
            body: {
                commands: [{
                    command_id: 987,
                    status: 'complete',
                }],
            },
        });

        const result = await requestDunlinLiveView(
            session,
            {
                enabled: true,
                method: 'GET',
                path:
                    '/accounts/123/networks/456/commands/987',
            }
        );

        assert.equal(
            result.commands[0].status,
            'complete'
        );

        assert.equal(calls.length, 1);
        assert.equal(calls[0].options.method, 'GET');

        assert.equal(
            calls[0].options.path,
            '/accounts/123/networks/456/commands/987'
        );

        assert.equal(calls[0].body, '');

        assert.ok(
            Object.values(calls[0].options.headers).some(
                value =>
                    typeof value === 'string' &&
                    value.includes(accessToken)
            ),
            'Existing Blink access token must be used'
        );
    });

    it('propagates HTTP errors', async function () {
        responses.push({
            status: 403,
            body: {
                message: 'Forbidden',
            },
        });

        await assert.rejects(
            requestDunlinLiveView(
                session,
                {
                    enabled: true,
                    method: 'GET',
                    path:
                        '/accounts/123/networks/456/commands/987',
                }
            ),
            error => error.statusCode === 403
        );

        assert.equal(calls.length, 1);
    });

    it('does not send requests without explicit enablement', async function () {
        await assert.rejects(
            requestDunlinLiveView(
                session,
                {
                    enabled: false,
                    method: 'GET',
                    path:
                        '/accounts/123/networks/456/commands/987',
                }
            ),
            /not explicitly enabled/
        );

        assert.equal(calls.length, 0);
    });

    it('blocks foreign account IDs without HTTPS requests', async function () {
        await assert.rejects(
            requestDunlinLiveView(
                session,
                {
                    enabled: true,
                    method: 'GET',
                    path:
                        '/accounts/999/networks/456/commands/987',
                }
            ),
            /account ID mismatch/
        );

        assert.equal(calls.length, 0);
    });
});
