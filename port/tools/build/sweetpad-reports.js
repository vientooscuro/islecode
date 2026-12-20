// SweetPad's build manager emits xcodebuild lines separately from the process it launches.
// A replacement task may start before the previous task releases its lock.
'use strict';

const actions = new Map([['build', 'build'], ['clean', 'clean'], ['test', 'test'], ['launch', 'run'], ['resolve-deps', 'resolve']]);

module.exports = (vscode, manager) => {
	const extension = vscode.extensions.getExtension('rscode.xcode');
	if (!extension || !vscode.workspace.isTrusted) return;
	let api, disposed = false, subscription, stopProgress;
	const pending = [];
	const start = ({ command, scheme, configuration }) => {
		const action = actions.get(command);
		const destination = manager.destinations?.getSelectedXcodeDestinationForBuild?.();
		const job = { scheme };
		pending.push(job);
		if (!action || !vscode.workspace.isTrusted) return;
		// SweetPad announces the session before registering its task. stopScheme
		// terminates every matching execution, including a previous one still closing.
		const executions = () => vscode.tasks.taskExecutions.filter(({ task }) =>
			task.definition.lockId === 'sweetpad.build' && task.definition.metadata?.scheme === scheme);
		const previous = new WeakSet(executions());
		job.trace = api?.beginSweetPadBuild?.({
			action, scheme, configuration, destination,
			cancel: () => {
				if (pending.length !== 1 || pending[0] !== job || !vscode.workspace.isTrusted || !manager.isSchemeRunning(scheme)) return false;
				const running = executions();
				if (running.length !== 1 || previous.has(running[0])) return false;
				return manager.stopScheme(scheme);
			},
		});
	};
	const line = ({ line, diagnostic }) => {
		// No task ID on a line. Never attribute interleaved output to the wrong scheme.
		if (pending.length !== 1 || !vscode.workspace.isTrusted) return;
		const { trace } = pending[0];
		if (typeof line === 'string') trace?.line(line);
		if (diagnostic) trace?.diagnostic(diagnostic);
	};
	const end = ({ scheme, status }) => {
		const index = pending.findIndex(job => job.scheme === scheme);
		if (index < 0) return;
		const [job] = pending.splice(index, 1);
		job.trace?.finish({ code: status === 'succeeded' ? 0 : status === 'failed' ? 1 : null, aborted: status === 'cancelled' });
	};
	extension.activate().then(active => {
		if (disposed) return;
		api = active;
		subscription = api?.observeBuildProducts?.(async options => {
			if (!vscode.workspace.isTrusted || disposed) return;
			await require('./sweetpad-build.js')(options, options.derivedDataPath, true);
			if (!disposed && vscode.workspace.getConfiguration('sweetpad.build').get('autoRestartSwiftLSP') !== false) {
				await vscode.commands.executeCommand('swift.restartLSPServer');
			}
		});
		stopProgress = require('./sweetpad-progress.js').observe(manager, scheme => {
			if (!vscode.workspace.isTrusted || disposed) return;
			const jobs = pending.filter(job => job.scheme === scheme);
			if (jobs.length !== 1) return;
			const [job] = jobs;
			return { trace: job.trace, current: () => !disposed && vscode.workspace.isTrusted && pending.includes(job) };
		});
		manager.on('buildSessionStarted', start);
		manager.on('buildLogLine', line);
		manager.on('buildSessionEnded', end);
	}).catch(error => console.error(error));
	return {
		dispose() {
			disposed = true;
			subscription?.dispose();
			stopProgress?.();
			manager.off('buildSessionStarted', start);
			manager.off('buildLogLine', line);
			manager.off('buildSessionEnded', end);
			for (const job of pending.splice(0)) job.trace?.finish({ code: null, aborted: true });
		},
	};
};
