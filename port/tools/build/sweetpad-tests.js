// SweetPad's test controller, while the port's own "Xcode Tests" does not show the same tests: in an Xcode project the
// setting rscode.xcode.tests decides which one exists. fetch-builtin-extensions copies this file beside SweetPad's bundle
// and makes its testing manager take the controller from here.
'use strict';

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
	const updateVisibility = hidden => {
		if (hidden) {
			real?.dispose();
			real = undefined;
		} else if (!real) {
			show();
		}
	};
	// Follow the actual Xcode controller, including projects created after activation.
	let observer;
	const choose = async () => {
		const current = ++turn;
		observer?.dispose();
		observer = undefined;
		try {
			// Even without the extension, wait until the manager has assigned its controller.
			const extension = vscode.workspace.isTrusted ? vscode.extensions.getExtension('rscode.xcode') : undefined;
			const api = await extension?.activate();
			if (current !== turn) return;
			if (api?.observeTests) {
				observer = api.observeTests(updateVisibility);
				return;
			}
		} catch (error) {
			console.error(error);
		}
		if (current === turn) updateVisibility(false);
	};
	const subscriptions = [vscode.extensions.onDidChange(choose)];
	if (!vscode.workspace.isTrusted) subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(choose));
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
			observer?.dispose();
			subscriptions.forEach(subscription => subscription.dispose());
			real?.dispose();
			real = undefined;
		},
	};
};
