'use strict';
const vscode = require('vscode');
const { open } = require('./scheme-editor');
const { projectEditor } = require('./project');

exports.activate = context => {
	context.subscriptions.push(vscode.commands.registerCommand('rscode.schemes.edit', async resource => {
		const { workspace, window, ConfigurationTarget } = vscode;
		if (!workspace.isTrusted) return;
		const uri = resource instanceof vscode.Uri ? resource : window.activeTextEditor?.document.uri;
		const folders = workspace.workspaceFolders ?? [];
		const folder = resource?.folder ? folders.find(f => f.uri.fsPath === resource.folder)
			: (uri && workspace.getWorkspaceFolder(uri)) ?? (folders.length === 1 ? folders[0] : await window.showWorkspaceFolderPick());
		if (!folder) return;
		const workspaceFile = workspace.workspaceFile?.toString();
		const adapter = projectEditor(folder.name, folder.uri.toString(), section => {
			if (workspace.workspaceFile?.toString() !== workspaceFile || !workspace.workspaceFolders?.some(f => f.uri.toString() === folder.uri.toString())) {
				throw new Error('The workspace changed. Reopen Edit Scheme.');
			}
			const config = workspace.getConfiguration(section, folder.uri);
			const property = section === 'launch' ? 'configurations' : 'tasks';
			const inspected = config.inspect(property);
			const target = workspaceFile ? ConfigurationTarget.WorkspaceFolder : ConfigurationTarget.Workspace;
			return {
				target, items: (workspaceFile ? inspected?.workspaceFolderValue : inspected?.workspaceValue) ?? [],
				update: items => config.update(property, items, target),
			};
		});
		if (resource?.folder) {
			const launch = adapter.actions.find(action => action.id.startsWith('launch') && (resource.name ? action.label === resource.name : action.icon === 'add'));
			adapter.active = launch?.id;
		}
		open({ context }, adapter);
	}));
};
