'use strict';

const { validateNamespace } = require('./instance-paths');

const { resolveInstancePorts } = require('./instance-ports');

/**
 * Checks configured streaming port reservations for one ioBroker host.
 * Disabled instances must also be included in the supplied collection.
 * Does not bind sockets or modify instance configuration.
 *
 * @param instances Instance namespaces and their streaming configurations.
 * @returns Port conflict validation result.
 */
function checkInstancePortConflicts(instances) {
	// The caller must supply all relevant Blink
	// instances belonging to one ioBroker host.
	//
	// Each entry contains:
	//
	// {
	//     namespace: "blink.N",
	//     config: {
	//         streamPort,
	//         hlsPort,
	//         hlsBindHost
	//     }
	// }
	//
	// Disabled instances must also be included.
	//
	// This module does not bind or scan sockets
	// and does not modify any configuration.

	if (!Array.isArray(instances)) {
		throw new Error('INVALID_INSTANCE_PORT_LIST');
	}

	const namespaces = new Set();

	const reservations = [];

	for (const instance of instances) {
		let namespace;
		let ports;

		try {
			if (!instance || typeof instance !== 'object' || Array.isArray(instance)) {
				throw new Error('INVALID_INSTANCE');
			}

			namespace = validateNamespace(instance.namespace);

			const config = instance.config;

			if (!config || typeof config !== 'object' || Array.isArray(config)) {
				throw new Error('INVALID_PORT_CONFIGURATION');
			}

			// Only the existing port resolver
			// determines effective port values.

			ports = resolveInstancePorts(
				namespace,

				{
					streamPort: config.streamPort,
					hlsPort: config.hlsPort,
					hlsBindHost: config.hlsBindHost,
				},
			);

			if (
				ports.namespace !== namespace ||
				!Number.isInteger(ports.streamPort) ||
				!Number.isInteger(ports.hlsPort) ||
				ports.streamPort < 1024 ||
				ports.streamPort > 65535 ||
				ports.hlsPort < 1024 ||
				ports.hlsPort > 65535 ||
				ports.streamPort === ports.hlsPort
			) {
				throw new Error('INVALID_RESOLVED_PORTS');
			}
		} catch {
			// Never disclose raw configuration
			// values or internal error messages.

			throw new Error('INSTANCE_PORT_VALIDATION_FAILED');
		}

		if (namespaces.has(namespace)) {
			throw new Error('DUPLICATE_INSTANCE_NAMESPACE');
		}

		namespaces.add(namespace);

		reservations.push({
			namespace,

			role: 'stream',

			port: ports.streamPort,
		});

		reservations.push({
			namespace,

			role: 'hls',

			port: ports.hlsPort,
		});
	}

	const conflicts = [];

	const byPort = new Map();

	for (const reservation of reservations) {
		const previous = byPort.get(reservation.port) || [];

		for (const other of previous) {
			// Reserve the entire numeric TCP
			// port on this host.
			//
			// Different IPv4/IPv6 loopback
			// addresses do not permit reuse.

			conflicts.push(
				Object.freeze({
					reason: 'CROSS_INSTANCE_PORT_OVERLAP',

					port: reservation.port,

					firstNamespace: other.namespace,

					firstRole: other.role,

					secondNamespace: reservation.namespace,

					secondRole: reservation.role,
				}),
			);
		}

		previous.push(reservation);

		byPort.set(reservation.port, previous);
	}

	return Object.freeze(conflicts);
}

module.exports = {
	checkInstancePortConflicts,
};
