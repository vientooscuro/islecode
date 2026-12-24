'use strict';
// Schemes (.xcscheme) are XML written by Xcode with a fixed layout. Reads pick what the commands show; edits replace or
// insert whole element blocks in the text, so the rest of the file stays byte for byte. Values from a scheme are data:
// they are escaped when written back and never used as a path.

const esc = text => String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '&#10;');
const unesc = text => String(text).replace(/&#10;/g, '\n').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function attributes(tag) {
	const result = {};
	for (const match of tag.matchAll(/\b([A-Za-z]+)\s*=\s*"([^"]*)"/g)) {
		result[match[1]] = unesc(match[2]);
	}
	return result;
}

function block(text, name, from = 0) {
	const prefix = `<${name}`;
	let start = text.indexOf(prefix, from);
	while (start !== -1 && !/[\s/>]/.test(text[start + prefix.length])) {
		start = text.indexOf(prefix, start + prefix.length);
	}
	if (start === -1) return undefined;
	const opening = text.indexOf('>', start);
	if (opening === -1) return undefined;
	const empty = text[opening - 1] === '/';
	const closing = empty ? opening : text.indexOf(`</${name}>`, opening);
	if (closing === -1) return undefined;
	const end = empty ? opening + 1 : closing + name.length + 3;
	return { start, end, name, empty, body: text.slice(start, end) };
}

// Xcode puts elements on their own lines. A generator may put a sibling on the same line.
function before(text, at) {
	const line = text.lastIndexOf('\n', at - 1) + 1;
	return /^[ \t]*$/.test(text.slice(line, at)) ? line : at;
}

function replaceBlock(text, found, content, offset = 0) {
	const start = before(text, offset + found.start);
	const end = offset + found.end;
	const newline = text.indexOf('\n', end);
	const after = newline >= 0 && /^[ \t\r]*$/.test(text.slice(end, newline)) ? newline + 1 : end;
	return text.slice(0, start) + content + text.slice(after);
}

function blocks(text, name) {
	const list = [];
	for (let at = 0; ;) {
		const found = block(text, name, at);
		if (!found || found.start < at) {
			return list;
		}
		list.push(found);
		at = found.end;
	}
}

const reference = body => {
	const tag = /<BuildableReference\b[^>]*>/.exec(body)?.[0];
	return tag ? attributes(tag) : undefined;
};

/** What a scheme says that the commands show. */
function read(text) {
	const build = block(text, 'BuildAction');
	const test = block(text, 'TestAction');
	const launch = block(text, 'LaunchAction');
	const refs = (body, tag) => (body ? blocks(body, tag).map(item => ({ ...reference(item.body), skipped: /\bskipped\s*=\s*"YES"/.test(item.body) })).filter(item => item.BlueprintName) : []);
	return {
		buildTargets: refs(build?.body, 'BuildActionEntry').map(item => ({ id: item.BlueprintIdentifier, name: item.BlueprintName })),
		testTargets: refs(test?.body, 'TestableReference').map(item => ({ id: item.BlueprintIdentifier, name: item.BlueprintName, skipped: item.skipped })),
		testPlans: test ? blocks(test.body, 'TestPlanReference').map(item => attributes(item.body.slice(0, item.body.indexOf('>') + 1))).map(item => ({ reference: item.reference, default: item.default === 'YES' })) : [],
		arguments: launch ? blocks(launch.body, 'CommandLineArgument').map(item => ({ argument: attributes(item.body).argument ?? '', enabled: attributes(item.body).isEnabled !== 'NO' })) : [],
		environment: launch ? blocks(launch.body, 'EnvironmentVariable').map(item => ({ key: attributes(item.body).key ?? '', value: attributes(item.body).value ?? '', enabled: attributes(item.body).isEnabled !== 'NO' })) : [],
	};
}

const ref = (indent, { id, name, product, container }) => `${indent}<BuildableReference\n${indent}   BuildableIdentifier = "primary"\n${indent}   BlueprintIdentifier = "${esc(id)}"\n${indent}   BuildableName = "${esc(product)}"\n${indent}   BlueprintName = "${esc(name)}"\n${indent}   ReferencedContainer = "container:${esc(container)}">\n${indent}</BuildableReference>\n`;

const entry = (target, flags) => `         <BuildActionEntry\n            buildForTesting = "${flags.testing ? 'YES' : 'NO'}"\n            buildForRunning = "YES"\n            buildForProfiling = "YES"\n            buildForArchiving = "YES"\n            buildForAnalyzing = "YES">\n${ref('            ', target)}         </BuildActionEntry>\n`;

const testable = target => `         <TestableReference\n            skipped = "NO"\n            parallelizable = "NO">\n${ref('            ', target)}         </TestableReference>\n`;

const argumentsBlock = items => `      <CommandLineArguments>\n${items.map(item => `         <CommandLineArgument\n            argument = "${esc(item.argument)}"\n            isEnabled = "${item.enabled === false ? 'NO' : 'YES'}">\n         </CommandLineArgument>\n`).join('')}      </CommandLineArguments>\n`;

const environmentBlock = items => `      <EnvironmentVariables>\n${items.map(item => `         <EnvironmentVariable\n            key = "${esc(item.key)}"\n            value = "${esc(item.value)}"\n            isEnabled = "${item.enabled === false ? 'NO' : 'YES'}">\n         </EnvironmentVariable>\n`).join('')}      </EnvironmentVariables>\n`;

/** A new scheme: `targets` are built (the first one runs when `runnable`), `testTargets` run in the Test action. */
function create({ container, targets, testTargets = [], runnable, arguments: args = [], environment = [] }) {
	const withContainer = target => ({ ...target, container });
	const main = withContainer(targets[0]);
	const macro = runnable ? main : undefined;
	return `<?xml version="1.0" encoding="UTF-8"?>
<Scheme
   LastUpgradeVersion = "1430"
   version = "1.7">
   <BuildAction
      parallelizeBuildables = "YES"
      buildImplicitDependencies = "YES"
      runPostActionsOnFailure = "NO">
      <BuildActionEntries>
${targets.map(target => entry(withContainer(target), { testing: true })).join('')}      </BuildActionEntries>
   </BuildAction>
   <TestAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      shouldUseLaunchSchemeArgsEnv = "YES"
      onlyGenerateCoverageForSpecifiedTargets = "NO">
${macro ? `      <MacroExpansion>\n${ref('         ', macro)}      </MacroExpansion>\n` : ''}      <Testables>
${testTargets.map(target => testable(withContainer(target))).join('')}      </Testables>
   </TestAction>
   <LaunchAction
      buildConfiguration = "Debug"
      selectedDebuggerIdentifier = "Xcode.DebuggerFoundation.Debugger.LLDB"
      selectedLauncherIdentifier = "Xcode.DebuggerFoundation.Launcher.LLDB"
      launchStyle = "0"
      useCustomWorkingDirectory = "NO"
      ignoresPersistentStateOnLaunch = "NO"
      debugDocumentVersioning = "YES"
      debugServiceExtension = "internal"
      allowLocationSimulation = "YES">
${runnable ? `      <BuildableProductRunnable\n         runnableDebuggingMode = "0">\n${ref('         ', main)}      </BuildableProductRunnable>\n` : ''}${argumentsBlock(args)}${environment.length > 0 ? environmentBlock(environment) : ''}   </LaunchAction>
   <ProfileAction
      buildConfiguration = "Release"
      shouldUseLaunchSchemeArgsEnv = "YES"
      savedToolIdentifier = ""
      useCustomWorkingDirectory = "NO"
      debugDocumentVersioning = "YES">
${runnable ? `      <BuildableProductRunnable\n         runnableDebuggingMode = "0">\n${ref('         ', main)}      </BuildableProductRunnable>\n` : ''}   </ProfileAction>
   <AnalyzeAction
      buildConfiguration = "Debug">
   </AnalyzeAction>
   <ArchiveAction
      buildConfiguration = "Release"
      revealArchiveInOrganizer = "YES">
   </ArchiveAction>
</Scheme>
`;
}

const insertAt = (text, position, addition) => text.slice(0, position) + addition + text.slice(position);

function appendChild(text, parent, value) {
	const close = `</${parent.name}>`;
	if (parent.empty) {
		return text.slice(0, parent.end - 2) + '>\n' + value + close + text.slice(parent.end);
	}
	return insertAt(text, before(text, parent.end - close.length), value);
}

function addTestable(text, target, container) {
	if (read(text).testTargets.some(item => item.id === target.id)) return text;
	const item = testable({ ...target, container });
	const list = block(text, 'Testables');
	if (list) return appendChild(text, list, item);
	const action = block(text, 'TestAction');
	if (!action) throw new Error('The scheme has no Test action.');
	return appendChild(text, action, `      <Testables>\n${item}      </Testables>\n`);
}

function addBuildEntry(text, target, container) {
	if (read(text).buildTargets.some(item => item.id === target.id)) return text;
	const list = block(text, 'BuildActionEntries');
	if (!list) throw new Error('The scheme has no build entries.');
	return appendChild(text, list, entry({ ...target, container }, { testing: true }));
}

function removeBlocks(text, name, id) {
	let result = text;
	for (const found of blocks(text, name).reverse()) {
		if (reference(found.body)?.BlueprintIdentifier === id) {
			result = replaceBlock(result, found, '');
		}
	}
	return result;
}

/** Takes every build entry and test entry of a target out of the scheme; an emptied Testables element goes too when `pruneTestables`. */
function removeTarget(text, id, { pruneTestables = false } = {}) {
	let next = removeTestable(removeBuildEntry(text, id), id);
	for (const name of ['BuildableProductRunnable', 'MacroExpansion', 'EnvironmentBuildable']) {
		next = removeBlocks(next, name, id);
	}
	if (pruneTestables) {
		next = next.replace(/\n[ \t]*<Testables>\n[ \t]*<\/Testables>/, '');
	}
	return next;
}

const removeTestable = (text, id) => removeBlocks(text, 'TestableReference', id);
const removeBuildEntry = (text, id) => removeBlocks(text, 'BuildActionEntry', id);

function setArguments(text, items) {
	const launch = block(text, 'LaunchAction');
	if (!launch) {
		throw new Error('The scheme has no Run action.');
	}
	const old = block(launch.body, 'CommandLineArguments');
	const replacement = argumentsBlock(items);
	if (old) {
		return replaceBlock(text, old, replacement, launch.start);
	}
	return appendChild(text, launch, replacement);
}

function setEnvironment(text, items) {
	const launch = block(text, 'LaunchAction');
	if (!launch) {
		throw new Error('The scheme has no Run action.');
	}
	const old = block(launch.body, 'EnvironmentVariables');
	if (old) {
		return replaceBlock(text, old, items.length > 0 ? environmentBlock(items) : '', launch.start);
	}
	return items.length === 0 ? text : appendChild(text, launch, environmentBlock(items));
}

/** The test plans of the Test action: `plans` are `{ reference: 'container:Name.xctestplan', default }`. */
function setTestPlans(text, plans) {
	const action = block(text, 'TestAction');
	if (!action) {
		throw new Error('The scheme has no Test action.');
	}
	const old = block(action.body, 'TestPlans');
	const body = plans.length === 0 ? '' : `      <TestPlans>\n${plans.map(plan => `         <TestPlanReference\n            reference = "${esc(plan.reference)}"${plan.default ? '\n            default = "YES"' : ''}>\n         </TestPlanReference>\n`).join('')}      </TestPlans>\n`;
	if (old) {
		return replaceBlock(text, old, body, action.start);
	}
	if (action.empty && body) return appendChild(text, action, body);
	const open = action.start + action.body.indexOf('>') + 1;
	return body === '' ? text : insertAt(text, open + (text[open] === '\n' ? 1 : 0), body);
}

/** Renames a target in the references of a scheme text. */
function renameTarget(text, id, oldName, newName, oldProduct, newProduct) {
	return text.replace(/<BuildableReference\b[^>]*>/g, tag => {
		if (attributes(tag).BlueprintIdentifier !== id) return tag;
		return tag.replace(/\b(BlueprintName|BuildableName)(\s*=\s*)"([^"]*)"/g, (attribute, key, equals, value) => {
			const [old, next] = key === 'BlueprintName' ? [oldName, newName] : [oldProduct, newProduct];
			return unesc(value) === old ? `${key}${equals}"${esc(next)}"` : attribute;
		});
	});
}

module.exports = { read, create, addTestable, addBuildEntry, removeBuildEntry, removeTestable, removeTarget, setArguments, setEnvironment, setTestPlans, renameTarget, esc, unesc };
