'use strict';

const DEFAULT_SESSION_MS = 60000;
const MIN_SESSION_MS = 1000;
const MAX_SESSION_MS = 120000;

/**
 * Validates the configured session duration against policy limits.
 *
 * @param {number} value Session duration in milliseconds.
 */
function validateSessionDuration(value = DEFAULT_SESSION_MS) {
	if (!Number.isInteger(value) || value < MIN_SESSION_MS || value > MAX_SESSION_MS) {
		throw new Error('INVALID_SESSION_DURATION');
	}

	return value;
}

/**
 * Reads and validates the session duration from the environment.
 *
 * @param {{DUNLIN_MAX_SESSION_MS?: string}} env Environment containing the session configuration.
 */
function readSessionDuration(env = {}) {
	const value = env.DUNLIN_MAX_SESSION_MS;

	if (value === undefined) {
		return DEFAULT_SESSION_MS;
	}

	if (typeof value !== 'string' || !/^[1-9][0-9]{0,5}$/.test(value)) {
		throw new Error('INVALID_SESSION_DURATION');
	}

	return validateSessionDuration(Number(value));
}

module.exports = {
	validateSessionDuration,
	readSessionDuration,
};
