'use strict';

// @ts-nocheck

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('mocha');

const source = fs.readFileSync(
    path.join(__dirname, '../main.js'),
    'utf8',
);

const start = source.indexOf(
    "if (typeof cam.online === 'boolean')",
);

const end = source.indexOf(
    '// Account ID pro Kamera spiegeln',
    start,
);

assert.ok(start >= 0);
assert.ok(end > start);

const body = source.slice(start, end);

const execute = vm.runInNewContext(
    `(
        async function(cam, base) {
            ${body}
        }
    )`,
);

function fixture(deviceType, online) {
    const writes = [];

    const adapter = {
        setStateAsync: async (...args) => {
            writes.push(args);
        },
    };

    const cam = {
        device_type: deviceType,
        online,
    };

    return { adapter, cam, writes };
}

async function run(f) {
    await execute.call(f.adapter, f.cam, 'cameras.101');
}

describe('Dunlin online state handling', () => {
    it('writes confirmed online status', async () => {
        const f = fixture('dunlin_camera', true);

        await run(f);

        assert.equal(f.writes.length, 2);        assert.equal(f.writes[0][0], 'cameras.101.status.online');
        assert.equal(f.writes[0][1], true);
        assert.equal(
            f.writes[1][0],
            'cameras.101.status.online_known',
        );
        assert.equal(f.writes[1][1], true);

    });

    it('clears unknown Dunlin online status', async () => {
        const f = fixture('dunlin_camera', null);

        await run(f);

        assert.equal(f.writes.length, 1);        assert.equal(f.writes[0][0], 'cameras.101.status.online_known');
        assert.equal(f.writes[0][1], false);
        assert.equal(f.writes[0][2], true);
    });

    it('does not change normal owl without status', async () => {
        const f = fixture(null, null);

        await run(f);

        assert.equal(f.writes.length, 0);
    });

    it('writes confirmed offline status', async () => {
        const f = fixture('dunlin', false);

        await run(f);

        assert.equal(f.writes.length, 2);        assert.equal(f.writes[0][1], false);
        assert.equal(
            f.writes[1][0],
            'cameras.101.status.online_known',
        );
        assert.equal(f.writes[1][1], true);

    });
});
