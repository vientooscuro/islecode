import { expect, test } from 'bun:test';

const controllerOf = require('./sweetpad-tests.js');
const { containersFrom } = require('../../extensions/xcode/lib/project');

/** SweetPad's testing manager, as its bundle has it: one item per open Swift file. */
class Manager {
	controller: any;
	scans = 0;
	constructor(vscode: any) {
		this.controller = controllerOf(vscode, this);
	}
	start(vscode: any) {
		vscode.workspace.textDocuments.forEach((document: any) => this.updateTestItems(document));
		this.controller.createRunProfile('Run', 1, () => { }, true);
	}
	updateTestItems(document: string) {
		this.scans++;
		for (const [id] of this.controller.items) {
			if (id === document) {
				this.controller.items.delete(id);
			}
		}
		this.controller.items.add(this.controller.createTestItem(document, document));
	}
}

async function window({ files = ['/w/App.xcodeproj/project.pbxproj'], tests = true as boolean | undefined, port = true, activate = async () => { } } = {}) {
	const shown = new Set<any>();
	const listeners: Record<string, (event?: any) => void> = {};
	const on = (name: string) => (listener: any) => (listeners[name] = listener, { dispose: () => delete listeners[name] });
	const state = { tests, port, activated: 0, project: containersFrom(files).length > 0 };
	const active = () => state.project && state.tests !== false;
	const api = {
		observeTests(listener: (active: boolean) => void) {
			listener(active());
			return on('tests')(listener);
		},
	};
	const vscode = {
		extensions: {
			getExtension: (id: string) => id === 'rscode.xcode' && state.port ? { activate: async () => { state.activated++; await activate(); return api; } } : undefined,
			onDidChange: on('extensions'),
		},
		workspace: {
			isTrusted: true,
			textDocuments: ['a.swift', 'b.swift'],
		},
		tests: {
			createTestController(id: string, label: string) {
				const items = new Map<string, any>();
				const controller = {
					id, label, profiles: [] as string[], runs: 0,
					items: { add: (item: any) => items.set(item.id, item), delete: (id: string) => items.delete(id), [Symbol.iterator]: () => items[Symbol.iterator]() },
					createTestItem: (id: string) => ({ id }),
					createRunProfile: (name: string) => controller.profiles.push(name),
					createTestRun: () => ({ end: () => controller.runs++ }),
					dispose: () => shown.delete(controller),
				};
				shown.add(controller);
				return controller;
			},
		},
	};
	const manager = new Manager(vscode);
	manager.start(vscode);
	// The port's activation completes asynchronously.
	const settle = () => Bun.sleep(0);
	await settle();
	return {
		manager, state, listeners, vscode,
		set: async (tests: boolean) => { state.tests = tests; listeners.tests(active()); await settle(); },
		project: (present: boolean) => { state.project = present; listeners.tests(active()); },
		trees: () => [...shown].map(({ id, label, profiles, items }) => ({ id, label, profiles, items: [...items].map(([id]: any) => id) })),
	};
}
const sweetpad = { id: 'sweetpad', label: 'SweetPad', profiles: ['Run'], items: ['a.swift', 'b.swift'] };

test("in an Xcode project the port's tests are the only ones, and no document is scanned for SweetPad's", async () => {
	for (const files of [['/w/App.xcodeproj/project.pbxproj'], ['/w/App.xcworkspace/contents.xcworkspacedata']]) {
		const { trees, manager, state } = await window({ files });
		manager.updateTestItems('a.swift');
		expect([trees(), manager.scans, state.activated]).toEqual([[], 0, 1]);
		expect([...manager.controller.items]).toEqual([]);
	}
});

test("SweetPad's tests stay where the port shows none", async () => {
	expect((await window({ tests: false })).trees()).toEqual([sweetpad]);
	expect((await window({ port: false })).trees()).toEqual([sweetpad]);
	// A Swift package, and a dependency's project.
	for (const files of [[], ['/w/Pods/Pods.xcodeproj/project.pbxproj']]) {
		expect((await window({ files })).trees()).toEqual([sweetpad]);
	}
	expect((await window({ activate: async () => { throw new Error('failed'); } })).trees()).toEqual([sweetpad]);
});

test('adding and removing the first project switches the live test controller without reloading', async () => {
	const { project, trees, state, manager } = await window({ files: [] });
	expect(trees()).toEqual([sweetpad]);
	project(true);
	expect(trees()).toEqual([]);
	project(false);
	expect(trees()).toEqual([sweetpad]);
	expect(state.activated).toBe(1);
	manager.controller.dispose();
	expect(trees()).toEqual([]);
});

test('a change of the setting switches the tree in the open window', async () => {
	const { set, trees, manager } = await window();
	await set(false);
	expect(trees()).toEqual([sweetpad]);
	await set(false);
	expect(trees()).toEqual([sweetpad]);
	await set(true);
	expect(trees()).toEqual([]);
	expect([...manager.controller.items]).toEqual([]);
	await set(false);
	expect(trees()).toEqual([sweetpad]);
});

test("SweetPad's test command runs with and without its tree", async () => {
	const { set, manager } = await window();
	const run = () => {
		const run = manager.controller.createTestRun({ include: [] });
		run.started?.({});
		run.end();
	};
	expect(run).not.toThrow();
	await set(false);
	expect(run).not.toThrow();
});

test('nothing is shown after SweetPad is disposed, even by an activation that ends later', async () => {
	const { manager, listeners, trees, vscode } = await window({ tests: false });
	manager.controller.dispose();
	expect([trees(), Object.keys(listeners)]).toEqual([[], []]);
	const late = new Manager(vscode);
	late.controller.dispose();
	await Bun.sleep(0);
	expect(trees()).toEqual([]);
});
