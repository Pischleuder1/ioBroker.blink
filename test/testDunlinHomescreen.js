'use strict';

// @ts-nocheck

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { describe, it } = require('mocha');

const source = fs.readFileSync(
    path.join(__dirname, '../lib/blink-api.js'),
    'utf8',
);

const start = source.indexOf('async function getDevices(');
const end = source.indexOf('\n/**', start);

assert.ok(start >= 0 && end > start);

function firstDefined(...values) {
    return values.find(v => v !== null && v !== undefined && v !== '');
}

const session = {
    accessToken: 'TEST_TOKEN',
    apiHost: 'example.invalid',
};

function createFixture(v3, v4, failV4 = false) {
    const requests = [];
    const auxiliaryCalls = [];

    const context = {
        Date,
        String,
        Number,
        Boolean,
        Map,
        Array,
        firstDefined,
        deepFindByKeys: () => null,
        batteryToVolt: () => null,
        dbg: () => {},
        _getAccountId: async () => 456,
        _getCameraConfigCached: async (...args) => {
            auxiliaryCalls.push({ kind: 'config', args });
            return null;
        },
        _getCameraSignalsCached: async (...args) => {
            auxiliaryCalls.push({ kind: 'signals', args });
            return null;
        },
        _restGet: async url => {
            requests.push(url);

            if (url.includes('/api/v3/')) {
                return v3;
            }

            if (url.includes('/api/v4/')) {
                if (failV4) {
                    throw new Error('HTTP 503');
                }
                return v4;
            }

            throw new Error('Unexpected request');
        },
    };

    const getDevices = vm.runInNewContext(
        source.slice(start, end) + '\ngetDevices',
        context,
    );

    return { getDevices, requests, auxiliaryCalls, session: { ...session } };
}

function v3Data() {
    return {
        networks: [],
        sync_modules: [],
        cameras: [],
        doorbells: [],
        owls: [
            {
                id: 101,
                network_id: 10,
                type: 'dunlin',
                name: 'SERIAL_PLACEHOLDER',
                status: 'offline',
                fw_version: '',
                thumbnail: null,
            },
            {
                id: 202,
                network_id: 20,
                type: 'chickadee',
                name: 'Bestehende Mini',
                thumbnail: '/old-mini.jpg',
            },
        ],
    };
}

function v4Data() {
    return {
        owls: [
            {
                id: 101,
                network_id: 10,
                type: 'owl',
                ring_device_type: 'dunlin_camera',
                name: 'Neue Pan-Tilt',
                status: 'online',
                fw_version: 'cam-1.6.4422',
                thumbnail: '/dunlin-new.jpg',
            },
        ],
    };
}

describe('Dunlin v4 homescreen integration', () => {
    it('recognizes dunlin_camera even with type owl', async () => {
        const fixture = createFixture(v3Data(), v4Data());
        const result = await fixture.getDevices(fixture.session);
        const camera = result.cameras.find(c => c.id === 101);

        assert.ok(camera);
        assert.equal(camera.apiType, 'owl');
        assert.equal(camera.device_type, 'dunlin_camera');
        assert.equal(fixture.requests.length, 2);
    });

    it('uses v4 name, firmware, online and thumbnail', async () => {
        const fixture = createFixture(v3Data(), v4Data());
        const result = await fixture.getDevices(fixture.session);
        const camera = result.cameras.find(c => c.id === 101);

        assert.equal(camera.name, 'Neue Pan-Tilt');
        assert.equal(camera.firmware, 'cam-1.6.4422');
        assert.equal(camera.online, true);
        assert.equal(camera.thumbnail, '/dunlin-new.jpg');
    });

    it('preserves existing non-dunlin cameras', async () => {
        const fixture = createFixture(v3Data(), v4Data());
        const result = await fixture.getDevices(fixture.session);
        const camera = result.cameras.find(c => c.id === 202);

        assert.ok(camera);
        assert.equal(camera.name, 'Bestehende Mini');
        assert.equal(camera.thumbnail, '/old-mini.jpg');
        assert.equal(camera.apiType, 'owl');
    });

    it('falls back to v3 when v4 fails', async () => {
        const fixture = createFixture(v3Data(), null, true);
        const result = await fixture.getDevices(fixture.session);
        const camera = result.cameras.find(c => c.id === 101);

        assert.ok(camera);
        assert.equal(camera.name, 'SERIAL_PLACEHOLDER');
        assert.equal(result.cameras.length, 2);
    });

    it('preserves explicit v3 dunlin type when v4 fails', async () => {
        const fixture = createFixture(v3Data(), null, true);
        const result = await fixture.getDevices(fixture.session);
        const camera = result.cameras.find(c => c.id === 101);

        assert.ok(camera);
        assert.equal(camera.device_type, 'dunlin');
        assert.equal(camera.apiType, 'owl');
    });

    it('ignores ambiguous v4 camera matches', async () => {
        const v4 = v4Data();
        v4.owls.push({
            ...v4.owls[0],
            name: 'Duplicate',
        });

        const fixture = createFixture(v3Data(), v4);
        const result = await fixture.getDevices(fixture.session);
        const camera = result.cameras.find(c => c.id === 101);

        assert.equal(camera.name, 'SERIAL_PLACEHOLDER');
        assert.equal(camera.device_type, 'dunlin');
        assert.notEqual(camera.name, 'Duplicate');
    });

    it('reuses a successful v4 response within cache TTL', async () => {
        const f = createFixture(v3Data(), v4Data());

        await f.getDevices(f.session);
        await f.getDevices(f.session);

        const v3Requests = f.requests.filter(x => x.includes('/api/v3/'));
        const v4Requests = f.requests.filter(x => x.includes('/api/v4/'));

        assert.equal(v3Requests.length, 2);
        assert.equal(v4Requests.length, 1);
    });

    it('refreshes v4 after cache expiration', async () => {
        const f = createFixture(v3Data(), v4Data());

        await f.getDevices(f.session);

        assert.ok(f.session._dunlinV4Cache);
        f.session._dunlinV4Cache.expiresAt = 0;

        await f.getDevices(f.session);

        const v4Requests = f.requests.filter(x => x.includes('/api/v4/'));
        assert.equal(v4Requests.length, 2);
    });

    it('caches v4 failures temporarily while preserving v3', async () => {
        const f = createFixture(v3Data(), null, true);

        const first = await f.getDevices(f.session);
        const second = await f.getDevices(f.session);

        assert.equal(first.cameras.length, 2);
        assert.equal(second.cameras.length, 2);

        const v4Requests = f.requests.filter(x => x.includes('/api/v4/'));
        assert.equal(v4Requests.length, 1);

        assert.ok(f.session._dunlinV4Cache);
        assert.equal(f.session._dunlinV4Cache.data, null);
    });

    it('does not reuse the cache after API host changes', async () => {
        const f = createFixture(v3Data(), v4Data());

        await f.getDevices(f.session);

        f.session.apiHost = 'rest-e003.immedia-semi.com';

        await f.getDevices(f.session);

        const v4Requests = f.requests.filter(x => x.includes('/api/v4/'));
        assert.equal(v4Requests.length, 2);
    });

    it('does not report cached online status as fresh', async () => {
        const f = createFixture(v3Data(), v4Data());

        const first = await f.getDevices(f.session);
        const second = await f.getDevices(f.session);

        const freshCamera = first.cameras.find(c => c.id === 101);
        const cachedCamera = second.cameras.find(c => c.id === 101);

        assert.equal(freshCamera.online, true);
        assert.equal(cachedCamera.online, null);
        assert.equal(cachedCamera.name, 'Neue Pan-Tilt');
        assert.equal(cachedCamera.device_type, 'dunlin_camera');
    });


    it('skips legacy auxiliary calls for recognized Dunlin', async () => {
        for (const useV4 of [false, true]) {
            const v3 = v3Data();

            if (useV4) {
                // Keine explizite Dunlin-Kennung in v3.
                // Nur der v4-Homescreen identifiziert das Modell.
                v3.owls[0].type = 'owl';
            }

            const f = createFixture(
                v3,
                useV4 ? v4Data() : null,
                !useV4,
            );

            const result = await f.getDevices(f.session);
            const dunlin = result.cameras.find(c => c.id === 101);

            assert.ok(dunlin);
            assert.ok(
                String(dunlin.device_type).startsWith('dunlin'),
            );

            const dunlinCalls = f.auxiliaryCalls.filter(
                call => String(call.args[4]) === '101',
            );

            assert.equal(
                dunlinCalls.length,
                0,
                'Dunlin must not use legacy Owl auxiliary requests',
            );
        }
    });

    it('preserves auxiliary requests for existing Mini cameras', async () => {
        const f = createFixture(v3Data(), v4Data());

        const result = await f.getDevices(f.session);

        const mini = result.cameras.find(c => c.id === 202);
        assert.ok(mini);
        assert.equal(mini.apiType, 'owl');

        const miniCalls = f.auxiliaryCalls.filter(
            call => String(call.args[4]) === '202',
        );

        assert.ok(
            miniCalls.some(call => call.kind === 'config'),
            'Existing Mini must retain configuration lookup',
        );

        assert.ok(
            miniCalls.some(call => call.kind === 'signals'),
            'Existing Mini must retain signal lookup',
        );
    });

});
