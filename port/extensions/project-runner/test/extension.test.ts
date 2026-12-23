import { expect, mock, test } from 'bun:test';
import { editor } from './fake';
import manifest from '../package.json';

const host = editor();
const registered: string[] = [];
mock.module('vscode', () => ({
	...host.vscode,
	commands: { registerCommand: (id: string) => (registered.push(id), { dispose() {} }) },
	debug: {
		registerDebugConfigurationProvider: (type: string) => (registered.push(type), { dispose() {} }),
		registerDebugAdapterDescriptorFactory: (type: string) => (registered.push(type), { dispose() {} }),
	},
}));

test('activation only registers, on request', () => {
	require('../extension').activate(host.context);
	expect(registered).toEqual(['rscode.projects.build', 'rscode.projects.stop', '_isle.projects.buildCommand', 'rscode-project', 'rscode-project']);
	expect(manifest.activationEvents).toEqual(['onCommand:rscode.projects.build', 'onCommand:rscode.projects.stop', 'onCommand:_isle.projects.buildCommand', 'onDebugResolve:rscode-project']);
	expect(manifest.contributes.menus.commandPalette.map(item => item.when)).toEqual(['false', 'false']);
});
