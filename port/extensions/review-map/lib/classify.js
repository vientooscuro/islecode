'use strict';
// Puts each changed file in a group, orders the groups' files by where attention matters and estimates the reading.
const { detect, SIGNALS } = require('./signals');
const mechanical = require('./mechanical');
const safe = require('./safe');
const { baseName, isTest, isDoc, isLockfile } = require('./paths');
const { isEntryName } = require('./entry');
const { ranges } = require('./coverage');

const GROUPS = [
	{ id: 'read', label: 'Read Closely' },
	{ id: 'behavior', label: 'Changed Behavior' },
	{ id: 'tests', label: 'Tests' },
	{ id: 'docs', label: 'Documentation' },
	{ id: 'probably', label: 'Probably Formatting' },
	{ id: 'mechanical', label: 'Mechanical' },
];
const LARGE = 40;
const DECLARED = /\b(?:function|def|fn|func|class)\s+([A-Za-z_]\w*)|^\s*(?:export\s+)?(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\(|^\s*(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{\s*$/;

/** Changed lines per enclosing declaration; the largest. git's hunk heading names the one a hunk starts in. */
function largestFunction(file) {
	const sizes = new Map();
	for (const hunk of file.hunks) {
		const named = line => {
			const match = DECLARED.exec(line);
			const name = match?.[1] ?? match?.[2] ?? match?.[3];
			return name && !/^(if|for|while|switch|catch|return)$/.test(name) ? name : undefined;
		};
		let current = named(hunk.heading);
		let line = hunk.newStart;
		for (const raw of hunk.lines) {
			current = named(raw.slice(1)) ?? current;
			if (raw[0] !== ' ' && current) {
				const entry = sizes.get(current) ?? { name: current, lines: 0, line };
				entry.lines++;
				sizes.set(current, entry);
			}
			line += raw[0] !== '-' ? 1 : 0;
		}
	}
	return [...sizes.values()].reduce((best, entry) => (entry.lines > (best?.lines ?? 0) ? entry : best), undefined);
}

const stem = path => baseName(path).replace(/\.[^.]+$/, '').replace(/([._-](test|tests|spec)|Tests?|Spec)$/, '').replace(/^test_/, '').toLowerCase();

/** The hunks as the view keeps them, without their lines. */
const summarize = file => (file?.hunks ?? []).slice(0, 200).map(hunk => {
	const at = hunk.lines.findIndex(line => line[0] !== ' ' && line.slice(1).trim());
	const before = hunk.lines.slice(0, Math.max(at, 0)).filter(line => line[0] !== '-').length;
	return { line: Math.max(1, hunk.newStart + before), end: hunk.newStart + Math.max(hunk.newCount - 1, 0), added: hunk.added, removed: hunk.removed, preview: (hunk.lines[at]?.slice(1) ?? '').trim().slice(0, 80) };
});

/** Seconds: changed lines at the pace of the group (400, 500, 1000 and 1500 lines an hour) plus 20 s a file. */
function estimate(group, lines) {
	if (group === 'mechanical') {
		return 5;
	}
	const perHour = { read: 400, behavior: 500, tests: 1000, docs: 1500, probably: 1500 }[group];
	return 20 + Math.min(lines, 2000) * 3600 / perHour;
}

/**
 * `entries`: `{ path, oldPath?, status, submodule?, binary?, similarity? }` from git; `patches`: path to parsed patch.
 * Returns the entries with group, signals, note, hunks, size, seconds; in display order.
 */
function classify(entries, patches, importedBy = new Map(), { generated = new Set(), isPublic = isEntryName, coverage = new Map(), contents = new Map() } = {}) {
	const moved = mechanical.movedLines(new Map([...patches].filter(([path]) => !isLockfile(path))));
	const testText = new Set();
	for (const [path, file] of patches) {
		if (isTest(path)) {
			testText.add(stem(path));
			for (const hunk of file.hunks) {
				for (const line of hunk.lines) {
					for (const word of line.match(/[A-Za-z_][\w-]{2,}/g) ?? []) {
						testText.add(word.toLowerCase());
					}
				}
			}
		}
	}
	const files = entries.map(entry => {
		const { path, status } = entry;
		const file = patches.get(path);
		const binary = entry.binary || file?.binary || false;
		const test = isTest(path);
		const doc = isDoc(path);
		let note;
		// `isMechanical`: provably nothing to read. `looks`: formatting by all appearances, which proves nothing.
		let isMechanical = false;
		let looks = false;
		const modeChanged = (status === 'M' || status === 'R') && entry.oldMode !== entry.newMode;
		if (status !== 'U' && !entry.submodule && !modeChanged) {
			if (status === 'R' && entry.similarity === 100) {
				note = 'Renamed';
			} else if (isLockfile(path)) {
				note = 'Lockfile';
			} else if (generated.has(path) && (status === 'M' || status === 'D')) {
				note = 'Generated';
			} else if (!binary && file && (status === 'M' || status === 'R') && safe.proven(path, file, contents.get(path))) {
				note = 'Whitespace only';
			}
			isMechanical = note !== undefined;
			if (!isMechanical && !binary && file) {
				if (status === 'M' || status === 'R') {
					note = mechanical.formattingOnly(path, file) ? 'Formatting only' : mechanical.importOrderOnly(path, file) ? 'Import order only' : undefined;
				}
				note ??= mechanical.movedOnly(path, file, moved.get(path)) ? 'Moved code' : undefined;
				looks = note !== undefined;
			}
		}
		let signals = detect({ path, oldPath: entry.oldPath, status, file: binary ? undefined : file, moved: moved.get(path), entryPoint: isPublic(path) });
		if (isMechanical) {
			// Only a secret or a disabled test outweighs the file being mechanical.
			signals = signals.filter(signal => signal.id === 'secret' || signal.disabled);
		}
		const size = (file?.added ?? 0) + (file?.removed ?? 0) - (moved.get(path)?.size ?? 0);
		if (!isMechanical && !looks && !test && !doc && !binary && status === 'M' && file) {
			const largest = largestFunction(file);
			if (largest && largest.lines >= LARGE && !testText.has(stem(path)) && !testText.has(largest.name.toLowerCase())) {
				signals.push({ id: 'untested', label: SIGNALS.untested[0], line: largest.line, detail: `${largest.name}: ${largest.lines} changed lines` });
			}
		}
		const report = coverage.get(path);
		if (report?.missed.length && !isMechanical && !test && !doc) {
			const short = `${report.missed.length} of ${report.total} changed lines not covered`;
			signals.push({ id: 'uncovered', label: SIGNALS.uncovered[0], line: report.missed[0], short, detail: `${short}: ${ranges(report.missed)}` });
		}
		if (!isMechanical && !looks && !binary && mechanical.markedGenerated(path, file)) {
			note = 'Marked Generated';
		}
		const group = signals.length ? 'read' : isMechanical ? 'mechanical' : looks ? 'probably' : test ? 'tests' : doc ? 'docs' : 'behavior';
		note ??= entry.submodule ? 'Submodule' : binary ? 'Binary' : undefined;
		return {
			...entry,
			binary,
			group,
			note,
			signals,
			hunks: binary ? [] : summarize(file),
			added: file?.added ?? 0,
			removed: file?.removed ?? 0,
			size,
			truncated: file?.truncated || entry.truncated || false,
			importedBy: importedBy.get(path) ?? 0,
			seconds: estimate(group, size),
		};
	});
	const weight = file => file.signals.reduce((sum, signal, i) => sum + SIGNALS[signal.id][1] * (i ? 0.25 : 1), 0);
	// An importer counts like 25 changed lines.
	const central = file => Math.min(file.size, 1000) + 25 * file.importedBy;
	const order = new Map(GROUPS.map((group, i) => [group.id, i]));
	return files.sort((a, b) => order.get(a.group) - order.get(b.group)
		|| (a.group === 'read' ? weight(b) - weight(a) : 0)
		|| central(b) - central(a)
		|| (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

module.exports = { classify, estimate, largestFunction, GROUPS };
