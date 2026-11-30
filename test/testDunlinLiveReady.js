'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');

const {
    waitForDunlinHlsReady,
} = require('../lib/dunlin-live-ready');

describe('Dunlin IMMI readiness', function () {
    let server;
    let port;
    let running;
    let requests;
    let handler;

    beforeEach(async function () {
        running = true;
        requests = 0;

        handler = (req, res) => {
            res.writeHead(404);
            res.end();
        };

        server = http.createServer((req, res) => {
            requests++;
            handler(req, res);
        });

        await new Promise(resolve => {
            server.listen(0, '127.0.0.1', resolve);
        });

        port = server.address().port;
    });

    afterEach(async function () {
        server.closeAllConnections?.();

        await new Promise(resolve => {
            server.close(resolve);
        });
    });

    function controller() {
        return {
            port,
            isRunning: () => running,
        };
    }

    function playlist(res, withSegment = true) {
        res.writeHead(200);

        res.end(
            '#EXTM3U\n' +
            (withSegment
                ? '#EXTINF:2.0,\nseg_00001.ts\n'
                : '')
        );
    }

    it('accepts a valid playlist with segment', async function () {
        handler = (req, res) => playlist(res);

        const ready = await waitForDunlinHlsReady(
            controller(),
            {
                timeoutMs: 500,
                intervalMs: 20,
            }
        );

        assert.equal(ready, true);
        assert.equal(requests, 1);
    });

    it('waits until a segment appears', async function () {
        handler = (req, res) => {
            playlist(res, requests >= 3);
        };

        const ready = await waitForDunlinHlsReady(
            controller(),
            {
                timeoutMs: 1000,
                intervalMs: 20,
            }
        );

        assert.equal(ready, true);
        assert.ok(requests >= 3);
    });

    it('rejects a playlist without segments', async function () {
        handler = (req, res) => {
            playlist(res, false);
        };

        await assert.rejects(
            waitForDunlinHlsReady(
                controller(),
                {
                    timeoutMs: 150,
                    intervalMs: 20,
                }
            ),
            /not ready within timeout/
        );
    });

    it('rejects an unavailable HLS server', async function () {
        await assert.rejects(
            waitForDunlinHlsReady(
                controller(),
                {
                    timeoutMs: 150,
                    intervalMs: 20,
                }
            ),
            /not ready within timeout/
        );
    });

    it('detects an already stopped process', async function () {
        running = false;

        await assert.rejects(
            waitForDunlinHlsReady(
                controller(),
                {
                    timeoutMs: 500,
                    intervalMs: 20,
                }
            ),
            /process stopped/
        );

        assert.equal(requests, 0);
    });

    it('detects termination during startup', async function () {
        handler = (req, res) => {
            running = false;
            res.writeHead(404);
            res.end();
        };

        await assert.rejects(
            waitForDunlinHlsReady(
                controller(),
                {
                    timeoutMs: 500,
                    intervalMs: 20,
                }
            ),
            /process stopped/
        );
    });

    it('rejects invalid readiness settings', async function () {
        await assert.rejects(
            waitForDunlinHlsReady(
                controller(),
                {
                    timeoutMs: 0,
                    intervalMs: 20,
                }
            ),
            /Invalid Dunlin readiness configuration/
        );

        assert.equal(requests, 0);
    });
});
