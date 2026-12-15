'use strict';

const crypto = require('node:crypto');

const PREFIX = 'blink_android-';
const UPPERCASE_HEX = false;

/**
 * Creates a deterministic Blink client identifier.
 *
 * @param installationId Installation identifier.
 * @param numericId Numeric identifier.
 */
function createBlinkClientId(installationId, numericId) {
	if (typeof installationId !== 'string' || installationId.length === 0) {
		throw new TypeError('installationId muss ein nichtleerer String sein');
	}

	const numberString = String(numericId);

	if (!/^[0-9]+$/.test(numberString)) {
		throw new TypeError('numericId muss eine positive Dezimalkennung sein');
	}

	const input = installationId + numberString;

	let digest = crypto.createHash('sha256').update(input, 'utf8').digest('hex');

	if (UPPERCASE_HEX) {
		digest = digest.toUpperCase();
	}

	return PREFIX + digest;
}

module.exports = {
	createBlinkClientId,
};
