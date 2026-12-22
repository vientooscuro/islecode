// Run as the workbench does it: a noDebug session of the RunAdapter. A failed launch request is shown unless it says not to.
import { state } from './vscode-mock';

export async function run(env: any, config: Record<string, unknown> = {}) {
	// Required late: the test file mocks vscode first.
	const { RunAdapter } = require('../run-adapter');
	const adapter = new RunAdapter(env, { configuration: { type: 'rscode-xcode', request: 'launch', noDebug: true, ...config } });
	const messages: any[] = [];
	adapter.onDidSendMessage((message: any) => {
		messages.push(message);
		if (message.success === false && message.body.error?.showUser) state.messages.push(message.message);
	});
	adapter.handleMessage({ seq: 1, type: 'request', command: 'launch' });
	await adapter.running;
	adapter.dispose();
	return messages;
}
