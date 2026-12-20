'use strict';

// SweetPad owns this one status item and still names simulators and devices. It has
// no destination for the Catalyst variant of a scheme.
module.exports = (vscode, item) => {
	const extension = vscode.extensions.getExtension('rscode.xcode');
	if (!extension || !vscode.workspace.isTrusted) return item;

	let command, text = '', selection, subscription, disposed = false;
	function render() {
		if (disposed) return;
		const mac = selection?.mac;
		item.command = selection ? 'rscode.xcode.chooseDestination' : command;
		item.text = mac === 'macCatalyst' ? '$(device-desktop) Mac Catalyst'
			: mac === 'macOS' ? '$(device-desktop) My Mac' : text;
	}

	extension.activate().then(api => {
		if (disposed) return;
		subscription = api?.observeDestination?.(current => {
			selection = current;
			render();
		});
	}).catch(error => console.error(error));

	return {
		set name(value) { item.name = value; },
		set tooltip(value) { item.tooltip = value; },
		set text(value) { text = value; render(); },
		set command(value) { command = value; render(); },
		show() { item.show(); },
		dispose() {
			disposed = true;
			subscription?.dispose();
			item.dispose();
		},
	};
};
