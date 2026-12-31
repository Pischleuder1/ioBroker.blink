'use strict';

const assert = require('node:assert/strict');
const vm = require('node:vm');
const Extension = require('../lib/blink-web-extension');
const { describe, it } = require('mocha');

function response() {
	return {
		status: 0,
		body: '',
		headers: {},
		removeHeader() {},
		writeHead(status, headers) {
			this.status = status;
			this.headers = headers;
		},
		end(body) {
			this.body = body;
		},
	};
}

function extensionFixture() {
	const extension = Object.create(Extension.prototype);
	extension.active = true;
	extension.namespace = 'blink.0';
	extension.cameraStatePrefix = 'blink.0.cameras.';
	extension.lan = null;
	return extension;
}

function request(site = 'same-origin') {
	return {
		method: 'GET',
		socket: { encrypted: true },
		isAuthenticated: () => true,
		user: 'admin',
		headers: { 'sec-fetch-site': site },
	};
}

describe('Dashboard motion status polling', () => {
	it('renders a confirmed temperature beside motion and does not invent a reading for unavailable sensors', async () => {
		const extension = extensionFixture();
		extension.basePath = '/blink.0';
		/** @type {number | null} */
		let temperature = 0;
		extension.adapter = {
			async getForeignStateAsync(id) {
				if (id.endsWith('.status.temperature')) return { val: temperature, ack: true };
				if (id.endsWith('.status.motion_detect_enabled')) return { val: true, ack: true };
				return null;
			},
		};
		const health = await extension.readCameraHealth('123');
		assert.equal(health.temperature, 0);
		const html = extension.renderDashboardBase2033([{ id: '123', name: 'Fixture', type: 'owl', health }]);
		assert.match(html, /data-temperature-camera="123"/);
		assert.match(html, /0 °C/);
		assert.ok(html.indexOf('data-motion-camera="123"') < html.indexOf('data-temperature-camera="123"'));
		temperature = null;
		const missing = await extension.readCameraHealth('123');
		assert.equal(missing.temperature, null);
		assert.match(
			extension.renderDashboardBase2033([{ id: '123', name: 'Fixture', type: 'owl', health: missing }]),
			/Temperatur nicht verfügbar/,
		);
	});

	it('returns only confirmed motion values of the configured instance and rejects cross-origin requests', async () => {
		const extension = extensionFixture();
		let reads = 0;
		extension.adapter = {
			async getForeignStatesAsync(pattern) {
				reads++;
				if (pattern === 'blink.0.cameras.*.status.temperature') {
					return {
						'blink.0.cameras.123.status.temperature': { val: 0, ack: true },
						'blink.0.cameras.456.status.temperature': { val: -5.2, ack: true },
						'blink.0.cameras.789.status.temperature': { val: null, ack: true },
						'blink.0.cameras.101.status.temperature': { val: 15, ack: false },
						'blink.1.cameras.123.status.temperature': { val: 20, ack: true },
					};
				}
				assert.equal(pattern, 'blink.0.cameras.*.status.motion_detect_enabled');
				return {
					'blink.0.cameras.123.status.motion_detect_enabled': { val: true, ack: true },
					'blink.0.cameras.456.status.motion_detect_enabled': { val: false, ack: true },
					'blink.0.cameras.789.status.motion_detect_enabled': { val: false, ack: false },
					'blink.1.cameras.123.status.motion_detect_enabled': { val: true, ack: true },
					'blink.0.cameras.123.commands.motion_detect': { val: false, ack: true },
				};
			},
		};
		const denied = response();
		await extension.motionStatus(request('cross-site'), denied);
		assert.equal(denied.status, 403);
		assert.equal(reads, 0);
		const allowed = response();
		await extension.motionStatus(request(), allowed);
		assert.equal(allowed.status, 200);
		assert.equal(allowed.headers['Cache-Control'], 'no-store');
		assert.deepEqual(JSON.parse(allowed.body), {
			123: true,
			456: false,
			789: null,
			temperature: { 123: 0, 456: -5.2, 789: null, 101: null },
		});
		assert.equal(reads, 2);
	});

	it('updates the existing indicator on, off and unknown without reloading or touching video controls', async () => {
		const extension = extensionFixture();
		const res = response();
		extension.serveDashboardScript(request(), res);
		assert.equal(res.status, 200);
		const classes = new Set();
		const attributes = { 'data-motion-camera': '123' };
		const indicator = {
			classList: {
				add: value => classes.add(value),
				remove: (...values) => values.forEach(value => classes.delete(value)),
			},
			getAttribute: name => attributes[name],
			setAttribute: (name, value) => (attributes[name] = value),
		};
		const temperatureAttributes = { 'data-temperature-camera': '123' };
		const thermometer = {
			textContent: '',
			getAttribute: name => temperatureAttributes[name],
			setAttribute: (name, value) => (temperatureAttributes[name] = value),
		};
		/** @type {number | null} */
		let temperature = 21.5;
		/** @type {() => void} */
		let tick = () => assert.fail('Timer missing');
		/** @type {() => void} */
		let hide = () => assert.fail('Cleanup missing');
		/** @type {boolean | null} */
		let value = true;
		let fail = false;
		let requests = 0;
		let cleared = false;
		vm.runInNewContext(res.body, {
			document: {
				visibilityState: 'visible',
				querySelectorAll: selector => {
					if (selector.startsWith('.motion-indicator')) return [indicator];
					if (selector === '[data-temperature-camera]') return [thermometer];
					return [];
				},
			},
			window: {
				setInterval(fn, ms) {
					assert.equal(ms, 3000);
					tick = fn;
					return 1;
				},
				clearInterval() {
					cleared = true;
				},
				setTimeout: () => 2,
				clearTimeout() {},
				addEventListener(event, fn) {
					assert.equal(event, 'pagehide');
					hide = fn;
				},
			},
			AbortController,
			async fetch(url, opts) {
				assert.equal(url, '/blink.0/api/cameras/motion');
				assert.equal(opts.method, undefined);
				requests++;
				return { ok: !fail, json: async () => ({ 123: value, temperature: { 123: temperature } }) };
			},
		});
		const settle = () => new Promise(resolve => setImmediate(resolve));
		await settle();
		assert.ok(classes.has('motion-on'));
		assert.equal(attributes['aria-label'], 'Bewegungserkennung an');
		assert.equal(thermometer.textContent, '21,5 °C');
		value = false;
		temperature = -3;
		tick();
		await settle();
		assert.ok(classes.has('motion-off'));
		assert.equal(attributes['aria-label'], 'Bewegungserkennung aus');
		assert.equal(thermometer.textContent, '-3 °C');
		fail = true;
		tick();
		await settle();
		assert.ok(classes.has('motion-unknown'));
		assert.equal(thermometer.textContent, '–');
		hide();
		assert.equal(cleared, true);
		tick();
		await settle();
		assert.equal(requests, 3);
	});
});
