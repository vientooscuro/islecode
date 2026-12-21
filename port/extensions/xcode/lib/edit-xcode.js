'use strict';
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const scheme = require('./xcscheme');
const { nativeTargets } = require('./target-new');

const actions = [
	['build', 'Build', 'tools', 'BuildAction'],
	['run', 'Run', 'play', 'LaunchAction'],
	['test', 'Test', 'beaker', 'TestAction'],
	['profile', 'Profile', 'pulse', 'ProfileAction'],
	['analyze', 'Analyze', 'inspect', 'AnalyzeAction'],
	['archive', 'Archive', 'archive', 'ArchiveAction'],
];

const diagnostics = [
	['enableAddressSanitizer', 'Address Sanitizer'],
	['enableThreadSanitizer', 'Thread Sanitizer'],
	['enableUBSanitizer', 'Undefined Behavior Sanitizer'],
	['enableMallocScribble', 'Malloc Scribble'],
	['enableMallocGuardEdges', 'Guard Edges'],
	['enableMallocStackLogging', 'Malloc Stack Logging'],
	['enableZombieObjects', 'Zombie Objects'],
];

function attribute(text, tag, key, value) {
	const quoted = '"' + scheme.esc(value) + '"';
	return text.replace(new RegExp(`<${tag}\\b[^>]*>`), opening => {
		const pattern = new RegExp(`(\\s${key}\\s*=\\s*)"[^"]*"`);
		return pattern.test(opening) ? opening.replace(pattern, (_, start) => start + quoted)
			: opening.replace(/\/?>$/, end => `\n      ${key} = ${quoted}${end}`);
	});
}

const debuggerId = 'Xcode.DebuggerFoundation.Debugger.LLDB';
const debugLauncher = 'Xcode.DebuggerFoundation.Launcher.LLDB';
const directLauncher = 'Xcode.IDEFoundation.Launcher.PosixSpawn';
const readAttribute = (tag, key) => new RegExp(`\\s${key}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];

// Bound each search by its parent. Test, Profile and pre-actions can reference the same target.
function runnable(text) {
	const child = (parent, name) => {
		const start = new RegExp(`<${name}\\b[^>]*>`).exec(parent);
		if (!start || start[0].endsWith('/>')) return;
		const end = parent.indexOf(`</${name}>`, start.index + start[0].length);
		if (end >= 0) return parent.slice(start.index, end);
	};
	const launch = child(text, 'LaunchAction');
	const product = launch && child(launch, 'BuildableProductRunnable');
	const reference = product && /<BuildableReference\b[^>]*>/.exec(product)?.[0];
	if (reference) return { reference, index: text.indexOf(launch) + launch.indexOf(product) + product.indexOf(reference) };
}

function runInfo(fields, opening, text, owner, targets) {
	const run = runnable(text);
	if (run && readAttribute(run.reference, 'ReferencedContainer') === 'container:' + scheme.esc(path.basename(owner.path))) {
		const value = readAttribute(run.reference, 'BlueprintIdentifier');
		const options = [];
		for (const target of targets) {
			if (!/^com\.apple\.product-type\.(application|tool)$/.test(target.productType)) continue;
			const product = owner.objects[owner.objects[target.id].productReference]?.path;
			if (product) options.push({ label: product, value: target.id });
		}
		if (options.some(option => option.value === value)) fields.push({ key: 'executable', label: 'Executable', type: 'select', tab: 'Info', options, value });
	}
	const launcher = readAttribute(opening, 'selectedLauncherIdentifier');
	const debug = readAttribute(opening, 'selectedDebuggerIdentifier');
	if ((launcher === debugLauncher && debug === debuggerId) || (launcher === directLauncher && debug === '')) {
		fields.push({ key: 'debugExecutable', label: 'Debug Executable', type: 'boolean', tab: 'Info', value: launcher === debugLauncher });
	}
}

function replaceExecutable(text, target) {
	const { reference, index } = runnable(text);
	let next = attribute(reference, 'BuildableReference', 'BlueprintIdentifier', target.id);
	next = attribute(next, 'BuildableReference', 'BlueprintName', target.name);
	next = attribute(next, 'BuildableReference', 'BuildableName', target.product);
	return text.slice(0, index) + next + text.slice(index + reference.length);
}

function model(text, owner, projects) {
	// The text editor in xcscheme.js expects Xcode's double-quoted XML layout.
	const comments = text.match(/<!--[\s\S]*?-->/g) ?? [];
	if (comments.some(comment => comment.includes('<', 1)) || /<!\[CDATA\[|<[^>]+\s\w+\s*=\s*'/.test(text)) {
		throw new Error('Open this nonstandard scheme in Xcode to edit it.');
	}
	const data = scheme.read(text);
	const configurations = (owner.targets ? [owner] : projects).flatMap(project => project.configurations().map(entry => entry.name));
	const targets = owner.targets ? nativeTargets(owner) : [];
	const result = [];
	for (const [id, label, icon, tag] of actions) {
		const opening = new RegExp(`<${tag}\\b[^>]*>`).exec(text)?.[0];
		if (!opening) continue;
		const fields = [];
		const flag = (key, label, tab = 'Options', fallback = false) => {
			const raw = new RegExp(`\\s${key}\\s*=\\s*"(YES|NO)"`).exec(opening)?.[1];
			fields.push({ key, label, tab, type: 'boolean', value: raw ? raw === 'YES' : fallback });
		};
		if (id !== 'build') {
			const value = require('./scheme-picker').launchConfiguration(opening, tag) ?? (['archive', 'profile'].includes(id) ? 'Release' : 'Debug');
			const options = [...new Set([value, ...configurations])].map(value => ({ label: value, value }));
			fields.push({ key: 'buildConfiguration', label: 'Build Configuration', type: 'select', tab: 'Info', options, value });
		}
		if (id === 'build' || (id === 'test' && !data.testPlans.length)) {
			const choices = targets.filter(target => id === 'build' || /bundle\.(unit-test|ui-testing)$/.test(target.productType));
			const options = choices.map(target => ({ label: target.name, value: target.id }));
			const entries = id === 'build' ? data.buildTargets : data.testTargets;
			const value = choices.filter(target => entries.some(entry => entry.id === target.id)).map(target => target.id);
			if (options.length && (id === 'test' || /<BuildActionEntries\b/.test(text))) {
				fields.push({ key: 'targets', label: label + ' Targets', type: 'checklist', tab: 'Info', options, value });
			}
		}
		if (id === 'build') {
			flag('parallelizeBuildables', 'Parallelize Build', 'Info', true);
			flag('buildImplicitDependencies', 'Find Implicit Dependencies', 'Info', true);
			flag('runPostActionsOnFailure', 'Run Post-Actions on Failure');
		}
		if (id === 'run') {
			runInfo(fields, opening, text, owner, targets);
			fields.push({ key: 'arguments', label: 'Arguments Passed on Launch', type: 'arguments', tab: 'Arguments', value: data.arguments },
				{ key: 'environment', label: 'Environment Variables', type: 'environment', tab: 'Arguments', value: data.environment });
			flag('allowLocationSimulation', 'Allow Location Simulation', 'Options', true);
			flag('ignoresPersistentStateOnLaunch', 'Launch Without State Restoration');
			for (const [key, label] of diagnostics) flag(key, label, 'Diagnostics');
		}
		if (id === 'test' || id === 'profile') flag('shouldUseLaunchSchemeArgsEnv', 'Use Run Arguments and Environment', 'Info', true);
		if (id === 'test') flag('codeCoverageEnabled', 'Gather Code Coverage');
		if (id === 'archive') flag('revealArchiveInOrganizer', 'Reveal Archive in Organizer', 'Info', true);
		result.push({ id, label, icon, fields });
	}
	if (!result.length) throw new Error('No editable actions were found in this scheme.');
	return result;
}

function editor(title, owner, file, projects, ref, write) {
	let text = file.text;
	return {
		key: file.path, title, subtitle: [path.basename(owner.path), file.path.includes('/xcshareddata/') ? 'Shared' : 'User'].join(' · '),
		actions: model(text, owner, projects),
		async save(updated) {
			let next = text;
			for (const { id, fields } of model(text, owner, projects)) {
				const tag = actions.find(action => action[0] === id)[3];
				const changes = new Map(updated.find(action => action.id === id).fields.map(field => [field.key, field.value]));
				if (changes.get('enableAddressSanitizer') && changes.get('enableThreadSanitizer')) throw new Error('Select either Address Sanitizer or Thread Sanitizer.');
				for (const field of fields) {
					const value = changes.get(field.key);
					if (isDeepStrictEqual(field.value, value)) continue;
					if (field.key === 'executable') {
						next = replaceExecutable(next, ref(owner, owner.targets.find(target => target.id === value)));
					} else if (field.key === 'debugExecutable') {
						next = attribute(next, tag, 'selectedDebuggerIdentifier', value ? debuggerId : '');
						next = attribute(next, tag, 'selectedLauncherIdentifier', value ? debugLauncher : directLauncher);
					} else if (field.type === 'arguments') next = scheme.setArguments(next, value);
					else if (field.type === 'environment') next = scheme.setEnvironment(next, value);
					else if (field.type === 'checklist') {
						const add = id === 'build' ? scheme.addBuildEntry : scheme.addTestable;
						const remove = id === 'build' ? scheme.removeBuildEntry : scheme.removeTestable;
						for (const option of field.options) {
							const target = owner.targets.find(target => target.id === option.value);
							if (field.value.includes(target.id) === value.includes(target.id)) continue;
							next = value.includes(target.id) ? add(next, ref(owner, target), path.basename(owner.path)) : remove(next, target.id);
						}
					} else {
						next = attribute(next, tag, field.key, field.type === 'boolean' ? (value ? 'YES' : 'NO') : value);
					}
				}
			}
			if (next === text) return;
			if (Buffer.byteLength(next) > 2 * 1024 * 1024) throw new Error('Scheme files cannot exceed 2 MB.');
			await write(next, text);
			text = next;
		},
	};
}

module.exports = { editor };
