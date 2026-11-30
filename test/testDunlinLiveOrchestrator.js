'use strict';

const assert = require('node:assert/strict');

const {
    startDunlinImmiLive,
} = require('../lib/dunlin-live-orchestrator');

describe('Dunlin LiveView orchestrator', function () {
    const immiSession = {
        server: 'mock-immi-server',
        liveview_token: 'mock-secret',
    };

    function fixture() {
        const calls = {
            api: 0,
            launch: 0,
            stop: 0,
        };

        const controller = {
            port: 39001,

            isRunning() {
                return true;
            },

            stop() {
                calls.stop++;
            },
        };

        const options = {
            enabled: true,
            accountId: 123,
            networkId: 456,
            cameraId: 789,
            deviceType: 'dunlin_camera',
            serial: 'TESTSERIAL123',

            startApi: async args => {
                calls.api++;

                assert.equal(args.enabled, true);
                assert.equal(args.accountId, 123);
                assert.equal(args.networkId, 456);
                assert.equal(args.cameraId, 789);
                assert.equal(args.deviceType, 'dunlin_camera');

                return {
                    session: immiSession,
                    commandId: '987',
                };
            },

            launch: async (session, serial) => {
                calls.launch++;

                assert.equal(session, immiSession);
                assert.equal(serial, 'TESTSERIAL123');

                return controller;
            },
        };

        return { calls, controller, options };
    }

    it('starts API and then IMMI bridge', async function () {
        const f = fixture();

        const result = await startDunlinImmiLive(f.options);

        assert.equal(result.controller, f.controller);
        assert.equal(result.backend, 'dunlin_immi');
        assert.equal(result.commandId, '987');

        assert.equal(f.calls.api, 1);
        assert.equal(f.calls.launch, 1);
        assert.equal(f.calls.stop, 0);
    });

    it('blocks everything when disabled', async function () {
        const f = fixture();

        await assert.rejects(
            startDunlinImmiLive({
                ...f.options,
                enabled: false,
            }),
            /not explicitly enabled/
        );

        assert.equal(f.calls.api, 0);
        assert.equal(f.calls.launch, 0);
    });

    it('blocks everything when enablement is missing', async function () {
        const f = fixture();

        const { enabled, ...options } = f.options;

        await assert.rejects(
            startDunlinImmiLive(options),
            /not explicitly enabled/
        );

        assert.equal(f.calls.api, 0);
        assert.equal(f.calls.launch, 0);
    });

    it('does not launch after API failure', async function () {
        const f = fixture();

        f.options.startApi = async () => {
            throw new Error('API start failed');
        };

        await assert.rejects(
            startDunlinImmiLive(f.options),
            /API start failed/
        );

        assert.equal(f.calls.launch, 0);
    });

    it('propagates launch failures', async function () {
        const f = fixture();

        f.options.launch = async () => {
            throw new Error('IMMI readiness failed');
        };

        await assert.rejects(
            startDunlinImmiLive(f.options),
            /IMMI readiness failed/
        );
    });

    it('rejects invalid API results', async function () {
        const f = fixture();

        f.options.startApi = async () => ({
            session: null,
        });

        await assert.rejects(
            startDunlinImmiLive(f.options),
            /Invalid Dunlin LiveView API result/
        );

        assert.equal(f.calls.launch, 0);
    });

    it('stops an invalid returned controller', async function () {
        const f = fixture();

        f.options.launch = async () => ({
            stop() {
                f.calls.stop++;
            },

            isRunning() {
                return false;
            },
        });

        await assert.rejects(
            startDunlinImmiLive(f.options),
            /Invalid Dunlin IMMI launch result/
        );

        assert.equal(f.calls.stop, 1);
    });

    it('rejects invalid dependencies', async function () {
        const f = fixture();

        await assert.rejects(
            startDunlinImmiLive({
                ...f.options,
                startApi: 123,
            }),
            /Invalid Dunlin LiveView dependencies/
        );

        assert.equal(f.calls.launch, 0);
    });
});
