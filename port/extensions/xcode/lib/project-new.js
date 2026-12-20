'use strict';
// New Project: a project file with the project-level settings of a new Xcode project, then one target from a template.
// The skeleton is written with the same text editor as every other edit, so the file has Xcode's layout from the start.
const path = require('node:path');
const { Doc } = require('./pbxtext');
const { load } = require('./pbxproj');
const { addTarget, checkName, PlanError } = require('./target-new');
const { byId } = require('./target-templates');

const posix = path.posix;
const WARNINGS = ['CLANG_ANALYZER_NONNULL', 'CLANG_ANALYZER_NUMBER_OBJECT_CONVERSION', 'CLANG_WARN_BLOCK_CAPTURE_AUTORELEASING', 'CLANG_WARN_BOOL_CONVERSION', 'CLANG_WARN_COMMA', 'CLANG_WARN_CONSTANT_CONVERSION', 'CLANG_WARN_DEPRECATED_OBJC_IMPLEMENTATIONS', 'CLANG_WARN_EMPTY_BODY', 'CLANG_WARN_ENUM_CONVERSION', 'CLANG_WARN_INFINITE_RECURSION', 'CLANG_WARN_INT_CONVERSION', 'CLANG_WARN_NON_LITERAL_NULL_CONVERSION', 'CLANG_WARN_OBJC_IMPLICIT_RETAIN_SELF', 'CLANG_WARN_OBJC_LITERAL_CONVERSION', 'CLANG_WARN_RANGE_LOOP_ANALYSIS', 'CLANG_WARN_STRICT_PROTOTYPES', 'CLANG_WARN_SUSPICIOUS_MOVE', 'CLANG_WARN_UNREACHABLE_CODE', 'CLANG_WARN__DUPLICATE_METHOD_MATCH', 'GCC_WARN_64_TO_32_BIT_CONVERSION', 'GCC_WARN_UNDECLARED_SELECTOR', 'GCC_WARN_UNUSED_FUNCTION', 'GCC_WARN_UNUSED_VARIABLE'];
const PLATFORMS = { iOS: { SDKROOT: 'iphoneos', IPHONEOS_DEPLOYMENT_TARGET: '17.0' }, macOS: { SDKROOT: 'macosx', MACOSX_DEPLOYMENT_TARGET: '14.0' } };

function projectSettings(platform, debug) {
	return {
		ALWAYS_SEARCH_USER_PATHS: 'NO',
		...Object.fromEntries(WARNINGS.filter(key => key.startsWith('CLANG')).map(key => [key, 'YES'])),
		CLANG_CXX_LANGUAGE_STANDARD: 'gnu++20',
		CLANG_ENABLE_MODULES: 'YES',
		CLANG_ENABLE_OBJC_ARC: 'YES',
		CLANG_ENABLE_OBJC_WEAK: 'YES',
		CLANG_WARN_DIRECT_OBJC_ISA_USAGE: 'YES_ERROR',
		CLANG_WARN_OBJC_ROOT_CLASS: 'YES_ERROR',
		CLANG_WARN_UNGUARDED_AVAILABILITY: 'YES_AGGRESSIVE',
		COPY_PHASE_STRIP: 'NO',
		DEBUG_INFORMATION_FORMAT: debug ? 'dwarf' : 'dwarf-with-dsym',
		ENABLE_NS_ASSERTIONS: debug ? undefined : 'NO',
		ENABLE_STRICT_OBJC_MSGSEND: 'YES',
		ENABLE_TESTABILITY: debug ? 'YES' : undefined,
		GCC_C_LANGUAGE_STANDARD: 'gnu17',
		GCC_NO_COMMON_BLOCKS: 'YES',
		GCC_OPTIMIZATION_LEVEL: debug ? '0' : undefined,
		GCC_PREPROCESSOR_DEFINITIONS: debug ? ['$(inherited)', 'DEBUG=1'] : undefined,
		...Object.fromEntries(WARNINGS.filter(key => key.startsWith('GCC')).map(key => [key, 'YES'])),
		GCC_WARN_ABOUT_RETURN_TYPE: 'YES_ERROR',
		GCC_WARN_UNINITIALIZED_AUTOS: 'YES_AGGRESSIVE',
		MTL_ENABLE_DEBUG_INFO: debug ? 'INCLUDE_SOURCE' : 'NO',
		MTL_FAST_MATH: 'YES',
		ONLY_ACTIVE_ARCH: debug ? 'YES' : undefined,
		PRODUCT_NAME: '$(TARGET_NAME)',
		SWIFT_ACTIVE_COMPILATION_CONDITIONS: debug ? '$(inherited) DEBUG' : undefined,
		SWIFT_COMPILATION_MODE: debug ? undefined : 'wholemodule',
		SWIFT_OPTIMIZATION_LEVEL: debug ? '-Onone' : undefined,
		SWIFT_VERSION: '5.0',
		CODE_SIGN_STYLE: 'Automatic',
		...PLATFORMS[platform],
	};
}

/**
 * The text of a new project and the files of its first target. `name` is the project and the target; `organization` the
 * reverse-domain prefix of the bundle id. Returns { text, files, dirs, scheme }.
 */
function newProject({ name, template, organization, projectFolder }) {
	const spec = byId(template);
	if (!spec || !(spec.kind === 'app' || spec.kind === 'framework' || spec.kind === 'tool')) {
		throw new PlanError('A new project starts from an app, a framework or a command line tool.');
	}
	if (!/^[A-Za-z][A-Za-z0-9._-]{0,63}$/.test(name ?? '')) {
		throw new PlanError('A project name uses letters, digits, dots, dashes and underscores, and starts with a letter.');
	}
	if (organization && !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*$/.test(organization)) {
		throw new PlanError('An organization identifier looks like com.example.');
	}
	const platform = spec.platforms?.[0] ?? (spec.kind === 'tool' ? 'macOS' : 'iOS');
	const doc = new Doc('// !$*UTF8*$!\n{\n\tarchiveVersion = 1;\n\tclasses = {\n\t};\n\tobjectVersion = 77;\n\tobjects = {\n\t};\n\trootObject = ROOT;\n}\n');
	const labels = new Map();
	const id = role => doc.id(`${name}:project:${role}`);
	const [rootId, mainId, productsId, listId, debugId, releaseId] = ['root', 'main', 'products', 'list', 'debug', 'release'].map(id);
	labels.set(rootId, 'Project object');
	labels.set(productsId, 'Products');
	labels.set(listId, `Build configuration list for PBXProject "${name}"`);
	labels.set(debugId, 'Debug');
	labels.set(releaseId, 'Release');
	const clean = settings => Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
	doc.addObject(debugId, { isa: 'XCBuildConfiguration', buildSettings: clean(projectSettings(platform, true)), name: 'Debug' }, labels);
	doc.addObject(releaseId, { isa: 'XCBuildConfiguration', buildSettings: clean(projectSettings(platform, false)), name: 'Release' }, labels);
	doc.addObject(listId, { isa: 'XCConfigurationList', buildConfigurations: [debugId, releaseId], defaultConfigurationIsVisible: '0', defaultConfigurationName: 'Release' }, labels);
	doc.addObject(mainId, { isa: 'PBXGroup', children: [productsId], sourceTree: '<group>' }, labels);
	doc.addObject(productsId, { isa: 'PBXGroup', children: [], name: 'Products', sourceTree: '<group>' }, labels);
	doc.addObject(rootId, {
		isa: 'PBXProject',
		attributes: { BuildIndependentTargetsInParallel: '1', LastSwiftUpdateCheck: '2700', LastUpgradeCheck: '2700' },
		buildConfigurationList: listId,
		developmentRegion: 'en',
		hasScannedForEncodings: '0',
		knownRegions: ['en', 'Base'],
		mainGroup: mainId,
		minimizedProjectReferenceProxies: '1',
		preferredProjectObjectVersion: '77',
		productRefGroup: productsId,
		projectDirPath: '',
		projectRoot: '',
		targets: [],
	}, labels);
	const skeleton = doc.text.replace('rootObject = ROOT;', `rootObject = ${rootId} /* Project object */;`);
	const xcodeproj = posix.join(projectFolder, `${name}.xcodeproj`);
	const project = load(skeleton, xcodeproj);
	checkName(project, name);
	const bundleId = `${organization || 'com.example'}.${name.replace(/[^A-Za-z0-9-]/g, '-')}`;
	const added = addTarget(project, template, { name, layout: 'synced', bundleId });
	return { ...added, xcodeproj };
}

module.exports = { newProject };
