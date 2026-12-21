'use strict';

const path = require('node:path');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const { tests } = require('@iobroker/testing');

tests.integration(path.join(__dirname, '..'), {
	controllerVersion: process.env.BLINK_TEST_CONTROLLER_VERSION || 'dev',

	defineAdditionalTests({ suite }) {
		suite('Blink authentication database integration', getHarness => {
			it('resets authentication through the actual adapter API', async function () {
				this.timeout(90000);

				const harness = getHarness();

				const email = 'integration-test@example.invalid';

				const hash = crypto.createHash('sha256').update(email).digest('hex');

				const namespace = 'blink.0';

				const instanceId = 'system.adapter.' + namespace;

				const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-auth-ci-'));

				const marker = path.join(directory, 'network-attempts.txt');

				const preload = path.resolve(__dirname, 'fixtures', 'auth-no-https.cjs');

				try {
					await harness.changeAdapterConfig('blink', {
						native: {
							email,
							password: 'synthetic-password-only',
							pin: '123456',
							resetAuthCache: true,
							liveSnapshotEnabled: false,
						},
					});

					await harness.startAdapterAndWait(false, {
						NODE_OPTIONS: `--require=${JSON.stringify(preload)}`,

						BLINK_TEST_NETWORK_MARKER: marker,
					});

					let instance;

					const deadline = Date.now() + 30000;

					do {
						instance = await harness.objects.getObjectAsync(instanceId);

						if (instance?.native?.resetAuthCache === false && instance.native.pin === '') {
							break;
						}

						await new Promise(resolve => setTimeout(resolve, 250));
					} while (Date.now() < deadline);

					assert.ok(instance);

					assert.equal(instance.native.resetAuthCache, false);

					assert.equal(instance.native.pin, '');

					for (const kind of ['session', 'pendingLogin']) {
						const id = namespace + '.internalAuthCache.' + kind + '.' + hash;

						const obj = await harness.objects.getObjectAsync(id);

						const state = await harness.states.getStateAsync(id);

						assert.ok(obj);
						assert.ok(state);

						assert.equal(obj.acl.object, 0x600);
						assert.equal(obj.acl.state, 0x600);
						assert.equal(obj.common.read, false);
						assert.equal(obj.common.write, false);

						assert.equal(state.val, '');
						assert.equal(state.ack, true);
					}

					const connection = await harness.states.getStateAsync(namespace + '.info.connection');

					assert.equal(connection?.val, false);

					assert.equal(fs.readFileSync(marker + '.ready', 'utf8'), 'NETWORK_GUARD_ACTIVE');

					// Ensure no delayed login attempt follows the reset.
					await new Promise(resolve => setTimeout(resolve, 3000));

					assert.equal(fs.existsSync(marker), false, 'Unexpected HTTPS/fetch attempt during reset');

					console.log('Actual adapter reset: OK');
					console.log('Actual database ACL: OK');
					console.log('Persisted PIN removal: OK');
					console.log('HTTPS/fetch attempts: NONE');
				} finally {
					try {
						await harness.stopAdapter();
					} finally {
						fs.rmSync(directory, {
							force: true,
							recursive: true,
						});
					}
				}
			});
		});
	},
});
