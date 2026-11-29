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

const start = source.indexOf('async onStateChange(id, state) {');
const end = source.indexOf(
    '\n\tasync updateArchiveAvailabilityState(',
    start,
);

assert.ok(start >= 0, 'onStateChange not found');
assert.ok(end > start, 'onStateChange end not found');

const method = source.slice(start, end).trim();

function fixture({ dunlin = true, fail = false } = {}) {
    const calls = {
        snapshot: [],
        live: [],
        states: [],
        info: [],
        warn: [],
    };

    const blinkApi = {
        snapshot: async (...args) => {
            calls.snapshot.push(args);

            if (fail) {
                throw new Error('Test download failed');
            }

            args[6].capturedAt = null;
        },
    };

    const context = {
        blinkApi,
        path,
        Date,
    };

    const handler = vm.runInNewContext(
        `({ ${method} }).onStateChange`,
        context,
    );

    const adapter = {
        session: { accessToken: 'TEST' },
        cfg: { snapshotDir: '/tmp/dunlin-command-test' },

        camerasById: new Map([
            [
                '101',
                {
                    id: 101,
                    network_id: 10,
                    name: 'Testkamera',
                    apiType: 'owl',
                    device_type: dunlin
                        ? 'dunlin_camera'
                        : null,
                    thumbnail: '/thumbnail/thumbnail.jpg',
                },
            ],
        ]),

        stripNs: id => id.replace(/^blink\.0\./, ''),

        setStateAsync: async (...args) => {
            calls.states.push(args);
        },

        setLiveStates: async (...args) => {
            calls.live.push(args);
        },

        log: {
            info: message => calls.info.push(message),
            warn: message => calls.warn.push(message),
        },
    };

    return {
        calls,
        run: state => handler.call(
            adapter,
            'blink.0.cameras.101.commands.snapshot',
            state,
        ),
    };
}

function wasReset(calls) {
    return calls.states.some(
        args =>
            args[0] === 'cameras.101.commands.snapshot' &&
            args[1] === false &&
            args[2] === true,
    );
}

describe('Dunlin manual snapshot command', () => {
    it('saves a Dunlin thumbnail and logs success', async () => {
        const f = fixture();

        await f.run({ val: true, ack: false });

        assert.equal(f.calls.snapshot.length, 1);
        assert.equal(f.calls.snapshot[0][5], 'dunlin');
        assert.equal(f.calls.live.length, 1);
        assert.equal(f.calls.info.length, 1);
        assert.match(f.calls.info[0], /Dunlin thumbnail saved/);
        assert.equal(f.calls.warn.length, 0);
        assert.ok(wasReset(f.calls));
    });

    it('resets the command after a failed download', async () => {
        const f = fixture({ fail: true });

        await f.run({ val: true, ack: false });

        assert.equal(f.calls.snapshot.length, 1);
        assert.equal(f.calls.live.length, 0);
        assert.equal(f.calls.info.length, 0);
        assert.equal(f.calls.warn.length, 1);
        assert.match(f.calls.warn[0], /Test download failed/);
        assert.ok(wasReset(f.calls));
    });

    it('preserves normal Owl snapshot behavior', async () => {
        const f = fixture({ dunlin: false });

        await f.run({ val: true, ack: false });

        assert.equal(f.calls.snapshot.length, 1);
        assert.equal(f.calls.snapshot[0][5], 'owl');
        assert.equal(f.calls.live.length, 1);
        assert.equal(f.calls.info.length, 0);
        assert.ok(wasReset(f.calls));
    });

    it('ignores acknowledged and false commands', async () => {
        const f = fixture();

        await f.run({ val: true, ack: true });
        await f.run({ val: false, ack: false });

        assert.equal(f.calls.snapshot.length, 0);
        assert.equal(f.calls.states.length, 0);
    });
});
