'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { describe, it } = require('mocha');

const filename = require.resolve('../lib/blink-api');

/**
 * @param {{owls: any[], modern?: any[], configs?: Record<string, any>, legacy?: any[]}} options
 */
function fixture({ owls, modern = [], configs = {}, legacy = [] }) {
	const session = { _accountId: 456, accessToken: 'fixture', apiHost: 'example.invalid' };
	const reads = [];
	const v3 = { owls, cameras: legacy };
	let now = 1000000000;
	class Clock extends Date {
		static now() {
			return now;
		}
	}
	const fakeHttps = {
		request(options, respond) {
			const req = /** @type {any} */ (new EventEmitter());
			req.setTimeout = () => req;
			req.end = () => {
				assert.equal(options.method, 'GET');
				const path = options.path;
				let body;
				let status = 200;
				if (path === '/api/v3/accounts/456/homescreen') {
					body = v3;
				} else if (path === '/api/v4/accounts/456/homescreen') {
					body = { owls: modern };
				} else {
					reads.push(path);
					const match = /^\/api\/v1\/accounts\/456\/networks\/789\/owls\/(\d+)\/config$/.exec(path);
					body = match ? configs[match[1]] : null;
					if (body == null) {
						status = 404;
						body = {};
					}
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
			Date: Clock,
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
		reads,
		advance(ms) {
			now += ms;
		},
		async poll() {
			const result = await api.getDevices(session);
			return Object.fromEntries(result.cameras.map(cam => [cam.id, cam]));
		},
	};
}

function owl(id, extra = {}) {
	return {
		id,
		network_id: 789,
		name: 'Fixture',
		type: 'owl',
		enabled: true,
		battery_voltage: 300,
		battery_level: 100,
		temperature: 70,
		...extra,
	};
}

function modernPan(extra = {}) {
	return { ...owl(101), ring_device_type: 'dunlin_camera', ring_device_id: 9001, enabled: false, ...extra };
}

describe('Owl Wi-Fi RSSI from camera configuration', () => {
	it('uses real RSSI for Pan 2K and Mini without changing Dunlin motion or legacy Wi-Fi', async () => {
		const f = fixture({
			owls: [owl(101), owl(102)],
			modern: [modernPan()],
			configs: {
				101: { wifi: 1, wifi_rssi: -100, enabled: true },
				102: { wifi: 5, wifi_rssi: -56 },
			},
			legacy: [{ ...owl(103), type: 'camera', wifi_strength: -62 }],
		});
		const cams = await f.poll();
		assert.equal(cams[101].wifi_strength, -100);
		assert.equal(cams[101].isDunlin, true);
		assert.equal(cams[101].motion_detect_enabled, false);
		assert.equal(cams[102].wifi_strength, -56);
		assert.equal(cams[103].wifi_strength, -62);
		assert.deepEqual(f.reads.sort(), [
			'/api/v1/accounts/456/networks/789/owls/101/config',
			'/api/v1/accounts/456/networks/789/owls/102/config',
		]);
	});

	it('uses a fresh known RSSI without requesting configuration', async () => {
		const f = fixture({
			owls: [owl(101), owl(102, { wifi_rssi: '-56' })],
			modern: [modernPan({ wifi_rssi: -70 })],
		});
		const cams = await f.poll();
		assert.equal(cams[101].wifi_strength, -70);
		assert.equal(cams[102].wifi_strength, -56);
		assert.equal(f.reads.length, 0);
	});

	it('does not interpret bars, zero, booleans or LFR as Wi-Fi dBm', async () => {
		const f = fixture({
			owls: [owl(101, { wifi: 5, wifi_strength: 0, lfr_strength: -42 }), owl(102)],
			modern: [modernPan()],
			configs: { 101: { wifi_rssi: true, wifi_signal: 5, lfr_strength: -50 } },
		});
		const cams = await f.poll();
		assert.equal(cams[101].wifi_strength, null);
		assert.equal(cams[102].wifi_strength, null);
		await f.poll();
		assert.equal(f.reads.length, 2);
	});

	it('refreshes cached Owl RSSI after 15 minutes, not on every poll', async () => {
		const configs = { 101: { wifi_rssi: -65 } };
		const f = fixture({ owls: [owl(101)], modern: [modernPan()], configs });
		assert.equal((await f.poll())[101].wifi_strength, -65);
		configs[101] = { wifi_rssi: -72 };
		f.advance(14 * 60 * 1000);
		assert.equal((await f.poll())[101].wifi_strength, -65);
		assert.equal(f.reads.length, 1);
		f.advance(60 * 1000);
		assert.equal((await f.poll())[101].wifi_strength, -72);
		assert.equal(f.reads.length, 2);
	});
});
