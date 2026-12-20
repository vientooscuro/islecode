'use strict';
// Runs Xcode's `ibtool` on a document and reads its report. Arguments are an array, never a shell; the output of the
// compile goes to a scratch folder the caller names and is only ever read back as a report.
const { capture } = require('./exec');
const { parsePlist } = require('./plistread');

/** `message` entries of ibtool's report, as { severity, message, objects, type }. */
function readReport(text) {
	let plist;
	try {
		plist = parsePlist(text);
	} catch {
		return { issues: [], unparsed: text.trim().slice(0, 2000) };
	}
	const issues = [];
	for (const [severity, key] of [['error', 'errors'], ['warning', 'warnings'], ['notice', 'notices']]) {
		const top = plist?.[`com.apple.ibtool.${key}`];
		for (const item of Array.isArray(top) ? top : []) {
			issues.push({ severity, message: String(item.description ?? item.message ?? ''), objects: [], type: item.type });
		}
		const byObject = plist?.[`com.apple.ibtool.document.${key}`];
		for (const [id, list] of Object.entries(byObject ?? {})) {
			for (const item of Array.isArray(list) ? list : []) {
				issues.push({ severity, message: String(item.message ?? item.description ?? ''), objects: Array.isArray(item['affected-objects']) ? item['affected-objects'].map(String) : [id], type: item.type });
			}
		}
	}
	return { issues };
}

/**
 * Compiles `file` into `outPath` (a `.storyboardc` or `.nib` in a scratch folder). `ok` is the exit code; the issues
 * are the errors, warnings and notices ibtool reported, each with the ids of the objects it names.
 */
async function compile(file, outPath, { signal, tool = 'xcrun' } = {}) {
	const args = ['ibtool', '--errors', '--warnings', '--notices', '--compile', outPath, file];
	const result = await capture(tool, args, { signal, maxBytes: 4 * 1024 * 1024 });
	const report = readReport(result.stdout);
	return { ok: result.code === 0 && !report.issues.some(issue => issue.severity === 'error'), code: result.code, aborted: result.aborted, ...report, stderr: result.stderr.slice(0, 2000) };
}

module.exports = { compile, readReport };
