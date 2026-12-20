import { expect, mock, test } from 'bun:test';
import { rmSync, writeFileSync } from 'node:fs';
import { workCopy } from './helpers';
import { state, reset, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

test('duplicate workspace folder names keep enough project path to distinguish the target', () => {
	reset();
	try {
		const { projectLabel } = require('../target-settings');
		state.folders = ['/workspace/First/ios', '/workspace/Second/ios', '/workspace/Sample'];
		expect(projectLabel('/workspace/First/ios/App.xcodeproj')).toBe('First/ios/App.xcodeproj');
		expect(projectLabel('/workspace/Second/ios/App.xcodeproj')).toBe('Second/ios/App.xcodeproj');
		expect(projectLabel('/workspace/Sample/App.xcodeproj')).toBe('Sample/App.xcodeproj');
	} finally {
		reset();
	}
});

test('settings and signing open targets only inside their own trusted project and preserve each panel', async () => {
	reset();
	const first = workCopy({ plain: true });
	const other = workCopy({ plain: true });
	try {
		state.folders = [first.dir, other.dir];
		const env = { context: { extensionUri: vscode.Uri.file('/extension') } };
		require('../target-settings').register(env);
		require('../signing').register(env);
		const open = (project: any) => state.registered.get('rscode.xcode.targetSettings')!({ type: 'target', project, target: { name: 'GroupsApp' } });
		await open(first.model());
		const settings = state.panels[0];
		await settings.receive({ type: 'ready' });
		const model = settings.posted.at(-1);
		expect(model.project).toContain('GroupsApp.xcodeproj');
		expect(model.targets).toContain('GroupsKit');
		await open(other.model());
		const second = state.panels[1];
		await second.receive({ type: 'ready' });
		expect(second.posted.at(-1).project).not.toEqual(model.project);
		await settings.receive({ type: 'switchTarget', target: 'GroupsKit', project: other.xcodeproj });
		const kit = state.panels[2];
		await kit.receive({ type: 'ready' });
		expect(kit.posted.at(-1).project).toEqual(model.project);
		expect(kit.posted.at(-1).target.name).toBe('GroupsKit');
		await kit.receive({ type: 'openSigning' });
		const signing = state.panels[3];
		await signing.receive({ type: 'ready' });
		expect(signing.posted.at(-1)).toMatchObject({ state: { target: 'GroupsKit', project: model.project, targets: model.targets } });
		expect(signing.posted.at(-1).profiles).toBeUndefined();
		expect(signing.iconPath.fsPath).not.toEqual(kit.iconPath.fsPath);
		await signing.receive({ type: 'openSettings' });
		expect(kit.revealed).toBe(1);
		await signing.receive({ type: 'switchTarget', target: 'GroupsApp' });
		expect(state.panels[4].type).toBe('rscode.xcode.signing');
		await state.panels[4].receive({ type: 'openSettings' });
		expect(settings.revealed).toBe(1);
		expect(second.revealed).toBeUndefined();
		await settings.receive({ type: 'switchTarget', target: '../Outside' });
		await signing.receive({ type: 'switchTarget', target: null });
		writeFileSync(first.file, first.text().replaceAll('GroupsAppTests', 'AnotherTarget'));
		await settings.receive({ type: 'switchTarget', target: 'GroupsAppTests' });
		state.trusted = false;
		await settings.receive({ type: 'switchTarget', target: 'AnotherTarget' });
		await signing.receive({ type: 'openSettings' });
		expect(kit.revealed).toBe(1);
		state.trusted = true;
		state.folders = [other.dir];
		await signing.receive({ type: 'switchTarget', target: 'AnotherTarget' });
		expect(state.panels).toHaveLength(5);
		expect(state.executed).toEqual([]);
	} finally {
		for (const panel of state.panels) for (const dispose of panel.disposeHandlers) dispose();
		for (const copy of [first, other]) rmSync(copy.dir, { recursive: true, force: true });
		reset();
	}
});
