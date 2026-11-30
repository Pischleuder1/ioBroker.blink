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

        return originalLoad.call(
            this, request, parent, isMain
        );
    };

    AdapterFactory = require('../main.js');
} finally {
    Module._load = originalLoad;
}

function request(port, route, method = 'GET') {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: route,
            method,
            agent: false,
        }, res => {
            const chunks = [];

            res.on('data', chunk => chunks.push(chunk));

            res.on('end', () => resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks),
            }));

            res.on('error', reject);
        });

        req.on('error', reject);
        req.end();
    });
}

async function listen(server, port = 0) {
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
    });

    return server.address().port;
}

async function close(server) {
    if (!server || !server.listening) {
        return;
    }

    server.closeAllConnections?.();

    await new Promise(resolve => server.close(resolve));
}

test('Dunlin HLS HTTP integration', async () => {
    const root = fs.mkdtempSync(
        path.join(os.tmpdir(), 'blink-dunlin-http-')
    );

    const upstreamRequests = [];

    let running = true;
    let upstream = null;
    let adapter = null;

    try {
        upstream = http.createServer((req, res) => {
            upstreamRequests.push(req.url);

            if (req.url === '/live.m3u8') {
                res.writeHead(200, {
                    'Content-Type':
                        'application/vnd.apple.mpegurl',
                });

                res.end([
                    '#EXTM3U',
                    '#EXTINF:2.0,',
                    'seg_00001.ts',
                    '',
                ].join('\n'));

                return;
            }

            if (req.url === '/seg_00001.ts') {
                res.writeHead(200, {
                    'Content-Type': 'video/mp2t',
                });

                res.end('dunlin-video-test');
                return;
            }

            res.writeHead(404);
            res.end('Not found');
        });

        const upstreamPort = await listen(upstream);

        // Freien Testport für den öffentlichen
        // HLS-Server reservieren und freigeben.
        const probe = http.createServer();
        const publicPort = await listen(probe);
        await close(probe);

        adapter = AdapterFactory();

        adapter.cfg = {
            snapshotDir: root,
            hlsPort: publicPort,
            streamPort: publicPort - 1,
            streamToken: 'dunlin-test-token',
        };

        adapter.resolveStreamHost = () => '127.0.0.1';

        adapter.log = {
            info() {},
            warn() {},
            debug() {},
            error() {},
        };

        adapter.liveSessions = new Map();
        adapter.liveProcesses = new Map();

        adapter.liveSessions.set('dunlin-test', {
            backend: 'dunlin_immi',
        });

        adapter.liveProcesses.set('dunlin-test', {
            port: upstreamPort,
            isRunning: () => running,
        });

        await adapter.startHlsServer();

        const base = '/live/dunlin-test/';

        // 1. Fehlender Token
        const missing = await request(
            publicPort,
            base + 'index.m3u8'
        );

        assert.equal(missing.status, 401);
        assert.equal(upstreamRequests.length, 0);

        // 2. Ungültiger Token
        const wrong = await request(
            publicPort,
            base + 'index.m3u8?token=wrong'
        );

        assert.equal(wrong.status, 401);
        assert.equal(upstreamRequests.length, 0);

        // 3. Gültige Playlist
        const playlist = await request(
            publicPort,
            base + 'index.m3u8?token=dunlin-test-token'
        );

        assert.equal(playlist.status, 200);

        assert.match(
            playlist.body.toString(),
            /seg_00001\.ts\?token=dunlin-test-token/
        );

        assert.equal(
            Number(playlist.headers['content-length']),
            playlist.body.length
        );

        assert.deepEqual(
            upstreamRequests,
            ['/live.m3u8']
        );

        // 4. Segment ohne Token
        const missingSegment = await request(
            publicPort,
            base + 'seg_00001.ts'
        );

        assert.equal(missingSegment.status, 401);
        assert.equal(upstreamRequests.length, 1);

        // 5. Segment mit gültigem Token
        const segment = await request(
            publicPort,
            base + 'seg_00001.ts?token=dunlin-test-token'
        );

        assert.equal(segment.status, 200);

        assert.equal(
            segment.body.toString(),
            'dunlin-video-test'
        );

        assert.deepEqual(
            upstreamRequests,
            ['/live.m3u8', '/seg_00001.ts']
        );

        // 6. HEAD-Anfrage
        const head = await request(
            publicPort,
            base + 'index.m3u8?token=dunlin-test-token',
            'HEAD'
        );

        assert.equal(head.status, 200);
        assert.equal(head.body.length, 0);

        // 7. Controller nicht mehr aktiv
        running = false;

        const stopped = await request(
            publicPort,
            base + 'index.m3u8?token=dunlin-test-token'
        );

        assert.equal(stopped.status, 503);

        // 8. Fehler des internen Servers
        running = true;

        const unavailable = await request(
            publicPort,
            base + 'seg_99999.ts?token=dunlin-test-token'
        );

        assert.equal(unavailable.status, 502);

    } finally {
        if (adapter) {
            await adapter.stopHlsServer();
        }

        await close(upstream);

        fs.rmSync(root, {
            recursive: true,
            force: true,
        });
    }
});
