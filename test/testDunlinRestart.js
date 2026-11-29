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
    '// Nach einem Adapter-Neustart kann v4 zeitweise fehlen.',
);
const endMarker = 'this.camerasById.set(devId, cam);';
const end = source.indexOf(endMarker, start);

assert.ok(start >= 0, 'Fallback-Beginn fehlt');
assert.ok(end > start, 'Fallback-Ende fehlt');

const snippet = source.slice(
    start,
    end + endMarker.length,
);

const restore = vm.runInNewContext(
    `(
        async function(cam, devId, base, accountId) {
            ${snippet}
            return cam;
        }
    )`,
);

function fixture(overrides = {}) {
    const states = {
        'cameras.101.info.device_type': {
            val: 'dunlin_camera',
            ack: true,
        },
        'cameras.101.info.network_id': {
            val: 10,
            ack: true,
        },
        'cameras.101.info.account_id': {
            val: '456',
            ack: true,
        },
        ...overrides,
    };

    const reads = [];

    const adapter = {
        camerasById: new Map(),
        getStateAsync: async id => {
            reads.push(id);
            return states[id] ?? null;
        },
        log: { debug: () => {} },
    };

    const cam = {
        id: 101,
        network_id: 10,
        apiType: 'owl',
        device_type: null,
        thumbnail: null,
        name: 'SERIAL_PLACEHOLDER',
    };

    return { adapter, cam, reads };
}

async function run(f, accountId = 456) {
    return restore.call(
        f.adapter,
        f.cam,
        '101',
        'cameras.101',
        accountId,
    );
}

describe('Dunlin restart fallback', () => {
    it('restores confirmed type for matching IDs', async () => {
        const f = fixture();
        const result = await run(f);

        assert.equal(result.device_type, 'dunlin_camera');
        assert.equal(result.online, null);
        assert.equal(f.adapter.camerasById.get('101'), result);
        assert.equal(f.reads.length, 3);
    });

    it('rejects a different network ID', async () => {
        const f = fixture({
            'cameras.101.info.network_id': {
                val: 99,
                ack: true,
            },
        });

        const result = await run(f);
        assert.equal(result.device_type, null);
    });

    it('rejects a different account ID', async () => {
        const f = fixture({
            'cameras.101.info.account_id': {
                val: '999',
                ack: true,
            },
        });

        const result = await run(f);
        assert.equal(result.device_type, null);
    });

    it('rejects unconfirmed saved states', async () => {
        const f = fixture({
            'cameras.101.info.device_type': {
                val: 'dunlin',
                ack: false,
            },
        });

        const result = await run(f);
        assert.equal(result.device_type, null);
    });

    it('rejects missing saved identity', async () => {
        const f = fixture({
            'cameras.101.info.account_id': null,
        });

        const result = await run(f);
        assert.equal(result.device_type, null);
    });

    it('does not reclassify a normal owl', async () => {
        const f = fixture({
            'cameras.101.info.device_type': {
                val: 'owl',
                ack: true,
            },
        });

        const result = await run(f);
        assert.equal(result.device_type, null);
    });

    it('preserves a previously recognized Dunlin', async () => {
        const f = fixture();

        f.adapter.camerasById.set('101', {
            id: 101,
            network_id: 10,
            device_type: 'dunlin_camera',
            firmware: 'cam-1.6.4422',
            thumbnail: '/previous-thumbnail.jpg',
            name: 'Pan-Tilt 2K+',
        });

        const result = await run(f);

        assert.equal(result.device_type, 'dunlin_camera');
        assert.equal(result.name, 'Pan-Tilt 2K+');
        assert.equal(result.thumbnail, '/previous-thumbnail.jpg');
        assert.equal(result.online, null);
        assert.equal(f.reads.length, 0);
    });

    it('does not restore a previous camera from another network', async () => {
        const f = fixture({
            'cameras.101.info.device_type': null,
        });

        f.adapter.camerasById.set('101', {
            id: 101,
            network_id: 99,
            device_type: 'dunlin_camera',
            thumbnail: '/wrong-network.jpg',
        });

        const result = await run(f);

        assert.equal(result.device_type, null);
        assert.equal(result.thumbnail, null);
    });
});
