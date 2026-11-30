'use strict';

const net = require('node:net');

/**
 * Ermittelt einen aktuell freien lokalen TCP-Port.
 *
 * Der Port wird ausschließlich auf 127.0.0.1 geprüft.
 * Nach der Prüfung wird der Socket wieder geschlossen.
 *
 * Der spätere Prozessstart muss weiterhin prüfen,
 * ob die Bindung tatsächlich erfolgreich war.
 */
async function findDunlinLivePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();

        let settled = false;

        const fail = () => {
            if (settled) {
                return;
            }

            settled = true;

            try {
                server.close();
            } catch {
                // Keine weiteren Ressourcen freigeben.
            }

            reject(
                new Error('Dunlin local port allocation failed')
            );
        };

        server.once('error', fail);

        server.listen(0, '127.0.0.1', () => {
            if (settled) {
                return;
            }

            const address = server.address();
            const port = address?.port;

            if (
                !Number.isInteger(port) ||
                port < 1024 ||
                port > 65535
            ) {
                fail();
                return;
            }

            server.close(error => {
                if (settled) {
                    return;
                }

                settled = true;

                if (error) {
                    reject(
                        new Error(
                            'Dunlin local port release failed'
                        )
                    );
                    return;
                }

                resolve(port);
            });
        });
    });
}

module.exports = {
    findDunlinLivePort,
};
