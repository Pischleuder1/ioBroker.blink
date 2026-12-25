'use strict';

const timers = require('node:timers');

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;

const { openVerifiedTransport, openInheritedTransport } = require('./blink-rtsps-transport');

const EXPECTED_CA_SHA256 = '8e7bf57af7847b1665190185c5106d6b7d862a141aeff597ba5e5e6d6107f938';

/**
 * Throws an endpoint validation error.
 *
 * @param {string} code Error code.
 * @returns {never} Always throws an error.
 */
function failure(code) {
	throw new Error(code);
}

/**
 * Validates an RTSPS location and its endpoint authority.
 *
 * @param location RTSPS location to validate.
 * @returns Validated endpoint information.
 */
function parseLocation(location) {
	if (
		typeof location !== 'string' ||
		location.length > 4096 ||
		!/^[\x21-\x7e]+$/.test(location) ||
		location.includes('\\')
	) {
		failure('BLINK_INVALID_LOCATION');
	}

	const authority = location.match(/^rtsps:\/\/([A-Za-z0-9.-]+):443(?:[/?]|$)/);

	if (!authority) {
		failure('BLINK_ENDPOINT_REJECTED');
	}

	let url;

	try {
		url = new URL(location);
	} catch {
		failure('BLINK_INVALID_LOCATION');
	}

	const hostname = authority[1].toLowerCase();

	if (
		url.protocol !== 'rtsps:' ||
		url.port !== '443' ||
		url.hostname.toLowerCase() !== hostname ||
		url.username ||
		url.password ||
		url.hash ||
		net.isIP(hostname) ||
		hostname.length > 253 ||
		!hostname.includes('.') ||
		!hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
	) {
		failure('BLINK_ENDPOINT_REJECTED');
	}

	return {
		hostname,
		port: 443,
	};
}

/**
 * Checks IPv4 addresses against the configured public endpoint policy.
 *
 * @param address IPv4 address to validate.
 * @returns Whether the address is permitted by the endpoint policy.
 */
function isPublicIPv4(address) {
	if (net.isIP(address) !== 4) {
		return false;
	}

	const [a, b, c] = address.split('.').map(Number);

	// Reject local and special-use ranges.
	// Conservative extension of previous policy.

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

function readTrustedCA() {
	const filename = path.join(__dirname, '..', 'certs', 'debian-system-ca.pem');

	const info = fs.lstatSync(filename);

	if (!info.isFile() || info.isSymbolicLink() || info.size > 2097152) {
		failure('BLINK_CA_FILE_INVALID');
	}

	const ca = fs.readFileSync(filename);

	const fingerprint = crypto.createHash('sha256').update(ca).digest('hex');

	if (fingerprint !== EXPECTED_CA_SHA256) {
		failure('BLINK_CA_HASH_MISMATCH');
	}

	return ca;
}

/**
 * Creates TLS options for a pinned IPv4 endpoint while preserving DNS certificate identity.
 *
 * @param hostname Expected TLS server hostname.
 * @param address Previously selected public IPv4 address.
 * @returns TLS connection options with certificate verification enabled.
 */
function tlsOptions(hostname, address) {
	if (!isPublicIPv4(address)) {
		failure('BLINK_PUBLIC_IPV4_REQUIRED');
	}

	return {
		// Connecting to a literal IP prevents a
		// second DNS lookup during the TLS connection.

		host: address,

		port: 443,

		// Preserve the DNS identity for SNI
		// and certificate hostname verification.

		servername: hostname,

		ca: readTrustedCA(),

		rejectUnauthorized: true,

		minVersion: 'TLSv1.2',

		checkServerIdentity(identity, peer) {
			if (identity !== hostname) {
				return new Error('BLINK_TLS_IDENTITY_MISMATCH');
			}

			return tls.checkServerIdentity(hostname, peer);
		},
	};
}

/**
 * Resolves IPv4 addresses with a bounded DNS lookup and rejects disallowed results.
 *
 * @param hostname Endpoint hostname to resolve.
 * @returns First address from the validated DNS response.
 */
async function resolvePublicAddress(hostname) {
	const resolver = new dns.Resolver({
		timeout: 2000,
		tries: 2,
	});

	let timer;

	try {
		const addresses = await Promise.race([
			resolver.resolve4(hostname),

			new Promise((_, reject) => {
				timer = timers.setTimeout(() => reject(new Error('BLINK_DNS_TIMEOUT')), 5000);
			}),
		]);

		if (!Array.isArray(addresses) || !addresses.length || !addresses.every(isPublicIPv4)) {
			failure('BLINK_DNS_ENDPOINT_REJECTED');
		}

		// Only one selected endpoint.
		// No automatic connection retries.

		return addresses[0];
	} finally {
		timers.clearTimeout(timer);
		resolver.cancel();
	}
}

/**
 * Opens a verified RTSPS transport using a selected IPv4 endpoint.
 *
 * @param location Validated RTSPS location.
 * @param address Selected public IPv4 address.
 * @returns Verified transport with endpoint and timeout constraints.
 */
async function openPinnedBlinkTransport(location, address) {
	const endpoint = parseLocation(location);

	const options = tlsOptions(endpoint.hostname, address);

	return openVerifiedTransport(
		options,

		{
			connectTimeout: 10000,
			operationTimeout: 10000,
			runtime: 60000,
			expectedPeer: address,
			expectedPort: endpoint.port,
		},
	);
}

/**
 * Resolves the RTSPS endpoint before opening its pinned transport.
 *
 * @param location RTSPS location to connect to.
 * @returns Verified RTSPS transport.
 */
async function openBlinkTransport(location) {
	const endpoint = parseLocation(location);

	const address = await resolvePublicAddress(endpoint.hostname);

	return openPinnedBlinkTransport(location, address);
}

/**
 * Opens the inherited transport variant with the expected endpoint identity.
 *
 * @param location RTSPS location.
 * @param address Selected public IPv4 address.
 * @returns Verified inherited transport.
 */
async function openInheritedBlinkTransport(location, address) {
	const endpoint = parseLocation(location);

	const options = tlsOptions(endpoint.hostname, address);

	return openInheritedTransport(options, {
		connectTimeout: 10000,
		operationTimeout: 10000,
		runtime: 60000,
		expectedPeer: address,
		expectedPort: endpoint.port,
	});
}

module.exports = {
	parseLocation,
	isPublicIPv4,
	tlsOptions,
	openBlinkTransport,
	openPinnedBlinkTransport,
	resolvePublicAddress,
	openInheritedBlinkTransport,
};
