'use strict';

const assert = require('node:assert/strict');
const Extension = require('../lib/blink-web-extension');
const { describe, it } = require('mocha');

/**
 * @param {{val: any, ack: boolean, q?: number} | null} motion
 */
function fixture(motion) {
	const extension = Object.create(Extension.prototype);
	const reads = [];
	extension.cameraStatePrefix = 'blink.0.cameras.';
	extension.basePath = '/blink.0';
	extension.adapter = {
		async getForeignStateAsync(id) {
			reads.push(id);
			if (id.endsWith('.status.motion_detect_enabled')) return motion;
			if (id.endsWith('.status.wifi_strength')) return { val: -56, ack: true };
			return null;
		},
	};
	return { extension, reads };
}

describe('Dashboard motion detection indicator', () => {
	it('displays the acknowledged on and off states next to Wi-Fi', async () => {
		for (const enabled of [true, false]) {
			const { extension, reads } = fixture({ val: enabled, ack: true, q: 0 });
			const health = await extension.readCameraHealth('123');
			assert.equal(health.wifi, -56);
			assert.equal(health.motionEnabled, enabled);
			assert.ok(reads.includes('blink.0.cameras.123.status.motion_detect_enabled'));
			assert.ok(!reads.some(id => id.includes('.commands.')));
			const html = extension.renderDashboardBase2033([{ id: '123', name: 'Mini', type: 'owl', health }]);
			const indicator = enabled ? 'motion-on' : 'motion-off';
			const label = enabled ? 'Bewegungserkennung an' : 'Bewegungserkennung aus';
			assert.match(html, new RegExp(`class="motion-indicator ${indicator}"`));
			assert.match(html, new RegExp(`aria-label="${label}"`));
			assert.ok(html.indexOf('-56 dBm') < html.indexOf(`class="motion-indicator ${indicator}"`));
		}
	});

	it('shows unknown rather than off when the status is missing or not confirmed', async () => {
		for (const motion of [
			null,
			{ val: false, ack: false },
			{ val: true, ack: true, q: 1 },
			{ val: 'false', ack: true },
		]) {
			const { extension } = fixture(motion);
			const health = await extension.readCameraHealth('123');
			assert.equal(health.motionEnabled, null);
			const html = extension.renderDashboardBase2033([{ id: '123', name: 'Mini', type: 'owl', health }]);
			assert.match(html, /class="motion-indicator motion-unknown"/);
			assert.match(html, /aria-label="Bewegungserkennung unbekannt"/);
		}
	});
});
