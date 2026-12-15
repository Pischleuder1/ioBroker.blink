'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { describe, it, afterEach } = require('mocha');

const mainSource = fs.readFileSync(
    path.join(__dirname, '../main.js'),
    'utf8',
);

const snapshotDirectories = new Set();

function createAdapter(api) {
    class MockAdapter extends EventEmitter {
        constructor() {
            super();
            this.namespace = 'blink.0';
        }
    }

    const mockRequire = name => {
        if (name === '@iobroker/adapter-core') {
            return { Adapter: MockAdapter };
        }
        if (name === './lib/blink-api') {
            return { createBlinkApi: () => api };
        }
        if (name === './lib/mjpeg-server') {
            return { MjpegServer: class {} };
        }
        return require('node:module').createRequire(path.join(__dirname, '../main.js'))(name);
    };

    const mod = { exports: {} };

    vm.runInNewContext(
        mainSource,
        {
            module: mod,
            require: mockRequire,
            Buffer,
            setTimeout,
            clearTimeout,
        },
        {
            filename: 'main.js',
            timeout: 3000,
        },
    );

    const factory = mod.exports;
    if (typeof factory !== 'function') {
        throw new TypeError('Expected adapter factory');
    }
    const adapter = factory();

    const snapshotDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'blink-manifest-cache-'),
    );
    snapshotDirectories.add(snapshotDir);

    adapter.session = {};
    adapter.cfg = {
        snapshotDir,
        email: 'manifest-test@example.invalid',
    };

    adapter.getObjectViewAsync = async (design, search, params) => {
        assert.strictEqual(design, 'system');
        assert.strictEqual(search, 'instance');
        assert.strictEqual(params.startkey, 'system.adapter.blink.');
        assert.strictEqual(params.endkey, 'system.adapter.blink.\u9999');

        const id = 'system.adapter.' + adapter.namespace;

        return {
            rows: [
                {
                    id,
                    value: {
                        _id: id,
                        type: 'instance',
                        common: { enabled: true },
                        native: {
                            email: 'manifest-test@example.invalid',
                        },
                    },
                },
            ],
        };
    };

    adapter.getStateAsync = async () => ({ val: '' });
    adapter.setStateAsync = async () => {};

    adapter.log = {
        debug() {},
        info() {},
        warn() {},
        error() {},
    };

    adapter.findSyncIdForNetwork = () => 'sync-7';

    return adapter;
}

describe('Local Storage manifest cache regression', () => {
    afterEach(() => {
        for (const dir of snapshotDirectories) {
            fs.rmSync(dir, { recursive: true, force: true });
            snapshotDirectories.delete(dir);
        }
    });

    const cameras = [
        { id: '101', name: 'Front', network_id: 'net-1' },
        { id: '102', name: 'Garden', network_id: 'net-1' },
    ];

    it('shares one manifest request across cameras and history', async () => {
        let manifestRequests = 0;
        const historyOptions = [];
        const timestamp = '2026-10-30T15:29:24Z';

        const api = {
            getLocalStorageClips: async () => {
                manifestRequests++;
                return {
                    manifestId: 'manifest-7',
                    clips: [],
                };
            },
            getLatestVideoInfo: async () => ({
                id: 'clip-1',
                created_at: timestamp,
            }),
            getLatestVideoSummary: async () => ({
                id: 'clip-1',
                created_at: timestamp,
            }),
            getHistoryClips: async (...args) => {
                historyOptions.push(args[4]);
                return { clips: [], source: 'cloud' };
            },
        };

        const adapter = createAdapter(api);

        adapter.isUsableFile = () => true;
        adapter.updateDetectionStates = async () => {};
        adapter.setStateAsync = async () => {};

        adapter.getStateAsync = async id => {
            if (id.endsWith('.video.snapshot_url')) {
                return { val: 'already-generated' };
            }
            if (id.endsWith('.video.timestamp')) {
                return { val: timestamp };
            }
            if (id.endsWith('.video.id')) {
                return { val: 'clip-1' };
            }
            if (id.endsWith('.video.file')) {
                return { val: path.join(adapter.cfg.snapshotDir, 'existing-clip.mp4') };
            }
            return null;
        };

        await adapter.syncLatestCloudVideos(cameras);

        assert.equal(manifestRequests, 1);
        assert.equal(historyOptions.length, 2);

        for (const opts of historyOptions) {
            assert.equal(opts.syncId, 'sync-7');
            assert.equal(
                opts.localManifest.manifestId,
                'manifest-7',
            );
        }

        assert.equal(adapter.videoSyncInProgress, false);
    });

    it('does not request a second manifest after failure', async () => {
        let manifestRequests = 0;
        const historyOptions = [];

        const api = {
            getLocalStorageClips: async () => {
                manifestRequests++;
                throw new Error('Local storage unavailable');
            },
            getHistoryClips: async (...args) => {
                historyOptions.push(args[4]);
                return { clips: [], source: 'none' };
            },
        };

        const adapter = createAdapter(api);
        const sharedCache = new Map();

        for (const cam of cameras) {
            await adapter.syncCameraHistory(
                cam,
                cam.id,
                null,
                sharedCache,
            );
        }

        assert.equal(manifestRequests, 1);
        assert.equal(historyOptions.length, 2);
        assert.equal(sharedCache.has('sync-7'), true);

        for (const opts of historyOptions) {
            assert.equal(opts.syncId, null);
            assert.equal(opts.localManifest, null);
        }
    });
});
