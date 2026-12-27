import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dockMenuPlist, dockMenuSource } from './dock-menu.ts';

const root = join(import.meta.dir, '../../..');
const plugin = readFileSync(join(root, dockMenuSource), 'utf8');
const app = readFileSync(join(root, 'native/crates/app/src/workbench/menubar/dock.rs'), 'utf8');

/** The title and bundle of each tool, in the order of the source. */
const tools = (source: string, entry: RegExp) => [...source.matchAll(entry)].map(([, title, bundle]) => [title, bundle]);

test('the Dock menu has the same tools whether the app runs or not', () => {
	const running = tools(app, /\("([^"]+)", "([^"]+\.app)"\)/g);
	expect(running.length).toBe(10);
	expect(tools(plugin, /@\[@"([^"]+)", @"([^"]+\.app)"\]/g)).toEqual(running);
	for (const folder of ['Contents/Applications', 'Contents/Developer/Applications']) {
		expect(app).toContain(`"${folder}"`);
		expect(plugin).toContain(`@"${folder}"`);
	}
});

test('the plug-in names a class that its source has', () => {
	const { NSPrincipalClass, CFBundleIdentifier } = dockMenuPlist('com.example.app', '1.2.3');
	expect(plugin).toContain(`@implementation ${NSPrincipalClass}\n`);
	expect(CFBundleIdentifier).toBe('com.example.app.dock-menu');
});
