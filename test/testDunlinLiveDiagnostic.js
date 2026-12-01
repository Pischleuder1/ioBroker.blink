'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
    diagnoseDunlinLiveView,
    summarizeResponse,
} = require('../lib/dunlin-live-diagnostic');

const ids = {
    enabled: true,
    deviceType: 'dunlin_camera',
    accountId: 111,
    networkId: 222,
    cameraId: 333,
};

test('response values are never exposed', () => {
    const result = summarizeResponse({
        server: 'immis://secret-host/private',
        liveview_token: 'SECRET_TOKEN',
        command_id: 123,
        unknown_secret: 'PRIVATE',
    });

    assert.deepEqual(result.fields, [
        'command_id',
        'server',
        'liveview_token',
    ]);

    assert.equal(
        JSON.stringify(result).includes('SECRET'),
        false
    );
});

test('successful response is sanitized', async () => {
    const result = await diagnoseDunlinLiveView({
        ...ids,
        request: async () => ({
            statusCode: 200,
            data: {
                server: 'immis://private-host',
                liveview_token: 'SECRET_TOKEN',
                command_id: 456,
            },
        }),
    });

    assert.equal(result.httpStatus, 200);
    assert.equal(result.success, true);

    assert.deepEqual(result.fields, [
        'command_id',
        'server',
        'liveview_token',
    ]);

    assert.equal(
        JSON.stringify(result).includes('SECRET'),
        false
    );
});

test('request uses correct Owl v2 endpoint', async () => {
    let captured;

    await diagnoseDunlinLiveView({
        ...ids,
        request: async options => {
            captured = options;
            return { statusCode: 200, data: {} };
        },
    });

    assert.equal(captured.method, 'POST');

    assert.equal(
        captured.path,
        '/api/v2/accounts/111/networks/222/owls/333/liveview'
    );

    assert.deepEqual(captured.body, {
        intent: 'liveview',
        motion_event_start_time: null,
    });
});

test('HTTP error is sanitized', async () => {
    const result = await diagnoseDunlinLiveView({
        ...ids,
        request: async () => {
            const error = new Error(
                'SECRET_SERVER SECRET_TOKEN'
            );

            error.statusCode = 409;
            error.body = {
                code: 1929,
                message: 'SECRET_DEVICE_INFORMATION',
            };

            throw error;
        },
    });

    assert.equal(result.httpStatus, 409);
    assert.equal(result.success, false);

    const serialized = JSON.stringify(result);

    assert.equal(serialized.includes('SECRET'), false);
    assert.deepEqual(result.fields, [
        'code',
        'message',
    ]);
});

test('invalid IDs are rejected before request', async () => {
    let called = false;

    await assert.rejects(
        diagnoseDunlinLiveView({
            ...ids,
            cameraId: '../invalid',
            request: async () => {
                called = true;
            },
        })
    );

    assert.equal(called, false);
});

test('no request function is rejected', async () => {
    await assert.rejects(
        diagnoseDunlinLiveView(ids)
    );
});

test('unexpected properties are not exposed', () => {
    const result = summarizeResponse({
        access_token: 'SECRET',
        serial: 'SECRET',
        account_id: 123,
        server: 'SECRET',
    });

    assert.deepEqual(result.fields, ['server']);
    assert.equal(
        JSON.stringify(result).includes('SECRET'),
        false
    );
});


test('diagnostic requires explicit opt-in', async () => {
    let called = false;

    await assert.rejects(
        diagnoseDunlinLiveView({
            ...ids,
            enabled: false,
            request: async () => {
                called = true;
            },
        }),
        /not explicitly enabled/
    );

    assert.equal(called, false);
});

test('other camera types are rejected', async () => {
    let called = false;

    await assert.rejects(
        diagnoseDunlinLiveView({
            ...ids,
            deviceType: 'owl',
            request: async () => {
                called = true;
            },
        }),
        /Dunlin camera type required/
    );

    assert.equal(called, false);
});
