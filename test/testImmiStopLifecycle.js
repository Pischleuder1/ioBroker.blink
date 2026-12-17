'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

const ImmiProcessManager = require('../lib/immi-process-manager');
const ImmiLiveController = require('../lib/immi-live-controller');

const filename = require.resolve('../main');
const localRequire = createRequire(filename);

class MockAdapter extends EventEmitter {
    constructor() {
        super();
        this.namespace = 'blink.0';
    }
}

const mod = { exports: /** @type {any} */ ({}) };

vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module: mod,
    require(name) {
        if (name === '@iobroker/adapter-core') return { Adapter: MockAdapter };
        if (name === './lib/blink-api') return { createBlinkApi: () => ({}) };
        if (name === './lib/mjpeg-server') return { MjpegServer: class {} };
        return localRequire(name);
    },
    Buffer, process, URL, setTimeout, clearTimeout,
}, { filename });

function fixture(options = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-immi-stop-test-'));
    const hlsRoot = path.join(root, 'live');
    const cameraDir = path.join(hlsRoot, '101');
    const otherDir = path.join(hlsRoot, '102');

    fs.mkdirSync(cameraDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(otherDir, { mode: 0o700 });

    const generated = ['index.m3u8', 'seg_001.ts', 'seg_002.ts']
        .map(name => path.join(cameraDir, name));

    for (const file of generated) fs.writeFileSync(file, 'fixture');

    const otherFile = path.join(otherDir, 'index.m3u8');
    const archiveFile = path.join(root, 'archive.mp4');

    fs.writeFileSync(otherFile, 'other-camera');
    fs.writeFileSync(archiveFile, 'archive');

    const child = Object.assign(new EventEmitter(), {
        pid: 987654321,
        exitCode: /** @type {number|null} */ (null),
        kill: () => { throw new Error('UNEXPECTED_DIRECT_SIGNAL'); },
    });

    let groupAlive = true;

    /** @type {string[]} */
    const signals = [];

    const manager = new ImmiProcessManager({
        hlsRoot,
        spawnProcess: () => child,
        groupExists: () => groupAlive,
        signalGroup: (pid, signal) => {
            assert.equal(pid, child.pid);
            signals.push(signal);
        },
        stopTimeoutMs: options.stopTimeoutMs ?? 200,
        killConfirmTimeoutMs: options.killConfirmTimeoutMs ?? 100,
    });

    manager.start('101', {
        sessionFile: path.join(root, 'fixture.json'),
        serial: 'fixture-serial',
    });

    const adapter = mod.exports();

    adapter.immiProcessManager = manager;
    adapter.immiLiveController = new ImmiLiveController(manager, {
        waitForReady: async () => ({ ready: true }),
    });

    adapter.log = { info() {}, warn() {}, debug() {}, error() {} };
    adapter.setRealLiveStates = async () => {};

    const live = {
        backend: 'immi',
        sessionId: 'fixture',
        hlsAccessClosed: false,
    };

    adapter.liveSessions.set('101', live);

    const closeBridge = () => {
        if (child.exitCode !== null) return;
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
    };

    return {
        root, cameraDir, generated, otherFile, archiveFile,
        adapter, manager, live, signals, closeBridge,
        finish() {
            groupAlive = false;
            closeBridge();
        },
        async dispose() {
            groupAlive = false;
            closeBridge();
            try {
                await manager.stopAll();
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        },
    };
}

function turn() {
    return new Promise(resolve => setImmediate(() => resolve(undefined)));
}

async function stopFixture(f, bridgeExitsEarly = false) {
    let completed = false;

    const pending = f.adapter.stopRealLive('101').then(() => {
        completed = true;
    });

    try {
        await turn();
        assert.equal(f.signals[0], 'SIGTERM');

        if (bridgeExitsEarly) {
            f.closeBridge();
            await turn();
        }

        return {
            completedBeforeGroupExit: completed,
            hlsIntact: f.generated.every(file => fs.existsSync(file)),
            accessClosed: f.live.hlsAccessClosed,
        };
    } finally {
        f.finish();
        await pending;
    }
}

// Process-group termination and /proc/self/fd cleanup
// are Linux-specific production features.
const describeLinux = process.platform === 'linux'
    ? describe
    : describe.skip;

describeLinux('IMMI stop lifecycle', () => {
    it('does not complete stop before the process has terminated', async () => {
        const f = fixture();
        try {
            const result = await stopFixture(f);
            assert.equal(result.completedBeforeGroupExit, false);
        } finally { await f.dispose(); }
    });

    it('waits for the process group even after bridge exit', async () => {
        const f = fixture();
        try {
            const result = await stopFixture(f, true);
            assert.equal(result.hlsIntact, true);
            assert.equal(result.completedBeforeGroupExit, false);
        } finally { await f.dispose(); }
    });

    it('removes generated HLS files and the empty camera directory', async () => {
        const f = fixture();
        try {
            await stopFixture(f);
            assert.equal(fs.existsSync(f.cameraDir), false);
            assert.equal(fs.readFileSync(f.otherFile, 'utf8'), 'other-camera');
            assert.equal(fs.readFileSync(f.archiveFile, 'utf8'), 'archive');
        } finally { await f.dispose(); }
    });

    it('removes only generated files if the directory contains unrelated data', async () => {
        const f = fixture();
        const sentinel = path.join(f.cameraDir, 'keep.txt');

        fs.writeFileSync(sentinel, 'keep');

        try {
            await stopFixture(f);
            assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
            assert.equal(f.generated.some(file => fs.existsSync(file)), false);
        } finally { await f.dispose(); }
    });

    it('closes dashboard access immediately but preserves files until group exit', async () => {
        const f = fixture();
        try {
            const result = await stopFixture(f, true);
            assert.equal(result.accessClosed, true);
            assert.equal(result.hlsIntact, true);
        } finally { await f.dispose(); }
    });

    it('shares one stop operation for concurrent requests', async () => {
        const f = fixture();
        try {
            const first = f.manager.stop('101');
            const second = f.manager.stop('101');
            await turn();
            assert.deepEqual(f.signals, ['SIGTERM']);
            f.finish();
            assert.deepEqual(await Promise.all([first, second]), [true, true]);
            assert.equal(f.manager.processes.has('101'), false);
        } finally { await f.dispose(); }
    });

    it('retains the entry when process termination cannot be confirmed', async () => {
        const f = fixture({ stopTimeoutMs: 25, killConfirmTimeoutMs: 25 });
        try {
            await assert.rejects(f.manager.stop('101'), /IMMI_STOP_UNCONFIRMED/);
            assert.deepEqual(f.signals, ['SIGTERM', 'SIGKILL']);
            assert.equal(f.manager.processes.has('101'), true);
            assert.equal(f.generated.every(file => fs.existsSync(file)), true);
            f.finish();
            assert.equal(await f.manager.stop('101'), true);
            assert.equal(f.manager.processes.has('101'), false);
        } finally { await f.dispose(); }
    });

    it('handles unexpected bridge exit while the process group is alive', async () => {
        const f = fixture();
        try {
            f.closeBridge();
            await turn();
            assert.deepEqual(f.signals, ['SIGTERM']);
            assert.equal(f.manager.processes.has('101'), true);
            f.finish();
            await f.manager.stop('101');
            assert.equal(f.manager.processes.has('101'), false);
        } finally { await f.dispose(); }
    });

    it('refuses symlink HLS files without partial cleanup', async () => {
        const f = fixture();
        const link = path.join(f.cameraDir, 'seg_003.ts');
        fs.symlinkSync(f.archiveFile, link);

        try {
            await stopFixture(f);
            assert.equal(fs.readFileSync(f.archiveFile, 'utf8'), 'archive');
            assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
            assert.equal(f.generated.every(file => fs.existsSync(file)), true);
        } finally { await f.dispose(); }
    });

    it('refuses hardlinked HLS files without partial cleanup', async () => {
        const f = fixture();
        const link = path.join(f.cameraDir, 'seg_003.ts');
        fs.linkSync(f.archiveFile, link);

        try {
            await stopFixture(f);
            assert.equal(fs.readFileSync(f.archiveFile, 'utf8'), 'archive');
            assert.equal(fs.existsSync(link), true);
            assert.equal(f.generated.every(file => fs.existsSync(file)), true);
        } finally { await f.dispose(); }
    });

    it('refuses a replaced camera directory', async () => {
        const f = fixture();
        const moved = path.join(f.root, 'original-camera');
        fs.renameSync(f.cameraDir, moved);
        fs.mkdirSync(f.cameraDir, { mode: 0o700 });

        const replacement = path.join(f.cameraDir, 'index.m3u8');
        fs.writeFileSync(replacement, 'unrelated-camera');

        try {
            await stopFixture(f);
            assert.equal(fs.readFileSync(replacement, 'utf8'), 'unrelated-camera');
            assert.equal(fs.existsSync(path.join(moved, 'index.m3u8')), true);
        } finally { await f.dispose(); }
    });

    it('refuses a symlink replacing the camera directory', async () => {
        const f = fixture();
        const moved = path.join(f.root, 'original-camera');
        fs.renameSync(f.cameraDir, moved);
        fs.symlinkSync(moved, f.cameraDir);

        try {
            await stopFixture(f);
            assert.equal(fs.lstatSync(f.cameraDir).isSymbolicLink(), true);
            assert.equal(fs.existsSync(path.join(moved, 'index.m3u8')), true);
        } finally { await f.dispose(); }
    });

    it('refuses a symlink replacing the HLS root', async () => {
        const f = fixture();
        const hlsRoot = path.dirname(f.cameraDir);
        const moved = path.join(f.root, 'original-live');
        fs.renameSync(hlsRoot, moved);
        fs.symlinkSync(moved, hlsRoot);

        try {
            await stopFixture(f);
            assert.equal(fs.lstatSync(hlsRoot).isSymbolicLink(), true);
            assert.equal(fs.existsSync(path.join(moved, '101', 'index.m3u8')), true);
        } finally { await f.dispose(); }
    });

    it('does not remove an untracked camera directory', async () => {
        const f = fixture();
        try {
            await f.adapter.stopRealLive('102');
            assert.equal(fs.readFileSync(f.otherFile, 'utf8'), 'other-camera');
        } finally { await f.dispose(); }
    });
});
