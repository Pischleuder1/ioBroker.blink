'use strict';

const assert = require('node:assert/strict');

const {
    launchDunlinLive,
} = require('../lib/dunlin-live-launch');

describe('Dunlin IMMI launch coordinator', function () {
    const session = {
        server: 'mock-session',
    };

    const serial = 'TESTSERIAL123';

    function dependencies(overrides = {}) {
        const calls = {
            started: 0,
            stopped: 0,
            ready: 0,
        };

        let running = true;

        const controller = {
            port: 39001,

            stop() {
                calls.stopped++;
                running = false;
            },

            isRunning() {
                return running;
            },
        };

        const options = {
            allocatePort: async () => 39001,

            startProcess: async (...args) => {
                calls.started++;

                assert.equal(args[0], session);
                assert.equal(args[1], serial);
                assert.equal(args[2], 39001);

                return controller;
            },

            waitForReady: async received => {
                calls.ready++;
                assert.equal(received, controller);
                return true;
            },

            ...overrides,
        };

        return {
            calls,
            controller,
            options,
        };
    }

    it('starts and returns a ready controller', async function () {
        const fixture = dependencies();

        const result = await launchDunlinLive(
            session,
            serial,
            fixture.options
        );

        assert.equal(result, fixture.controller);
        assert.equal(fixture.calls.started, 1);
        assert.equal(fixture.calls.ready, 1);
        assert.equal(fixture.calls.stopped, 0);
    });

    it('stops the controller when readiness fails', async function () {
        const fixture = dependencies({
            waitForReady: async () => {
                throw new Error('readiness failed');
            },
        });

        await assert.rejects(
            launchDunlinLive(
                session,
                serial,
                fixture.options
            ),
            /readiness failed/
        );

        assert.equal(fixture.calls.stopped, 1);
    });

    it('stops the controller if it exits after readiness', async function () {
        const fixture = dependencies({
            waitForReady: async controller => {
                controller.stop();
            },
        });

        await assert.rejects(
            launchDunlinLive(
                session,
                serial,
                fixture.options
            ),
            /stopped after readiness/
        );

        assert.ok(fixture.calls.stopped >= 1);
    });

    it('rejects invalid allocated ports', async function () {
        const fixture = dependencies({
            allocatePort: async () => 0,
        });

        await assert.rejects(
            launchDunlinLive(
                session,
                serial,
                fixture.options
            ),
            /Invalid allocated Dunlin HLS port/
        );

        assert.equal(fixture.calls.started, 0);
    });

    it('propagates process start errors', async function () {
        const fixture = dependencies({
            startProcess: async () => {
                throw new Error('spawn failed');
            },
        });

        await assert.rejects(
            launchDunlinLive(
                session,
                serial,
                fixture.options
            ),
            /spawn failed/
        );

        assert.equal(fixture.calls.ready, 0);
    });

    it('rejects invalid process controllers', async function () {
        const fixture = dependencies({
            startProcess: async () => ({
                port: 39001,
            }),
        });

        await assert.rejects(
            launchDunlinLive(
                session,
                serial,
                fixture.options
            ),
            /Invalid Dunlin process controller/
        );
    });

    it('preserves the original error if stop fails', async function () {
        const fixture = dependencies();

        fixture.controller.stop = () => {
            throw new Error('stop failed');
        };

        fixture.options.waitForReady = async () => {
            throw new Error('readiness failed');
        };

        await assert.rejects(
            launchDunlinLive(
                session,
                serial,
                fixture.options
            ),
            /readiness failed/
        );
    });

    it('rejects invalid dependencies', async function () {
        await assert.rejects(
            launchDunlinLive(
                session,
                serial,
                {
                    allocatePort: 123,
                }
            ),
            /Invalid Dunlin launch dependencies/
        );
    });
});
