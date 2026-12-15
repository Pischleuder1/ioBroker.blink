'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const crypto = require('node:crypto');

const EXPECTED_SHA256 = 'b1bfa71ba445f0de14172a1382db19e884' + '8f93b850eb78bd13fdabc1be7e2481';

function fingerprint(raw) {
	return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Creates verified relay TLS connection options.
 *
 * @param {string} host Relay hostname.
 * @param {number} port Relay port.
 * @returns {import('node:tls').ConnectionOptions} TLS options.
 */
function createRelayTlsOptions(host, port) {
	if (typeof host !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.immedia-semi\.com$/i.test(host)) {
		throw new Error('RELAY_HOST_NOT_ALLOWED');
	}

	host = host.toLowerCase();

	if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 8085) {
		throw new Error('RELAY_PORT_NOT_ALLOWED');
	}

	const ca = fs.readFileSync(path.join(__dirname, '../certs/blink-relay-ca.pem'));

	const certificate = new crypto.X509Certificate(ca);

	if (fingerprint(certificate.raw) !== EXPECTED_SHA256) {
		throw new Error('CA_FINGERPRINT_MISMATCH');
	}

	if (!certificate.ca || !certificate.verify(certificate.publicKey)) {
		throw new Error('CA_VALIDATION_FAILED');
	}

	const now = Date.now();

	if (now < Date.parse(certificate.validFrom) || now > Date.parse(certificate.validTo)) {
		throw new Error('CA_OUTSIDE_VALIDITY');
	}

	if (!certificate.checkHost(host)) {
		throw new Error('CA_HOSTNAME_MISMATCH');
	}

	return {
		host,
		port,
		servername: host,

		ca,

		minVersion: 'TLSv1.2',

		rejectUnauthorized: true,

		checkServerIdentity(servername, peer) {
			if (servername !== host) {
				return new Error('RELAY_HOSTNAME_MISMATCH');
			}

			const error = tls.checkServerIdentity(servername, peer);

			if (error) {
				return error;
			}

			if (!peer.raw || fingerprint(peer.raw) !== EXPECTED_SHA256) {
				return new Error('RELAY_FINGERPRINT_MISMATCH');
			}

			return undefined;
		},
	};
}

module.exports = {
	createRelayTlsOptions,
};
