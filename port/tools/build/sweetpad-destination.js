'use strict';

// SweetPad's status items update for both workspaceState and pinned settings.
// Read the managers, since a status label has no stable scheme or device ID.
function share(vscode, item, manager, scheme, observeBuilds) {
	const extension = vscode.extensions.getExtension('rscode.xcode');
	if (!extension || !vscode.workspace.isTrusted) return item;

	const reports = observeBuilds?.(vscode, manager);
	let command, text = '', selection, api, subscription, workspace, disposed = false;
	function sync(explicit = false, schemes) {
		if (disposed || !selection || !manager || !api?.syncBuildSelection || !vscode.workspace.isTrusted) return;
		const value = scheme ? { scheme: manager.getDefaultSchemeForBuild() }
			: { destination: manager.getSelectedXcodeDestinationForBuild() };
		if (explicit) value.explicit = true;
		if (manager.workspaceState) {
			const pinned = vscode.workspace.getConfiguration?.('sweetpad.build').get('xcodeWorkspacePath');
			if (!pinned) value.workspacePath = manager.workspaceState.get('build.xcodeWorkspacePath');
			if (scheme) {
				const root = manager.workspaceContext?.root ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
				const path = pinned && root ? require('node:path').resolve(root, pinned) : value.workspacePath;
				value.configuration = manager.workspaceState.get('build.xcodeConfigurationByScheme')?.[path]?.[value.scheme];
				if (schemes) value.schemes = schemes.map(item => item.name);
			}
		}
		Promise.resolve(api.syncBuildSelection(value)).catch(error => console.error(error));
	}
	// Re-selecting the same simulator in SweetPad also replaces a Mac override.
	// A status text refresh alone must preserve it.
	const changes = manager?.emitter;
	const listeners = scheme ? {
		defaultSchemeForBuildUpdated: () => sync(true),
		refreshSchemesCompleted: schemes => sync(false, schemes),
		defaultConfigurationForBuildUpdated: () => sync(),
	} : { xcodeDestinationForBuildUpdated: () => sync(true) };
	for (const [event, listener] of Object.entries(listeners)) changes?.on(event, listener);
	function render() {
		if (disposed) return;
		const mac = !scheme && selection?.mac;
		const label = !scheme && selection?.label;
		const placeholder = !scheme && /(?:^|\s)(?:[a-z]+(?:simulator|device)-)?[a-f0-9-]{20,}$/i.test(text);
		item.command = selection ? (scheme ? 'rscode.xcode.chooseScheme' : 'rscode.xcode.chooseDestination') : command;
		item.text = mac === 'macCatalyst' ? '$(device-desktop) Mac Catalyst'
			: mac === 'macOS' ? '$(device-desktop) My Mac'
			: label ? '$(sweetpad-device-mobile-check) ' + label.replaceAll('$(', '\\$(')
			: placeholder ? '$(sweetpad-device-mobile-question) Choose Destination' : text;
	}

	extension.activate().then(exports => {
		if (disposed) return;
		api = exports;
		// The scheme menu lists every workspace of the window. Both values are stored before SweetPad writes bsp.json.
		if (scheme && manager?.workspaceState) {
			workspace = api?.shareWorkspace?.(async (path, name) => {
				manager.workspaceState.update('build.xcodeWorkspacePath', path);
				await manager.persistSchemeForBuild(name);
				manager.refreshSchemes?.();
			});
		}
		subscription = api?.observeDestination?.(current => {
			const opened = !selection && current;
			selection = current;
			render();
			if (opened) sync();
		});
	}).catch(error => console.error(error));

	return {
		set name(value) { item.name = value; },
		set tooltip(value) { item.tooltip = value; },
		set text(value) { text = value; render(); sync(); },
		set command(value) { command = value; render(); },
		show() { item.show(); },
		dispose() {
			disposed = true;
			for (const [event, listener] of Object.entries(listeners)) changes?.off(event, listener);
			subscription?.dispose();
			workspace?.dispose();
			reports?.dispose();
			item.dispose();
		},
	};
}

module.exports = (vscode, item, manager) => share(vscode, item, manager, false);
module.exports.scheme = (vscode, item, manager, observeBuilds) => share(vscode, item, manager, true, observeBuilds);
