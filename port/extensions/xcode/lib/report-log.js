'use strict';
// Keep recognized xcodebuild events only. Compiler invocations, environment dumps,
// arbitrary script output, test arguments and full paths never belong in a report.
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { parseIssue } = require('./archive');
const { LOCKED } = require('./build-lock');
const { absolutePath, projectPath } = require('./safe');

const MAX_ISSUES = 500;
const LIMITS = { step: 2000, error: MAX_ISSUES, warning: MAX_ISSUES };
const ARCHIVE_LIMIT = LIMITS.step + LIMITS.error + LIMITS.warning;
const PRIVATE = /(?:authorization|bearer|password|passwd|passphrase|credential|cookie|(?:private|api|access)[ _-]?key|authenticationkey|(?:token|secret|udid)\b\s*[:= ]\s*\S|(?:https?|ssh|git|file):\/\/|[\w.+-]+@[\w.-]+|(?:^|\s)[\w-]+\s*=\s*\S|(?:^|\s)--?[a-z][\w-]*\s+\S|[a-z0-9+_-]{32,})/i;
const TARGET = / \(in target '([^']+)' from project '([^']+)'\)$/;
const DEVICE = /\b(?:[0-9a-f]{8}-(?:[0-9a-f]{16}|(?:[0-9a-f]{4}-){3}[0-9a-f]{12})|[0-9a-f]{40})\b/gi;

function text(value, limit = 384) {
	if (typeof value !== 'string') return '';
	const clean = stripVTControlCharacters(value.slice(0, 1024))
		.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').trim();
	if (PRIVATE.test(clean)) return '[Details withheld]';
	return clean.replace(DEVICE, '[Device]').replace(/(?:~?\/(?:Users|home|private|Volumes|var)\/).*$/ig, '[Path]')
		.replace(/(^|[\s("'=])\/[^\s)"']+/g, '$1[Path]').slice(0, limit);
}

// Keep source coordinates on the host. A folder index and a relative path are
// valid only for the workspace snapshot in which the report was created.
function sourceAt(roots, file, line, column) {
	const name = absolutePath(file);
	if (!name || name.length > 2048 || ![line, column].every(n => Number.isInteger(n) && n > 0 && n <= 0x7fffffff)) return;
	const root = roots.findIndex(folder => name.startsWith(folder.endsWith('/') ? folder : folder + '/'));
	if (root === -1) return;
	return { root, relative: path.relative(roots[root], name), line, column };
}

function location(source) {
	return source ? `${text(path.basename(source.relative), 100)}:${source.line}:${source.column}` : '';
}

function issueKey({ severity, message, source, project, target }, byTarget = false) {
	const coordinates = source ? [source.root, source.relative, source.line, source.column] : [];
	return JSON.stringify([severity, message, ...coordinates, ...(!source || byTarget ? [project, target] : [])]);
}

const STEPS = new Map(Object.entries({
	ComputeTargetDependencyGraph: 'Compute Target Dependency Graph',
	ComputePackagePrebuildTargetDependencyGraph: 'Compute Package Dependencies',
	CreateBuildDescription: 'Create Build Description', CreateBuildDirectory: 'Create Build Directory',
	CreateBuildRequest: 'Create Build Request', SendProjectDescription: 'Send Project Description',
	CreateBuildOperation: 'Create Build Operation', GatherProvisioningInputs: 'Gather Provisioning Inputs',
	ClangStatCache: 'Prepare Clang Cache', ProcessProductPackaging: 'Process Product Packaging',
	WriteAuxiliaryFile: 'Write Auxiliary File', SwiftDriver: 'Plan Swift Compilation',
	SwiftEmitModule: 'Emit Swift Module', SwiftDriverJobDiscovery: 'Discover Swift Jobs',
	SwiftCompile: 'Compile Swift', CompileSwift: 'Compile Swift', CompileSwiftSources: 'Compile Swift Sources',
	CompileC: 'Compile', PrecompileModule: 'Precompile Module', CompileAssetCatalog: 'Compile Asset Catalog',
	CompileAssetCatalogVariant: 'Compile Asset Catalog', LinkAssetCatalog: 'Link Asset Catalog',
	CompileStoryboard: 'Compile Storyboard', CompileXIB: 'Compile XIB',
	CompileXCStrings: 'Compile String Catalog', CompileDataModel: 'Compile Data Model',
	ProcessInfoPlistFile: 'Process Info.plist', GenerateAssetSymbols: 'Generate Asset Symbols',
	ExtractAppIntentsMetadata: 'Extract App Intents Metadata', GenerateDSYMFile: 'Generate Debug Symbols',
	CopySwiftLibs: 'Copy Swift Libraries', Copy: 'Copy', CpResource: 'Copy Resource',
	Ld: 'Link', Libtool: 'Create Library', CodeSign: 'Sign', Validate: 'Validate',
	PhaseScriptExecution: 'Run Build Script', Touch: 'Touch', RegisterWithLaunchServices: 'Register App',
	RmDir: 'Remove Directory', Clean: 'Clean', MkDir: 'Create Directory',
}));
const PHASES = new Map([
	['Resolve Package Graph', 'Resolve Package Graph'], ['Prepare packages', 'Prepare Packages'],
	['Resolved source packages:', 'Resolved Source Packages'], ['Testing started', 'Testing Started'],
	['note: Building targets in dependency order', 'Build Targets in Dependency Order'],
]);

function step(line) {
	if (PHASES.has(line)) return { text: PHASES.get(line) };
	const test = /^Test [Cc]ase '([^']+)' (passed|failed|skipped)(?: on '[^']*')? \((\d{1,8}(?:\.\d+)?) seconds?\)/.exec(line);
	if (test) {
		const name = test[1].replace(/\(.*\)/, '()');
		return { text: `Test ${text(name, 128)}`, status: test[2], seconds: Number(test[3]) };
	}
	const timing = /^(\w+) \((\d+) tasks?\) \|\s+(\d{1,8}(?:\.\d+)?) seconds?/.exec(line);
	if (timing && STEPS.has(timing[1])) return { text: `${STEPS.get(timing[1])} (${timing[2]} tasks)`, seconds: Number(timing[3]) };
	// SweetPad may pipe xcodebuild through xcbeautify before dispatching a line.
	const pretty = /^(Compiling|Linking|Signing|Copying|Processing|Emitting module|Running script|Generating) (.+)/.exec(line);
	if (pretty) {
		const name = /^([\p{L}\d_.+-]+\.(?:swift|m|mm|c|cpp|plist|app|framework|xib|storyboard))\b/u.exec(pretty[2]);
		return { text: name ? `${pretty[1]} ${text(name[1], 100)}` : pretty[1] };
	}
	const command = line.split(' ', 1)[0];
	const label = STEPS.get(command);
	if (!label) return;
	let detail;
	if (/^(SwiftCompile|CompileSwift|CompileC|CompileStoryboard|CompileXIB|CompileXCStrings)$/.test(command)) {
		const file = /(?:^|[\s/])((?:[\p{L}\d_.+-]|\\ )+\.(?:swift|m|mm|c|cc|cpp|storyboard|xib|xcstrings))(?=$|[\s,])/u.exec(line);
		detail = file?.[1].replaceAll('\\ ', ' ');
	} else if (/^(Ld|CodeSign|Validate|Touch|Copy|CpResource|Libtool|GenerateDSYMFile)$/.test(command)) {
		const file = /^\w+ (\/(?:\\ |[^\s])+)/.exec(line);
		if (file) detail = path.basename(file[1].replaceAll('\\ ', ' '));
	} else if (command === 'SwiftEmitModule') {
		detail = /\bEmitting\\? module ([\p{L}\d_]+)/u.exec(line)?.[1];
	}
	return { text: detail ? `${label} ${text(detail, 100)}` : label };
}

function diagnostic(line, cwd) {
	if (LOCKED.test(line)) return { severity: 'error', message: 'The Build Database Is Locked' };
	const issue = parseIssue(line);
	if (issue) return issue;
	const match = /^(?:(.+?):(\d+)(?::(\d+))?:\s*|(?:(?:---\s+)?xcodebuild|ld|clang|swiftc|swift-frontend|ibtool|actool|[^:]+\.(?:xcodeproj|xcassets|xcworkspace|storyboard|xib|xcstrings)):\s*)?(?:fatal )?(error|warning):\s*(.+)$/i.exec(line);
	if (match) {
		return { severity: match[4].toLowerCase(), message: match[5], file: projectPath(match[1], cwd), line: Number(match[2]), column: Number(match[3] ?? 1) };
	}
}

function createLog({ roots, cwd, project }) {
	const rows = [], groups = [], issues = new Map(), sources = new Map();
	const log = { rows, groups, issues, sources, append, diagnostic: addIssue, retry, truncated: false };
	const ids = new Map();
	let current, attempts = 1, nextId = 0, firstRow = 0, firstGroup = 0;
	let remaining = { ...LIMITS };
	function add(entry, group = current) {
		const kind = entry.severity ?? 'step';
		if (!remaining[kind]) {
			log.truncated = true;
			return;
		}
		remaining[kind]--;
		const key = JSON.stringify([group?.project, group?.target]);
		if (!ids.has(key)) {
			ids.set(key, groups.length);
			groups.push({ project: group?.project ?? project, target: group?.target, attempt: attempts });
		}
		const row = { id: ++nextId, group: ids.get(key), ...entry };
		rows.push(row);
		return row;
	}
	function addIssue(issue, test) {
		if (!['error', 'warning'].includes(issue?.severity)) return;
		if (typeof issue.message !== 'string') return;
		const suffix = TARGET.exec(issue.message);
		const message = text(suffix ? issue.message.slice(0, suffix.index) : issue.message);
		if (!message) return;
		const source = sourceAt(roots, issue.file, issue.line, issue.column);
		const target = text(issue.target ?? suffix?.[1], 96);
		const group = target ? { project: text(issue.project ?? suffix?.[2], 96) || project, target } : current;
		const value = { project, ...group, severity: issue.severity, message, source };
		const key = issueKey(value, true);
		if (issues.has(key)) return;
		const row = add({ ...test, text: message, location: location(source), severity: issue.severity }, group);
		if (row) {
			if (source) sources.set(row.id, source);
			issues.set(key, { ...value, id: row.id });
		}
		return row;
	}
	function append(raw) {
		if (typeof raw !== 'string' || !raw) return;
		const line = stripVTControlCharacters(raw.slice(0, 8192)).trim().replace(/^▸\s*/, '');
		const heading = /^=== BUILD TARGET (.+?) OF PROJECT (.+?) WITH CONFIGURATION /.exec(line);
		const suffix = TARGET.exec(line);
		const target = heading ?? suffix;
		if (target) current = { target: text(target[1], 96), project: text(target[2], 96) };
		if (heading) return add({ text: 'Build Target' });
		if (!target && /^(?:---\s+)?xcodebuild:/i.test(line)) current = undefined;
		const body = suffix ? line.slice(0, suffix.index) : line;
		const issue = diagnostic(body, cwd);
		if (issue) return addIssue(issue);
		const pretty = /^\[([^\]]+)\] (.+)$/.exec(body);
		const event = step(pretty?.[2] ?? body);
		if (!event) return;
		if (pretty) current = { project, target: text(pretty[1], 96) };
		if (event.status === 'failed') return addIssue({ severity: 'error', message: event.text + ' failed' }, event);
		return add(event);
	}
	function retry() {
		// Retire whole old attempts when the archive fills. Keep the last attempt,
		// and never reuse row IDs for commands queued by the previous snapshot.
		if (rows.length > ARCHIVE_LIMIT) {
			for (const row of rows.splice(0, firstRow)) sources.delete(row.id);
			groups.splice(0, firstGroup);
			for (const row of rows) row.group -= firstGroup;
			log.truncated = true;
		}
		firstRow = rows.length;
		firstGroup = groups.length;
		remaining = { ...LIMITS };
		ids.clear();
		issues.clear();
		current = undefined;
		attempts++;
		add({ text: 'Retry After Build Database Lock' });
	}
	return log;
}

module.exports = { createLog, issueKey, location, sourceAt, text, MAX_ISSUES };
