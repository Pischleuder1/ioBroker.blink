'use strict';

const https = require('node:https');
const fs = require('node:fs');

function blocked() {
	const marker = process.env.BLINK_TEST_NETWORK_MARKER;

	if (marker) {
		fs.appendFileSync(marker, 'HTTPS_BLOCKED\n');
	}

	throw new Error('BLINK_INTEGRATION_NETWORK_BLOCKED');
}

https.request = blocked;
https.get = blocked;

if (typeof globalThis.fetch === 'function') {
	globalThis.fetch = blocked;
}

if (process.env.BLINK_TEST_NETWORK_MARKER) {
	fs.writeFileSync(`${process.env.BLINK_TEST_NETWORK_MARKER}.ready`, 'NETWORK_GUARD_ACTIVE');
}
