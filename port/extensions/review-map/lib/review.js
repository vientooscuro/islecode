'use strict';
// What was reviewed, by the content hash of each change, and a copy of the reviewed content to diff against later.
const fs = require('node:fs/promises');
const path = require('node:path');

const KEY = 'reviewMap.reviewed';
const MAX_RECORDS = 4000;
const MAX_SNAPSHOT = 2 * 1024 * 1024;

class Reviews {
	/** `storage` is a Memento; `directory` holds the snapshots. */
	constructor(storage, directory) {
		this.storage = storage;
		this.directory = directory;
		this.records = storage.get(KEY, {});
	}

	id(change, file) {
		return `${change.mode}\0${change.root}\0${file.path}`;
	}

	/** `reviewed`, `changed` (touched since it was reviewed) or `unreviewed`. */
	state(change, file) {
		const record = this.records[this.id(change, file)];
		return !record ? 'unreviewed' : record.hash === file.hash ? 'reviewed' : 'changed';
	}

	snapshotOf(change, file) {
		const record = this.records[this.id(change, file)];
		return record?.snapshot ? path.join(this.directory, record.snapshot) : undefined;
	}

	async mark(change, files) {
		await fs.mkdir(this.directory, { recursive: true });
		for (const file of files) {
			const record = { hash: file.hash };
			if (file.status === 'D') {
				record.snapshot = 'deleted';
				await fs.writeFile(path.join(this.directory, 'deleted'), '');
			} else if (/^[0-9a-f]{40,64}$/.test(file.newSha) && !file.binary && file.newMode !== '120000' && file.bytes <= MAX_SNAPSHOT) {
				try {
					// A file rewritten since it was read is not what was reviewed: no copy of it.
					const source = path.join(change.root, file.path);
					if ((await fs.stat(source)).mtimeMs !== file.mtime) {
						throw new Error('changed');
					}
					await fs.copyFile(source, path.join(this.directory, file.newSha));
					record.snapshot = file.newSha;
				} catch {
					// Gone meanwhile: reviewed, only without a diff since then.
				}
			}
			const id = this.id(change, file);
			delete this.records[id];
			this.records[id] = record;
		}
		await this.save();
	}

	async unmark(change, files) {
		for (const file of files) {
			delete this.records[this.id(change, file)];
		}
		await this.save();
	}

	async save() {
		const ids = Object.keys(this.records);
		for (const id of ids.slice(0, Math.max(0, ids.length - MAX_RECORDS))) {
			delete this.records[id];
		}
		await this.storage.update(KEY, this.records);
		const used = new Set(Object.values(this.records).map(record => record.snapshot));
		for (const name of await fs.readdir(this.directory).catch(() => [])) {
			if (!used.has(name)) {
				await fs.rm(path.join(this.directory, name), { force: true });
			}
		}
	}
}

/** `{ total, reviewed, seconds }`: seconds is the reading left. */
function progress(reviews, change) {
	let reviewed = 0;
	let seconds = 0;
	for (const file of change.files) {
		if (reviews.state(change, file) === 'reviewed') {
			reviewed++;
		} else {
			seconds += file.seconds;
		}
	}
	return { total: change.files.length, reviewed, seconds };
}

function progressText({ total, reviewed, seconds }) {
	if (!total) {
		return '';
	}
	if (reviewed === total) {
		return `All ${total} reviewed`;
	}
	const minutes = Math.max(1, Math.round(seconds / 60));
	const left = minutes < 90 ? `${minutes} min` : `${(minutes / 60).toFixed(1)} h`;
	return `${reviewed} of ${total} reviewed · about ${left} left`;
}

/** The next file that is not reviewed, after `current` and around the end. */
function nextUnreviewed(reviews, change, current) {
	const { files } = change;
	const from = files.findIndex(file => file.path === current);
	for (let i = 1; i <= files.length; i++) {
		const file = files[(from + i) % files.length];
		if (reviews.state(change, file) !== 'reviewed') {
			return file;
		}
	}
}

module.exports = { Reviews, progress, progressText, nextUnreviewed };
