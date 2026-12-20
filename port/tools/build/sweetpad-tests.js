// SweetPad's test controller, while the port's own "Xcode Tests" does not show the same tests: in an Xcode project the
// setting rscode.xcode.tests decides which one exists. fetch-builtin-extensions copies this file beside SweetPad's bundle
// and makes its testing manager take the controller from here.
'use strict';
const { join } = require('node:path');

const EXCLUDE = '**/{Pods,.build,Carthage,DerivedData,SourcePackages,node_modules}/**';

/** Whether the port's extension shows this window's tests: it looks for the project the same way. */
async function portShowsTests({ extensions, workspace }) {
	const extension = extensions.getExtension('rscode.xcode');
	if (!extension || workspace.getConfiguration('rscode.xcode').get('tests') === false) {
		return false;
	}
	const { ACTIVATION_GLOBS, containersFrom } = require(join(extension.extensionPath, 'lib/project.js'));
	const files = await workspace.findFiles(`{${ACTIVATION_GLOBS.join(',')}}`, EXCLUDE, 200);
	if (containersFrom(files.map(file => file.fsPath)).length === 0) {
		return false;
	}
	// A project generated after the window opened has not activated it.
	await extension.activate();
	return true;
}

/** The results of a command's run while there is no controller to show them. */
const noRun = new Proxy({}, { get: () => () => { } });

/** What `manager` (SweetPad's) uses of a TestController. Without `real` it has no tests and reads no document. */
module.exports = (vscode, manager) => {
	const profiles = [];
	let real;
	let turn = 0;

	const update = manager.updateTestItems;
	manager.updateTestItems = document => {
		if (real) {
			update.call(manager, document);
		}
	};
	const show = () => {
		real = vscode.tests.createTestController('sweetpad', 'SweetPad');
		profiles.forEach(profile => real.createRunProfile(...profile));
		vscode.workspace.textDocuments.forEach(manager.updateTestItems);
	};
	const choose = async () => {
		const current = ++turn;
		const hidden = await portShowsTests(vscode).catch(error => {
			console.error(error);
			return false;
		});
		if (current !== turn) {
			return;
		}
		if (hidden) {
			real?.dispose();
			real = undefined;
		} else if (!real) {
			show();
		}
	};
	const subscriptions = [
		vscode.workspace.onDidChangeConfiguration(event => event.affectsConfiguration('rscode.xcode.tests') && choose()),
		vscode.extensions.onDidChange(choose),
	];
	choose();

	return {
		get items() {
			return real?.items ?? [];
		},
		createTestItem: (...item) => real.createTestItem(...item),
		createRunProfile(...profile) {
			profiles.push(profile);
			real?.createRunProfile(...profile);
		},
		createTestRun: request => real?.createTestRun(request) ?? noRun,
		dispose() {
			turn++;
			subscriptions.forEach(subscription => subscription.dispose());
			real?.dispose();
			real = undefined;
		},
	};
};
