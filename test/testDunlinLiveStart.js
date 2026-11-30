'use strict';

const assert = require('node:assert/strict');

const {
    startDunlinLiveView,
} = require('../lib/dunlin-live-start');

describe('Dunlin LiveView API start', () => {

    const options = request => ({
        enabled: true,
        request,
        accountId: 100,
        networkId: 200,
        cameraId: 300,
        deviceType: 'dunlin_camera',
        serial: 'DUNLIN123456',
        pollIntervalMs: 0,
    });

    const server =
        'immis://example.invalid:443/transaction-123__IMDS_SERIAL?client_id=250';

    it('starts and polls a Dunlin LiveView session', async () => {
        const calls = [];

        const request = async args => {
            calls.push(args);

            if (args.method === 'POST') {
                return {
                    command_id: 456,
                    liveview_token: 'test-token',
                };
            }

            return {
                commands: [{
                    server,
                    transaction: 'transaction-123',
                }],
            };
        };

        const result = await startDunlinLiveView(
            options(request)
        );

        assert.equal(calls.length, 2);
        assert.equal(calls[0].method, 'POST');
        assert.equal(
            calls[0].path,
            '/api/v6/accounts/100/networks/200/cameras/300/liveview'
        );

        assert.equal(calls[1].method, 'GET');
        assert.equal(
            calls[1].path,
            '/accounts/100/networks/200/commands/456'
        );

        assert.equal(result.commandId, '456');
        assert.equal(result.session.server, server);
        assert.equal(
            result.session.liveview_token,
            'test-token'
        );
        assert.equal(result.session.device_id, 300);
    });

    it('retries polling until IMMI data becomes available', async () => {
        let startCalls = 0;
        let pollCalls = 0;

        const request = async args => {
            if (args.method === 'POST') {
                startCalls++;
                return {
                    command_id: 456,
                    liveview_token: 'test-token',
                };
            }

            pollCalls++;

            if (pollCalls < 3) {
                return {
                    commands: [],
                };
            }

            return {
                commands: [{
                    server,
                    transaction: 'transaction-123',
                }],
            };
        };

        const result = await startDunlinLiveView({
            ...options(request),
            pollAttempts: 3,
        });

        assert.equal(startCalls, 1);
        assert.equal(pollCalls, 3);
        assert.equal(result.commandId, '456');
        assert.equal(result.session.server, server);
    });

    it('stops polling after the configured attempt limit', async () => {
        let startCalls = 0;
        let pollCalls = 0;

        const request = async args => {
            if (args.method === 'POST') {
                startCalls++;
                return {
                    command_id: 456,
                    liveview_token: 'test-token',
                };
            }

            pollCalls++;
            return {
                commands: [],
            };
        };

        await assert.rejects(
            startDunlinLiveView({
                ...options(request),
                pollAttempts: 3,
            }),
            /IMMI session incomplete after polling/
        );

        assert.equal(startCalls, 1);
        assert.equal(pollCalls, 3);
    });

    it('rejects invalid polling settings before API calls', async () => {
        let calls = 0;

        const request = async () => {
            calls++;
            return {};
        };

        await assert.rejects(
            startDunlinLiveView({
                ...options(request),
                pollAttempts: 0,
            }),
            /Invalid Dunlin polling configuration/
        );

        assert.equal(calls, 0);
    });


    it('rejects invalid IMMI server without retrying', async () => {
        let startCalls = 0;
        let pollCalls = 0;

        const request = async args => {
            if (args.method === 'POST') {
                startCalls++;
                return {
                    command_id: 456,
                    liveview_token: 'test-token',
                };
            }

            pollCalls++;

            return {
                commands: [{
                    server: 'https://example.invalid/live',
                    transaction: 'transaction-123',
                }],
            };
        };

        await assert.rejects(
            startDunlinLiveView(options(request)),
            /IMMI server URL/
        );

        assert.equal(startCalls, 1);
        assert.equal(pollCalls, 1);
    });

    it('rejects invalid client_id without retrying', async () => {
        let startCalls = 0;
        let pollCalls = 0;

        const request = async args => {
            if (args.method === 'POST') {
                startCalls++;
                return {
                    command_id: 456,
                    liveview_token: 'test-token',
                };
            }

            pollCalls++;

            return {
                commands: [{
                    server:
                        'immis://example.invalid:443/live?client_id=invalid',
                    transaction: 'transaction-123',
                }],
            };
        };

        await assert.rejects(
            startDunlinLiveView(options(request)),
            /client_id is missing or invalid/
        );

        assert.equal(startCalls, 1);
        assert.equal(pollCalls, 1);
    });

    it('does not retry API polling errors', async () => {
        let startCalls = 0;
        let pollCalls = 0;

        const request = async args => {
            if (args.method === 'POST') {
                startCalls++;
                return {
                    command_id: 456,
                    liveview_token: 'test-token',
                };
            }

            pollCalls++;
            throw new Error('Simulated API polling failure');
        };

        await assert.rejects(
            startDunlinLiveView(options(request)),
            /Simulated API polling failure/
        );

        assert.equal(startCalls, 1);
        assert.equal(pollCalls, 1);
    });

    it('blocks API calls without explicit enablement', async () => {
        let called = false;

        const request = async () => {
            called = true;
            return {};
        };

        await assert.rejects(
            startDunlinLiveView({
                ...options(request),
                enabled: false,
            }),
            /not explicitly enabled/
        );

        assert.equal(called, false);
    });

    it('rejects other camera types without API calls', async () => {
        let called = false;

        const request = async () => {
            called = true;
            return {};
        };

        await assert.rejects(
            startDunlinLiveView({
                ...options(request),
                deviceType: 'owl',
            }),
            /Dunlin camera type required/
        );

        assert.equal(called, false);
    });

    it('rejects invalid IDs without API calls', async () => {
        let called = false;

        const request = async () => {
            called = true;
            return {};
        };

        await assert.rejects(
            startDunlinLiveView({
                ...options(request),
                cameraId: '../300',
            }),
            /Valid numeric IDs required/
        );

        assert.equal(called, false);
    });

    it('rejects a missing command ID', async () => {
        const request = async () => ({
            liveview_token: 'test-token',
        });

        await assert.rejects(
            startDunlinLiveView(options(request)),
            /command ID missing or invalid/
        );
    });

    it('rejects incomplete IMMI session data', async () => {
        const request = async args => {
            if (args.method === 'POST') {
                return {
                    command_id: 456,
                };
            }

            return {
                commands: [{
                    server,
                    transaction: 'transaction-123',
                }],
            };
        };

        await assert.rejects(
            startDunlinLiveView(options(request)),
            /IMMI session incomplete after polling/
        );
    });
});
