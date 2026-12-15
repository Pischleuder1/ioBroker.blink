'use strict';

const { pipeline } = require('node:stream/promises');

const { validArchiveDay } = require('./archive-calendar');

const { readCalendar, readDay, openArchiveClip } = require('./archive-storage');

function json(res, status, data) {
	if (res.destroyed || res.writableEnded) {
		return;
	}

	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'private, no-store',
		'X-Content-Type-Options': 'nosniff',
	});

	res.end(JSON.stringify(data));
}

/**
 * Interprets a single HTTP byte-range request for a file.
 *
 * @param value Range header value, if supplied.
 * @param size File size in bytes.
 * @returns Byte-range information, or null for an invalid range.
 */
function parseRange(value, size) {
	if (!Number.isSafeInteger(size) || size <= 0) {
		return null;
	}

	if (value === undefined) {
		return {
			start: 0,
			end: size - 1,
			partial: false,
		};
	}

	if (typeof value !== 'string') {
		return null;
	}

	const match = /^bytes=(\d*)-(\d*)$/.exec(value);

	if (!match || (!match[1] && !match[2])) {
		return null;
	}

	let start;
	let end;

	if (!match[1]) {
		const suffix = Number(match[2]);

		if (!Number.isSafeInteger(suffix) || suffix <= 0) {
			return null;
		}

		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(match[1]);
		end = match[2] ? Number(match[2]) : size - 1;

		if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
			return null;
		}

		end = Math.min(end, size - 1);
	}

	return { start, end, partial: true };
}

async function serveVideo(req, res, config, cameraId, clipId, isActive) {
	if (!/^[0-9a-f]{64}$/.test(clipId)) {
		return json(res, 400, { error: 'INVALID_CLIP_ID' });
	}

	const opened = await openArchiveClip(config, cameraId, clipId);

	if (!opened) {
		return json(res, 404, { error: 'CLIP_NOT_FOUND' });
	}

	try {
		if (req.aborted || res.destroyed) {
			return;
		}

		if (!isActive()) {
			return json(res, 503, { error: 'ARCHIVE_UNAVAILABLE' });
		}

		const range = parseRange(req.headers.range, opened.size);

		if (!range) {
			res.writeHead(416, {
				'Content-Range': `bytes */${opened.size}`,
				'Cache-Control': 'private, no-store',
			});

			res.end();
			return;
		}

		const headers = {
			'Content-Type': 'video/mp4',
			'Content-Length': range.end - range.start + 1,
			'Accept-Ranges': 'bytes',
			'Cache-Control': 'private, no-store',
			'X-Content-Type-Options': 'nosniff',
			'Content-Disposition': 'inline',
		};

		if (range.partial) {
			headers['Content-Range'] = `bytes ${range.start}-${range.end}/${opened.size}`;
		}

		res.writeHead(range.partial ? 206 : 200, headers);

		const stream = opened.handle.createReadStream({
			start: range.start,
			end: range.end,
			autoClose: false,
		});

		await pipeline(stream, res);
	} finally {
		await opened.handle.close().catch(() => {});
	}
}

/**
 * Handles archive HTTP requests after the required access checks.
 * Authorization is checked before archive data or files are accessed.
 *
 * @param {object} options Archive request context.
 * @param options.req Incoming HTTP request.
 * @param options.res HTTP response.
 * @param options.kind Requested archive operation.
 * @param options.config Archive configuration.
 * @param options.authorize Callback checking authorization.
 * @param options.isKnownCamera Callback checking camera identity.
 * @param options.isActive Callback checking archive availability.
 */
async function handleArchive({ req, res, kind, config, authorize, isKnownCamera, isActive }) {
	try {
		// Vor jedem Daten- oder Dateizugriff.
		if (!authorize()) {
			return;
		}

		if (req.method !== 'GET') {
			return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
		}

		if (!isActive()) {
			return json(res, 503, { error: 'ARCHIVE_UNAVAILABLE' });
		}

		if (config?.archiveEnabled !== true) {
			return json(res, 404, { error: 'ARCHIVE_DISABLED' });
		}

		const cameraId = String(req.params?.cameraId || '');

		if (!/^[0-9]{1,20}$/.test(cameraId)) {
			return json(res, 400, { error: 'INVALID_CAMERA_ID' });
		}

		if (!(await isKnownCamera(cameraId))) {
			return json(res, 404, { error: 'CAMERA_NOT_FOUND' });
		}

		if (req.aborted || res.destroyed) {
			return;
		}

		if (!isActive()) {
			return json(res, 503, { error: 'ARCHIVE_UNAVAILABLE' });
		}

		const url = new URL(req.originalUrl || req.url, 'http://localhost');

		if (kind === 'calendar') {
			if (url.search) {
				return json(res, 400, { error: 'INVALID_QUERY' });
			}

			const days = await readCalendar(config, cameraId);

			if (!isActive()) {
				return json(res, 503, { error: 'ARCHIVE_UNAVAILABLE' });
			}

			return json(res, 200, {
				camera: cameraId,
				days,
			});
		}

		if (kind === 'clips') {
			const date = url.searchParams.get('date');

			const pageValue = url.searchParams.get('page') ?? '1';

			const validKeys = [...url.searchParams.keys()].every(
				key => ['date', 'page'].includes(key) && url.searchParams.getAll(key).length === 1,
			);

			if (!validKeys || !validArchiveDay(date) || !/^[1-9]\d{0,5}$/.test(pageValue)) {
				return json(res, 400, { error: 'INVALID_QUERY' });
			}

			const data = await readDay(config, cameraId, date, Number(pageValue));

			if (!isActive()) {
				return json(res, 503, { error: 'ARCHIVE_UNAVAILABLE' });
			}

			return json(res, 200, {
				camera: cameraId,
				...data,
			});
		}

		if (kind === 'video') {
			if (url.search) {
				return json(res, 400, { error: 'INVALID_QUERY' });
			}

			return await serveVideo(req, res, config, cameraId, String(req.params?.clipId || ''), isActive);
		}

		return json(res, 404, { error: 'NOT_FOUND' });
	} catch {
		// Keine internen Pfade oder Fehlerdetails an den Browser.
		if (res.headersSent) {
			res.destroy();
		} else {
			json(res, 503, {
				error: 'ARCHIVE_UNAVAILABLE',
			});
		}
	}
}

module.exports = {
	parseRange,
	handleArchive,
};
