'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { describe, it } = require('mocha');

const filename = require.resolve('../lib/blink-api');

function fixture(v4Responses, explicit = false, writeStatus = 204) {
	let session = { _accountId: 456, accessToken: 'fixture', apiHost: 'example.invalid' };
	const v3 = {
		owls: [
			{
				id: 101,
				network_id: 789,
				name: 'Pan',
				type: 'owl',
				enabled: true,
				battery_voltage: 300,
				battery_level: 100,
				temperature: 70,
				wifi_rssi: -55,
				...(explicit ? { ring_device_type: 'dunlin_camera' } : {}),
			},
			{
				id: 102,
				network_id: 789,
				name: 'Mini',
				type: 'owl',
				enabled: true,
				battery_voltage: 300,
				battery_level: 100,
				temperature: 70,
				wifi_rssi: -55,
			},
		],
	};
	let requests = 0;
	const writes = [];
	const fakeHttps = {
		request(options, respond) {
			const req = /** @type {any} */ (new EventEmitter());
			req.setTimeout = () => req;
			let requestBody = '';
			req.write = data => {
				requestBody += String(data);
			};
			req.end = data => {
				if (data) requestBody += String(data);
				let body;
				let status = 200;
				if (options.method === 'PUT' || options.method === 'POST') {
					writes.push({
						method: options.method,
						host: options.hostname,
						path: options.path,
						body: requestBody,
						authorization: options.headers.Authorization,
					});
					status = writeStatus;
					body = { private: 'do-not-expose-this-body' };
				} else if (options.path === '/api/v3/accounts/456/homescreen') {
					body = v3;
				} else if (options.path === '/api/v4/accounts/456/homescreen') {
					assert.ok(requests < v4Responses.length, 'Unexpected v4 request');
					body = v4Responses[requests++];
					if (body === null) {
						status = 503;
					}
				} else {
					assert.fail('Unexpected request: ' + options.path);
				}
				const res = /** @type {any} */ (new EventEmitter());
				res.statusCode = status;
				res.headers = {};
				res.resume = () => {};
				respond(res);
				res.emit('data', Buffer.from(JSON.stringify(body)));
				res.emit('end');
			};
			return req;
		},
	};
	const mod = { exports: /** @type {any} */ ({}) };
	const localRequire = createRequire(filename);
	vm.runInNewContext(
		fs.readFileSync(filename, 'utf8'),
		{
			module: mod,
			require: name => {
				if (name === 'node:https' || name === 'https') return fakeHttps;
				if (name === 'node:timers/promises') return { setTimeout: async () => {} };
				return localRequire(name);
			},
			Buffer,
			URL,
			process,
			setTimeout,
			clearTimeout,
		},
		{ filename },
	);
	const api = mod.exports.createBlinkApi();
	return {
		writes,
		newSession() {
			session = { ...session };
		},
		setMotion(enable, options = { isDunlin: true, ringDeviceId: 9001 }, id = 101, kind = 'owl') {
			return api.setMotion(session, 789, id, enable, kind, options);
		},
		async poll() {
			const result = await api.getDevices(session);
			assert.equal(result.cameras[1].motion_detect_enabled, true);
			return result.cameras[0];
		},
		get requests() {
			return requests;
		},
	};
}

function modern(enabled) {
	return { id: 101, network_id: 789, type: 'owl', ring_device_type: 'dunlin_camera', ring_device_id: 9001, enabled };
}

describe('Dunlin motion status from v4 homescreen', () => {
	it('tracks the real on/off/on sequence on consecutive polls, not the constant v3 value', async () => {
		const f = fixture([true, false, true].map(enabled => ({ owls: [modern(enabled)] })));
		for (const expected of [true, false, true]) {
			const cam = await f.poll();
			assert.equal(cam.isDunlin, true);
			assert.equal(cam.motion_detect_enabled, expected);
		}
		assert.equal(f.requests, 3);
	});

	it('preserves the known identity without reporting stale status during a failed v4 poll', async () => {
		const f = fixture([{ owls: [modern(false)] }, null]);
		assert.equal((await f.poll()).motion_detect_enabled, false);
		for (let i = 0; i < 2; i++) {
			const cam = await f.poll();
			assert.equal(cam.isDunlin, true);
			assert.equal(cam.motion_detect_enabled, null);
		}
		assert.equal(f.requests, 2);
	});

	it('preserves known identity after the session object is recreated on a regular poll', async () => {
		const f = fixture([{ owls: [modern(false)] }, null]);
		assert.equal((await f.poll()).motion_detect_enabled, false);
		f.newSession();
		const cam = await f.poll();
		assert.equal(cam.isDunlin, true);
		assert.equal(cam.motion_detect_enabled, null);
	});

	it('rejects missing, non-boolean or ambiguous v4 values instead of falling back to v3', async () => {
		const f = fixture([
			{ owls: [modern(undefined)] },
			{ owls: [modern('false')] },
			{ owls: [modern(false), modern(true)] },
			{ owls: [] },
		]);
		for (let i = 0; i < 4; i++) {
			const cam = await f.poll();
			assert.equal(cam.isDunlin, true);
			assert.equal(cam.motion_detect_enabled, null);
		}
	});

	it('does not use legacy enabled for an explicitly classified Dunlin if v4 is unavailable', async () => {
		const f = fixture([null], true);
		assert.equal((await f.poll()).motion_detect_enabled, null);
	});

	it('retains the existing v4 cache interval for accounts without Dunlin', async () => {
		const f = fixture([{ owls: [] }]);
		for (let i = 0; i < 2; i++) {
			const cam = await f.poll();
			assert.equal(cam.isDunlin, false);
			assert.equal(cam.motion_detect_enabled, true);
		}
		assert.equal(f.requests, 1);
	});
});

describe('Dunlin motion commands', () => {
	it('writes only the proven motion field, then confirms both requested states via fresh v4 data', async () => {
		const f = fixture([true, false, false, true].map(enabled => ({ owls: [modern(enabled)] })));
		assert.equal((await f.setMotion(false)).enabled, false);
		assert.equal((await f.setMotion(true)).enabled, true);
		assert.equal(f.requests, 4);
		assert.equal(f.writes.length, 2);
		for (const [i, write] of f.writes.entries()) {
			assert.equal(write.method, 'PUT');
			assert.equal(write.host, 'api.blink.com');
			assert.equal(write.path, '/blink/duos/v1/devices/9001/update');
			assert.equal(write.authorization, 'Bearer fixture');
			assert.deepEqual(JSON.parse(write.body), {
				entity: { motion_settings: { motion_detection_enabled: i === 1 } },
			});
		}
	});

	it('does not acknowledge a successful HTTP response without the requested v4 value', async () => {
		const f = fixture([true, true, true, true].map(enabled => ({ owls: [modern(enabled)] })));
		await assert.rejects(f.setMotion(false), /DUNLIN_MOTION_STATUS_NOT_CONFIRMED/);
		assert.equal(f.writes.length, 1);
	});

	it('does not repeat a denied write or fall back to a legacy route', async () => {
		const f = fixture([{ owls: [modern(true)] }], false, 403);
		await assert.rejects(f.setMotion(false), { message: 'DUNLIN_MOTION_HTTP_403' });
		assert.equal(f.writes.length, 1);
	});

	it('does not follow a redirect', async () => {
		const f = fixture([{ owls: [modern(true)] }], false, 302);
		await assert.rejects(f.setMotion(false), /DUNLIN_MOTION_HTTP_302/);
		assert.equal(f.writes.length, 1);
	});

	it('rejects an incorrect or ambiguous Ring identity before writing', async () => {
		for (const owls of [
			[{ ...modern(true), ring_device_id: 9002 }],
			[modern(true), { ...modern(true), id: 102 }],
			[modern(true), modern(true)],
		]) {
			const f = fixture([{ owls }]);
			await assert.rejects(f.setMotion(false), /DUNLIN_MOTION_MAPPING_INVALID/);
			assert.equal(f.writes.length, 0);
		}
	});

	it('does not write when the requested state is already confirmed', async () => {
		const f = fixture([{ owls: [modern(true)] }]);
		assert.equal((await f.setMotion(true)).enabled, true);
		assert.equal(f.writes.length, 0);
	});

	it('rejects a changed session before issuing the write', async () => {
		const f = fixture([{ owls: [modern(true)] }]);
		let checks = 0;
		await assert.rejects(
			f.setMotion(false, { isDunlin: true, ringDeviceId: 9001, isCurrent: () => ++checks === 1 }),
			/DUNLIN_MOTION_SESSION_CHANGED/,
		);
		assert.equal(f.writes.length, 0);
	});

	it('leaves the legacy Mini POST endpoint unchanged', async () => {
		const f = fixture([], false, 200);
		await f.setMotion(false, { isDunlin: false, ringDeviceId: 9001 }, 102);
		assert.equal(f.requests, 0);
		assert.equal(f.writes.length, 1);
		assert.equal(f.writes[0].method, 'POST');
		assert.equal(f.writes[0].host, 'example.invalid');
		assert.equal(f.writes[0].path, '/api/v1/accounts/456/networks/789/owls/102/disable');
	});
});
