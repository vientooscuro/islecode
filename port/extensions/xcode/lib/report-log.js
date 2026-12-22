'use strict';
// Keep recognized xcodebuild events only. Compiler invocations, environment dumps,
// arbitrary script output, test arguments and full paths never belong in a report.
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { parseIssue } = require('./archive');
const { LOCKED } = require('./build-lock');
const { createLinkParser, PREFIX } = require('./link-errors');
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
	ComputeTargetDependencyGraph: ['Compute Target Dependency Graph', 'plan'],
	ComputePackagePrebuildTargetDependencyGraph: ['Compute Package Dependencies', 'package'],
	CreateBuildDescription: ['Create Build Description', 'plan'], CreateBuildDirectory: ['Create Build Directory', 'folder'],
	CreateBuildRequest: ['Create Build Request', 'plan'], SendProjectDescription: ['Send Project Description', 'plan'],
	CreateBuildOperation: ['Create Build Operation', 'plan'], GatherProvisioningInputs: ['Gather Provisioning Inputs', 'sign'],
	ClangStatCache: ['Prepare Clang Cache', 'module'], ProcessProductPackaging: ['Process Product Packaging', 'package'],
	WriteAuxiliaryFile: ['Write Auxiliary File', 'file'], SwiftDriver: ['Plan Swift Compilation', 'module'],
	SwiftDriverCompilation: ['Compile Swift Module', 'module'], SwiftDriverRequirements: ['Prepare Swift Module', 'module'],
	SwiftEmitModule: ['Emit Swift Module', 'module'], SwiftDriverJobDiscovery: ['Discover Swift Jobs', 'module'],
	SwiftCompile: ['Compile Swift', 'compile'], CompileSwift: ['Compile Swift', 'compile'], CompileSwiftSources: ['Compile Swift Sources', 'compile'],
	CompileC: ['Compile', 'compile'], PrecompileModule: ['Precompile Module', 'module'],
	CompileAssetCatalog: ['Compile Asset Catalog', 'assets'], CompileAssetCatalogVariant: ['Compile Asset Catalog', 'assets'],
	LinkAssetCatalog: ['Link Asset Catalog', 'assets'], CompileStoryboard: ['Compile Storyboard', 'assets'],
	CompileXIB: ['Compile XIB', 'assets'], CompileXCStrings: ['Compile String Catalog', 'assets'],
	CompileDataModel: ['Compile Data Model', 'assets'], ProcessInfoPlistFile: ['Process Info.plist', 'file'],
	GenerateAssetSymbols: ['Generate Asset Symbols', 'assets'], ExtractAppIntentsMetadata: ['Extract App Intents Metadata', 'file'],
	GenerateDSYMFile: ['Generate Debug Symbols', 'file'], CopySwiftLibs: ['Copy Swift Libraries', 'copy'],
	Copy: ['Copy', 'copy'], CpResource: ['Copy Resource', 'copy'], Ld: ['Link', 'link'], Libtool: ['Create Library', 'link'],
	CodeSign: ['Sign', 'sign'], Validate: ['Validate', 'sign'], PhaseScriptExecution: ['Run Build Script', 'script'],
	Touch: ['Touch', 'file'], RegisterWithLaunchServices: ['Register App', 'package'],
	RmDir: ['Remove Directory', 'folder'], Clean: ['Clean', 'folder'], MkDir: ['Create Directory', 'folder'],
}));
const PHASES = new Map([
	['Resolve Package Graph', ['Resolve Package Graph', 'package']], ['Prepare packages', ['Prepare Packages', 'package']],
	['Resolved source packages:', ['Resolved Source Packages', 'package']], ['Testing started', ['Testing Started', 'test']],
	['note: Building targets in dependency order', ['Build Targets in Dependency Order', 'plan']],
]);
const PRETTY = new Map(Object.entries({
	Compiling: 'compile', Linking: 'link', Signing: 'sign', Copying: 'copy', Processing: 'file',
	'Emitting module': 'module', 'Running script': 'script', Generating: 'file',
}));

function safeName(raw) {
	if (!raw || /^\/(?:Users|home|Volumes)\/[^/]+\/?$/.test(raw)) return;
	const name = path.basename(raw);
	if (!/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_+. -]{0,95}$/u.test(name)) return;
	if (/secret|token|private|authkey|keychain|provision|^id_|[a-f\d]{16}|\.(?:p8|p12|pem|key|cer|env)$/i.test(name)) return;
	// Long generated names such as *-all-non-framework-target-headers.hmap
	// have short components. Check device IDs before splitting on hyphens.
	const stem = name.replace(/(?:_const_extract_protocols\.json|\.DependencyStaticMetadataFileList)$/i, '');
	if (name.replace(DEVICE, '') !== name || PRIVATE.test(stem.replaceAll('-', ' '))) return;
	return name;
}

// Use only the positional fields of known step headings. Never scan through
// command options looking for a plausible filename.
function detail(command, kind, args) {
	if (!args || kind === 'script' || kind === 'plan') return;
	const fields = [];
	for (const [raw] of args.matchAll(/"[^"]+"|(?:\\ |[^\s])+/g)) {
		const field = raw.replace(/^"(.+)"$/, '$1').replaceAll('\\ ', ' ');
		if (fields.length === 8 || /^[-@]|=|:\/\//.test(field)) break;
		fields.push(field);
	}
	const first = fields[0];
	if (!first) return;
	if (command.startsWith('SwiftDriver') && command !== 'SwiftDriverJobDiscovery') {
		return fields[1] === 'normal' && !first.includes('/') ? safeName(first) : undefined;
	}
	if (command === 'SwiftEmitModule' || command === 'SwiftDriverJobDiscovery') {
		const module = /\bEmitting module(?: for)? ([\p{L}\d_]+)$/u.exec(fields.join(' '));
		if (module) return safeName(module[1]);
	}
	if (kind === 'compile' || kind === 'assets' || command === 'SwiftDriverJobDiscovery') {
		const files = new Set();
		for (const field of fields) {
			for (const candidate of field.replace(/^Compiling /, '').split(/,\s*/)) {
				if (!/\.(?:swift|m|mm|c|cc|cpp|storyboard|xib|xcstrings|xcassets|xcdatamodeld?)$/i.test(candidate)) continue;
				const name = safeName(candidate);
				if (name) files.add(name);
				if (files.size >= 3) return [...files].join(', ');
			}
		}
		return [...files].join(', ');
	}
	if (!first.startsWith('/')) return;
	if (command === 'WriteAuxiliaryFile' && !/\.(?:hmap|json|(?:swift|swiftconstvalues|link|xc|dependency(?:static)?metadata)?filelist|resp|modulemap|yaml|plist|txt|dat|sh|c|h)$/i.test(first)) return;
	if (kind === 'folder' || kind === 'copy' || kind === 'link' || kind === 'sign'
		|| ['WriteAuxiliaryFile', 'GenerateDSYMFile', 'Touch', 'RegisterWithLaunchServices'].includes(command)) return safeName(first);
}

function operation(label, kind, name) {
	return name ? { text: `${label} ${name}`, kind, detailAt: label.length + 1 } : { text: label, kind };
}

function step(line) {
	const phase = PHASES.get(line);
	if (phase) return operation(...phase);
	const test = /^Test [Cc]ase '([^']+)' (passed|failed|skipped)(?: on '[^']*')? \((\d{1,8}(?:\.\d+)?) seconds?\)/.exec(line);
	if (test) {
		const name = test[1].replace(/\(.*\)/, '()');
		return { text: `Test ${text(name, 128)}`, status: test[2], seconds: Number(test[3]) };
	}
	const timing = /^(\w+) \((\d+) tasks?\) \|\s+(\d{1,8}(?:\.\d+)?) seconds?/.exec(line);
	if (timing && STEPS.has(timing[1])) {
		const [label] = STEPS.get(timing[1]);
		return { text: `${label} (${timing[2]} ${timing[2] === '1' ? 'task' : 'tasks'})`, kind: 'timer', seconds: Number(timing[3]) };
	}
	// SweetPad may pipe xcodebuild through xcbeautify before dispatching a line.
	const pretty = /^(Compiling|Linking|Signing|Copying|Processing|Emitting module|Running script|Generating) (.+)/.exec(line);
	if (pretty) {
		const name = /^([\p{L}\d_.+-]+\.(?:swift|m|mm|c|cpp|plist|app|framework|xib|storyboard))\b/u.exec(pretty[2]);
		return operation(pretty[1], PRETTY.get(pretty[1]), safeName(name?.[1]));
	}
	if (line.startsWith('SwiftDriver\\ ')) {
		line = line.replace(/^SwiftDriver\\ Compilation\\ Requirements /, 'SwiftDriverRequirements ')
			.replace(/^SwiftDriver\\ Compilation /, 'SwiftDriverCompilation ');
	}
	const command = line.split(' ', 1)[0];
	const heading = STEPS.get(command);
	if (!heading) return;
	const [label, kind] = heading;
	return operation(label, kind, detail(command, kind, line.slice(command.length + 1)));
}

function diagnostic(line, cwd) {
	if (LOCKED.test(line)) return { severity: 'error', message: 'The Build Database Is Locked' };
	line = line.replace(PREFIX, '');
	const issue = parseIssue(line);
	if (issue) return issue;
	const match = /^(?:(.+?):(\d+)(?::(\d+))?:\s*|(?:(?:---\s+)?xcodebuild|ld|clang|swiftc|swift-frontend|ibtool|actool|[^:]+\.(?:xcodeproj|xcassets|xcworkspace|storyboard|xib|xcstrings)):\s*)?(?:fatal )?(error|warning):\s*(.+)$/i.exec(line);
	if (match) {
		return { severity: match[4].toLowerCase(), message: match[5], file: projectPath(match[1], cwd), line: Number(match[2]), column: Number(match[3] ?? 1) };
	}
}

function createLog({ roots, cwd, project, onStep }) {
	const rows = [], groups = [], issues = new Map(), sources = new Map();
	const linker = createLinkParser();
	const log = { rows, groups, issues, sources, append, diagnostic: issue => addIssue(issue && { ...issue, link: undefined }), locate, retry, truncated: false, located: 0 };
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
		// The link parser cleans the names itself: a mangled symbol looks like a secret to text().
		const message = issue.link ? issue.message : text(suffix ? issue.message.slice(0, suffix.index) : issue.message);
		if (!message) return;
		const source = sourceAt(roots, issue.file, issue.line, issue.column);
		const target = text(issue.target ?? suffix?.[1], 96);
		const group = target ? { project: text(issue.project ?? suffix?.[2], 96) || project, target } : current;
		const value = { project, ...group, severity: issue.severity, message, source };
		// The users of a symbol can differ by architecture. It is one failure all the same.
		const key = issue.link ? JSON.stringify([issue.link.kind, issue.link.name, value.project, value.target]) : issueKey(value, true);
		if (issues.has(key)) return;
		const row = add({ ...test, text: message, location: location(source), severity: issue.severity }, group);
		if (row) {
			if (source) sources.set(row.id, source);
			issues.set(key, { ...value, id: row.id, ...(issue.link && { link: issue.link }) });
		}
		return row;
	}
	/** What was found for a link error after its line was read: its source, else the `anchor` in the project file. */
	function locate(issue, { source, anchor }) {
		log.located++;
		issue.anchor = anchor;
		if (!source) return;
		issue.source = source;
		sources.set(issue.id, source);
		const row = rows.findLast(item => item.id === issue.id);
		if (row) row.location = location(source);
	}
	function append(raw) {
		if (typeof raw !== 'string' || !raw) return;
		const plain = stripVTControlCharacters(raw.slice(0, 8192)).trimEnd();
		// A block of the linker ends with the line after it, which can be a step or an issue of its own.
		const { issues: linked, handled } = linker.feed(plain);
		let last;
		for (const issue of linked) last = addIssue(issue) ?? last;
		const own = handled ? undefined : appendLine(plain.trim());
		return last ?? own;
	}
	function appendLine(value) {
		const line = value.replace(/^▸\s*/, '');
		const heading = /^=== BUILD TARGET (.+?) OF PROJECT (.+?) WITH CONFIGURATION /.exec(line);
		const suffix = TARGET.exec(line);
		const target = heading ?? suffix;
		if (target) current = { target: text(target[1], 96), project: text(target[2], 96) };
		if (heading) return add({ text: 'Build Target', kind: 'module' });
		if (!target && /^(?:---\s+)?xcodebuild:/i.test(line)) current = undefined;
		const body = suffix ? line.slice(0, suffix.index) : line;
		const issue = diagnostic(body, cwd);
		if (issue) return addIssue(issue);
		const pretty = /^\[([^\]]+)\] (.+)$/.exec(body);
		const event = step(pretty?.[2] ?? body);
		if (!event) return;
		onStep?.(event);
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
		add({ text: 'Retry After Build Database Lock', kind: 'timer' });
	}
	return log;
}

module.exports = { createLog, issueKey, location, sourceAt, text, MAX_ISSUES };
