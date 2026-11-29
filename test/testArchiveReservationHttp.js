'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

describe('Blink archive HTTP reservation', function () {
	it('blocks reserved MP4 and serves released MP4', async function () {
		const source = JSON.parse(fs.readFileSync('lib/blink-video-url-server.json', 'utf8')).common.source;

		const start = source.indexOf('if (urlPath.startsWith(ARCHIVE_BASE)) {');
		const end = source.indexOf('if (urlPath.startsWith(VIDEO_BASE)) {', start);
		assert.ok(start >= 0 && end > start);

		const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-http-test-'));
		const dir = path.join(root, '12345_Testkamera');
		fs.mkdirSync(dir);

		const name = '2026-11-28_13-30-00+0100_12345_abcdef12_111111.mp4';
		const video = path.join(dir, name);
		const marker = path.join(dir, '.' + name + '.blink-reservation');

		fs.writeFileSync(video, 'VIDEO-DATA');
		fs.writeFileSync(marker, 'ACTIVE');

		const served = [];
		const context = {
			fs,
			path,
			ARCHIVE_BASE: '/archive/',
			VIDEO_BASE: '/blink/',
			CAMERA_PREFIX: 'blink.',
			NAME_STATE: '.name',
			readArchiveConfig: async () => ({
				enabled: true,
				dir: root,
				createCameraFolders: true,
			}),
			readStateString: async () => 'Testkamera',
			archiveCandidateDirs: () => [dir],
			serveFile: (_req, _res, file) => served.push(file),
			log() {},
		};

		vm.createContext(context);
		vm.runInContext('this.route = async function(urlPath, req, res) {' + source.slice(start, end) + '}', context);

		const statuses = [];
		const res = {
			writeHead(status) {
				statuses.push(status);
			},
			end() {},
		};
		const url = '/archive/12345/' + name;

		try {
			await context.route(url, { headers: {} }, res);
			assert.deepEqual(served, []);
			assert.equal(statuses.at(-1), 404);

			fs.unlinkSync(marker);
			statuses.length = 0;

			await context.route(url, { headers: {} }, res);
			assert.deepEqual(served, [video]);
			assert.deepEqual(statuses, []);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
