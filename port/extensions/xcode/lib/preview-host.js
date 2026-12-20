'use strict';
// A package has no app to launch. Link its library into a private UIKit app for the lifetime of a preview session.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { insideWorkspace } = require('./safe');
const { newProject } = require('./project-new');
const { Doc } = require('./pbxtext');
const { load } = require('./pbxproj');
const { forNewTarget } = require('./target-schemes');
const simctl = require('./simctl');

const HOST = 'RSPreviewHost';
const MINIMUM_IOS = '17.0';
// UIKit's implicit UIApplicationDelegate.main enters through UIKit itself. Start the private host with the kit's delegate directly.
const ENTRY_POINT = `import UIKit

@main enum PreviewApplication {
    @MainActor static func main() {
        _ = UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, "RSPreviewHostDelegate")
    }
}
`;
const within = (file, dir) => file === dir || file.startsWith(dir + '/');

async function packageRoot(file, folders) {
	if (path.extname(file) === '.swift' && await insideWorkspace(file, folders) && (await fs.stat(file)).isFile()) {
		for (let dir = path.dirname(file); dir !== '/' && await insideWorkspace(dir, folders); dir = path.dirname(dir)) {
			const manifest = await fs.lstat(path.join(dir, 'Package.swift')).catch(() => undefined);
			if (manifest?.isFile()) {
				return dir;
			}
		}
	}
	throw new Error('Open a Swift source file from a local Swift package in the workspace.');
}

async function readManifest(root, runner, signal) {
	// Even dump-package creates .build and .swiftpm/xcode. Let SwiftPM choose its versioned manifest in a copy.
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'rspm-'));
	try {
		const cwd = path.join(scratch, path.basename(root));
		await fs.mkdir(cwd);
		for (const entry of await fs.readdir(root, { withFileTypes: true })) {
			if (entry.isFile() && /^Package(?:@swift-\d+(?:\.\d+){0,2})?\.swift$/.test(entry.name)) {
				await fs.copyFile(path.join(root, entry.name), path.join(cwd, entry.name));
			}
		}
		signal?.throwIfAborted();
		const result = await runner.capture('xcrun', ['swift', 'package', 'dump-package'], { cwd });
		signal?.throwIfAborted();
		if (result.code !== 0) {
			throw new Error(`Could not read Package.swift: ${result.stderr.trim().slice(0, 1024)}`);
		}
		let manifest;
		try {
			manifest = JSON.parse(result.stdout);
		} catch {
			throw new Error('Swift did not return a valid package manifest.');
		}
		if (!Array.isArray(manifest?.targets) || !Array.isArray(manifest.products) || !Array.isArray(manifest.platforms)) {
			throw new Error('Invalid Swift package manifest.');
		}
		return manifest;
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}

function contains(target, root, file) {
	if (!file || target.type !== 'regular') {
		return false;
	}
	const paths = target.path === undefined ? ['Sources', 'Source', 'src', 'srcs'].map(dir => path.join(dir, target.name)) : [target.path];
	return paths.some(relative => {
		const dir = path.resolve(root, relative);
		const matches = item => within(file, path.resolve(dir, item));
		return within(dir, root) && within(file, dir) && !target.exclude?.some(matches) && (!target.sources || target.sources.some(matches));
	});
}

// A library can expose a target that depends on a second, internal target containing the preview.
function libraries(manifest, root, file) {
	const targets = new Map(manifest.targets.map(target => [target.name, target]));
	const result = [];
	for (const product of manifest.products) {
		if (!['automatic', 'static', 'dynamic'].includes(product?.type?.library?.[0]) || !Array.isArray(product.targets) ||
			typeof product.name !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N} ._+-]*$/u.test(product.name)) {
			continue;
		}
		const linked = new Set(product.targets);
		for (const name of linked) {
			for (const dep of targets.get(name)?.dependencies ?? []) {
				const local = dep.target?.[0] ?? dep.byName?.[0];
				if (targets.has(local)) {
					linked.add(local);
				}
			}
		}
		const sources = [...linked].map(name => targets.get(name)).filter(Boolean);
		const includesFile = candidate => sources.some(target => contains(target, root, candidate));
		if (includesFile(file)) {
			result.push({ label: product.name, includesFile });
		}
	}
	return result;
}

function version(text) {
	if (!/^\d{1,2}(?:\.\d{1,2}){0,2}$/.test(text)) {
		throw new Error('The iOS deployment target is invalid.');
	}
	const [major, minor = 0, patch = 0] = text.split('.').map(Number);
	return major * 10000 + minor * 100 + patch;
}

async function selection({ file, folders, runner, signal, preferred, pick }) {
	signal?.throwIfAborted();
	const root = await packageRoot(file, folders);
	const manifest = await readManifest(root, runner, signal);
	const ios = manifest.platforms.find(platform => platform.platformName === 'ios');
	if (manifest.platforms.length && !ios) {
		throw new Error('Choose a Swift package that supports iOS.');
	}
	const minimum = ios && version(ios.version) > version(MINIMUM_IOS) ? ios.version : MINIMUM_IOS;
	const products = libraries(manifest, root, file);
	if (!products.length) {
		throw new Error('No iOS library product in Package.swift includes this file.');
	}
	const product = products.length === 1 ? products[0] : await pick(products, 'Choose Swift Package Library');
	if (!product) {
		return undefined;
	}
	signal?.throwIfAborted();
	const result = await runner.capture('xcrun', simctl.listArgs());
	signal?.throwIfAborted();
	if (result.code !== 0) {
		throw new Error('Could not list iOS simulators.');
	}
	const devices = simctl.parseDevices(result.stdout).filter(device => device.platform === 'iOS' && version(device.runtime.slice(4)) >= version(minimum));
	if (!devices.length) {
		throw new Error(`Install an iOS ${minimum} or later simulator to preview this library.`);
	}
	const choices = devices.sort((a, b) => (b.state === 'Booted') - (a.state === 'Booted')).map(device => ({
		label: device.name, description: device.runtime, destination: simctl.toDestination(device),
	}));
	const current = preferred?.type === 'iOSSimulator' && choices.find(item => item.destination.id === preferred.id);
	const choice = current || await pick(choices, 'Choose iOS Simulator');
	signal?.throwIfAborted();
	if (!choice) {
		return undefined;
	}
	return {
		scheme: HOST, configuration: 'Debug', destination: choice.destination, packageProduct: product.label, includesFile: product.includesFile,
		createHost: folder => createHost(folder, root, product.label, minimum),
	};
}

async function createHost(folder, root, productName, minimum) {
	const made = newProject({ name: HOST, template: 'iosAppUIKit', organization: 'dev.rscode', projectFolder: folder });
	const doc = new Doc(made.text);
	const projectId = doc.parsed.value.rootObject;
	const targetId = made.scheme.targetId;
	const target = doc.objects[targetId];
	const phase = target.buildPhases.find(id => doc.objects[id].isa === 'PBXFrameworksBuildPhase');
	const local = doc.id('local package');
	const product = doc.id('library product');
	const linked = doc.id('linked library');
	const labels = new Map();
	const relativePath = path.relative(await fs.realpath(folder), await fs.realpath(root));
	doc.addObject(local, { isa: 'XCLocalSwiftPackageReference', relativePath }, labels);
	doc.addObject(product, { isa: 'XCSwiftPackageProductDependency', productName }, labels);
	doc.addObject(linked, { isa: 'PBXBuildFile', productRef: product }, labels);
	doc.ensureKey(projectId, [], 'packageReferences', '()');
	doc.listAdd(projectId, ['packageReferences'], local);
	doc.listAdd(targetId, ['packageProductDependencies'], product);
	doc.listAdd(phase, ['files'], linked);
	const debug = doc.objects[target.buildConfigurationList].buildConfigurations.find(id => doc.objects[id].name === 'Debug');
	// No source in the host names a user type. Keep even unreferenced Swift conformance records for the kit.
	doc.dictAdd(debug, ['buildSettings'], 'DEAD_CODE_STRIPPING', 'NO');
	doc.dictAdd(debug, ['buildSettings'], 'OTHER_LDFLAGS', '"$(inherited) -all_load"');
	doc.dictAdd(debug, ['buildSettings'], 'SUPPORTED_PLATFORMS', 'iphonesimulator');
	doc.dictAdd(debug, ['buildSettings'], 'IPHONEOS_DEPLOYMENT_TARGET', minimum);
	const schemes = await forNewTarget({ project: load(doc.text, made.xcodeproj), scheme: made.scheme, read: async () => undefined });
	for (const file of [{ path: path.join(made.xcodeproj, 'project.pbxproj'), content: doc.text }, ...made.files, ...schemes]) {
		await fs.mkdir(path.dirname(file.path), { recursive: true });
		const content = path.basename(file.path) === 'AppDelegate.swift' ? ENTRY_POINT : file.content;
		await fs.writeFile(file.path, content, { flag: 'wx' });
	}
	return { kind: 'project', path: made.xcodeproj };
}

module.exports = { selection };
