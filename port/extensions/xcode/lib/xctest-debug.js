'use strict';
// Debugging a test on a simulator. xcodebuild starts the test host itself, so there is no pid to attach to before it
// runs: lldb-dap waits for a process of the host's name (`waitFor`) while `test-without-building` runs, and the host
// stops at launch until the session continues. Tried on a simulator with an app-hosted unit test.

function testTargets(json) {
	const direct = Object.entries(json).filter(([name, value]) => !name.startsWith('__') && value && typeof value === 'object' && !Array.isArray(value)).map(([, value]) => value);
	return [...direct, ...(json.TestConfigurations ?? []).flatMap(configuration => configuration.TestTargets ?? [])];
}

// The host of the first app-hosted bundle of an .xctestrun, or why there is none to wait for.
function chooseHost(text, productsDir) {
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		return { error: 'The xctestrun file could not be read.' };
	}
	const targets = testTargets(json);
	const hosted = targets.find(target => target.IsAppHostedTestBundle && target.TestHostPath);
	if (!hosted) {
		return { error: targets.some(target => target.IsUITestBundle) ? 'Debugging UI tests is not supported yet: the runner app is not the code under test.' : 'The tests have no test host, and debugging hostless tests is not supported yet.' };
	}
	const root = hosted.TestHostPath.replace('__TESTROOT__', productsDir);
	const process = hosted.ProcessNamesForCrashReportCollection?.[0] ?? root.split('/').at(-1).replace(/\.app$/, '');
	return { process, program: `${root}/${process}` };
}

function pickXctestrun(files, scheme) {
	return files
		.filter(file => file.name.endsWith('.xctestrun') && (file.name.startsWith(`${scheme}_`) || file.name === `${scheme}.xctestrun`))
		.sort((a, b) => b.mtime - a.mtime)[0]?.name;
}

const withoutBuilding = args => [...args.slice(0, -1), 'test-without-building'];

function attachConfig({ name, program, adapterPath, cwd, sourceMap }) {
	return { type: 'lldb-dap', request: 'attach', name, program, waitFor: true, ...(adapterPath ? { debugAdapterExecutable: adapterPath } : {}), cwd, ...(sourceMap.length > 0 ? { sourceMap } : {}) };
}

module.exports = { chooseHost, pickXctestrun, withoutBuilding, attachConfig };
