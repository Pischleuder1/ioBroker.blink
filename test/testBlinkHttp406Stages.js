'use strict';

const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const blinkApi = require('../lib/blink-api');

const session = {
    accessToken: 'MOCK_TOKEN',
    apiHost: 'rest-e002.immedia-semi.com',
    _accountId: 123,
};

async function withMock406(run) {
    const originalRequest = https.request;
    const calls = [];

    https.request = (options, callback) => {
        calls.push({
            method: options.method,
            path: options.path,
        });

        const req = new EventEmitter();

        req.setTimeout = () => req;
        req.write = () => true;
        req.destroy = () => req;

        req.end = () => {
            process.nextTick(() => {
                const res = new EventEmitter();

                res.statusCode = 406;
                res.headers = {};
                res.statusMessage = 'Not Acceptable';

                callback(res);

                res.emit(
                    'data',
                    Buffer.from('SECRET_CLOUD_RESPONSE')
                );

                res.emit('end');
            });

            return req;
        };

        return req;
    };

    try {
        await run(calls);
    } finally {
        https.request = originalRequest;
    }
}

async function expectStage(operation, expectedStage) {
    await assert.rejects(
        operation,
        error => {
            assert.equal(error.statusCode, 406);
            assert.equal(
                error.blinkRequestStage,
                expectedStage
            );

            return true;
        }
    );
}

test('REST GET marks HTTP 406 correctly', async () => {
    await withMock406(async calls => {
        await expectStage(
            blinkApi.requestDunlinLiveView(session, {
                enabled: true,
                method: 'GET',
                path:
                    '/accounts/123/networks/456/' +
                    'commands/987',
            }),
            'REST GET'
        );

        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'GET');
    });
});

test('REST POST marks HTTP 406 correctly', async () => {
    await withMock406(async calls => {
        await expectStage(
            blinkApi.requestDunlinLiveView(session, {
                enabled: true,
                method: 'POST',
                path:
                    '/api/v2/accounts/123/networks/456/' +
                    'owls/789/liveview',
                body: {
                    intent: 'liveview',
                    motion_event_start_time: null,
                },
            }),
            'REST POST'
        );

        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'POST');
    });
});

test('BINARY GET marks HTTP 406 correctly', async () => {
    await withMock406(async calls => {
        const thumbnail =
            'https://rest-e002.immedia-semi.com' +
            '/api/v3/media/accounts/123' +
            '/networks/456/dunlin/789' +
            '/thumbnail/thumbnail.jpg';

        await expectStage(
            blinkApi.snapshot(
                session,
                456,
                789,
                thumbnail,
                '/tmp/blink-http406-test.jpg',
                'dunlin'
            ),
            'BINARY GET'
        );

        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, 'GET');
        assert.match(
            calls[0].path,
            /dunlin\/789\/thumbnail/
        );
    });
});
