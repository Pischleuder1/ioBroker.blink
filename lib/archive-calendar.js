'use strict';

const PAGE_SIZE = 50;

/**
 * Converts a valid timestamp to its local calendar day.
 *
 * @param timestamp Timestamp as a string or number.
 * @returns Local YYYY-MM-DD key, or an empty string for invalid input.
 */
function archiveCalendarDayKey(timestamp) {
	if (typeof timestamp !== 'string' && typeof timestamp !== 'number') {
		return '';
	}

	if (timestamp === '') {
		return '';
	}

	const date = new Date(timestamp);

	if (!Number.isFinite(date.getTime())) {
		return '';
	}

	const year = String(date.getFullYear()).padStart(4, '0');

	const month = String(date.getMonth() + 1).padStart(2, '0');

	const day = String(date.getDate()).padStart(2, '0');

	return `${year}-${month}-${day}`;
}

/**
 * Checks the format and calendar validity of an archive day.
 *
 * @param value Calendar day to validate.
 * @returns Whether the value represents a valid YYYY-MM-DD date.
 */
function validArchiveDay(value) {
	if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
		return false;
	}

	const date = new Date(`${value}T00:00:00.000Z`);

	return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Counts archive clips per local calendar day.
 * Clips without a valid timestamp are skipped.
 *
 * @param clips Archive clip collection.
 * @returns Day summaries ordered from newest to oldest.
 */
function summarizeArchiveDays(clips) {
	if (!Array.isArray(clips)) {
		throw new TypeError('INVALID_CLIPS');
	}

	const counts = new Map();

	for (const clip of clips) {
		const date = archiveCalendarDayKey(clip?.timestamp);

		if (!date) {
			continue;
		}

		counts.set(date, (counts.get(date) || 0) + 1);
	}

	return Array.from(counts, ([date, count]) => ({ date, count })).sort((a, b) => b.date.localeCompare(a.date));
}

/**
 * Selects a page of clips for a validated local calendar day.
 * Matching clips are ordered by descending timestamp.
 *
 * @param clips Archive clip collection.
 * @param date Calendar day in YYYY-MM-DD format.
 * @param page One-based page number; defaults to 1.
 * @param pageSize Maximum clips per page; defaults to PAGE_SIZE.
 * @returns Page data and pagination information.
 */
function paginateArchiveDay(clips, date, page = 1, pageSize = PAGE_SIZE) {
	if (!Array.isArray(clips)) {
		throw new TypeError('INVALID_CLIPS');
	}

	if (!validArchiveDay(date)) {
		throw new RangeError('INVALID_DATE');
	}

	if (!Number.isSafeInteger(page) || page < 1) {
		throw new RangeError('INVALID_PAGE');
	}

	if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > PAGE_SIZE) {
		throw new RangeError('INVALID_PAGE_SIZE');
	}

	const matching = clips.filter(clip => archiveCalendarDayKey(clip?.timestamp) === date);

	matching.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

	const total = matching.length;

	const pages = Math.ceil(total / pageSize);

	const offset = page <= pages ? (page - 1) * pageSize : total;

	return {
		date,
		page,
		pageSize,
		total,
		pages,
		clips: matching.slice(offset, offset + pageSize),
	};
}

module.exports = {
	PAGE_SIZE,
	archiveCalendarDayKey,
	validArchiveDay,
	summarizeArchiveDays,
	paginateArchiveDay,
};
