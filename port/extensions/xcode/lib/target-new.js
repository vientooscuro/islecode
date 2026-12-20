'use strict';
// New Target: the objects of a target, its files and the host's embed phase and dependency, written as text edits of
// project.pbxproj (lib/pbxtext.js). Pure: it takes the text and returns the new text and the files to write.
const path = require('node:path');
const { Doc } = require('./pbxtext');
const { byId, moduleName, plist } = require('./target-templates');

const posix = path.posix;
const PRODUCT = {
	application: { ext: 'app', type: 'wrapper.application' },
	'application.on-demand-install-capable': { ext: 'app', type: 'wrapper.application' },
	'app-extension': { ext: 'appex', type: 'wrapper.app-extension' },
	'extensionkit-extension': { ext: 'appex', type: 'wrapper.app-extension' },
	'bundle.unit-test': { ext: 'xctest', type: 'wrapper.cfbundle' },
	'bundle.ui-testing': { ext: 'xctest', type: 'wrapper.cfbundle' },
	framework: { ext: 'framework', type: 'wrapper.framework' },
	'library.static': { prefix: 'lib', ext: 'a', type: 'archive.ar' },
	tool: { ext: '', type: 'compiled.mach-o.executable' },
};
const EMBED = {
	plugins: { name: 'Embed Foundation Extensions', spec: '13', dstPath: '', attributes: ['RemoveHeadersOnCopy'] },
	extensionkit: { name: 'Embed ExtensionKit Extensions', spec: '16', dstPath: '$(EXTENSIONS_FOLDER_PATH)', attributes: ['RemoveHeadersOnCopy'] },
	appclips: { name: 'Embed App Clips', spec: '16', dstPath: '$(CONTENTS_FOLDER_PATH)/AppClips', attributes: ['RemoveHeadersOnCopy'] },
	watch: { name: 'Embed Watch Content', spec: '16', dstPath: '$(CONTENTS_FOLDER_PATH)/Watch', attributes: ['RemoveHeadersOnCopy'] },
	framework: { name: 'Embed Frameworks', spec: '10', dstPath: '', attributes: ['CodeSignOnCopy', 'RemoveHeadersOnCopy'] },
};
const TYPES = { swift: 'sourcecode.swift', plist: 'text.plist.xml', entitlements: 'text.plist.entitlements', m: 'sourcecode.c.objc', h: 'sourcecode.c.h' };
const SDK = { iphoneos: 'iOS', macosx: 'macOS', watchos: 'watchOS', appletvos: 'tvOS', xros: 'visionOS' };
const DEPLOYMENT = { iOS: 'IPHONEOS_DEPLOYMENT_TARGET', macOS: 'MACOSX_DEPLOYMENT_TARGET', watchOS: 'WATCHOS_DEPLOYMENT_TARGET' };
const CARRIED = ['CODE_SIGN_STYLE', 'DEVELOPMENT_TEAM', 'SWIFT_VERSION', 'MARKETING_VERSION', 'CURRENT_PROJECT_VERSION', 'TARGETED_DEVICE_FAMILY', ...Object.values(DEPLOYMENT)];
const RUNPATH = ['$(inherited)', '@executable_path/Frameworks'];

class PlanError extends Error {}

function checkName(project, name) {
	if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(name) || name.endsWith('.') || name.includes('..')) {
		throw new PlanError('A target name uses letters, digits, spaces, dots, dashes and underscores, and starts with a letter or a digit.');
	}
	if (project.targets.some(target => target.name === name)) {
		throw new PlanError(`The project has a target named ${name}.`);
	}
}

const nativeTargets = project => project.targets.filter(target => target.isa === 'PBXNativeTarget');

/** What a new target takes from its host and the project: platform, team, signing, versions, bundle id. */
function inherit(project, host) {
	const own = host ? project.configurations(host.id) : [];
	const shared = project.configurations();
	const pick = (key, configName) => own.find(config => config.name === configName)?.settings[key] ?? shared.find(config => config.name === configName)?.settings[key];
	const sdk = pick('SDKROOT', own[0]?.name ?? shared[0]?.name);
	return { platform: SDK[sdk] ?? 'iOS', pick, configurations: (own.length > 0 ? own : shared).map(config => config.name), carried: configName => Object.fromEntries(CARRIED.map(key => [key, own.find(config => config.name === configName)?.settings[key]]).filter(([, value]) => value !== undefined)) };
}

const bundleSuffix = name => name.replace(/[^A-Za-z0-9-]/g, '') || 'Target';

function productFile(template, name) {
	const spec = PRODUCT[template.productType];
	return `${spec.prefix ?? ''}${name}${spec.ext ? `.${spec.ext}` : ''}`;
}

function settingsFor(template, ctx) {
	const { name, module, host, bundleId, platform, hostProduct } = ctx;
	const base = { PRODUCT_NAME: '$(TARGET_NAME)', PRODUCT_BUNDLE_IDENTIFIER: bundleId };
	switch (template.kind) {
		case 'test':
			Object.assign(base, { GENERATE_INFOPLIST_FILE: 'YES', MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1', SWIFT_EMIT_LOC_STRINGS: 'NO', PRODUCT_NAME: '$(TARGET_NAME)' });
			if (template.productType === 'bundle.ui-testing') {
				base.TEST_TARGET_NAME = host.name;
			} else if (host && hostProduct.ext === 'app') {
				const exe = platform === 'macOS' ? `${hostProduct.base}.app/Contents/MacOS/${hostProduct.base}` : `${hostProduct.base}.app/${hostProduct.base}`;
				Object.assign(base, { BUNDLE_LOADER: '$(TEST_HOST)', TEST_HOST: `$(BUILT_PRODUCTS_DIR)/${exe}` });
			}
			break;
		case 'framework':
			Object.assign(base, { DEFINES_MODULE: 'YES', DYLIB_COMPATIBILITY_VERSION: '1', DYLIB_CURRENT_VERSION: '1', DYLIB_INSTALL_NAME_BASE: '@rpath', GENERATE_INFOPLIST_FILE: 'YES', INSTALL_PATH: '$(LOCAL_LIBRARY_DIR)/Frameworks', LD_RUNPATH_SEARCH_PATHS: [...RUNPATH, '@loader_path/Frameworks'], MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1', SKIP_INSTALL: 'YES', SWIFT_EMIT_LOC_STRINGS: 'YES', PRODUCT_NAME: '$(TARGET_NAME:c99extidentifier)' });
			break;
		case 'staticLibrary':
			Object.assign(base, { DEFINES_MODULE: 'YES', EXECUTABLE_PREFIX: 'lib', SKIP_INSTALL: 'YES', SWIFT_EMIT_LOC_STRINGS: 'YES' });
			break;
		case 'extension':
			Object.assign(base, { GENERATE_INFOPLIST_FILE: 'YES', INFOPLIST_FILE: `${name}/Info.plist`, INFOPLIST_KEY_CFBundleDisplayName: name, INFOPLIST_KEY_NSHumanReadableCopyright: '', LD_RUNPATH_SEARCH_PATHS: [...RUNPATH, '@executable_path/../../Frameworks'], MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1', SKIP_INSTALL: 'YES', SWIFT_EMIT_LOC_STRINGS: 'YES' });
			break;
		case 'appClip':
			Object.assign(base, { CODE_SIGN_ENTITLEMENTS: `${name}/${name}.entitlements`, GENERATE_INFOPLIST_FILE: 'YES', INFOPLIST_KEY_UIApplicationSceneManifest_Generation: 'YES', INFOPLIST_KEY_UILaunchScreen_Generation: 'YES', LD_RUNPATH_SEARCH_PATHS: RUNPATH, MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1', SWIFT_ACTIVE_COMPILATION_CONDITIONS: ['$(inherited)', 'APPCLIP'], SWIFT_EMIT_LOC_STRINGS: 'YES', TARGETED_DEVICE_FAMILY: '1' });
			break;
		case 'watchApp':
			Object.assign(base, { GENERATE_INFOPLIST_FILE: 'YES', INFOPLIST_KEY_UISupportedInterfaceOrientations: 'UIInterfaceOrientationPortrait', INFOPLIST_KEY_WKCompanionAppBundleIdentifier: host.bundleId, INFOPLIST_KEY_WKRunsIndependentlyOfCompanionApp: 'NO', LD_RUNPATH_SEARCH_PATHS: RUNPATH, MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1', SDKROOT: 'watchos', SUPPORTED_PLATFORMS: 'watchos watchsimulator', SWIFT_EMIT_LOC_STRINGS: 'YES', TARGETED_DEVICE_FAMILY: '4', WATCHOS_DEPLOYMENT_TARGET: '10.0' });
			break;
		case 'app':
			Object.assign(base, { GENERATE_INFOPLIST_FILE: 'YES', MARKETING_VERSION: '1.0', CURRENT_PROJECT_VERSION: '1', SWIFT_EMIT_LOC_STRINGS: 'YES', ...(platform === 'macOS' ? { ENABLE_HARDENED_RUNTIME: 'YES', INFOPLIST_KEY_NSHumanReadableCopyright: '', LD_RUNPATH_SEARCH_PATHS: ['$(inherited)', '@executable_path/../Frameworks'] } : { INFOPLIST_KEY_UIApplicationSceneManifest_Generation: 'YES', INFOPLIST_KEY_UILaunchScreen_Generation: 'YES', INFOPLIST_KEY_UISupportedInterfaceOrientations: 'UIInterfaceOrientationPortrait UIInterfaceOrientationLandscapeLeft UIInterfaceOrientationLandscapeRight', LD_RUNPATH_SEARCH_PATHS: RUNPATH, TARGETED_DEVICE_FAMILY: '1,2' }) });
			break;
		case 'tool':
			Object.assign(base, { CODE_SIGN_STYLE: 'Automatic', ENABLE_HARDENED_RUNTIME: 'YES', MACOSX_DEPLOYMENT_TARGET: '14.0', SDKROOT: 'macosx', SUPPORTED_PLATFORMS: 'macosx', SWIFT_EMIT_LOC_STRINGS: 'NO' });
			break;
		default:
			break;
	}
	void module;
	return base;
}

/**
 * Adds a target of `templateId` to the project text. `options`: name, host (a target name or none), layout ('synced' or
 * 'classic', the project's own when absent), bundleId. Returns { text, files, scheme, notice }.
 */
function addTarget(project, templateId, options) {
	const template = byId(templateId);
	if (!template) {
		throw new PlanError(`Unknown template ${templateId}.`);
	}
	const { name } = options;
	checkName(project, name);
	if (posix.relative(project.dir, posix.join(project.dir, name)).startsWith('..')) {
		throw new PlanError('The target name is not a folder name.');
	}
	const host = options.host ? nativeTargets(project).find(target => target.name === options.host) : undefined;
	if ((template.needsHost || options.host) && !host) {
		throw new PlanError(`${template.label} needs a host target.`);
	}
	if (host && !template.hosts.some(kind => (kind === 'application' ? host.productType.endsWith('product-type.application') : host.productType.endsWith(kind)))) {
		throw new PlanError(`${template.label} cannot belong to ${host.name}.`);
	}
	const info = inherit(project, host);
	const platform = template.kind === 'tool' ? 'macOS' : template.kind === 'watchApp' ? 'watchOS' : info.platform;
	if (template.platforms && !template.platforms.includes(info.platform)) {
		throw new PlanError(`${template.label} is not available for ${info.platform}.`);
	}
	const synced = (options.layout ?? (project.synced.length > 0 ? 'synced' : 'classic')) === 'synced' && Number(project.root.preferredProjectObjectVersion ?? 0) >= 77;
	const module = moduleName(name);
	const productPath = host && project.objects[project.objects[host.id].productReference]?.path;
	const hostProduct = host && { base: productPath ? posix.parse(productPath).name : host.name, ext: host.productType.endsWith('.framework') ? 'framework' : 'app' };
	const hostBundle = host ? info.pick('PRODUCT_BUNDLE_IDENTIFIER', info.configurations[0]) : undefined;
	const ctxHost = host && { name: host.name, productName: hostProduct.base, bundleId: hostBundle ?? `com.example.${bundleSuffix(host.name)}` };
	const suffix = template.kind === 'watchApp' ? 'watchkitapp' : template.kind === 'appClip' ? 'Clip' : bundleSuffix(name);
	const bundleId = options.bundleId ?? `${ctxHost?.bundleId ?? `com.example.${bundleSuffix(name)}`}${ctxHost && template.kind !== 'tool' ? `.${suffix}` : ''}`;
	if (!/^[A-Za-z0-9.$()_-]+$/.test(bundleId)) {
		throw new PlanError('A bundle identifier uses letters, digits, dots and dashes.');
	}
	const ctx = { name, module, host: ctxHost, bundleId, platform, hostProduct };

	const doc = new Doc(project.text);
	const { rootId } = project;
	const labels = new Map([[rootId, 'Project object']]);
	const id = role => doc.id(`${name}:${role}`);
	const targetId = id('target');
	const configListId = id('configurations');
	const productId = id('product');
	const sourcesId = id('sources');
	const frameworksId = id('frameworks');
	const resourcesId = id('resources');
	labels.set(targetId, name);
	labels.set(productId, productFile(template, name));
	labels.set(sourcesId, 'Sources');
	labels.set(frameworksId, 'Frameworks');
	labels.set(resourcesId, 'Resources');
	labels.set(configListId, `Build configuration list for PBXNativeTarget "${name}"`);
	const hostId = host?.id;
	if (hostId) {
		labels.set(hostId, host.name);
	}

	const files = [];
	const fileDefs = template.files(ctx).map(file => ({ ...file, role: 'source' }));
	if (template.info) {
		fileDefs.push({ rel: 'Info.plist', text: template.info(ctx), role: 'info' });
	}
	if (template.entitlements) {
		fileDefs.push({ rel: `${name}.entitlements`, text: plist(template.entitlements(ctx)), role: 'entitlements' });
	}
	for (const file of fileDefs) {
		files.push({ path: posix.join(project.dir, name, file.rel), content: file.text });
	}

	// Build settings of each configuration.
	const base = settingsFor(template, ctx);
	const configIds = [];
	for (const config of info.configurations) {
		const configId = id(`config:${config}`);
		labels.set(configId, config);
		configIds.push(configId);
		const carried = info.carried(config);
		const settings = { ...carried, ...base };
		if (host && template.embed && template.embed !== 'link') {
			const parentId = info.pick('PRODUCT_BUNDLE_IDENTIFIER', config) || ctxHost.bundleId;
			settings.PRODUCT_BUNDLE_IDENTIFIER = options.bundleId ?? `${parentId}.${suffix}`;
			for (const key of ['MARKETING_VERSION', 'CURRENT_PROJECT_VERSION']) {
				const inherited = info.pick(key, config);
				if (inherited !== undefined) settings[key] = inherited;
			}
			if (template.kind === 'watchApp') {
				settings.INFOPLIST_KEY_WKCompanionAppBundleIdentifier = parentId;
			}
		}
		if (platform !== info.platform) {
			if (!base.TARGETED_DEVICE_FAMILY) delete settings.TARGETED_DEVICE_FAMILY;
			for (const key of Object.values(DEPLOYMENT)) {
				if (key !== DEPLOYMENT[platform] && !(key in base)) {
					delete settings[key];
				}
			}
		}
		if (template.kind === 'tool' && DEPLOYMENT.macOS in settings && !('MACOSX_DEPLOYMENT_TARGET' in info.carried(config))) {
			settings.MACOSX_DEPLOYMENT_TARGET = base.MACOSX_DEPLOYMENT_TARGET;
		}
		doc.addObject(configId, { isa: 'XCBuildConfiguration', buildSettings: settings, name: config }, labels);
	}
	doc.addObject(configListId, { isa: 'XCConfigurationList', buildConfigurations: configIds, defaultConfigurationIsVisible: '0', defaultConfigurationName: project.objects[project.objects[project.rootId].buildConfigurationList]?.defaultConfigurationName ?? info.configurations[0] }, labels);

	// Product, sources and the group or folder that holds them.
	const spec = PRODUCT[template.productType];
	doc.addObject(productId, { isa: 'PBXFileReference', explicitFileType: spec.type, includeInIndex: '0', path: productFile(template, name), sourceTree: 'BUILT_PRODUCTS_DIR' }, labels);
	const phaseIds = [sourcesId, frameworksId, ...(template.kind === 'staticLibrary' || template.kind === 'tool' ? [] : [resourcesId])];
	const sourceBuilds = [];
	const synchronized = [];
	let groupId;
	if (synced) {
		groupId = id('folder');
		labels.set(groupId, name);
		const exceptions = fileDefs.filter(file => file.role !== 'source').map(file => file.rel);
		const setId = exceptions.length > 0 ? id('exceptions') : undefined;
		if (setId) {
			labels.set(setId, `Exceptions for "${name}" folder in "${name}" target`);
			doc.addObject(setId, { isa: 'PBXFileSystemSynchronizedBuildFileExceptionSet', membershipExceptions: exceptions, target: targetId }, new Map([...labels, [targetId, name]]));
		}
		doc.addObject(groupId, { isa: 'PBXFileSystemSynchronizedRootGroup', ...(setId ? { exceptions: [setId] } : {}), path: name, sourceTree: '<group>' }, labels);
		synchronized.push(groupId);
	} else {
		groupId = id('group');
		labels.set(groupId, name);
		const children = [];
		for (const file of fileDefs) {
			const ref = id(`file:${file.rel}`);
			const ext = file.rel.split('.').pop();
			labels.set(ref, file.rel);
			doc.addObject(ref, { isa: 'PBXFileReference', lastKnownFileType: file.role === 'entitlements' ? TYPES.entitlements : (TYPES[ext] ?? 'text'), path: file.rel, sourceTree: '<group>' }, labels);
			children.push(ref);
			if (file.role === 'source' && ext === 'swift') {
				const build = id(`build:${file.rel}`);
				labels.set(build, `${file.rel} in Sources`);
				doc.addObject(build, { isa: 'PBXBuildFile', fileRef: ref }, labels);
				sourceBuilds.push(build);
			}
		}
		doc.addObject(groupId, { isa: 'PBXGroup', children, path: name, sourceTree: '<group>' }, labels);
	}
	doc.addObject(sourcesId, { isa: 'PBXSourcesBuildPhase', buildActionMask: '2147483647', files: sourceBuilds, runOnlyForDeploymentPostprocessing: '0' }, labels);

	// Links to other targets: a test bundle of a framework, or nothing.
	const linkBuilds = [];
	const dependencies = [];
	const dependOn = (target, owner) => {
		const dependencyId = id(`dependency:${owner}`);
		const proxyId = id(`proxy:${owner}`);
		labels.set(dependencyId, 'PBXTargetDependency');
		labels.set(proxyId, 'PBXContainerItemProxy');
		labels.set(target.id, target.name);
		doc.addObject(proxyId, { isa: 'PBXContainerItemProxy', containerPortal: rootId, proxyType: '1', remoteGlobalIDString: target.id, remoteInfo: target.name }, labels);
		doc.addObject(dependencyId, { isa: 'PBXTargetDependency', target: target.id, targetProxy: proxyId }, labels);
		return dependencyId;
	};
	if (template.kind === 'test' && host) {
		dependencies.push(dependOn(host, 'host'));
		if (!host.productType.endsWith('application')) {
			const hostRef = project.objects[host.id].productReference;
			const build = id('link:host');
			labels.set(build, `${path.basename(project.objects[hostRef].path)} in Frameworks`);
			doc.addObject(build, { isa: 'PBXBuildFile', fileRef: hostRef }, labels);
			linkBuilds.push(build);
		}
	}
	doc.addObject(frameworksId, { isa: 'PBXFrameworksBuildPhase', buildActionMask: '2147483647', files: linkBuilds, runOnlyForDeploymentPostprocessing: '0' }, labels);
	if (phaseIds.includes(resourcesId)) {
		doc.addObject(resourcesId, { isa: 'PBXResourcesBuildPhase', buildActionMask: '2147483647', files: [], runOnlyForDeploymentPostprocessing: '0' }, labels);
	}
	doc.addObject(targetId, {
		isa: 'PBXNativeTarget',
		buildConfigurationList: configListId,
		buildPhases: phaseIds,
		buildRules: [],
		dependencies,
		...(synchronized.length > 0 ? { fileSystemSynchronizedGroups: synchronized } : {}),
		name,
		packageProductDependencies: [],
		productName: name,
		productReference: productId,
		productType: `com.apple.product-type.${template.productType}`,
	}, labels);

	// The project: target list, groups, attributes.
	doc.listAdd(rootId, ['targets'], `${targetId} /* ${name} */`);
	doc.listAdd(project.mainGroup, ['children'], `${groupId} /* ${name} */`);
	if (project.root.productRefGroup) {
		doc.listAdd(project.root.productRefGroup, ['children'], `${productId} /* ${productFile(template, name)} */`);
	}
	const style = project.root.attributes?.TargetAttributes?.[hostId]?.ProvisioningStyle ?? info.pick('CODE_SIGN_STYLE', info.configurations[0]);
	const attributes = { ...(style ? { ProvisioningStyle: style === 'Manual' ? 'Manual' : 'Automatic' } : {}), ...(template.kind === 'test' && host ? { TestTargetID: hostId } : {}) };
	if (Object.keys(attributes).length > 0) {
		if (!project.root.attributes) {
			doc.ensureKey(rootId, [], 'attributes', '{}');
		}
		if (!project.root.attributes?.TargetAttributes) {
			doc.ensureKey(rootId, ['attributes'], 'TargetAttributes', '{}');
		}
		doc.dictAdd(rootId, ['attributes', 'TargetAttributes'], targetId, require('./pbxtext').multi(attributes, 4, new Map([[hostId, host?.name]])));
	}

	// The host: dependency, link and embed phase.
	if (host && template.embed) {
		const embed = EMBED[template.embed];
		const hostObject = project.objects[host.id];
		const dependencyId = dependOn({ id: targetId, name }, 'embed');
		doc.listAdd(host.id, ['dependencies'], `${dependencyId} /* PBXTargetDependency */`);
		const productLabel = productFile(template, name);
		if (template.embed === 'framework' || template.embed === 'link') {
			const build = id('link');
			labels.set(build, `${productLabel} in Frameworks`);
			doc.addObject(build, { isa: 'PBXBuildFile', fileRef: productId }, labels);
			const frameworks = (hostObject.buildPhases ?? []).find(phase => project.objects[phase]?.isa === 'PBXFrameworksBuildPhase');
			if (frameworks) {
				doc.listAdd(frameworks, ['files'], `${build} /* ${productLabel} in Frameworks */`);
			} else {
				const phase = id('host:frameworks');
				labels.set(phase, 'Frameworks');
				doc.addObject(phase, { isa: 'PBXFrameworksBuildPhase', buildActionMask: '2147483647', files: [build], runOnlyForDeploymentPostprocessing: '0' }, labels);
				doc.listAdd(host.id, ['buildPhases'], `${phase} /* Frameworks */`);
			}
		}
		if (template.embed !== 'link') {
			const build = id('embed');
			labels.set(build, `${productLabel} in ${embed.name}`);
			doc.addObject(build, { isa: 'PBXBuildFile', fileRef: productId, settings: { ATTRIBUTES: embed.attributes } }, labels);
			const existing = (hostObject.buildPhases ?? []).find(phase => {
				const object = project.objects[phase];
				return object?.isa === 'PBXCopyFilesBuildPhase' && object.name === embed.name && String(object.dstSubfolderSpec) === embed.spec && (object.dstPath ?? '') === embed.dstPath;
			});
			if (existing) {
				doc.listAdd(existing, ['files'], `${build} /* ${productLabel} in ${embed.name} */`);
			} else {
				const phase = id('host:embed');
				labels.set(phase, embed.name);
				doc.addObject(phase, { isa: 'PBXCopyFilesBuildPhase', buildActionMask: '2147483647', dstPath: embed.dstPath, dstSubfolderSpec: embed.spec, files: [build], name: embed.name, runOnlyForDeploymentPostprocessing: '0' }, labels);
				doc.listAdd(host.id, ['buildPhases'], `${phase} /* ${embed.name} */`);
			}
		}
	}
	return {
		text: doc.text,
		files,
		dirs: [posix.join(project.dir, name)],
		notice: template.notice,
		scheme: { targetId, name, product: productFile(template, name), kind: template.kind, hostId, hostName: host?.name, runnable: ['app', 'appClip', 'watchApp', 'tool'].includes(template.kind) },
	};
}

module.exports = { addTarget, PlanError, nativeTargets, inherit, checkName };
