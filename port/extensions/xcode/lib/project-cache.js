'use strict';
const { load } = require('./pbxproj');
const { PlistError } = require('./plist');

/** Parsed projects by .xcodeproj path, loaded on first use and again after `invalidate`. */
function createCache(readFile) {
	const entries = new Map();
	return {
		get(path) {
			let entry = entries.get(path);
			if (!entry) {
				entry = readFile(`${path}/project.pbxproj`).then(
					text => {
						try {
							return { project: load(text, path) };
						} catch (error) {
							return { error: error instanceof PlistError ? error.message : `Cannot read the project: ${error.message}` };
						}
					},
					error => ({ error: error.code === 'ENOENT' ? 'project.pbxproj is missing' : `Cannot read project.pbxproj: ${error.message}` }),
				);
				entries.set(path, entry);
			}
			return entry;
		},
		invalidate(path) {
			if (path === undefined) {
				entries.clear();
			} else {
				entries.delete(path);
			}
		},
	};
}

module.exports = { createCache };
