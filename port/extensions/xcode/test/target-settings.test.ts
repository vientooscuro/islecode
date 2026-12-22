import { beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CLI, workCopy } from './helpers';
import { state, reset, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});
beforeEach(reset);

function setup() {
	const w = workCopy();
	const extension = mkdtempSync(join(tmpdir(), 'xc-ext-'));
	mkdirSync(join(extension, 'cli'));
	symlinkSync(CLI!, join(extension, 'cli', 'sweetpad'));
	state.sweetpad = { extensionPath: extension, isActive: true };
	state.folders = [w.dir];
	state.answer = (_k: string, _t: string, buttons: string[]) => (buttons.includes('Edit Anyway') ? 'Edit Anyway' : undefined);
	const env: any = { containers: [{ kind: 'project', path: w.xcodeproj, name: 'GroupsApp' }], running: new Set(), output: { appendLine() {} }, root: w.dir, context: { extensionUri: { fsPath: '/ext' } } };
	require('../target-settings').register(env);
	const target = w.model().targets.find((t: any) => t.name === 'GroupsApp');
	return { w, env, element: { type: 'target', project: w.model(), target } };
}

describe.skipIf(!CLI)('the Target Settings panel on a copy of the fixture', () => {
	test('opens one panel per target with a strict policy, and answers ready with the state', async () => {
		const { element } = setup();
		await state.registered.get('rscode.xcode.targetSettings')!(element);
		await state.registered.get('rscode.xcode.targetSettings')!(element);
		expect(state.panels.length).toBe(1);
		expect(state.panels[0].revealed).toBe(1);
		const html = state.panels[0].webview.html;
		expect(html).toContain("default-src 'none'");
		expect(html).not.toContain('unsafe-inline');
		await state.panels[0].receive({ type: 'ready' });
		const posted = state.panels[0].posted.findLast((m: any) => m.type === 'state');
		expect(posted.type).toBe('state');
		expect(posted.fields.find((f: any) => f.id === 'bundleId').value).toBe('dev.rscode.groups.app');
	});

	test('a field edited in the page is written to the project and read back', async () => {
		const { w, element } = setup();
		await state.registered.get('rscode.xcode.targetSettings')!(element);
		await state.panels[0].receive({ type: 'setField', id: 'bundleId', value: 'dev.rscode.groups.edited' });
		const target = w.model().targets.find((t: any) => t.name === 'GroupsApp');
		expect(w.model().configurations(target.id).map((c: any) => c.settings.PRODUCT_BUNDLE_IDENTIFIER)).toEqual(['dev.rscode.groups.edited', 'dev.rscode.groups.edited']);
		expect(state.panels[0].posted.findLast((m: any) => m.type === 'state').fields.find((f: any) => f.id === 'bundleId').value).toBe('dev.rscode.groups.edited');
	});

	test('a capability creates an entitlements file in the workspace, named in the target', async () => {
		const { w, element } = setup();
		await state.registered.get('rscode.xcode.targetSettings')!(element);
		await state.panels[0].receive({ type: 'setCapability', id: 'push', enabled: true, values: [] });
		expect(require('node:fs').readFileSync(join(w.dir, 'GroupsApp/GroupsApp.entitlements'), 'utf8')).toContain('<key>aps-environment</key>');
		expect(w.text()).toContain('CODE_SIGN_ENTITLEMENTS = GroupsApp/GroupsApp.entitlements');
	});

	test('a message the page should not send is refused', async () => {
		const { w, element } = setup();
		await state.registered.get('rscode.xcode.targetSettings')!(element);
		const before = w.text();
		await state.panels[0].receive({ type: 'setField', id: 'bundleId', value: 'bad id' });
		await state.panels[0].receive({ type: '__proto__' });
		expect(w.text()).toBe(before);
		expect(state.panels[0].posted.filter((m: any) => m.type === 'notice').length).toBe(2);
	});

	test('untrusted: no panel', async () => {
		const { element } = setup();
		state.trusted = false;
		await state.registered.get('rscode.xcode.targetSettings')!(element);
		expect(state.panels.length).toBe(0);
	});

	test('Remove Package Dependency removes a package after confirmation', async () => {
		const { w } = setup();
		const pkg = w.model().packages[0];
		state.answer = (_k: string, _t: string, buttons: string[]) => buttons.find(b => b === 'Remove Package' || b === 'Edit Anyway');
		await state.registered.get('rscode.xcode.removePackageDependency')!({ type: 'package', project: w.model(), pkg });
		expect(w.model().packages.some((p: any) => p.name === 'Helpers')).toBe(false);
		void writeFileSync;
	});
});
