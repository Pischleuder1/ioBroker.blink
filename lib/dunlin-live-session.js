'use strict';

/**
 * Validiert Dunlin-LiveView-Sitzungen.
 * Keine Netzwerkaufrufe und keine Ausgabe vertraulicher Tokens.
 *
 * @param {object} session - Die LiveView-Sitzungsdaten.
 * @param {string} serial - Die Seriennummer der Kamera.
 * @returns {object} Validierte Verbindungsparameter ohne Token.
 */
function validateSession(session, serial) {
	if (!session || typeof session !== 'object') {
		throw new Error('Dunlin LiveView session is missing');
	}

	if (typeof session.server !== 'string' || !session.server.startsWith('immis://')) {
		throw new Error('Dunlin LiveView requires an IMMI server URL');
	}

	const url = new URL(session.server);

	if (!url.hostname || !url.pathname || url.pathname === '/') {
		throw new Error('Invalid IMMI server address');
	}

	if (url.username || url.password || url.hash) {
		throw new Error('Unexpected credentials in IMMI URL');
	}

	const port = url.port ? Number(url.port) : 443;

	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error('Invalid IMMI server port');
	}

	const clientId = url.searchParams.get('client_id');

	if (!clientId || !/^\d+$/.test(clientId)) {
		throw new Error('IMMI client_id is missing or invalid');
	}

	if (typeof session.liveview_token !== 'string' || !session.liveview_token) {
		throw new Error('Dunlin LiveView token is missing');
	}

	if (typeof serial !== 'string' || !/^[A-Za-z0-9]{6,32}$/.test(serial)) {
		throw new Error('Valid Dunlin serial number is required');
	}

	return {
		host: url.hostname,
		port,
		clientId: Number(clientId),
		serial,
		protocol: 'immis',
	};
}

module.exports = { validateSession };
