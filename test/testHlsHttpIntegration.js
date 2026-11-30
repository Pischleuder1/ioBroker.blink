'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { test } = require('node:test');
const Module = require('node:module');

const originalLoad = Module._load;

let AdapterFactory;

try {
    Module._load = function (request, parent, isMain) {
        if (request === '@iobroker/adapter-core') {
            return {
                Adapter: class {
                    constructor() {}

                    on() {
                        return this;
                    }
                },
            };
        }

        return originalLoad.call(this, request, parent, isMain);
    };

    AdapterFactory = require('../main.js');
} finally {
    Module._load = originalLoad;
}

function request(port, route, method = 'GET') {
    return new Promise((resolve, reject) => {
        http.get;
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: route,
            method,
        }, res => {
            const chunks = [];

            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
            }));
        });

        req.on('error', reject);
        req.end();
    });
}

test('HLS HTTP authentication and playlist delivery', async () => {
    const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'blink-hls-test-')
    );

    const devId = 'testcamera';
    const liveDir = path.join(root, 'live', devId);

    fs.mkdirSync(liveDir, { recursive: true });

    fs.writeFileSync(
        path.join(liveDir, 'index.m3u8'),
        '#EXTM3U\n#EXTINF:1.0,\nseg_001.ts\n'
    );

    fs.writeFileSync(
        path.join(liveDir, 'seg_001.ts'),
        Buffer.from('test-segment')
    );

    const adapter = AdapterFactory();

    adapter.cfg = {
        snapshotDir: root,
        hlsPort: 0,
        streamPort: 0,
        streamToken: 'integration-secret',
    };

    adapter.resolveStreamHost = () => '127.0.0.1';
    adapter.log = {
        info() {},
        warn() {},
        error() {},
        debug() {},
    };

    // Einen freien lokalen Port für den Test reservieren.
    const probe = http.createServer();

    await new Promise(resolve =>
        probe.listen(0, '127.0.0.1', resolve)
    );

    const port = probe.address().port;

    await new Promise(resolve => probe.close(resolve));

    adapter.cfg.hlsPort = port;

    try {
        await adapter.startHlsServer();

        const missing = await request(
            port,
            '/live/testcamera/index.m3u8'
        );

        assert.equal(missing.status, 401);

        const wrong = await request(
            port,
            '/live/testcamera/index.m3u8?token=wrong'
        );

        assert.equal(wrong.status, 401);

        const playlist = await request(
            port,
            '/live/testcamera/index.m3u8?token=integration-secret'
        );

        assert.equal(playlist.status, 200);

        assert.match(
            playlist.body.toString(),
            /seg_001\.ts\?token=integration-secret/
        );

        assert.equal(
            Number(playlist.headers['content-length']),
            playlist.body.length
        );

        const segment = await request(
            port,
            '/live/testcamera/seg_001.ts?token=integration-secret'
        );

        assert.equal(segment.status, 200);
        assert.equal(segment.body.toString(), 'test-segment');

        const blockedSegment = await request(
            port,
            '/live/testcamera/seg_001.ts'
        );

        assert.equal(blockedSegment.status, 401);

        const outside = path.join(root, 'outside.ts');
        fs.writeFileSync(outside, 'outside');

        fs.symlinkSync(
            outside,
            path.join(liveDir, 'seg_002.ts')
        );

        const linked = await request(
            port,
            '/live/testcamera/seg_002.ts?token=integration-secret'
        );

        assert.equal(linked.status, 404);

    } finally {
        await adapter.stopHlsServer();

        fs.rmSync(root, {
            recursive: true,
            force: true,
        });
    }
});
