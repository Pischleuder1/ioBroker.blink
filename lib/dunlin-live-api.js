'use strict';

const { validateSession } = require('./dunlin-live-session');

/**
 * Übernimmt nur die erforderlichen IMMI-Sitzungsdaten.
 * Keine API-Aufrufe und keine Protokollierung von Tokens.
 *
 * @param {object} result - Ergebnis des LiveView-API-Helfers.
 * @param {string} serial - Seriennummer der Dunlin-Kamera.
 * @returns {object} Minimale IMMI-Sitzung.
 */
function prepareDunlinImmiSession(result, serial) {
	if (!result || typeof result !== 'object') {
		throw new Error('Dunlin LiveView result is missing');
	}

	const start = result.start || {};
	const poll = result.poll || result.raw_poll || {};
	const command = Array.isArray(poll.commands) ? poll.commands[0] || {} : {};

	const session = {
		server:
			start.server ||
			command.server ||
			result.server,
		liveview_token:
			start.liveview_token ||
			start.liveViewToken ||
			command.liveview_token ||
			result.liveview_token,
		device_id:
			result.device_id ||
			result.deviceId,
		transaction:
			command.transaction ||
			command.player_transaction ||
			result.transaction ||
			result.player_transaction ||
			start.transaction,
	};

	validateSession(session, serial);

	if (session.transaction == null || session.transaction === '') {
		throw new Error('Dunlin IMMI transaction is missing');
	}

	if (session.device_id == null || session.device_id === '') {
		throw new Error('Dunlin device ID is missing');
	}

	return session;
}

module.exports = { prepareDunlinImmiSession };
