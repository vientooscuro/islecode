// Journey of the Swift, Objective-C and Xcode extensions against a workspace copy of a port/fixtures/swift fixture
// (port/tools/extensions/swift-journey). One `ok|FAIL <step>: <detail>` line per step; throws if any failed.
// JOURNEY_SUITE=package|objc|ios picks the suite; without it the workspace decides (ios never by itself: it is slow).
const { existsSync } = require('node:fs');
const { vscode, failures, report } = require('./lib');

exports.run = async () => {
	const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
	if (!root) throw new Error('no workspace folder');
	const suite = process.env.JOURNEY_SUITE || (existsSync(`${root}/Package.swift`) ? 'package' : existsSync(`${root}/Makefile`) ? 'objc' : '');
	if (!['package', 'objc', 'ios'].includes(suite)) throw new Error(`unknown suite "${suite}"`);
	try {
		await require(`./suites/${suite}`).run();
	} catch (error) {
		report('FAIL', `suite ${suite}`, error);
	}
	console.log(`journey ${suite}: ${failures.length} failed${failures.length ? ` (${failures.join('; ')})` : ''}`);
	if (failures.length) throw new Error(`${failures.length} journey steps failed`);
};
