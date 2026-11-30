'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');

const {
    findDunlinLivePort,
} = require('../lib/dunlin-live-port');

describe('Dunlin local port allocation', function () {

    it('returns a valid TCP port', async function () {
        const port = await findDunlinLivePort();

        assert.ok(Number.isInteger(port));
        assert.ok(port >= 1024);
        assert.ok(port <= 65535);
    });

    it('releases the port after allocation', async function () {
        const port = await findDunlinLivePort();

        const server = net.createServer();

        try {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, '127.0.0.1', resolve);
            });

            assert.equal(server.address().port, port);
        } finally {
            if (server.listening) {
                await new Promise(resolve => {
                    server.close(resolve);
                });
            }
        }
    });

    it('avoids a port currently in use', async function () {
        const occupied = net.createServer();

        await new Promise((resolve, reject) => {
            occupied.once('error', reject);
            occupied.listen(0, '127.0.0.1', resolve);
        });

        try {
            const occupiedPort = occupied.address().port;
            const candidatePort = await findDunlinLivePort();

            assert.notEqual(candidatePort, occupiedPort);
        } finally {
            await new Promise(resolve => {
                occupied.close(resolve);
            });
        }
    });

});
