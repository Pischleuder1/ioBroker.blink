'use strict';

const assert = require('node:assert/strict');
const { describe, it } = require('mocha');
const { createMotionCoordinator } = require('../lib/dunlin/motion-coordinator');

describe('Dunlin motion command coordination', () => {
	it('does not publish a poll taken before or during a command', async () => {
		const c = createMotionCoordinator();
		const before = c.snapshot();
		const writes = [];
		const command = c.command('pan', async () => {
			writes.push('command');
		});
		const during = c.snapshot();
		await Promise.all([
			command,
			c.poll('pan', before, async () => {
				writes.push('old');
			}),
			c.poll('pan', during, async () => {
				writes.push('during');
			}),
		]);
		await c.poll('pan', c.snapshot(), async () => {
			writes.push('fresh');
		});
		assert.deepEqual(writes, ['command', 'fresh']);
	});

	it('executes quick commands in order without acknowledging an outdated request', async () => {
		const c = createMotionCoordinator();
		const events = [];
		const first = c.command('pan', async latest => {
			events.push('off');
			assert.equal(latest(), false);
		});
		const second = c.command('pan', async latest => {
			events.push('on');
			assert.equal(latest(), true);
		});
		await Promise.all([first, second]);
		assert.deepEqual(events, ['off', 'on']);
	});

	it('allows a new command and fresh poll after a failed command', async () => {
		const c = createMotionCoordinator();
		await assert.rejects(
			c.command('pan', async () => {
				throw new Error('test failure');
			}),
			/test failure/,
		);
		await c.command('pan', async () => {});
		let published = false;
		await c.poll('pan', c.snapshot(), async () => {
			published = true;
		});
		assert.equal(published, true);
	});

	it('includes the coordinator in the npm package', () => {
		assert.ok(require('../package.json').files.includes('lib/dunlin/motion-coordinator.js'));
	});
});

describe('Adapter motion command wiring', () => {
	const fs = require('node:fs');
	const vm = require('node:vm');
	const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
	const start = source.indexOf('async onStateChange(id, state) {');
	const end = source.indexOf('\n\tasync updateArchiveAvailabilityState(', start);
	assert.ok(start >= 0 && end > start);
	const onStateChange = vm.runInNewContext(`(async function ${source.slice(start + 6, end).trim()})`);

	function fixture(reject = false, dunlin = true) {
		const session = {};
		const writes = [];
		const warnings = [];
		const calls = [];
		const adapter = {
			session,
			cfg: { email: 'fixture@example.invalid' },
			camerasById: new Map([
				['101', { id: 101, network_id: 789, apiType: 'owl', isDunlin: dunlin, ringDeviceId: 9001 }],
			]),
			dunlinMotionCoordinator: createMotionCoordinator(),
			isAdapterUnloading2414: () => false,
			liveSessionMatches2512: (expected, current) => expected === current,
			assertAccountAvailable2303: async () => {},
			stripNs: id => id.replace(/^blink\.0\./, ''),
			blinkApi2266: {
				async setMotion(...args) {
					calls.push(args);
					if (reject) throw new Error('DUNLIN_MOTION_STATUS_NOT_CONFIRMED');
				},
			},
			async setStateAsync(...args) {
				writes.push(args);
			},
			log: { warn: message => warnings.push(message) },
		};
		return { adapter, writes, warnings, calls };
	}

	it('routes Dunlin through the modern path and publishes only confirmed state', async () => {
		const f = fixture();
		await onStateChange.call(f.adapter, 'blink.0.cameras.101.commands.motion_detect', { val: false, ack: false });
		assert.equal(f.calls.length, 1);
		assert.equal(f.calls[0][5].isDunlin, true);
		assert.equal(f.calls[0][5].ringDeviceId, 9001);
		assert.equal(f.calls[0][5].isCurrent(), true);
		assert.deepEqual(f.writes, [
			['cameras.101.status.motion_detect_enabled', false, true],
			['cameras.101.commands.motion_detect', false, true],
		]);
	});

	it('does not acknowledge an unconfirmed Dunlin command', async () => {
		const f = fixture(true);
		await onStateChange.call(f.adapter, 'blink.0.cameras.101.commands.motion_detect', { val: false, ack: false });
		assert.equal(f.writes.length, 0);
		assert.equal(f.warnings.length, 1);
	});

	it('does not route ordinary Mini cameras through DUOS', async () => {
		const f = fixture(false, false);
		await onStateChange.call(f.adapter, 'blink.0.cameras.101.commands.motion_detect', { val: false, ack: false });
		assert.equal(f.calls[0].length, 5);
		assert.equal(f.writes.length, 2);
	});
});
