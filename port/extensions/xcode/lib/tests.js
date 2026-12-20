'use strict';
const { selectionArgs } = require('./xcodebuild');

function withPlan(args, testPlan, derivedDataPath) {
	return [...args, ...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []), ...(testPlan ? ['-testPlan', testPlan] : [])];
}

// `xcodebuild test-without-building -enumerate-tests`: writes JSON to a file, exits 0 even when it found nothing.
function enumerateArgs({ output, testPlan, derivedDataPath, ...selection }) {
	return [...withPlan(selectionArgs(selection), testPlan, derivedDataPath), 'test-without-building', '-enumerate-tests', '-test-enumeration-style', 'hierarchical', '-test-enumeration-format', 'json', '-test-enumeration-output-path', output];
}

function buildForTestingArgs({ testPlan, derivedDataPath, ...selection }) {
	return [...withPlan(selectionArgs(selection), testPlan, derivedDataPath), 'build-for-testing'];
}

function parseEnumeration(text) {
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error('xcodebuild test enumeration did not write JSON');
	}
	const targets = new Map();
	const children = (parent, disabled) => (parent.children ?? []).map(node => {
		const skipped = disabled || node.disabled === true;
		if (node.kind === 'test') return { name: node.name, disabled: skipped };
		return { name: node.name, tests: children(node, skipped), ...(skipped && { disabled: true }) };
	});
	for (const plan of json.values ?? []) {
		for (const target of plan.children ?? []) {
			const disabled = target.disabled === true;
			targets.set(target.name, { name: target.name, classes: children(target, disabled), ...(disabled && { disabled }) });
		}
	}
	return { errors: json.errors ?? [], targets: [...targets.values()] };
}

// The tree in pre-order. Ids are what `-only-testing:` takes and what the result bundle reports, with the
// parentheses of a function name (Swift Testing needs them).
function flatten(enumeration) {
	const items = [];
	const visit = (node, parent) => {
		const id = parent ? parent + '/' + node.name : node.name;
		const kind = !parent ? 'target' : node.tests ? 'class' : 'test';
		items.push({ id, label: node.name, kind, parent, disabled: node.disabled === true });
		for (const child of node.classes ?? node.tests ?? []) visit(child, id);
	};
	for (const target of enumeration.targets) visit(target);
	return items;
}

// Run All can build an unbuilt scheme before enumeration has produced any TestItems.
function itemsFromResults(results) {
	const items = new Map();
	for (const result of results) {
		const parts = result.id.split('/');
		let parent;
		for (const [index, label] of parts.entries()) {
			const id = parent ? parent + '/' + label : label;
			const kind = !index ? 'target' : index === parts.length - 1 ? 'test' : 'class';
			if (!items.has(id)) items.set(id, { id, label, kind, parent });
			parent = id;
		}
	}
	return [...items.values()];
}

function onlyTestingArgs(ids) {
	const selected = new Set(ids);
	const covered = id => {
		for (let i = id.indexOf('/'); i >= 0; i = id.indexOf('/', i + 1)) {
			if (selected.has(id.slice(0, i))) return true;
		}
		return false;
	};
	return [...selected].filter(id => !covered(id)).map(id => '-only-testing:' + id);
}

function testArgs({ resultBundlePath, testPlan, coverage, only = [], derivedDataPath, ...selection }) {
	return [
		...selectionArgs(selection),
		...(derivedDataPath ? ['-derivedDataPath', derivedDataPath] : []),
		'-resultBundlePath',
		resultBundlePath,
		...(testPlan ? ['-testPlan', testPlan] : []),
		...(coverage ? ['-enableCodeCoverage', 'YES'] : []),
		...onlyTestingArgs(only),
		'test',
	];
}

const showTestPlansArgs = ({ container, scheme }) => [...require('./xcodebuild').containerArgs(container), '-scheme', scheme, '-showTestPlans', '-json'];

// A scheme with no plan makes xcodebuild print an error: no plans then, not a failure.
function parseTestPlans(text) {
	try {
		return (JSON.parse(text).testPlans ?? []).map(plan => plan.name);
	} catch {
		return [];
	}
}

const resultArgs = path => ['xcresulttool', 'get', 'test-results', 'tests', '--path', path, '--compact'];

function normalizeResult(word) {
	switch (word) {
		case 'Passed':
		case 'Expected Failure':
			return 'passed';
		case 'Failed':
			return 'failed';
		case 'Skipped':
			return 'skipped';
		default:
			return 'errored';
	}
}

function failures(node, found = []) {
	for (const child of node.children ?? []) {
		if (child.nodeType === 'Failure Message') {
			found.push({ text: child.name, file: child.sourceLocation?.filePath, line: child.sourceLocation?.lineNumber });
		} else if (child.nodeType !== 'Arguments') {
			failures(child, found);
		}
	}
	return found;
}

// `xcresulttool get test-results tests`: one entry per test case, with its failures and, for a parameterized test, its arguments.
function parseResults(text) {
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error('xcresulttool did not print JSON');
	}
	const results = [];
	const visit = (node, bundle, suites = 0) => {
		if (node.nodeType === 'Unit test bundle' || node.nodeType === 'UI test bundle') {
			bundle = node.name;
			suites = 0;
		}
		if (node.nodeType === 'Test Suite') suites++;
		if (node.nodeType === 'Test Case') {
			const args = (node.children ?? []).filter(child => child.nodeType === 'Arguments').map(child => {
				const messages = failures(child);
				return { name: child.name, result: normalizeResult(child.result), duration: child.durationInSeconds, ...(messages.length && { messages }) };
			});
			// A suite can have the same name as its target. A qualified identifier
			// has one more component than the path from the bundle to this case.
			const id = node.nodeIdentifier ?? node.name;
			const qualified = id.startsWith(bundle + '/') && id.split('/').length > suites + 1;
			results.push({
				id: qualified || !bundle ? id : bundle + '/' + id,
				result: normalizeResult(node.result),
				duration: node.durationInSeconds,
				messages: failures(node).concat(args.flatMap(arg => arg.messages ?? [])),
				arguments: args,
			});
			return;
		}
		for (const child of node.children ?? []) {
			visit(child, bundle, suites);
		}
	};
	for (const node of json.testNodes ?? []) {
		visit(node, undefined);
	}
	return results;
}

// XCTAssertEqual's message: ("actual") is not equal to ("expected"), as a diff the editor can show.
function splitEqualFailure(text) {
	const match = /^XCTAssertEqual failed: \((.*)\) is not equal to \((.*)\)(?: - .*)?$/s.exec(text);
	if (!match) {
		return undefined;
	}
	const unquote = value => (/^".*"$/s.test(value) ? value.slice(1, -1) : value);
	return { actual: unquote(match[1]), expected: unquote(match[2]) };
}

// Prefer an exact Swift argument list when available. Complex types and
// attributes still use the enclosing suite and base name as a fallback.
function swiftLabels(signature) {
	const match = /^\s*\(([^()]*)\)/.exec(signature);
	if (!match) return;
	if (!match[1].trim()) return '()';
	const labels = match[1].split(',').map(parameter => /^\s*([\p{ID_Continue}]+)(?:\s+[\p{ID_Continue}]+)?\s*:/u.exec(parameter)?.[1]);
	if (labels.every(Boolean)) return '(' + labels.join(':') + ':)';
}

// The enumeration carries no locations. Index Swift declarations once per file, using the
// enclosing type names to distinguish identical function names in nested suites.
function locate(sources, ids) {
	const wanted = new Map();
	for (const id of ids) {
		const slash = id.indexOf('/');
		if (slash < 0) continue;
		const key = id.slice(slash + 1).replace(/\(.*$/, '()').replaceAll('.', '/');
		if (!wanted.has(key)) wanted.set(key, []);
		wanted.get(key).push(id);
	}

	const found = {};
	const extensions = {};
	const overloads = {};
	// Skip comments and strings before counting braces. An unnamed scope is a function or closure.
	const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|[{}\n]|\b(class(?!\s+func\b)|struct|actor|enum|extension|func)\s+([^\s(:<>,{};]+)/gu;
	for (const { path, text } of sources) {
		const scopes = [''];
		let line = 1, pending;
		for (const match of text.matchAll(tokens)) {
			const [token, kind, name] = match;
			if (token === '{') {
				scopes.push(pending);
				pending = undefined;
			} else if (token === '}') {
				if (scopes.length > 1) scopes.pop();
				pending = undefined;
			} else if (kind && scopes.at(-1) !== undefined) {
				const key = scopes.at(-1) + name.replaceAll('\x60', '').replaceAll('.', '/') + (kind === 'func' ? '()' : '');
				pending = kind === 'func' ? undefined : key + '/';
				const ids = wanted.get(key);
				const labels = ids && kind === 'func' ? swiftLabels(text.slice(match.index + token.length)) : undefined;
				for (const id of ids ?? []) {
					const declarations = kind === 'extension' ? extensions : labels && id.endsWith(labels) ? overloads : found;
					if (!declarations[id] || path.includes('/' + id.split('/')[0] + '/')) declarations[id] = { path, line };
				}
			}
			if (token === '\n') line++;
			else if (token.includes('\n')) line += token.split('\n').length - 1;
		}
	}
	return { ...extensions, ...found, ...overloads };
}

module.exports = { showTestPlansArgs, parseTestPlans, enumerateArgs, buildForTestingArgs, parseEnumeration, flatten, itemsFromResults, onlyTestingArgs, testArgs, resultArgs, normalizeResult, parseResults, splitEqualFailure, locate };
