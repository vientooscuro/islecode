'use strict';

const { randomUUID } = require('node:crypto');

// The workbench holds one reply while idle. No public extension command accepts transactions.
async function open({ vscode, worker, actions, item, text, args, connection }) {
	const parameters = JSON.parse(args || '{}');
	if (!parameters || Array.isArray(parameters) || typeof parameters !== 'object') throw Error('Expected JSON view arguments.');
	if (text !== undefined && !text.trim()) throw Error('Enter FunQL to open the draft.');
	const session = randomUUID();
	const command = '_isle.ozma.userView';
	const invoke = payload => vscode.commands.executeCommand(command, { ...payload, session });
	const title = item.schema + '.' + item.name + ' · ' + connection + (text ? ' · Draft' : '');
	let disposed = false, finish;
	const closed = new Promise(resolve => { finish = resolve; });
	function dispose() {
		if (disposed) return;
		disposed = true;
		worker.off('message', receive);
		finish();
		void invoke({ closed: true }).then(undefined, () => {});
	}
	function dispatch(operation) {
		if (disposed) return;
		if (!operation || !vscode.workspace.isTrusted) return dispose();
		worker.postMessage({ type: 'userView', session, item, text, args: parameters, language: vscode.env.language, operation });
	}
	async function receive(data) {
		if (disposed || data.session !== session) return;
		try {
			dispatch(await invoke(data));
		} catch (error) {
			dispose();
			void vscode.window.showErrorMessage(error.message);
		}
	}
	const initial = await invoke({ open: true, title, actions, schema: item.schema, args: parameters });
	worker.on('message', receive);
	dispatch(initial);
	return { dispose, closed, disconnect: () => invoke({ disconnect: true }) };
}

module.exports = { open };
