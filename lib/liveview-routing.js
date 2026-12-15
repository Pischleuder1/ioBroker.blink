'use strict';

/**
 * Validates the numeric identifier format used for LiveView routing.
 *
 * @param id Camera identifier as a string or number.
 * @returns Whether the identifier satisfies the routing requirements.
 */
function validCameraId(id) {
	if (typeof id !== 'string' && typeof id !== 'number') {
		return false;
	}

	if (typeof id === 'number' && !Number.isSafeInteger(id)) {
		return false;
	}

	return /^[1-9][0-9]{0,19}$/.test(String(id));
}

function normalizeType(type) {
	return typeof type === 'string' ? type.trim().toLowerCase() : '';
}

// Eligibility means that a user-requested
// LiveView attempt is permitted.
// It does not guarantee streaming support.

/**
 * Checks whether a camera is eligible for a requested native LiveView attempt.
 * Eligibility does not guarantee successful playback.
 *
 * @param id Camera identifier.
 * @param type Camera API type.
 * @returns Whether a native LiveView attempt is permitted.
 */
function canAttemptNativeLiveView(id, type) {
	return validCameraId(id) && ['camera', 'owl', 'mini'].includes(normalizeType(type));
}

/**
 * Checks whether a camera belongs to the native RTSPS routing category.
 *
 * @param id Camera identifier.
 * @param type Camera API type.
 * @returns Whether native RTSPS routing is permitted.
 */
function canUseNativeRtsps(id, type) {
	return validCameraId(id) && normalizeType(type) === 'camera';
}

/**
 * Checks whether a playback backend is allowed for the camera category.
 *
 * @param id Camera identifier.
 * @param type Camera API type.
 * @param backend Playback backend identifier.
 * @returns Whether the backend is permitted by the routing policy.
 */
function isNativePlaybackBackend(id, type, backend) {
	if (!canAttemptNativeLiveView(id, type)) {
		return false;
	}

	return (
		backend === 'immi' ||
		(backend === 'dunlin_webrtc' && normalizeType(type) === 'owl') ||
		(backend === 'rtsp_hls' && canUseNativeRtsps(id, type))
	);
}

// DUNLIN_ROUTING_2189
// Nur eindeutig erkannte Dunlin-Kameras umleiten.
// Alte OWL-Kameras behalten ihren bisherigen Startpfad.

/**
 * Selects the Dunlin route only for an unambiguously matched camera.
 * Preserves legacy routing for cameras not identified as Dunlin.
 * Inconsistent camera identities result in a blocked route.
 *
 * @param cameraId Requested camera identifier.
 * @param camera Camera metadata used for routing.
 * @param cameras Available camera metadata collection.
 * @returns Legacy, blocked or Dunlin WebRTC routing decision.
 */
function getDunlinRoute(cameraId, camera, cameras) {
	if (camera?.isDunlin !== true) {
		return 'legacy';
	}

	if (
		!validCameraId(cameraId) ||
		String(camera.id) !== String(cameraId) ||
		normalizeType(camera.apiType) !== 'owl' ||
		!Array.isArray(cameras)
	) {
		return 'blocked';
	}

	try {
		const matches = cameras.filter(item => String(item?.id) === String(cameraId));

		if (matches.length !== 1 || matches[0].isDunlin !== true || matches[0].ringDeviceId !== camera.ringDeviceId) {
			return 'blocked';
		}

		const { selectCamera } = require('./dunlin/dunlin-worker-input');

		const selected = selectCamera(cameras, String(cameraId));

		if (!Number.isSafeInteger(selected.ringDeviceId) || selected.ringDeviceId !== camera.ringDeviceId) {
			return 'blocked';
		}

		return 'dunlin_webrtc';
	} catch {
		return 'blocked';
	}
}

module.exports = {
	getDunlinRoute,
	validCameraId,
	canAttemptNativeLiveView,
	canUseNativeRtsps,
	isNativePlaybackBackend,
};
