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

const startMarker = "} else if (cmd === 'motion_detect') {";
const endMarker = "} else if (cmd === 'snapshot') {";

const start = source.indexOf(startMarker);
const end = source.indexOf(endMarker, start);

assert.ok(start >= 0, 'Motion-Befehlszweig fehlt');
assert.ok(end > start, 'Motion-Ende fehlt');

const body = source.slice(start + startMarker.length, end);

const execute = vm.runInNewContext(
    `(
        async function(cam, state, devId, id, blinkApi) {
            ${body}
        }
    )`,
);

function fixture(deviceType) {
    const calls = {
        motion: [],
        states: [],
    };

    const adapter = {
        session: { accessToken: 'TEST' },
        stripNs: id => id,
        setStateAsync: async (...args) => {
            calls.states.push(args);
        },
    };

    const blinkApi = {
        setMotion: async (...args) => {
            calls.motion.push(args);
        },
    };

    const cam = {
        id: 101,
        network_id: 10,
        apiType: 'owl',
        device_type: deviceType,
    };

    return { adapter, blinkApi, cam, calls };
}

async function run(fixture, enabled = true) {
    return execute.call(
        fixture.adapter,
        fixture.cam,
        { val: enabled },
        '101',
        'cameras.101.commands.motion_detect',
        fixture.blinkApi,
    );
}

describe('Dunlin motion command protection', () => {
    it('blocks dunlin_camera without API request', async () => {
        const f = fixture('dunlin_camera');

        await assert.rejects(
            run(f),
            /Dunlin motion control is not supported yet/,
        );

        assert.equal(f.calls.motion.length, 0);
        assert.equal(f.calls.states.length, 0);
    });

    it('blocks dunlin without API request', async () => {
        const f = fixture('dunlin');

        await assert.rejects(
            run(f, false),
            /Dunlin motion control is not supported yet/,
        );

        assert.equal(f.calls.motion.length, 0);
    });

    it('preserves motion control for normal owl', async () => {
        const f = fixture(null);

        await run(f, true);

        assert.equal(f.calls.motion.length, 1);
        assert.equal(f.calls.motion[0][3], true);
        assert.equal(f.calls.motion[0][4], 'owl');
    });

    it('preserves disabling motion for normal owl', async () => {
        const f = fixture(null);

        await run(f, false);

        assert.equal(f.calls.motion.length, 1);
        assert.equal(f.calls.motion[0][3], false);
        assert.equal(f.calls.motion[0][4], 'owl');
    });
});
