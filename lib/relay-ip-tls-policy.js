'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');

const EXPECTED_SHA256 = 'b1bfa71ba445f0de14172a1382db19e88' + '48f93b850eb78bd13fdabc1be7e2481';

function fingerprint(raw) {
	return crypto.createHash('sha256').update(raw).digest('hex');
}

function isPublicIPv4(host) {
	if (typeof host !== 'string' || !net.isIPv4(host)) {
		return false;
	}

	const [a, b, c] = host.split('.').map(Number);

	if (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		a >= 224 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 192 && b === 0 && c === 0) ||
		(a === 192 && b === 0 && c === 2) ||
		(a === 192 && b === 88 && c === 99) ||
		(a === 198 && (b === 18 || b === 19)) ||
		(a === 198 && b === 51 && c === 100) ||
		(a === 203 && b === 0 && c === 113)
	) {
		return false;
	}

	return true;
}

/**
 * Creates verified relay TLS connection options.
 *
 * @param {string} host Relay IPv4 address.
 * @param {number} port Relay port.
 * @returns {import('node:tls').ConnectionOptions} TLS options.
 */
function createPinnedIpRelayTlsOptions(host, port) {
	if (!isPublicIPv4(host)) {
		throw new Error('RELAY_IP_NOT_ALLOWED');
	}

	if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 8085) {
		throw new Error('RELAY_PORT_NOT_ALLOWED');
	}

	const ca = fs.readFileSync(path.join(__dirname, '../certs/blink-relay-ca.pem'));

	const certificate = new crypto.X509Certificate(ca);

	if (fingerprint(certificate.raw) !== EXPECTED_SHA256) {
		throw new Error('RELAY_CA_FINGERPRINT_MISMATCH');
	}

	if (!certificate.ca || !certificate.verify(certificate.publicKey)) {
		throw new Error('RELAY_CA_INVALID');
	}

	const now = Date.now();

	if (!(now >= Date.parse(certificate.validFrom)) || !(now <= Date.parse(certificate.validTo))) {
		throw new Error('RELAY_CA_EXPIRED');
	}

	return {
		host,
		port,
		ca,
		minVersion: 'TLSv1.2',
		rejectUnauthorized: true,

		checkServerIdentity(identity, peer) {
			if (identity !== host) {
				return new Error('RELAY_CONNECTION_IDENTITY_MISMATCH');
			}

			if (!peer || !Buffer.isBuffer(peer.raw) || fingerprint(peer.raw) !== EXPECTED_SHA256) {
				return new Error('RELAY_FINGERPRINT_MISMATCH');
			}

			return undefined;
		},
	};
}

module.exports = {
	createPinnedIpRelayTlsOptions,
};
