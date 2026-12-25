'use strict';

const timers = require('node:timers');

const WebSocket = require('ws');

const { BlinkSignallingProtocol } = require('./signalling-protocol');

/**
 * Opens a WebSocket connection with a bounded handshake timeout.
 *
 * @param url WebSocket endpoint.
 * @param headers Connection request headers.
 */
function connectWebSocket(url, headers = {}) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, {
			headers,
			handshakeTimeout: 5000,
			perMessageDeflate: false,
		});

		const timeout = timers.setTimeout(() => {
			ws.terminate();
			reject(new Error('Verbindungs-Timeout'));
		}, 5000);

		ws.once('open', () => {
			timers.clearTimeout(timeout);
			resolve(ws);
		});

		ws.once('error', error => {
			timers.clearTimeout(timeout);
			reject(error);
		});
	});
}

async function selfTest() {
	const server = new WebSocket.Server({
		host: '127.0.0.1',
		port: 0,
	});

	try {
		await new Promise((resolve, reject) => {
			server.once('listening', resolve);
			server.once('error', reject);
		});

		const address = server.address();

		if (!address || typeof address === 'string') {
			throw new Error('SELF_TEST_ADDRESS_UNAVAILABLE');
		}

		const port = address.port;

		const received = new Promise((resolve, reject) => {
			server.once('connection', (socket, request) => {
				const headers = request.headers;

				const headerOk =
					headers['x-sig-client-id'] === 'LOCAL-TEST' && headers['x-app-correlation-id'] === 'LOCAL-TEST';

				socket.once('message', raw => {
					try {
						const message = JSON.parse(raw.toString());

						const envelopeOk =
							typeof message.dialog_id === 'string' &&
							typeof message.riid === 'string' &&
							message.method === 'local_transport_test';

						socket.send(
							JSON.stringify({
								result: headerOk && envelopeOk ? 'ok' : 'failed',
							}),
						);

						resolve({
							headerOk,
							envelopeOk,
						});
					} catch (error) {
						reject(error);
					}
				});
			});
		});

		const client = await connectWebSocket(`ws://127.0.0.1:${port}`, {
			'X-Sig-Client-ID': 'LOCAL-TEST',
			'X-App-Correlation-ID': 'LOCAL-TEST',
		});

		let responseTimer;
		try {
			const protocol = new BlinkSignallingProtocol(123);
			const message = protocol.envelope('local_transport_test', { local: true });

			const response = new Promise((resolve, reject) => {
				client.once('message', raw => {
					try {
						resolve(JSON.parse(raw.toString()));
					} catch (error) {
						reject(error);
					}
				});
			});

			client.send(JSON.stringify(message));

			const result = await Promise.race([
				Promise.all([received, response]),
				new Promise((_, reject) => {
					responseTimer = timers.setTimeout(() => reject(new Error('Antwort-Timeout')), 5000);
				}),
			]);

			const [validation, reply] = result;

			console.log('Lokaler WebSocket: VERBUNDEN');
			console.log('Header:', validation.headerOk ? 'OK' : 'FEHLER');
			console.log('Signalisierungs-Envelope:', validation.envelopeOk ? 'OK' : 'FEHLER');
			console.log('Serverantwort:', reply.result === 'ok' ? 'OK' : 'FEHLER');

			if (!validation.headerOk || !validation.envelopeOk || reply.result !== 'ok') {
				throw new Error('Lokaler Funktionstest fehlgeschlagen');
			}
		} finally {
			timers.clearTimeout(responseTimer);
			client.close();
		}
	} finally {
		for (const socket of server.clients) {
			socket.terminate();
		}

		await new Promise(resolve => server.close(resolve));
	}
}

module.exports = {
	connectWebSocket,
};

if (require.main === module) {
	selfTest()
		.then(() => {
			console.log('SCHRITT 1280: ERFOLGREICH');
		})
		.catch(error => {
			console.error('FEHLER:', error.message);
			process.exitCode = 1;
		});
}
