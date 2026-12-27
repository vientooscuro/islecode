import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The value of the app's `NSDockTilePlugIn` key: the bundle's name in Contents/PlugIns. */
export const dockMenuBundle = 'DockMenu.docktileplugin';

export const dockMenuSource = 'port/macos/dock-menu/DockMenu.m';

/** Info.plist of the plug-in, which the Dock loads by its principal class. */
export function dockMenuPlist(appIdentifier: string, version: string) {
	return {
		CFBundleDevelopmentRegion: 'en',
		CFBundleExecutable: 'DockMenu',
		CFBundleIdentifier: `${appIdentifier}.dock-menu`,
		CFBundleInfoDictionaryVersion: '6.0',
		CFBundleName: 'DockMenu',
		CFBundlePackageType: 'BNDL',
		CFBundleShortVersionString: version,
		CFBundleSupportedPlatforms: ['MacOSX'],
		CFBundleVersion: version,
		LSMinimumSystemVersion: '13.0',
		NSPrincipalClass: 'RSCodeDockTilePlugIn',
	};
}

/** Builds the menu the Dock shows while the app does not run into the app's Contents. */
export async function buildDockMenu(contents: string, arch: 'arm64' | 'x86_64', appIdentifier: string, version: string) {
	const plugin = join(contents, 'PlugIns', dockMenuBundle, 'Contents');
	mkdirSync(join(plugin, 'MacOS'), { recursive: true });
	await Bun.$`xcrun --sdk macosx clang -bundle -fobjc-arc -framework AppKit -arch ${arch} -mmacosx-version-min=13.0 -O2 ${dockMenuSource} -o ${join(plugin, 'MacOS/DockMenu')}`;
	const json = join(plugin, 'Info.plist.json');
	writeFileSync(json, JSON.stringify(dockMenuPlist(appIdentifier, version)));
	await Bun.$`plutil -convert xml1 -o ${join(plugin, 'Info.plist')} ${json} && rm ${json}`;
}
