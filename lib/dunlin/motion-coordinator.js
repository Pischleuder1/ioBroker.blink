'use strict';

/**
 * Serializes per-camera motion commands and poll state publication.
 * A poll started before or during a command cannot overwrite its confirmation.
 */
function createMotionCoordinator() {
	let generation = 0;
	const cameras = new Map();

	function record(id) {
		let entry = cameras.get(id);
		if (!entry) {
			entry = { tail: Promise.resolve(), pending: 0, generation: 0 };
			cameras.set(id, entry);
		}
		return entry;
	}

	function enqueue(entry, task) {
		const result = entry.tail.then(task);
		entry.tail = result.catch(() => {});
		return result;
	}

	return {
		snapshot: () => generation,
		command(id, task) {
			const entry = record(id);
			entry.pending++;
			entry.generation = ++generation;
			return enqueue(entry, async () => {
				try {
					return await task(() => entry.pending === 1);
				} finally {
					entry.pending--;
					entry.generation = ++generation;
				}
			});
		},
		poll(id, started, task) {
			const entry = record(id);
			const current = () => entry.pending === 0 && entry.generation <= started;
			return enqueue(entry, async () => {
				if (current()) {
					await task(current);
				}
			});
		},
	};
}

module.exports = { createMotionCoordinator };
