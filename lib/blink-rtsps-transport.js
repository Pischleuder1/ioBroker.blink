'use strict';

const timers = require('node:timers');

const tls = require('node:tls');
const net = require('node:net');
const { performance } = require('node:perf_hooks');

const { RtspParser } = require('./blink-rtsps-protocol');

function failure(code) {
	return new Error(code);
}

async function openTransport(options, settings = {}, inherited = false) {
	// Options must originate from a trusted local
	// TLS policy, never directly from API responses.

	if (!options || options.rejectUnauthorized !== true || options.socket !== undefined) {
		throw failure('RTSPS_TLS_POLICY_REQUIRED');
	}

	const connectTimeout = settings.connectTimeout ?? 10000;

	const operationTimeout = settings.operationTimeout ?? 10000;

	const runtime = settings.runtime ?? 60000;

	for (const value of [connectTimeout, operationTimeout, runtime]) {
		if (!Number.isInteger(value) || value < 100 || value > 120000) {
			throw failure('RTSPS_INVALID_TIMEOUT');
		}
	}

	const deadline = performance.now() + runtime;

	let socket;
	let rawSocket;

	try {
		if (inherited) {
			if (!net.isIPv4(settings.expectedPeer) || !Number.isInteger(settings.expectedPort)) {
				throw failure('RTSPS_PEER_REQUIRED');
			}

			rawSocket = new net.Socket({
				fd: 3,
				readable: true,
				writable: true,
			});

			if (rawSocket.remoteAddress !== settings.expectedPeer || rawSocket.remotePort !== settings.expectedPort) {
				throw failure('RTSPS_TLS_PEER_MISMATCH');
			}
		}

		socket = tls.connect({
			...options,
			...(rawSocket ? { socket: rawSocket } : {}),
			rejectUnauthorized: true,
			minVersion: 'TLSv1.2',
		});
	} catch {
		if (rawSocket) {
			rawSocket.destroy();
		}

		throw failure('RTSPS_TLS_CONNECT_FAILED');
	}

	// Prevent unhandled errors outside active reads.
	socket.on('error', () => {});

	try {
		await new Promise((resolve, reject) => {
			const timer = timers.setTimeout(
				() => finish(failure('RTSPS_TLS_TIMEOUT')),
				Math.min(connectTimeout, runtime),
			);

			function finish(error) {
				timers.clearTimeout(timer);

				socket.removeListener('secureConnect', connected);

				socket.removeListener('error', failed);

				socket.removeListener('close', closed);

				if (error) {
					reject(error);
				} else {
					resolve(undefined);
				}
			}

			function connected() {
				if (socket.authorized !== true) {
					finish(failure('RTSPS_TLS_PEER_UNVERIFIED'));

					return;
				}

				if (settings.expectedPeer !== undefined && socket.remoteAddress !== settings.expectedPeer) {
					finish(failure('RTSPS_TLS_PEER_MISMATCH'));

					return;
				}

				if (settings.expectedPort !== undefined && socket.remotePort !== settings.expectedPort) {
					finish(failure('RTSPS_TLS_PORT_MISMATCH'));

					return;
				}

				finish();
			}

			function failed() {
				finish(failure('RTSPS_TLS_CONNECT_FAILED'));
			}

			function closed() {
				finish(failure('RTSPS_TLS_CONNECTION_CLOSED'));
			}

			socket.once('secureConnect', connected);
			socket.once('error', failed);
			socket.once('close', closed);
		});
	} catch (error) {
		socket.destroy();

		throw error;
	}

	const parser = new RtspParser();
	const iterator = socket[Symbol.asyncIterator]();

	let reading = false;
	let writing = false;
	let closed = false;

	function close() {
		if (closed) {
			return;
		}

		closed = true;

		socket.destroy();
	}

	function ensureVerified() {
		if (closed || socket.destroyed || socket.authorized !== true) {
			throw failure('RTSPS_TRANSPORT_CLOSED');
		}
	}

	async function bounded(operation) {
		ensureVerified();

		const remaining = Math.min(operationTimeout, deadline - performance.now());

		if (remaining <= 0) {
			close();

			throw failure('RTSPS_RUNTIME_LIMIT');
		}

		let timer;

		const timeoutError = failure('RTSPS_IO_TIMEOUT');

		try {
			return await Promise.race([
				Promise.resolve().then(operation),

				new Promise((_, reject) => {
					timer = timers.setTimeout(() => {
						reject(timeoutError);
					}, remaining);
				}),
			]);
		} catch (error) {
			close();

			if (error === timeoutError) {
				throw timeoutError;
			}

			throw failure('RTSPS_IO_FAILED');
		} finally {
			timers.clearTimeout(timer);
		}
	}

	return {
		get verified() {
			return !closed && !socket.destroyed && socket.authorized === true;
		},

		async write(bytes) {
			ensureVerified();

			if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 32768) {
				throw failure('RTSPS_INVALID_WRITE');
			}

			if (writing) {
				throw failure('RTSPS_CONCURRENT_WRITE');
			}

			writing = true;

			try {
				await bounded(
					() =>
						new Promise((resolve, reject) => {
							socket.write(bytes, error => {
								if (error) {
									reject(error);
								} else {
									resolve(undefined);
								}
							});
						}),
				);
			} finally {
				writing = false;
			}
		},

		async next() {
			if (reading) {
				throw failure('RTSPS_CONCURRENT_READ');
			}

			reading = true;

			try {
				while (true) {
					if (performance.now() >= deadline) {
						throw failure('RTSPS_RUNTIME_LIMIT');
					}

					const unit = parser.next();

					if (unit) {
						return unit;
					}

					const chunk = await bounded(() => iterator.next());

					if (chunk.done) {
						close();

						return null;
					}

					parser.push(chunk.value);
				}
			} catch (error) {
				close();

				throw error;
			} finally {
				reading = false;
			}
		},

		close,
	};
}

/**
 * Opens the verified transport using the standard transport variant.
 *
 * @param options TLS connection options.
 * @param settings Endpoint and transport lifetime settings.
 * @returns Verified protocol transport.
 */
async function openVerifiedTransport(options, settings = {}) {
	return openTransport(options, settings, false);
}

/**
 * Opens the inherited variant of the verified transport.
 *
 * @param options TLS connection options.
 * @param settings Endpoint and transport lifetime settings.
 * @returns Verified inherited protocol transport.
 */
async function openInheritedTransport(options, settings = {}) {
	return openTransport(options, settings, true);
}

module.exports = {
	openVerifiedTransport,
	openInheritedTransport,
};
