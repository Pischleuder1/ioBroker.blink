'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');

const {
    fetchDunlinHlsFile,
} = require('../lib/dunlin-hls-proxy');

describe('Dunlin HLS local proxy', function () {
    let server;
    let port;
    let requests;

    beforeEach(async function () {
        requests = [];

        server = http.createServer((req, res) => {
            requests.push(req.url);

            if (req.url === '/live.m3u8') {
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                });

                res.end(
                    '#EXTM3U\n' +
                    '#EXTINF:2.0,\n' +
                    'seg_00001.ts\n'
                );
                return;
            }

            if (req.url === '/seg_00001.ts') {
                res.writeHead(200, {
                    'Content-Type': 'video/mp2t',
                });

                res.end(Buffer.from('test-video-segment'));
                return;
            }

            if (req.url === '/seg_00002.ts') {
                res.writeHead(302, {
                    Location: 'https://example.invalid/video.ts',
                });
                res.end();
                return;
            }

            if (req.url === '/seg_00003.ts') {
                res.writeHead(200);
                res.end('A'.repeat(1024));
                return;
            }

            res.writeHead(404);
            res.end('Not found');
        });

        await new Promise(resolve => {
            server.listen(0, '127.0.0.1', resolve);
        });

        port = server.address().port;
    });

    afterEach(async function () {
        if (server) {
            server.closeAllConnections?.();

            await new Promise(resolve => {
                server.close(resolve);
            });
        }
    });

    function controller(running = true) {
        return {
            port,
            isRunning: () => running,
        };
    }

    it('fetches a valid HLS playlist', async function () {
        const result = await fetchDunlinHlsFile(
            controller(),
            'live.m3u8'
        );

        assert.equal(
            result.contentType,
            'application/vnd.apple.mpegurl'
        );

        assert.match(
            result.body.toString(),
            /seg_00001\.ts/
        );
    });

    it('fetches a valid video segment', async function () {
        const result = await fetchDunlinHlsFile(
            controller(),
            'seg_00001.ts'
        );

        assert.equal(
            result.body.toString(),
            'test-video-segment'
        );
    });

    it('rejects invalid filenames without HTTP requests', async function () {
        await assert.rejects(
            fetchDunlinHlsFile(
                controller(),
                '../session.json'
            ),
            /Invalid Dunlin HLS filename/
        );

        await assert.rejects(
            fetchDunlinHlsFile(
                controller(),
                'https://example.invalid/video.ts'
            ),
            /Invalid Dunlin HLS filename/
        );

        assert.equal(requests.length, 0);
    });

    it('rejects a stopped controller', async function () {
        await assert.rejects(
            fetchDunlinHlsFile(
                controller(false),
                'live.m3u8'
            ),
            /not running/
        );

        assert.equal(requests.length, 0);
    });

    it('rejects HTTP 404 responses', async function () {
        await assert.rejects(
            fetchDunlinHlsFile(
                controller(),
                'seg_99999.ts'
            ),
            /upstream unavailable/
        );
    });

    it('does not follow HTTP redirects', async function () {
        await assert.rejects(
            fetchDunlinHlsFile(
                controller(),
                'seg_00002.ts'
            ),
            /upstream unavailable/
        );

        assert.deepEqual(
            requests,
            ['/seg_00002.ts']
        );
    });

    it('rejects oversized playlists', async function () {
        const original = server;

        await new Promise(resolve => original.close(resolve));

        server = http.createServer((req, res) => {
            requests.push(req.url);

            res.writeHead(200);
            res.end('A'.repeat(1024 * 1024 + 1));
        });

        await new Promise(resolve => {
            server.listen(port, '127.0.0.1', resolve);
        });

        await assert.rejects(
            fetchDunlinHlsFile(
                controller(),
                'live.m3u8'
            ),
            /response too large/
        );
    });

    it('rejects unavailable upstream connections', async function () {
        await new Promise(resolve => server.close(resolve));
        server = null;

        await assert.rejects(
            fetchDunlinHlsFile(
                controller(),
                'live.m3u8'
            ),
            /upstream connection failed/
        );
    });
});
