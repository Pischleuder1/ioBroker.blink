'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MjpegServer } = require('../lib/mjpeg-server');

function fixture(fetchSnapshot) {
    const logs = {
        warn: [],
        debug: [],
        info: [],
    };

    const adapter = {
        log: {
            warn: message => logs.warn.push(message),
            debug: message => logs.debug.push(message),
            info: message => logs.info.push(message),
        },
        setTimeout: () => 1,
    };

    const server = new MjpegServer({
        adapter,
        port: 0,
        token: 'TEST_TOKEN',
        wiredIntervalSec: 8,
        batteryIntervalSec: 10,
        batteryIdleTimeoutSec: 60,
        batteryMinLevel: 2,
    });

    server.registerCamera(
        'test-camera',
        {
            name: 'Testkamera',
            apiType: 'owl',
            wired: true,
            batteryLevel: null,
        },
        fetchSnapshot,
    );

    // Keine echten Timer oder HTTP-Server starten.
    server._schedulePollLoop = () => {};

    return {
        server,
        logs,
        entry: server.cameras.get('test-camera'),
    };
}

for (const stage of [
    'REST GET',
    'REST POST',
    'BINARY GET',
]) {
    test(`HTTP 406 at ${stage} hides response details`, async () => {
        const error = new Error(
            'HTTP 406: SECRET_CLOUD_RESPONSE'
        );

        error.statusCode = 406;
        error.blinkRequestStage = stage;

        const t = fixture(async () => {
            throw error;
        });

        await t.server._pollLoopTick();

        assert.equal(t.logs.warn.length, 1);

        assert.match(
            t.logs.warn[0],
            new RegExp(`HTTP 406 at ${stage}`)
        );

        assert.doesNotMatch(
            t.logs.warn[0],
            /SECRET_CLOUD_RESPONSE/
        );

        assert.match(
            t.logs.warn[0],
            /details suppressed/
        );
    });
}

test('HTTP 406 without stage uses UNKNOWN', async () => {
    const error = new Error('HTTP 406: SECRET');

    error.statusCode = 406;

    const t = fixture(async () => {
        throw error;
    });

    await t.server._pollLoopTick();

    assert.equal(t.logs.warn.length, 1);
    assert.match(t.logs.warn[0], /HTTP 406 at UNKNOWN/);
    assert.doesNotMatch(t.logs.warn[0], /SECRET/);
});

test('HTTP 409 preserves 30-second busy cooldown', async () => {
    const error = new Error('HTTP 409: System is busy');

    error.statusCode = 409;

    const t = fixture(async () => {
        throw error;
    });

    const before = Date.now();

    await t.server._pollLoopTick();

    assert.equal(t.logs.warn.length, 0);
    assert.equal(t.logs.debug.length, 1);

    assert.match(t.logs.debug[0], /busy/);

    assert.ok(
        t.entry.busyUntil >= before + 30000
    );
});

test('successful snapshot produces no warning', async () => {
    const t = fixture(async () => {
        return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    });

    await t.server._pollLoopTick();

    assert.equal(t.logs.warn.length, 0);
    assert.ok(Buffer.isBuffer(t.entry.cache.buffer));
});
