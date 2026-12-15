'use strict';

/**
 * Normalizes a valid positive integer device identifier.
 *
 * @param value Candidate device identifier.
 */
function validId(value) {
	if (typeof value !== 'number' && (typeof value !== 'string' || !/^[1-9]\d*$/.test(value))) {
		return null;
	}

	const number = Number(value);

	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * Resolves a consistent Ring device identifier from camera metadata.
 *
 * @param blinkId Blink camera identifier.
 * @param apiType Camera API type.
 * @param v3Camera Version three camera metadata.
 * @param v3Device Version three device metadata.
 * @param v4Camera Version four camera metadata.
 */
function resolveRingId(blinkId, apiType, v3Camera, v3Device, v4Camera) {
	const target = validId(blinkId);

	if (target === null || apiType !== 'owl' || !v4Camera || typeof v4Camera !== 'object') {
		return null;
	}

	if (!Object.prototype.hasOwnProperty.call(v4Camera, 'ring_device_id')) {
		return null;
	}

	const ringId = validId(v4Camera.ring_device_id);

	if (ringId === null || ringId === target) {
		return null;
	}

	const sources = [v3Camera, v3Device, v4Camera, v4Camera.device];

	for (const object of sources) {
		if (!object) {
			continue;
		}

		for (const field of ['ring_device_id', 'ringDeviceId']) {
			if (!Object.prototype.hasOwnProperty.call(object, field)) {
				continue;
			}

			const value = object[field];

			if (value === null || value === undefined) {
				continue;
			}

			if (validId(value) !== ringId) {
				return null;
			}
		}
	}

	return ringId;
}

module.exports = {
	validId,
	resolveRingId,
};
