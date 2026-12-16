'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const filename = require.resolve('../lib/blink-web-extension');
const localRequire = createRequire(filename);
const source = fs.readFileSync(filename, 'utf8');

const testModule = { exports: null };

vm.runInNewContext(source, {
	module: testModule,
	URL,
	require(name) {
		if (name === './instance-paths') {
			return {
				...localRequire(name),
				resolveInstancePaths(namespace) {
					return {
						namespace,
						snapshotDir: '/fixture/snapshots',
						archiveDir: '/fixture/archive',
					};
				},
			};
		}

		return localRequire(name);
	},
}, { filename });

const Extension = /** @type {any} */ (testModule.exports);

const localOrigin = 'http://192.168.10.10:8082';
const frameOrigin = 'http://192.168.10.20:8080';

function fixture(overrides = {}, protectedMode = false) {
	const routes = new Map();

	const extension = new Extension(
		{},
		{
			auth: protectedMode,
			secure: protectedMode,
			port: 8082,
		},
		{
			host: 'test-host',
			namespace: 'web.0',
			log: { info() {}, warn() {} },
		},
		{
			_id: 'system.adapter.blink.0',
			common: { host: 'test-host' },
			native: {
				webInstance: 'web.0',
				liveWebSecurityMode: protectedMode
					? 'protected'
					: 'trustedLan',
				liveWebLanHost: '192.168.10.10:8082',
				liveWebLanCidr: '192.168.10.0/24',
				liveWebLanIframeEnabled: true,
				liveWebLanIframeOrigin: frameOrigin,
				...overrides,
			},
		},
		{
			use(path, handler) {
				routes.set(path, handler);
			},
			get(path, handler) {
				routes.set(path, handler);
			},
			post(path, handler) {
				routes.set(path, handler);
			},
		},
	);

	assert.equal(extension.active, true);

	extension.checkDirectoryAccess2284 = async () => true;
	extension.readCameras = async () => [];
	extension.renderDashboard = () => '<html>Fixture</html>';
	extension.readLiveStatus = async () => ({ active: false });

	return { extension, routes };
}

function request(headers = {}, overrides = {}) {
	return {
		method: 'GET',
		params: { cameraId: '123' },
		socket: {
			remoteAddress: '192.168.10.25',
			encrypted: true,
		},
		isAuthenticated: () => true,
		user: 'admin',
		headers: {
			host: '192.168.10.10:8082',
			'sec-fetch-site': 'cross-site',
			'sec-fetch-mode': 'navigate',
			'sec-fetch-dest': 'iframe',
			referer: `${frameOrigin}/vis/`,
			...headers,
		},
		...overrides,
	};
}

async function invoke(f, path, req) {
	const handler = f.routes.get(path);
	assert.equal(typeof handler, 'function');

	const res = {
		status: 0,
		headers: { 'Access-Control-Allow-Origin': '*' },
		destroyed: false,
		writableEnded: false,
		headersSent: false,

		removeHeader(name) {
			delete this.headers[name];
		},

		writeHead(status, headers) {
			this.status = status;
			Object.assign(this.headers, headers);
			this.headersSent = true;
		},

		end() {
			this.writableEnded = true;
		},

		destroy() {
			this.destroyed = true;
		},
	};

	await handler(req, res);

	assert.equal(
		res.headers['Access-Control-Allow-Origin'],
		undefined,
	);

	return res;
}

const dashboard = '/blink.0/';

describe('Trusted LAN iframe security', () => {
	it('allows the configured visualization origin', async () => {
		const res = await invoke(fixture(), dashboard, request());

		assert.equal(res.status, 200);
		assert.ok(res.headers['Content-Security-Policy'].includes(
			`frame-ancestors 'self' ${frameOrigin}`,
		));
	});

	it('allows same-site navigation from the configured origin', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({ 'sec-fetch-site': 'same-site' }),
		);
		assert.equal(res.status, 200);
	});

	it('keeps X-Frame-Options for legacy browser protection', async () => {
		const res = await invoke(fixture(), dashboard, request());
		assert.equal(res.headers['X-Frame-Options'], 'SAMEORIGIN');
	});

	it('rejects a different visualization origin', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({ referer: 'http://192.168.10.30:8080/' }),
		);
		assert.equal(res.status, 403);
	});

	it('rejects a missing referrer for cross-origin navigation', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({ referer: undefined }),
		);
		assert.equal(res.status, 403);
	});

	it('rejects external network clients', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({}, {
				socket: { remoteAddress: '192.168.11.25' },
			}),
		);
		assert.equal(res.status, 403);
	});

	it('rejects a different host header', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({ host: '192.168.10.11:8082' }),
		);
		assert.equal(res.status, 403);
	});

	it('rejects forwarded requests', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({ 'x-forwarded-for': '192.168.10.25' }),
		);
		assert.equal(res.status, 403);
	});

	it('rejects a foreign Origin header', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({ origin: frameOrigin }),
		);
		assert.equal(res.status, 403);
	});

	it('rejects cross-origin script fetches', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({
				'sec-fetch-mode': 'cors',
				'sec-fetch-dest': 'empty',
			}),
		);
		assert.equal(res.status, 403);
	});

	it('rejects top-level cross-origin document navigation', async () => {
		const res = await invoke(
			fixture(),
			dashboard,
			request({ 'sec-fetch-dest': 'document' }),
		);
		assert.equal(res.status, 403);
	});

	it('rejects direct cross-origin camera and media requests', async () => {
		const f = fixture();

		for (const route of [
			'/blink.0/live',
			'/blink.0/dashboard.js',
			'/blink.0/preview/:cameraId.jpg',
			'/blink.0/api/cameras/:cameraId/live',
			'/blink.0/api/cameras/:cameraId/archive/calendar',
			'/blink.0/api/cameras/:cameraId/history',
		]) {
			const res = await invoke(f, route, request());
			assert.equal(res.status, 403, route);
		}
	});

	it('rejects direct cross-origin control requests', async () => {
		const res = await invoke(
			fixture(),
			'/blink.0/api/cameras/:cameraId/live/:action',
			request({
				origin: frameOrigin,
				'x-blink-dashboard': '1',
			}, { method: 'POST' }),
		);
		assert.equal(res.status, 403);
	});

	it('keeps same-origin camera API access working', async () => {
		const res = await invoke(
			fixture(),
			'/blink.0/api/cameras/:cameraId/live',
			request({
				origin: localOrigin,
				'sec-fetch-site': 'same-origin',
				'sec-fetch-mode': 'cors',
				'sec-fetch-dest': 'empty',
			}),
		);
		assert.equal(res.status, 200);
	});

	it('preserves restrictive defaults when disabled', async () => {
		const f = fixture({ liveWebLanIframeEnabled: false });

		assert.equal(f.extension.lan.iframeOrigin, null);

		const res = await invoke(f, dashboard, request());
		assert.equal(res.status, 403);
	});

	for (const origin of [
		'http://8.8.8.8:8080',
		'http://192.168.11.20:8080',
		'http://*.example.com:8080',
		'http://visualization.local:8080',
		'https://192.168.10.20:8080',
		'http://192.168.10.20:0',
		'http://192.168.10.20:65536',
		'http://192.168.10.20/path',
		'http://user@192.168.10.20:8080',
		'http://192.168.10.20:8080; *',
		'',
	]) {
		it(`rejects invalid iframe origin: ${origin}`, async () => {
			const f = fixture({ liveWebLanIframeOrigin: origin });

			assert.equal(f.extension.lan.iframeOrigin, null);

			const res = await invoke(f, dashboard, request());
			assert.equal(res.status, 403);
		});
	}

	it('sets restrictive CSP for HTTP browsers without Fetch Metadata', async () => {
		const req = request({
			'sec-fetch-site': undefined,
			'sec-fetch-mode': undefined,
			'sec-fetch-dest': undefined,
		});

		const enabled = await invoke(fixture(), dashboard, req);

		assert.equal(enabled.status, 200);
		assert.ok(
			enabled.headers['Content-Security-Policy'].endsWith(
				`frame-ancestors 'self' ${frameOrigin}`,
			),
		);

		const disabled = await invoke(
			fixture({ liveWebLanIframeEnabled: false }),
			dashboard,
			req,
		);

		assert.equal(disabled.status, 200);
		assert.ok(
			disabled.headers['Content-Security-Policy'].endsWith(
				"frame-ancestors 'self'",
			),
		);
	});

	it('preserves defaults for configurations from older releases', async () => {
		const f = fixture({
			liveWebLanIframeEnabled: undefined,
			liveWebLanIframeOrigin: undefined,
		});

		assert.equal(f.extension.lan.iframeOrigin, null);

		const res = await invoke(f, dashboard, request());
		assert.equal(res.status, 403);
	});

	it('rejects foreign API origins without Fetch Metadata', async () => {
		const res = await invoke(
			fixture(),
			'/blink.0/api/cameras/:cameraId/live',
			request({
				origin: frameOrigin,
				'sec-fetch-site': undefined,
				'sec-fetch-mode': undefined,
				'sec-fetch-dest': undefined,
			}),
		);

		assert.equal(res.status, 403);
	});

	it('does not enable cross-origin framing in protected mode', async () => {
		const f = fixture({}, true);

		assert.equal(f.extension.lan, null);

		const res = await invoke(f, dashboard, request());
		assert.equal(res.status, 403);
	});

	it('keeps the existing protected mode CSP', async () => {
		const res = await invoke(
			fixture({}, true),
			dashboard,
			request({ 'sec-fetch-site': 'same-origin' }),
		);

		assert.equal(res.status, 200);
		assert.ok(
			res.headers['Content-Security-Policy'].endsWith(
				"frame-ancestors 'self'",
			),
		);
	});
});
