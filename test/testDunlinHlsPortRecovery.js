'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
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

describe('Dunlin HLS port recovery', function () {
    it('recovers after a real TCP port conflict', async function () {
        const blocker = http.createServer((req, res) => {
            res.writeHead(200);
            res.end('occupied');
        });

        const tmp = fs.mkdtempSync(
            path.join(os.tmpdir(), 'dunlin-port-test-')
        );

        let adapter;
        let blockerListening = false;

        try {
            // Der Testserver belegt den Port auf allen
            // IPv4-Adressen des lokalen Rechners.
            await new Promise((resolve, reject) => {
                blocker.once('error', reject);

                blocker.listen(0, '0.0.0.0', resolve);
            });

            blockerListening = true;

            const occupiedPort = blocker.address().port;

            assert.ok(occupiedPort >= 1024);

            adapter = AdapterFactory();

            adapter.cfg = {
                hlsPort: occupiedPort,
                streamPort: occupiedPort - 1,
                snapshotDir: tmp,
                streamToken: 'test-token-only',
                streamPublicHost: '127.0.0.1',
            };

            adapter.log = {
                info() {},
                warn() {},
                debug() {},
                error() {},
            };

            adapter.resolveStreamHost = () => '127.0.0.1';

            // Erster Versuch: Port ist belegt.
            await assert.rejects(
                adapter.startHlsServer(),
                error => error.code === 'EADDRINUSE'
            );

            assert.equal(
                adapter.hlsServer,
                null,
                'Failed server reference must be cleared'
            );

            console.log('Portkonflikt erkannt: OK');
            console.log('Serverreferenz zurückgesetzt: OK');

            // Blockierenden Server schließen.
            await new Promise((resolve, reject) => {
                blocker.close(error => {
                    if (error) {
                        reject(error);
                    } else {
                        resolve();
                    }
                });
            });

            blockerListening = false;

            // Zweiter Versuch: derselbe Port muss
            // jetzt wieder verwendet werden können.
            await adapter.startHlsServer();

            assert.ok(adapter.hlsServer);
            assert.equal(adapter.hlsServer.listening, true);

            assert.equal(
                adapter.hlsServer.address().port,
                occupiedPort
            );

            console.log('HLS-Wiederanlauf: OK');

            await adapter.stopHlsServer();

            assert.equal(adapter.hlsServer, null);

            console.log('HLS-Serverbereinigung: OK');

        } finally {
            if (adapter?.hlsServer) {
                try {
                    await adapter.stopHlsServer();
                } catch {
                    // Testressourcen bestmöglich freigeben.
                }
            }

            if (blockerListening) {
                await new Promise(resolve => {
                    blocker.close(() => resolve());
                });
            }

            fs.rmSync(tmp, {
                recursive: true,
                force: true,
            });
        }
    });
});
