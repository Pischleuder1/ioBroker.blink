'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(
    path.join(__dirname, '../main.js'),
    'utf8',
);

const start = source.indexOf('async refreshMjpegCameraRegistry()');
const end = source.indexOf('\n\trequestLive(devId)', start);

assert.ok(start >= 0, 'Registry method not found');
assert.ok(end > start, 'Registry method boundary not found');

const method = source.slice(start, end);

const execute = vm.runInNewContext(
    `(async function() {
        ${method.replace(
            'async refreshMjpegCameraRegistry()',
            'return async function refreshMjpegCameraRegistry()'
        )}
    })`,
);

async function fixture(online, deviceType = 'dunlin_camera') {
    const registered = [];

    const adapter = {
        camerasById: new Map([
            [
                '101',
                {
                    id: 101,
                    network_id: 456,
                    name: 'Testkamera',
                    apiType: 'owl',
                    device_type: deviceType,
                    online,
                    battery_state: null,
                    thumbnail: '/thumbnail.jpg',
                },
            ],
        ]),
        mjpegServer: {
            registerCamera: (id, meta, fetchSnapshot) => {
                registered.push({ id, meta, fetchSnapshot });
            },
        },
        session: {},
        toNum: () => null,
    };

    const registry = await execute();
    await registry.call(adapter);

    assert.equal(registered.length, 1);
    return registered[0];
}

test('confirmed offline is forwarded', async () => {
    const result = await fixture(false);
    assert.equal(result.meta.online, false);
});

test('confirmed online is forwarded', async () => {
    const result = await fixture(true);
    assert.equal(result.meta.online, true);
});

test('unknown status is forwarded as null', async () => {
    const result = await fixture(null);
    assert.equal(result.meta.online, null);
});

test('ordinary owl without online status remains unknown', async () => {
    const result = await fixture(undefined, 'owl');
    assert.equal(result.meta.online, null);
});
