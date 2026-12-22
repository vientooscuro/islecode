'use strict';
// One Target Settings page: builds its state from the project, and turns the page's messages into edits. Everything
// outside (the project, files, the editor, the panel) comes in through `deps`, so it runs without vscode.
const path = require('node:path');
const caps = require('./capabilities');
const plans = require('./settings-plans');
const filePlans = require('./file-plans');
const xml = require('./xmlplist');
const infoPlist = require('./info');
const { layers, effective, rows } = require('./build-settings');
const { readFields, teamIds } = require('./target-fields');
const { productTypeLabel } = require('./pbxproj');
const { projectPath } = require('./safe');
const { validate } = require('./settings-messages');

const posix = path.posix;
const INFO_KEY = /^[A-Za-z][A-Za-z0-9_]*$/;
const generatedInfo = (values, file) => values?.get('GENERATE_INFOPLIST_FILE')?.value === 'YES' || !file;

/** A path build setting (INFOPLIST_FILE, CODE_SIGN_ENTITLEMENTS) as an absolute path; undefined when it needs other variables. */
function settingPath(project, target, value) {
	if (!value) {
		return undefined;
	}
	const text = value.replace(/\$[({]SRCROOT[)}]|\$[({]PROJECT_DIR[)}]/g, project.dir).replace(/\$[({]TARGET_NAME[)}]/g, target.name);
	return text.includes('$(') || text.includes('${') ? undefined : projectPath(text, project.dir);
}

// A name from the project becomes one path segment only if it is plain; anything else gets a fixed name.
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9 _+.-]{0,100}$/;
const segment = name => (SEGMENT.test(name) && !name.includes('..') ? name : 'Target');

function createSession({ targetName, deps }) {
	if (typeof deps.checkPath !== 'function') {
		throw new Error('deps.checkPath is required: every path is checked against the workspace folders');
	}
	const resolved = new Map();
	const post = message => deps.post(message);
	const warn = message => deps.warn(message);
	let revision = 0;
	let snapshot;

	async function context() {
		const project = await deps.project();
		const target = project?.targets.find(candidate => candidate.name === targetName);
		return { project, target };
	}

	// The one gate for every file this session reads or writes: absolute, symlinks resolved, inside the workspace folders.
	const allowed = async file => Boolean(file) && (await deps.checkPath(file)) === true;
	const reading = async file => ((await allowed(file)) ? deps.readText(file) : undefined);
	async function writing(file) {
		if (!(await allowed(file))) {
			throw new Error(`${posix.basename(String(file))} is outside the workspace folders, so it is not edited.`);
		}
	}

	async function xcconfigs(project, target) {
		return deps.xcconfigs(project, target);
	}

	async function docs(project, target, values) {
		const result = { files: {} };
		const entitlements = settingPath(project, target, values.get('CODE_SIGN_ENTITLEMENTS')?.value);
		const info = settingPath(project, target, values.get('INFOPLIST_FILE')?.value);
		for (const [name, file] of [['entitlements', entitlements], ['info', info]]) {
			result.files[name] = file;
			const content = file ? await reading(file) : undefined;
			if (content !== undefined) {
				try {
					const document = xml.parse(content, { track: name === 'info' });
					if (document.root.t !== 'dict') throw new Error('The property list root must be a dictionary.');
					result[name] = document;
				} catch (error) {
					result[`${name}Error`] = error.message;
				}
			}
		}
		return result;
	}

	async function load() {
		const version = ++revision;
		snapshot = undefined;
		const { project, target } = await context();
		if (version !== revision) return;
		if (!target) {
			post({ type: 'gone', message: `${targetName} is no longer in the project.` });
			return;
		}
		const external = await xcconfigs(project, target);
		const configurations = project.configurations(target.id).map(config => config.name);
		const settings = {};
		let first;
		for (const name of configurations) {
			const values = effective(layers(project, target.id, name, external));
			first ??= values;
			settings[name] = rows(values, resolved.get(name), '');
		}
		const files = await docs(project, target, first ?? new Map());
		if (version !== revision) return;
		const file = files.files.info;
		const generated = generatedInfo(first, file);
		const info = { mode: generated ? 'build-settings' : 'file', file: file && posix.relative(project.dir, file), rows: [] };
		if (generated) {
			info.rows = [...(first ?? new Map())].filter(([key]) => key.startsWith('INFOPLIST_KEY_')).map(([key, entry]) => ({ key: key.slice(14), value: entry.value, editable: true })).sort((a, b) => a.key.localeCompare(b.key));
		} else {
			info.revision = version;
			if (files.info) {
				info.rows = infoPlist.rows(files.info.root);
				snapshot = { version, file, project: project.text, doc: files.info };
			} else {
				info.error = files.infoError ?? 'Could not read Info.plist in the workspace folders.';
			}
		}
		post({
			type: 'state',
			target: { name: target.name, productType: productTypeLabel(target.productType) },
			fields: readFields(project, target, external),
			teams: teamIds(project),
			configurations,
			settings,
			resolvedLoaded: [...resolved.keys()],
			packages: project.packages,
			targets: project.targets.filter(entry => entry.isa === 'PBXNativeTarget').map(entry => entry.name),
			capabilities: caps.read({ entitlements: files.entitlements, info: files.info }),
			capabilityFiles: { entitlements: files.files.entitlements && posix.relative(project.dir, files.files.entitlements), info: files.files.info && posix.relative(project.dir, files.files.info), error: files.entitlementsError ?? files.infoError },
			info,
		});
	}

	const accountTeams = async () => post({ type: 'accountTeams', ...(await deps.accountTeams()) });

	// Runs `work` as one guarded edit, then shows the new state.
	async function edit(work, message) {
		const result = await deps.edit(work, message);
		await load();
		return result;
	}

	async function setCapability(message) {
		const { project, target } = await context();
		const external = await xcconfigs(project, target);
		const values = effective(layers(project, target.id, project.configurations(target.id)[0]?.name, external));
		const found = await docs(project, target, values);
		const spec = caps.CAPABILITIES.find(entry => entry.id === message.id);
		if (found.entitlementsError || found.infoError) {
			throw new Error(found.entitlementsError ?? found.infoError);
		}
		const emptyDoc = () => xml.parse(xml.serialize({ root: { t: 'dict', entries: [] } }));
		let entitlementsFile = found.files.entitlements;
		const created = spec?.file === 'entitlements' && !entitlementsFile;
		if (created) {
			const name = segment(target.name);
			entitlementsFile = posix.join(project.dir, name, `${name}.entitlements`);
		}
		// A capability may update one Info.plist key. Keep the source document for the
		// same span edit and stale-file check as the Info tab uses.
		const document = { entitlements: found.entitlements ?? (spec?.file === 'entitlements' ? emptyDoc() : undefined), info: found.info && spec?.file === 'info' ? emptyDoc() : undefined };
		caps.apply(document, message.id, message.enabled, message.values ?? []);
		const result = await edit(async ctx => {
			if (spec.file === 'info') {
				const previous = xml.dictGet(found.info.root, spec.key);
				const value = xml.dictGet(document.info.root, spec.key);
				if (previous && (previous.t !== 'array' || previous.items.some(item => item.t !== 'string'))) throw new Error('Expected an array of strings for Background Modes.');
				if (!previous && !value) return;
				const next = infoPlist.patch(found.info, found.info.root, spec.key, value, !previous);
				await writing(found.files.info);
				await ctx.writeExtra(found.files.info, next, { expected: found.info.text });
				return;
			}
			await writing(entitlementsFile);
			if (created) {
				await writing(posix.dirname(entitlementsFile));
				await deps.ensureDir(posix.dirname(entitlementsFile));
			}
			await ctx.writeExtra(entitlementsFile, xml.serialize(document.entitlements));
			if (created) {
				await plans.setBuildSetting(ctx, { target: target.name, key: 'CODE_SIGN_ENTITLEMENTS', value: posix.relative(project.dir, entitlementsFile) });
				await filePlans.addFiles({ ...ctx, project }, [entitlementsFile], []).catch(() => {});
			}
		}, `Updated ${spec.label} of ${target.name}.`);
		if (result && message.enabled && spec.file === 'entitlements') {
			deps.capabilityChanged?.(target, spec.label);
		}
	}

	async function setInfoKey(project, target, message) {
		const external = await xcconfigs(project, target);
		const values = effective(layers(project, target.id, project.configurations(target.id)[0]?.name, external));
		const file = settingPath(project, target, values.get('INFOPLIST_FILE')?.value);
		if (!generatedInfo(values, file) || !INFO_KEY.test(message.key)) {
			throw new Error(`"${message.key}" is not a generated Info.plist key.`);
		}
		const setting = { target: target.name, key: `INFOPLIST_KEY_${message.key}` };
		await edit(ctx => message.type === 'removeInfoKey' ? plans.unsetBuildSetting(ctx, setting) : plans.setBuildSetting(ctx, { ...setting, value: message.value }), `Updated ${message.key} of ${target.name}.`);
	}

	async function setInfoValue(project, target, message) {
		const shown = snapshot;
		const changed = 'Info.plist or the target changed. Review the latest values and try again.';
		if (!shown || shown.version !== message.revision || !target || shown.project !== project.text) throw new Error(changed);
		const external = await xcconfigs(project, target);
		const values = effective(layers(project, target.id, project.configurations(target.id)[0]?.name, external));
		const file = settingPath(project, target, values.get('INFOPLIST_FILE')?.value);
		if (file !== shown.file || generatedInfo(values, file) || await reading(file) !== shown.doc.text) throw new Error(changed);
		const next = infoPlist.change(shown.doc, message);
		if (next === shown.doc.text) return load();
		await edit(async ctx => {
			await writing(file);
			if (shown !== snapshot || (ctx.before !== undefined && ctx.before !== shown.project)) throw new Error(changed);
			await ctx.writeExtra(file, next, { expected: shown.doc.text });
		}, `Updated Info.plist of ${target.name}.`);
	}

	async function onMessage(raw) {
		const message = validate(raw);
		if (!message) {
			warn('The page sent a message that was not understood.');
			return;
		}
		try {
			const { project, target } = await context();
			if ((message.type === 'setBuildSetting' || message.type === 'unsetBuildSetting') && message.configuration !== null) {
				const owner = message.level === 'target' ? target.id : project.rootId;
				if (!project.configurations(owner).some(config => config.name === message.configuration)) {
					throw new Error(`${message.configuration} is no longer available. Choose a configuration.`);
				}
			}
			switch (message.type) {
				case 'ready':
					await load();
					await accountTeams();
					break;
				case 'setField': {
					const field = readFields(project, target, await xcconfigs(project, target)).find(entry => entry.id === message.id);
					if (!field) {
						throw new Error(`Unknown field ${message.id}.`);
					}
					await edit(ctx => plans.setField(ctx, target, field, message.value), `Updated ${field.label} of ${target.name}.`);
					break;
				}
				case 'setBuildSetting':
					await edit(ctx => plans.setBuildSetting(ctx, { target: message.level === 'target' ? target.name : undefined, configuration: message.configuration ?? undefined, key: message.key, value: message.value }), `Set ${message.key}.`);
					break;
				case 'unsetBuildSetting':
					await edit(ctx => plans.unsetBuildSetting(ctx, { target: message.level === 'target' ? target.name : undefined, configuration: message.configuration ?? undefined, key: message.key }), `Removed ${message.key}.`);
					break;
				case 'loadResolved':
					resolved.set(message.configuration, await deps.resolve(project, target, message.configuration));
					await load();
					break;
				case 'addPackage':
					await edit(ctx => plans.addPackage(ctx, message), 'Added the package. Resolve it in Xcode or with a build.');
					break;
				case 'updatePackage':
					await edit(ctx => plans.updatePackage(ctx, message), 'Updated the package requirement.');
					break;
				case 'removePackage':
					await edit(ctx => plans.removePackage(ctx, message), 'Removed the package.');
					break;
				case 'setCapability':
					await setCapability(message);
					break;
				case 'setInfoKey':
				case 'removeInfoKey':
					await setInfoKey(project, target, message);
					break;
				case 'setInfoValue':
				case 'removeInfoValue':
					await setInfoValue(project, target, message);
					break;
				case 'listIdentities':
					post({ type: 'identities', lines: await deps.identities() });
					break;
				case 'listTeams':
					await accountTeams();
					break;
				case 'openAccounts':
					await deps.openAccounts();
					break;
				default:
					break;
			}
			// File watchers and resolved settings can produce identical snapshots while an edit is in flight.
			if (message.requestId !== undefined) post({ type: 'applied', requestId: message.requestId });
		} catch (error) {
			warn(error.message);
			await load().catch(() => {});
		}
	}

	return { load, onMessage };
}

module.exports = { createSession, settingPath };
