'use strict';

const DEFAULT_INTERVAL_MS = 10000;

/**
 * Maintains session keepalive scheduling and diagnostics.
 */
class DunlinKeepalive {
	/**
	 * Initializes keepalive state for a signalling protocol.
	 *
	 * @param protocol Associated signalling protocol.
	 */
	constructor(protocol) {
		this.protocol = protocol;
		this.intervalMs = DEFAULT_INTERVAL_MS;
		this.serverInterval = false;
		this.nextPingAt = null;
		this.sent = 0;
		this.pongs = 0;
		this.unboundPongs = 0;
		this.sendErrors = 0;
		this.stopped = false;
		this.failed = false;
	}

	/**
	 * Processes accepted signalling messages and keepalive responses.
	 *
	 * @param parsed Parsed signalling message.
	 * @param now Current time in milliseconds.
	 */
	observe(parsed, now) {
		if (this.stopped || parsed?.accepted !== true) {
			return;
		}

		const body = parsed.body || {};

		if (
			['session_created', 'session_started', 'sdp'].includes(parsed.method) &&
			typeof this.protocol.sessionId === 'string' &&
			body.session_id === this.protocol.sessionId
		) {
			const info = body.session_info;

			if (
				info &&
				typeof info === 'object' &&
				!Array.isArray(info) &&
				(info.session_id == null || info.session_id === this.protocol.sessionId)
			) {
				const seconds = info.ping_interval;

				if (
					Number.isSafeInteger(seconds) &&
					seconds > 0 &&
					seconds <= Math.floor(Number.MAX_SAFE_INTEGER / 1000)
				) {
					const interval = seconds * 1000;

					if (interval !== this.intervalMs) {
						this.intervalMs = interval;

						if (this.nextPingAt !== null) {
							this.nextPingAt = now + interval;
						}
					}

					this.serverInterval = true;
				}
			}
		}

		if (parsed.method === 'pong' && this.sent > 0) {
			if (typeof this.protocol.sessionId === 'string' && body.session_id === this.protocol.sessionId) {
				this.pongs++;
			} else if (body.session_id === undefined) {
				// Keine fehlende Session-ID erfinden.
				// Separat erfassen, nicht als gebundenen Pong werten.

				this.unboundPongs++;
			}
		}
	}

	/**
	 * Sends a keepalive message when the next interval is due.
	 *
	 * @param now Current time in milliseconds.
	 * @param send Callback for sending signalling messages.
	 */
	tick(now, send) {
		if (
			this.stopped ||
			this.failed ||
			typeof this.protocol.sessionId !== 'string' ||
			this.protocol.sessionId.length === 0
		) {
			return false;
		}

		if (this.nextPingAt === null) {
			this.nextPingAt = now + this.intervalMs;

			return false;
		}

		if (now < this.nextPingAt) {
			return false;
		}

		// Kein Nachholen verpasster Pings in einer Schleife.

		this.nextPingAt = now + this.intervalMs;

		try {
			send(this.protocol.ping());

			this.sent++;

			return true;
		} catch {
			this.markSendError();

			return false;
		}
	}

	/**
	 * Records a send failure and stops keepalive scheduling.
	 */
	markSendError() {
		this.sendErrors++;
		this.failed = true;
		this.stop();
	}

	/**
	 * Stops keepalive scheduling and clears the next deadline.
	 */
	stop() {
		this.stopped = true;
		this.nextPingAt = null;
	}

	/**
	 * Returns keepalive counters and scheduling diagnostics.
	 */
	summary() {
		return {
			intervalMs: this.intervalMs,
			serverInterval: this.serverInterval,
			sent: this.sent,
			pongs: this.pongs,
			unboundPongs: this.unboundPongs,
			sendErrors: this.sendErrors,
			stopped: this.stopped,
		};
	}
}

module.exports = {
	DunlinKeepalive,
};
