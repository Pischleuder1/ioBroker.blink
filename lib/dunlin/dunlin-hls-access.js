'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Reads a bounded HLS playlist without following symbolic links.
 *
 * @param directory HLS output directory.
 */
function readDunlinPlaylist(directory) {
	let fd;

	try {
		if (typeof fs.constants.O_NOFOLLOW !== 'number' || typeof fs.constants.O_NONBLOCK !== 'number') {
			return null;
		}

		fd = fs.openSync(
			path.join(directory, 'index.m3u8'),
			fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		);

		const stat = fs.fstatSync(fd);

		if (!stat.isFile() || stat.size <= 0 || stat.size > 65536) {
			return null;
		}

		const buffer = Buffer.alloc(65537);

		let length = 0;

		while (length < buffer.length) {
			const count = fs.readSync(fd, buffer, length, buffer.length - length, null);

			if (count === 0) {
				break;
			}

			length += count;
		}

		if (length === 0 || length > 65536) {
			return null;
		}

		const content = buffer.subarray(0, length);
		const lines = content
			.toString('utf8')
			.split(/\r?\n/)
			.map(line => line.trim());

		if (lines[0] !== '#EXTM3U') {
			return null;
		}

		const segments = new Set();

		let duration = null;

		for (const line of lines.slice(1)) {
			if (!line) {
				continue;
			}

			if (line.startsWith('#EXTINF:')) {
				if (duration !== null) {
					return null;
				}

				const match = line.match(/^#EXTINF:([0-9]+(?:\.[0-9]+)?),[^\r\n]*$/);

				if (!match) {
					return null;
				}

				duration = Number(match[1]);

				if (!Number.isFinite(duration) || duration <= 0) {
					return null;
				}

				continue;
			}

			if (line.startsWith('#')) {
				// Keine externen Medien-, Key- oder Init-URLs.
				if (
					!/^#EXT-X-(?:VERSION:[0-9]+|TARGETDURATION:[0-9]+|MEDIA-SEQUENCE:[0-9]+|DISCONTINUITY(?:-SEQUENCE:[0-9]+)?|INDEPENDENT-SEGMENTS|ALLOW-CACHE:(?:YES|NO))$/.test(
						line,
					)
				) {
					return null;
				}

				continue;
			}

			if (!/^segment[0-9]{5}\.ts$/.test(line) || duration === null || segments.has(line)) {
				return null;
			}

			segments.add(line);
			duration = null;
		}

		if (duration !== null || segments.size < 2 || segments.size > 3) {
			return null;
		}

		return { content, segments };
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			fs.closeSync(fd);
		}
	}
}

module.exports = { readDunlinPlaylist };
