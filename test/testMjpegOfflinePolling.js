'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { MjpegServer } = require('../lib/mjpeg-server');

function fixture(initialOnline) {
    let fetchCount = 0;
    let scheduleCount = 0;

    const logs = {
        warn: [],
        debug: [],
        info: [],
    };

    const adapter = {
        log: {
            warn: msg => logs.warn.push(msg),
            debug: msg => logs.debug.push(msg),
            info: msg => logs.info.push(msg),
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

    const fetchSnapshot = async () => {
        fetchCount++;
        return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    };

    function updateOnline(online) {
        server.registerCamera(
            'camera-101',
            {
                name: 'Testkamera',
                apiType: 'owl',
                wired: true,
                batteryLevel: null,
                online,
            },
            fetchSnapshot,
        );
    }

    updateOnline(initialOnline);

    // Keine echten Timer oder HTTP-Server.
    server._schedulePollLoop = () => {
        scheduleCount++;
    };

    async function poll() {
        // Testuhr: Kamera ist wieder fällig.
        const entry = server.cameras.get('camera-101');
        entry.lastPollTs = 0;
        await server._pollLoopTick();
    }

    return {
        server,
        logs,
        poll,
        updateOnline,
        get fetchCount() {
            return fetchCount;
        },
        get scheduleCount() {
            return scheduleCount;
        },
    };
}

test('confirmed offline camera is not polled', async () => {
    const t = fixture(false);

    await t.poll();

    assert.equal(t.fetchCount, 0);
    assert.equal(t.logs.warn.length, 0);
    assert.equal(t.scheduleCount, 1);
});

test('confirmed online camera is polled', async () => {
    const t = fixture(true);

    await t.poll();

    assert.equal(t.fetchCount, 1);
    assert.equal(t.logs.warn.length, 0);
});

test('unknown online status retains previous behavior', async () => {
    const t = fixture(null);

    await t.poll();

    assert.equal(t.fetchCount, 1);
});

test('offline camera resumes after confirmed reconnection', async () => {
    const t = fixture(false);

    await t.poll();
    assert.equal(t.fetchCount, 0);

    t.updateOnline(true);

    await t.poll();
    assert.equal(t.fetchCount, 1);

    const entry = t.server.cameras.get('camera-101');

    assert.ok(Buffer.isBuffer(entry.cache.buffer));
});

test('unknown status preserves an active offline block', async () => {
    const t = fixture(false);

    await t.poll();
    assert.equal(t.fetchCount, 0);

    const entry = t.server.cameras.get('camera-101');
    const originalDeadline = entry.offlineUntil;

    t.updateOnline(null);

    assert.equal(entry.offlineUntil, originalDeadline);

    await t.poll();
    assert.equal(t.fetchCount, 0);
});

test('expired offline block allows polling again', async () => {
    const t = fixture(false);
    const entry = t.server.cameras.get('camera-101');

    assert.ok(entry.offlineUntil > Date.now());

    await t.poll();
    assert.equal(t.fetchCount, 0);

    // Ablauf der Frist simulieren, ohne 5 Minuten zu warten.
    entry.offlineUntil = Date.now() - 1;

    await t.poll();

    assert.equal(t.fetchCount, 1);
});

test('new offline confirmation renews the block', async () => {
    const t = fixture(false);
    const entry = t.server.cameras.get('camera-101');

    entry.offlineUntil = Date.now() - 1;

    t.updateOnline(false);

    assert.ok(entry.offlineUntil > Date.now());

    await t.poll();
    assert.equal(t.fetchCount, 0);
});

test('camera stops polling after new offline confirmation', async () => {
    const t = fixture(true);

    await t.poll();
    assert.equal(t.fetchCount, 1);

    t.updateOnline(false);

    await t.poll();
    assert.equal(t.fetchCount, 1);
});
