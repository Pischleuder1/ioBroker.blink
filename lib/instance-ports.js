'use strict';

const { validateNamespace } = require('./instance-paths');

const MIN_PORT = 1024;
const MAX_PORT = 65535;
const DEFAULT_STREAM_PORT = 8089;
const INSTANCE_PORT_STRIDE = 2;

/**
 * Determines whether a port setting requests automatic port selection.
 *
 * @param value Configured port value.
 * @returns Whether the automatic port assignment should be used.
 */
function isAutomaticPort(value) {
	return (
		value === undefined ||
		value === null ||
		value === 0 ||
		(typeof value === 'string' && (value.trim() === '' || value.trim() === '0'))
	);
}

/**
 * Validates a streaming port against the supported integer range.
 * Decimal digit strings are converted to numeric port values.
 *
 * @param value Configured port number or numeric string.
 * @returns Validated numeric port.
 */
function validatePort(value) {
	if (typeof value === 'string') {
		const text = value.trim();

		if (!/^[0-9]+$/.test(text)) {
			throw new Error('INVALID_STREAMING_PORT');
		}

		value = Number(text);
	}

	if (!Number.isSafeInteger(value) || value < MIN_PORT || value > MAX_PORT) {
		throw new Error('INVALID_STREAMING_PORT');
	}

	return value;
}

function resolvePort(value, fallback) {
	return validatePort(isAutomaticPort(value) ? fallback : value);
}

/**
 * Resolves the loopback address used by the internal HLS server.
 * Only IPv4 and IPv6 loopback addresses are accepted.
 *
 * @param value Configured bind address; defaults to IPv4 loopback if absent.
 * @returns Validated loopback address.
 */
function resolveHlsBindHost(value) {
	if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
		return '127.0.0.1';
	}

	if (typeof value !== 'string') {
		throw new Error('HLS_BIND_HOST_INVALID');
	}

	const host = value.trim();

	if (host !== '127.0.0.1' && host !== '::1') {
		throw new Error('HLS_BIND_HOST_INVALID');
	}

	return host;
}

/**
 * Resolves streaming ports and the internal HLS bind address.
 * Automatic defaults depend on the adapter instance number.
 * The streaming and HLS ports must not be identical.
 *
 * @param namespace Adapter instance namespace.
 * @param config Streaming configuration; defaults to an empty object.
 * @returns Immutable resolved instance port configuration.
 */
function resolveInstancePorts(namespace, config = {}) {
	namespace = validateNamespace(namespace);

	if (!config || typeof config !== 'object' || Array.isArray(config)) {
		throw new Error('INVALID_PORT_CONFIGURATION');
	}

	const instance = Number(namespace.slice(6));

	const defaultStreamPort = DEFAULT_STREAM_PORT + instance * INSTANCE_PORT_STRIDE;

	const streamPort = resolvePort(/** @type {{streamPort?: unknown}} */ (config).streamPort, defaultStreamPort);

	const hlsPort = resolvePort(/** @type {{hlsPort?: unknown}} */ (config).hlsPort, streamPort + 1);

	if (streamPort === hlsPort) {
		throw new Error('STREAMING_PORT_COLLISION');
	}

	const hlsBindHost = resolveHlsBindHost(/** @type {{hlsBindHost?: unknown}} */ (config).hlsBindHost);

	return Object.freeze({
		namespace,
		streamPort,
		hlsPort,
		hlsBindHost,
		hlsProxyHost: hlsBindHost,
	});
}

const HLS_INSTANCE_HEADER = 'x-blink-hls-instance';

/**
 * Builds the versioned HLS response identity for a Blink instance.
 *
 * @param namespace Adapter instance namespace.
 * @returns Expected HLS instance identity header value.
 */
function getHlsInstanceIdentity(namespace) {
	return `blink-hls-v1:${validateNamespace(namespace)}`;
}

/**
 * Checks whether response headers contain the expected HLS instance identity.
 * Invalid or missing identity information results in a negative match.
 *
 * @param headers HTTP response headers.
 * @param namespace Expected adapter instance namespace.
 * @returns Whether the HLS instance identity matches.
 */
function matchesHlsInstanceIdentity(headers, namespace) {
	try {
		return (
			!!headers &&
			Object.hasOwn(headers, HLS_INSTANCE_HEADER) &&
			headers[HLS_INSTANCE_HEADER] === getHlsInstanceIdentity(namespace)
		);
	} catch {
		return false;
	}
}

module.exports = {
	HLS_INSTANCE_HEADER,
	getHlsInstanceIdentity,
	matchesHlsInstanceIdentity,
	MIN_PORT,
	MAX_PORT,
	DEFAULT_STREAM_PORT,
	INSTANCE_PORT_STRIDE,
	isAutomaticPort,
	validatePort,
	resolveHlsBindHost,
	resolveInstancePorts,
};
