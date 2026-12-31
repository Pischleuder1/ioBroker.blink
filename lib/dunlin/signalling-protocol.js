'use strict';

const crypto = require('node:crypto');
const os = require('node:os');

function assertDeviceId(id) {
	if (!Number.isSafeInteger(id) || id <= 0) {
		throw new Error('Ungueltige numerische Kamera-ID');
	}
}

/**
 * Creates a randomized signalling request identifier.
 *
 * @param cameraId Validated device identifier.
 */
function createRiid(cameraId) {
	assertDeviceId(cameraId);

	return crypto
		.createHash('sha256')
		.update(String(cameraId), 'utf8')
		.update(crypto.randomBytes(32))
		.digest('hex')
		.slice(0, 32);
}

/**
 * Creates a signalling dialog identifier.
 */
function createDialogId() {
	const uuid = crypto.randomUUID();

	const elapsedMs = Math.floor(os.uptime() * 1000);

	return `${uuid}-${elapsedMs}`;
}

/**
 * Maintains signalling message construction and session validation.
 */
class BlinkSignallingProtocol {
	/**
	 * Initializes signalling identifiers and session state.
	 *
	 * @param cameraId Device identifier.
	 */
	constructor(cameraId) {
		assertDeviceId(cameraId);

		this.cameraId = cameraId;
		this.dialogId = createDialogId();
		this.riid = createRiid(cameraId);
		this.sessionId = null;
	}

	/**
	 * Wraps a signalling message in its dialog envelope.
	 *
	 * @param method Signalling method.
	 * @param body Message payload.
	 */
	envelope(method, body) {
		return {
			dialog_id: this.dialogId,
			riid: this.riid,
			method,
			body,
		};
	}

	/**
	 * Constructs a validated live view signalling request.
	 *
	 * @param sdp SDP offer.
	 * @param options Live view request options.
	 */
	liveView(sdp, options = {}) {
		if (typeof sdp !== 'string' || !sdp.startsWith('v=0')) {
			throw new Error('SDP-Angebot fehlt');
		}

		const { videoEnabled = false, requestedAt = null } = options;

		if (typeof videoEnabled !== 'boolean') {
			throw new Error('Ungueltige Video-Option');
		}

		if (requestedAt !== null && (!Number.isSafeInteger(requestedAt) || requestedAt < 0)) {
			throw new Error('Ungueltiger Zeitstempel');
		}

		const body = {
			doorbot_id: this.cameraId,
			sdp,
			stream_options: {
				video_enabled: videoEnabled,
				audio_enabled: false,
			},
		};

		if (this.sessionId !== null) {
			body.session_id = this.sessionId;
		}

		if (requestedAt !== null) {
			body.requested_at = requestedAt;
		}

		return this.envelope('live_view', body);
	}

	/**
	 * Constructs a signalling message containing an SDP offer.
	 *
	 * @param sdp SDP offer.
	 * @param reason Optional reason for the offer.
	 */
	sdpOffer(sdp, reason = null) {
		if (typeof sdp !== 'string' || !sdp.startsWith('v=0')) {
			throw new Error('SDP-Angebot fehlt');
		}

		if (reason !== null && typeof reason !== 'string') {
			throw new Error('Ungueltiger SDP-Grund');
		}

		const body = {
			doorbot_id: this.cameraId,
			type: 'offer',
			sdp,
		};

		if (this.sessionId !== null) {
			body.session_id = this.sessionId;
		}

		if (reason !== null) {
			body.reason = reason;
		}

		return this.envelope('sdp', body);
	}

	/**
	 * Constructs a validated ICE candidate signalling message.
	 *
	 * @param candidate ICE candidate string.
	 * @param mlineindex Media line index.
	 * @param mid Optional media identifier.
	 */
	iceCandidate(candidate, mlineindex, mid = null) {
		if (typeof candidate !== 'string' || !candidate.startsWith('candidate:')) {
			throw new Error('Ungueltiger ICE-Kandidat');
		}

		if (!Number.isInteger(mlineindex) || mlineindex < 0) {
			throw new Error('Ungueltiger Medienindex');
		}

		if (mid !== null && typeof mid !== 'string') {
			throw new Error('Ungueltige Medienkennung');
		}

		const body = {
			doorbot_id: this.cameraId,
			ice: candidate,
			mlineindex,
		};

		// Die Android-App laesst null-Felder bei JSON weg.
		if (this.sessionId !== null) {
			body.session_id = this.sessionId;
		}

		if (mid !== null) {
			body.mid = mid;
		}

		return this.envelope('ice', body);
	}

	/**
	 * Constructs an activation request for an already negotiated session.
	 */
	activateSession() {
		if (typeof this.sessionId !== 'string' || this.sessionId.length === 0) {
			throw new Error('ACTIVATION_SESSION_REQUIRED');
		}

		return this.envelope('activate_session', {
			doorbot_id: this.cameraId,
			session_id: this.sessionId,
		});
	}

	/**
	 * Constructs a keepalive message for the established session.
	 */
	ping() {
		if (typeof this.sessionId !== 'string' || this.sessionId.length === 0) {
			throw new Error('PING_SESSION_REQUIRED');
		}

		return this.envelope('ping', {
			doorbot_id: this.cameraId,
			session_id: this.sessionId,
		});
	}

	/**
	 * Validates an incoming signalling message and its session context.
	 *
	 * @param message Incoming signalling message.
	 */
	receive(message) {
		const reject = reason => ({
			accepted: false,
			reason,
		});

		if (!message || typeof message !== 'object' || Array.isArray(message)) {
			return reject('FORMAT');
		}

		if (message.dialog_id !== this.dialogId) {
			return reject('DIALOG');
		}

		if (
			typeof message.method !== 'string' ||
			!message.body ||
			typeof message.body !== 'object' ||
			Array.isArray(message.body)
		) {
			return reject('BODY');
		}

		const body = message.body;
		const method = message.method;

		if (body.doorbot_id !== undefined && body.doorbot_id !== this.cameraId) {
			return reject('CAMERA');
		}

		if (body.session_id !== undefined && (typeof body.session_id !== 'string' || body.session_id.length === 0)) {
			return reject('SESSION_FORMAT');
		}

		if (this.sessionId !== null && body.session_id !== undefined && body.session_id !== this.sessionId) {
			return reject('SESSION');
		}

		if (method === 'session_created' || method === 'session_started') {
			if (typeof body.session_id !== 'string') {
				return reject('SESSION_REQUIRED');
			}

			if (
				method === 'session_started' &&
				body.session_info != null &&
				(typeof body.session_info !== 'object' || Array.isArray(body.session_info))
			) {
				return reject('SESSION_INFO');
			}
		} else if (method === 'sdp') {
			if (body.type !== 'answer') {
				return reject('SDP_TYPE');
			}

			if (typeof body.sdp !== 'string' || !body.sdp.startsWith('v=0') || !/^m=/m.test(body.sdp)) {
				return reject('SDP_INVALID');
			}
		} else if (method === 'ice') {
			if (typeof body.ice !== 'string' || !body.ice.startsWith('candidate:')) {
				return reject('ICE_INVALID');
			}

			if (!Number.isInteger(body.mlineindex) || body.mlineindex < 0) {
				return reject('ICE_MLINE');
			}

			if (body.mid != null && typeof body.mid !== 'string') {
				return reject('ICE_MID');
			}
		}

		// Zustand erst nach erfolgreicher Prüfung ändern.
		if (['session_created', 'session_started', 'sdp'].includes(method) && typeof body.session_id === 'string') {
			this.sessionId = body.session_id;
		}

		return {
			accepted: true,
			method,
			body,
		};
	}
}

/**
 * Send at most one activation for a negotiated session.
 * The caller must confirm that the remote SDP was applied and the transport is still open.
 */
class DunlinActivation {
	/** @param {BlinkSignallingProtocol} protocol Bound signalling protocol. */
	constructor(protocol) {
		this.protocol = protocol;
		this.attempted = false;
	}

	/**
	 * @param {{answerApplied: boolean, canSend: boolean}} state Current session readiness.
	 * @param {(packet: ReturnType<BlinkSignallingProtocol['activateSession']>) => void} send Transport callback.
	 * @returns {boolean} Whether a send was attempted.
	 */
	trySend(state, send) {
		if (
			this.attempted ||
			!state.answerApplied ||
			!state.canSend ||
			typeof this.protocol.sessionId !== 'string' ||
			!this.protocol.sessionId
		) {
			return false;
		}

		// Mark before invoking the transport; never retry implicitly on failure.
		this.attempted = true;
		send(this.protocol.activateSession());
		return true;
	}
}

module.exports = {
	BlinkSignallingProtocol,
	DunlinActivation,
	createRiid,
	createDialogId,
};
