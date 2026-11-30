'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');

const {
    prepareDunlinHlsResponse,
} = require('../lib/dunlin-hls-response');

describe('Dunlin HLS public response', function () {
    let server;
    let port;
    let requests;

    const streamToken = 'test-secret-token';

    beforeEach(async function () {
        requests = [];

        server = http.createServer((req, res) => {
            requests.push(req.url);

            if (req.url === '/live.m3u8') {
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.apple.mpegurl',
                });

                res.end([
                    '#EXTM3U',
                    '#EXT-X-VERSION:3',
                    '#EXTINF:2.0,',
                    'seg_00001.ts',
                    '#EXTINF:2.0,',
                    'seg_00002.ts',
                    '',
                ].join('\n'));

                return;
            }

            if (req.url === '/seg_00001.ts') {
                res.writeHead(200, {
                    'Content-Type': 'video/mp2t',
                });

                res.end(Buffer.from('video-segment-1'));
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

    it('translates index.m3u8 to live.m3u8', async function () {
        const result = await prepareDunlinHlsResponse(
            controller(),
            'index.m3u8',
            streamToken
        );

        assert.equal(result.statusCode, 200);

        assert.deepEqual(requests, ['/live.m3u8']);

        assert.equal(
            result.headers['Content-Type'],
            'application/vnd.apple.mpegurl'
        );
    });

    it('adds authentication to every playlist segment', async function () {
        const result = await prepareDunlinHlsResponse(
            controller(),
            'index.m3u8',
            streamToken
        );

        const playlist = result.body.toString('utf8');

        assert.match(
            playlist,
            /seg_00001\.ts\?token=test-secret-token/
        );

        assert.match(
            playlist,
            /seg_00002\.ts\?token=test-secret-token/
        );

        assert.equal(
            result.headers['Content-Length'],
            result.body.length
        );
    });

    it('preserves binary video segments', async function () {
        const result = await prepareDunlinHlsResponse(
            controller(),
            'seg_00001.ts',
            streamToken
        );

        assert.equal(
            result.body.toString(),
            'video-segment-1'
        );

        assert.equal(
            result.headers['Content-Type'],
            'video/mp2t'
        );

        assert.equal(
            result.headers['Content-Length'],
            result.body.length
        );
    });

    it('rejects missing stream tokens without upstream requests', async function () {
        await assert.rejects(
            prepareDunlinHlsResponse(
                controller(),
                'index.m3u8',
                ''
            ),
            /stream token required/
        );

        assert.equal(requests.length, 0);
    });

    it('rejects invalid filenames without upstream requests', async function () {
        await assert.rejects(
            prepareDunlinHlsResponse(
                controller(),
                '../session.json',
                streamToken
            ),
            /Invalid public Dunlin HLS filename/
        );

        assert.equal(requests.length, 0);
    });

    it('rejects a stopped IMMI controller', async function () {
        await assert.rejects(
            prepareDunlinHlsResponse(
                controller(false),
                'index.m3u8',
                streamToken
            ),
            /not running/
        );

        assert.equal(requests.length, 0);
    });

    it('rejects unavailable HLS segments', async function () {
        await assert.rejects(
            prepareDunlinHlsResponse(
                controller(),
                'seg_99999.ts',
                streamToken
            ),
            /upstream unavailable/
        );
    });
});
