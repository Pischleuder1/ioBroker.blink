'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { validateSession } = require('./dunlin-live-session');

/**
 * Startet die vorhandene IMMI-Bridge in einem eigenen Prozess.
 *
 * @param {object} session - LiveView-Sitzung mit Token.
 * @param {string} serial - Kameraseriennummer.
 * @param {number} port - Lokaler HTTP-Port.
 * @returns {object} Prozesssteuerung.
 */
function startDunlinLiveProcess(session, serial, port) {
	const validated = validateSession(session, serial);

	if (!Number.isInteger(port) || port < 1024 || port > 65535) {
		throw new Error('Invalid local HLS port');
	}

	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blink-dunlin-'));

	fs.chmodSync(root, 0o700);

	const sessionFile = path.join(root, 'session.json');
	const hlsDir = path.join(root, 'hls');

	let child;
	let stopTimer = null;
	let finished = false;

	const cleanup = () => {
		if (stopTimer) {
			clearTimeout(stopTimer);
			stopTimer = null;
		}
		fs.rmSync(root, {
			recursive: true,
			force: true,
		});
	};

	const requestStop = () => {
		if (!child || finished || stopTimer) {
			return;
		}
		child.kill('SIGTERM');
		stopTimer = setTimeout(() => {
			if (!finished) {
				child.kill('SIGKILL');
			}
		}, 3000);
		stopTimer.unref();
	};

	try {
		fs.mkdirSync(hlsDir, { mode: 0o700 });

		const minimalSession = {
			server: session.server,
			liveview_token: session.liveview_token,
			device_id: session.device_id || null,
			transaction: session.transaction || null,
		};

		fs.writeFileSync(sessionFile, JSON.stringify(minimalSession), {
			mode: 0o600,
			flag: 'wx',
		});

		child = spawn(process.execPath, [path.join(__dirname, 'immi-live-hls.js'), sessionFile], {
			env: {
				...process.env,
				IMMI_SERIAL: validated.serial,
				IMMI_HTTP_HOST: '127.0.0.1',
				IMMI_HTTP_PORT: String(port),
				IMMI_HLS_DIR: hlsDir,
				IMMI_START_LIVEVIEW: '0',
				IMMI_DEBUG: '0',
			},
			stdio: ['ignore', 'pipe', 'pipe'],
		});

		// Ausgabe konsumieren, aber keine Sessiondaten loggen.
		child.stdout.resume();
		child.stderr.resume();

		child.once('exit', () => {
			finished = true;
		});

		child.once('close', () => {
			finished = true;
			cleanup();
		});
		child.once('error', () => {
			if (!child.pid) {
				finished = true;
				cleanup();
				return;
			}
			requestStop();
		});

		return {
			pid: child.pid,
			port,
			url: `http://127.0.0.1:${port}/live.m3u8`,
			hlsDir,

			stop() {
				requestStop();
			},

			isRunning() {
				return !finished && child.pid != null;
			},
		};
	} catch (error) {
		if (child && child.exitCode === null) {
			child.kill('SIGTERM');
		}

		if (!child) {
			cleanup();
		}

		throw error;
	}
}

module.exports = { startDunlinLiveProcess };
