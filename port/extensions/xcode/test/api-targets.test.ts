import { expect, mock, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

test('Swift module lookups use the current project cache for classic and synchronized sources', async () => {
	reset();
	const project = '/w/GroupsApp.xcodeproj';
	let reads = 0;
	const projects = require('../lib/project-cache').createCache(() => {
		reads++;
		return readFile(import.meta.dir + '/fixtures/pbx/groups.pbxproj', 'utf8');
	});
	const api = require('../api').create({ projects, containers: [{ kind: 'project', path: project }] });
	const targets = (name: string, path = project) => api.targetsForFile('/w/' + name, path);
	const app = await targets('App/GroupsApp.swift');
	const kit = await targets('Kit/Kit.swift');
	const tests = await targets('Tests/ItemTests.swift');
	expect([app.length, kit.length, tests.length]).toEqual([1, 1, 1]);
	expect(new Set([...app, ...kit, ...tests]).size).toBe(3);
	expect(await targets('Tests/ItemTests.swift', '/w/Another.xcodeproj')).toEqual([]);
	expect(await targets('Unknown.swift')).toEqual([]);
	expect(reads).toBe(1);
	projects.invalidate(project);
	expect(await targets('App/GroupsApp.swift')).toEqual(app);
	expect(reads).toBe(2);
	try {
		state.trusted = false;
		expect(await targets('App/GroupsApp.swift')).toEqual([]);
	} finally {
		reset();
	}
});
