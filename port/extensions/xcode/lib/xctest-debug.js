'use strict';
// xcodebuild.xctestrun(5): TestHostPath is the app, the UI runner (not UITargetAppPath), or Xcode's xctest agent.
const path = require('node:path');
const plist = require('./xmlplist');

const { isMac } = require('./selection');
const agentPath = destination => '__PLATFORMS__/' + (isMac(destination) ? 'MacOSX' : 'iPhoneSimulator') + '.platform/Developer/Library/Xcode/Agents/xctest';

function testTargets(json) {
	const direct = Object.entries(json).filter(([name, value]) => !name.startsWith('__') && value?.TestHostPath)
		.map(([name, value]) => ({ BlueprintName: name, ...value }));
	return [...direct, ...(json.TestConfigurations ?? []).filter(item => item.IsEnabled !== false).flatMap(item => item.TestTargets ?? [])];
}

function chooseHost(text, productsDir, args = [], scheme, destination) {
	let targets;
	try {
		const json = text.trimStart().startsWith('{') ? JSON.parse(text) : plist.toJs(plist.parse(text).root);
		const built = json.__xctestrun_metadata__?.ContainerInfo?.SchemeName;
		if (scheme && built && scheme !== built) return { error: 'The xctestrun belongs to another scheme.' };
		targets = testTargets(json);
	} catch {
		return { error: 'The xctestrun file could not be read.' };
	}
	const only = new Set(args.filter(arg => arg.startsWith('-only-testing:')).map(arg => arg.slice('-only-testing:'.length).split('/')[0]));
	if (only.size) targets = targets.filter(target => only.has(target.BlueprintName));
	if (!targets.length || only.size > 1 || new Set(targets.map(target => target.BlueprintName)).size > 1) {
		return { error: 'Choose one test target to debug in the current scheme.' };
	}
	const target = targets[0];
	const host = target.TestHostPath;
	const mac = isMac(destination);
	// Catalyst and native builds share the "_macosx" suffix in the .xctestrun file name.
	const product = [host, target.TestBundlePath].find(value => value?.startsWith('__TESTROOT__/'));
	const folder = product?.split('/')[1];
	if (folder && (mac && (/-iphonesimulator$/.test(folder) || /-maccatalyst$/.test(folder) !== (destination.type === 'macCatalyst'))
		|| !mac && /-maccatalyst$/.test(folder))) {
		return { error: 'The test host was built for another destination.' };
	}
	if (host === agentPath(destination)) return { agent: true };
	if ((!target.IsAppHostedTestBundle && !target.IsUITestBundle) || !/^__TESTROOT__\/.+\.app$/.test(host)) {
		return { error: 'The test target has no supported test host for this destination.' };
	}
	const root = path.resolve(productsDir, host.slice('__TESTROOT__/'.length));
	if (!root.startsWith(path.resolve(productsDir) + '/')) return { error: 'The test host is outside the build products.' };
	// ProcessNamesForCrashReportCollection lists every app in the scheme, in the same order for all targets.
	const process = path.basename(root, '.app');
	return { process, program: mac ? path.join(root, 'Contents', 'MacOS', process) : path.join(root, process) };
}

// The temporary copy lives outside the build products: make __TESTROOT__ absolute and keep every other placeholder.
function privateRun(text, products, program, destination) {
	const agent = agentPath(destination);
	const doc = plist.parse(text);
	function visit(value) {
		if (value.t === 'dict') {
			for (const [key, item] of value.entries) {
				if (key === 'TestHostPath' && item.v === agent) item.v = program;
				else visit(item);
			}
		} else if (value.t === 'array') {
			value.items.forEach(visit);
		} else if (value.t === 'string') {
			value.v = value.v.replaceAll('__TESTROOT__', () => products);
		}
	}
	visit(doc.root);
	return plist.serialize(doc);
}

function pickXctestrun(files, scheme, testPlan, destination) {
	const sdk = isMac(destination) ? '_macosx' : '_iphonesimulator';
	const prefix = testPlan ? scheme + '_' + testPlan : scheme;
	return files
		.filter(({ name }) => {
			if (name === prefix + '.xctestrun') return true;
			if (!name.startsWith(prefix + '_') || !name.endsWith('.xctestrun')) return false;
			return testPlan ? name.startsWith(prefix + sdk) : name.includes(sdk);
		})
		.sort((a, b) => b.mtime - a.mtime)[0]?.name;
}

function withoutBuilding(args, file) {
	if (!file) return [...args.slice(0, -1), '-parallel-testing-enabled', 'NO', 'test-without-building'];
	const result = ['-xctestrun', file];
	// -xctestrun replaces project, scheme and test plan. The selected destination and test filters still apply.
	for (let i = 0; i < args.length - 1; ++i) {
		if (args[i] === '-destination' || args[i] === '-resultBundlePath') result.push(args[i], args[++i]);
		else if (args[i].startsWith('-only-testing:')) result.push(args[i]);
	}
	return [...result, '-parallel-testing-enabled', 'NO', 'test-without-building'];
}

function attachConfig({ name, program, adapterPath, cwd, sourceMap }) {
	return {
		type: 'lldb-dap', request: 'attach', name, program, waitFor: true,
		preRunCommands: ['target list'],
		...(adapterPath ? { debugAdapterExecutable: adapterPath } : {}),
		cwd, ...(sourceMap.length > 0 ? { sourceMap } : {}),
	};
}

module.exports = { chooseHost, pickXctestrun, withoutBuilding, attachConfig, privateRun };
