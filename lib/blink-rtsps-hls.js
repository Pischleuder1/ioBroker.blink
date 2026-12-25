'use strict';

const timers = require('node:timers');

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { handshake, consumeFrame } = require('./blink-rtsps-protocol');

const MAX_BACKLOG = 4 * 1024 * 1024;

/**
 * Receives RTSPS media through a verified transport and produces HLS output.
 *
 * @param {object} options HLS reception context.
 * @param options.location RTSPS location.
 * @param options.transport Verified media transport.
 * @param options.directory Absolute HLS output directory.
 * @param {number} [options.timeoutMs] Runtime limit in milliseconds; defaults to 60000.
 * @param {boolean} [options.live] Live output mode; defaults to false.
 */
async function receiveHls({ location, transport, directory, timeoutMs = 60000, live = false }) {
	if (!transport || transport.verified !== true || typeof transport.close !== 'function') {
		throw new Error('RTSPS_VERIFIED_TRANSPORT_REQUIRED');
	}

	let child = null;
	let timer = null;
	let completed = null;
	let inputEnded = false;
	let failure = null;

	let bytes = 0;
	let frames = 0;

	function abort(code) {
		if (!failure) {
			failure = code;
		}

		transport.close();

		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill('SIGKILL');
		}
	}

	try {
		if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
			throw new Error('INVALID_RUNTIME');
		}

		if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
			throw new Error('INVALID_HLS_DIRECTORY');
		}

		const info = fs.lstatSync(directory);

		if (
			!info.isDirectory() ||
			info.isSymbolicLink() ||
			fs.realpathSync(directory) !== directory ||
			(info.mode & 0o077) !== 0 ||
			fs.readdirSync(directory).length !== 0
		) {
			throw new Error('UNSAFE_HLS_DIRECTORY');
		}

		const args = [
			'-hide_banner',
			'-loglevel',
			'error',

			'-f',
			'mpegts',
			'-i',
			'pipe:0',

			// Video-only initial development candidate.
			'-map',
			'0:v:0',
			'-an',

			'-c:v',
			'copy',

			'-f',
			'hls',
			'-hls_time',
			live ? '2' : '1',

			'-hls_list_size',
			live ? '8' : '0',

			'-hls_flags',
			live ? 'independent_segments+delete_segments+temp_file' : 'independent_segments',

			'-hls_segment_filename',
			path.join(directory, 'seg_%03d.ts'),

			path.join(directory, 'index.m3u8'),
		];

		child = spawn('/usr/bin/ffmpeg', args, {
			stdio: ['pipe', 'ignore', 'pipe'],
		});

		// Do not log FFmpeg messages containing
		// media details or filesystem paths.

		child.stderr.resume();

		completed = new Promise(resolve => {
			child.once('error', () => {
				abort('FFMPEG_SPAWN_FAILED');
			});

			child.once('close', (code, signal) => {
				if (code !== 0 || signal || !inputEnded) {
					if (!failure) {
						failure = 'FFMPEG_EXIT_FAILED';
					}

					transport.close();
				}

				resolve({ code, signal });
			});
		});

		child.stdin.on('error', () => {
			abort('FFMPEG_INPUT_FAILED');
		});

		timer = timers.setTimeout(() => abort('RTSPS_HLS_RUNTIME_LIMIT'), timeoutMs);

		function onMedia(payload) {
			if (failure) {
				throw new Error(failure);
			}

			if (!Buffer.isBuffer(payload) || !payload.length) {
				throw new Error('INVALID_MEDIA');
			}

			if (child.stdin.destroyed || child.stdin.writableEnded) {
				throw new Error('FFMPEG_INPUT_CLOSED');
			}

			if (child.stdin.writableLength + payload.length > MAX_BACKLOG) {
				throw new Error('FFMPEG_BACKLOG_LIMIT');
			}

			// Early media must enter the same
			// FFmpeg input as subsequent media.

			child.stdin.write(payload);

			bytes += payload.length;
			frames++;
		}

		const handshakeStats = await handshake({
			location,
			transport,
			onMedia,
		});

		let endReason = 'EOF';

		while (!failure) {
			let unit;

			try {
				unit = await transport.next();
			} catch (error) {
				const reason = error?.message;

				const knownReadFailure = [
					'RTSPS_IO_TIMEOUT',
					'RTSPS_IO_FAILED',
					'RTSPS_RUNTIME_LIMIT',
					'RTSPS_TRANSPORT_CLOSED',
				].includes(reason);

				// Preserve already received media, but
				// never classify a transport error as EOF.

				if (!failure && bytes > 0 && knownReadFailure) {
					endReason = reason;

					break;
				}

				throw error;
			}

			if (!unit) {
				break;
			}

			if (unit.kind !== 'frame') {
				throw new Error('RTSP_UNEXPECTED_RESPONSE');
			}

			consumeFrame(unit, onMedia);
		}

		if (failure) {
			throw new Error(failure);
		}

		if (!bytes) {
			throw new Error('RTSPS_NO_MEDIA');
		}

		inputEnded = true;

		child.stdin.end();

		const result = await completed;

		if (failure || result.code !== 0 || result.signal) {
			throw new Error(failure || 'FFMPEG_EXIT_FAILED');
		}

		const playlist = path.join(directory, 'index.m3u8');

		if (!fs.existsSync(playlist)) {
			throw new Error('HLS_PLAYLIST_MISSING');
		}

		return {
			bytes,
			frames,
			endReason,
			handshake: handshakeStats,
		};
	} catch (error) {
		abort('RTSPS_HLS_FAILED');

		throw error;
	} finally {
		if (timer !== null) {
			timers.clearTimeout(timer);
		}

		transport.close();

		if (child && child.exitCode === null && child.signalCode === null) {
			child.kill('SIGKILL');
		}

		if (completed) {
			await completed;
		}
	}
}

module.exports = {
	receiveHls,
};
