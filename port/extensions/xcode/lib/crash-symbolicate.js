'use strict';
// Finds the dSYM of each image of a report by UUID (the ones the user picked, Spotlight, the Xcode archives) and runs
// atos on it. `run(file, args)` is the process runner (argument arrays, no shell); `archiveDsyms` lists the dSYMs of
// ~/Library/Developer/Xcode/Archives and is called only when the others found nothing.
const crash = require('./crash');

async function dwarfOf(run, candidates, image, known) {
	for (const candidate of candidates) {
		if (!known.has(candidate)) {
			const result = await run('/usr/bin/xcrun', ['dwarfdump', '--uuid', candidate]);
			known.set(candidate, result.code === 0 ? crash.parseDwarfUuids(result.stdout) : []);
		}
		const found = crash.pickDwarf(known.get(candidate), image.uuid, image.arch);
		if (found) {
			return found;
		}
	}
	return undefined;
}

async function symbolicate({ report, run, picked = [], archiveDsyms }) {
	const symbols = new Map();
	const missing = [];
	const known = new Map();
	for (const image of crash.imagesToSymbolicate(report)) {
		const spotlight = await run('/usr/bin/mdfind', crash.spotlightArgs(image.uuid));
		const lists = [() => picked, () => (spotlight.code === 0 ? spotlight.stdout.split('\n').filter(Boolean) : []), async () => (archiveDsyms ? archiveDsyms() : [])];
		let dwarf;
		for (const list of lists) {
			dwarf = await dwarfOf(run, await list(), image, known);
			if (dwarf) {
				break;
			}
		}
		const atos = dwarf ? await run('/usr/bin/xcrun', crash.atosArgs({ dwarf, arch: image.arch, base: image.base, offsets: image.offsets })) : undefined;
		if (atos?.code === 0) {
			symbols.set(image.index, crash.parseAtos(atos.stdout, image.offsets));
		} else {
			missing.push({ name: image.name, uuid: image.uuid });
		}
	}
	return { symbols, missing };
}

module.exports = { symbolicate };
