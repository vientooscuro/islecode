import { expect, mock, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);

test('Swift module lookups use the current project cache for classic and synchronized sources', async () => {
	reset();
	// The boundary check resolves real paths.
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'api-targets-')));
	const project = root + '/GroupsApp.xcodeproj';
	mkdirSync(project);
	cpSync(import.meta.dir + '/fixtures/pbx/groups.pbxproj', project + '/project.pbxproj');
	state.folders = [{ uri: { fsPath: root } }];
	let reads = 0;
	const projects = require('../lib/project-cache').createCache(() => {
		reads++;
		return readFile(project + '/project.pbxproj', 'utf8');
	});
	const api = require('../api').create({ projects, containers: [{ kind: 'project', path: project }] });
	const targets = (name: string, path = project) => api.targetsForFile(root + '/' + name, path);
	const app = await targets('App/GroupsApp.swift');
	const kit = await targets('Kit/Kit.swift');
	const tests = await targets('Tests/ItemTests.swift');
	expect([app.length, kit.length, tests.length]).toEqual([1, 1, 1]);
	expect(new Set([...app, ...kit, ...tests]).size).toBe(3);
	expect(await targets('Tests/ItemTests.swift', root + '/Another.xcodeproj')).toEqual([]);
	expect(await targets('Unknown.swift')).toEqual([]);
	expect(reads).toBe(1);
	// A synchronized folder needs no entry for its file, which may be gone or not written yet.
	expect(await api.membership(root + '/Kit/Later.swift', project)).toEqual({ targets: kit, members: kit, synced: true });
	expect(await api.membership(root + '/App/GroupsApp.swift', project)).toEqual({ targets: app, members: app, synced: false });
	projects.invalidate(project);
	expect(await targets('App/GroupsApp.swift')).toEqual(app);
	expect(reads).toBe(2);
	try {
		state.trusted = false;
		expect(await targets('App/GroupsApp.swift')).toEqual([]);
	} finally {
		reset();
		rmSync(root, { recursive: true });
	}
});
