'use strict';

const assert = require('node:assert/strict');
const os = require('node:os');
const { BlinkSignallingProtocol, DunlinActivation } = require('../lib/dunlin/signalling-protocol');
const { DunlinKeepalive } = require('../lib/dunlin/dunlin-keepalive');

describe('Dunlin LiveView session activation', () => {
	const create = () => {
		// The test runner may restrict access to host uptime. Only the fixture
		// uses a deterministic clock; production dialog generation is untouched.
		const uptime = os.uptime;
		let protocol;
		try {
			os.uptime = () => 42;
			protocol = new BlinkSignallingProtocol(123);
		} finally {
			os.uptime = uptime;
		}
		const session = {
			dialog_id: protocol.dialogId,
			method: 'session_created',
			body: { doorbot_id: 123, session_id: 'fixture-session' },
		};
		return { protocol, session, activation: new DunlinActivation(protocol) };
	};
	const ready = { answerApplied: true, canSend: true };
	const noSend = () => assert.fail('Unexpected activation');

	it('does not construct an activation without an established session', () => {
		const { protocol, activation } = create();
		assert.throws(() => protocol.activateSession(), /ACTIVATION_SESSION_REQUIRED/);
		assert.equal(activation.trySend(ready, noSend), false);
	});

	it('uses the existing dialog and device/session IDs, without extra settings', () => {
		const { protocol, session, activation } = create();
		assert.equal(protocol.receive(session).accepted, true);
		assert.equal(
			activation.trySend(ready, packet => {
				assert.deepEqual(packet, {
					dialog_id: protocol.dialogId,
					riid: protocol.riid,
					method: 'activate_session',
					body: { doorbot_id: 123, session_id: 'fixture-session' },
				});
			}),
			true,
		);
	});

	it('waits for successfully applied SDP and an open, active transport', () => {
		const { protocol, session, activation } = create();
		protocol.receive(session);
		assert.equal(activation.trySend({ answerApplied: false, canSend: true }, noSend), false);
		assert.equal(activation.trySend({ answerApplied: true, canSend: false }, noSend), false);
		assert.equal(
			activation.trySend(ready, () => {}),
			true,
		);
	});

	it('does not send for an invalid or foreign session', () => {
		const { protocol, session, activation } = create();
		assert.equal(protocol.receive({ ...session, dialog_id: 'foreign-dialog' }).accepted, false);
		assert.equal(activation.trySend(ready, noSend), false);
		assert.equal(protocol.receive({ ...session, body: { ...session.body, doorbot_id: 456 } }).accepted, false);
		assert.equal(activation.trySend(ready, noSend), false);
	});

	it('sends only once even if readiness or incoming messages are repeated', () => {
		const { protocol, session, activation } = create();
		protocol.receive(session);
		assert.equal(
			activation.trySend(ready, () => {}),
			true,
		);
		assert.equal(activation.trySend(ready, noSend), false);
	});

	it('never retries automatically after transport failure', () => {
		const { protocol, session, activation } = create();
		protocol.receive(session);
		assert.throws(
			() =>
				activation.trySend(ready, () => {
					throw new Error('test failure');
				}),
			/test failure/,
		);
		assert.equal(activation.trySend(ready, noSend), false);
	});

	it('preserves the original 10 second default keepalive and server override', () => {
		const { protocol, session } = create();
		protocol.receive(session);
		const keepalive = new DunlinKeepalive(protocol);
		assert.equal(keepalive.summary().intervalMs, 10000);
		keepalive.observe(
			{
				accepted: true,
				method: 'session_started',
				body: { session_id: 'fixture-session', session_info: { ping_interval: 5 } },
			},
			0,
		);
		assert.equal(keepalive.summary().intervalMs, 5000);
	});
});
