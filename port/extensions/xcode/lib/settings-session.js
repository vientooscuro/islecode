'use strict';
// One Target Settings page: builds its state from the project, and turns the page's messages into edits. Everything
// outside (the project, files, the editor, the panel) comes in through `deps`, so it runs without vscode.
const path = require('node:path');
const caps = require('./capabilities');
const plans = require('./settings-plans');
const filePlans = require('./file-plans');
const xml = require('./xmlplist');
const { layers, effective, rows } = require('./build-settings');
const { readFields, teamIds } = require('./target-fields');
const { productTypeLabel } = require('./pbxproj');
const { projectPath } = require('./safe');
const { validate } = require('./settings-messages');

const posix = path.posix;
const INFO_KEY = /^[A-Za-z][A-Za-z0-9_]*$/;
const PLIST_KEY = /^[A-Za-z0-9_.:-]{1,200}$/;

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
					result[name] = xml.parse(content);
				} catch (error) {
					result[`${name}Error`] = error.message;
				}
			}
		}
		return result;
	}

	async function load() {
		const { project, target } = await context();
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
		const generated = (first?.get('GENERATE_INFOPLIST_FILE')?.value ?? 'NO') === 'YES' || !files.files.info;
		const infoRows = generated
			? [...(first ?? new Map())].filter(([key]) => key.startsWith('INFOPLIST_KEY_')).map(([key, entry]) => ({ key: key.slice(14), value: entry.value, editable: true }))
			: Object.entries(files.info ? caps.toJs(files.info.root) : {}).map(([key, value]) => ({ key, value: typeof value === 'object' ? JSON.stringify(value) : String(value), editable: typeof value !== 'object' }));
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
			info: { mode: generated ? 'build-settings' : 'file', file: files.files.info && posix.relative(project.dir, files.files.info), rows: infoRows.sort((a, b) => a.key.localeCompare(b.key)) },
		});
	}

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
		const document = { entitlements: found.entitlements ?? (spec?.file === 'entitlements' ? emptyDoc() : undefined), info: found.info };
		caps.apply(document, message.id, message.enabled, message.values ?? []);
		const result = await edit(async ctx => {
			if (spec.file === 'info') {
				await writing(found.files.info);
				await ctx.writeExtra(found.files.info, xml.serialize(document.info));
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

	async function setInfoKey(message, remove) {
		const { project, target } = await context();
		const external = await xcconfigs(project, target);
		const values = effective(layers(project, target.id, project.configurations(target.id)[0]?.name, external));
		const found = await docs(project, target, values);
		const generated = (values.get('GENERATE_INFOPLIST_FILE')?.value ?? 'NO') === 'YES' || !found.files.info;
		if (generated) {
			if (!INFO_KEY.test(message.key)) {
				throw new Error(`"${message.key}" is not an Info.plist key.`);
			}
			await edit(ctx => (remove ? plans.unsetBuildSetting(ctx, { target: target.name, key: `INFOPLIST_KEY_${message.key}` }) : plans.setBuildSetting(ctx, { target: target.name, key: `INFOPLIST_KEY_${message.key}`, value: message.value })), `Updated ${message.key} of ${target.name}.`);
			return;
		}
		if (!PLIST_KEY.test(message.key) || !found.info) {
			throw new Error(found.infoError ?? `"${message.key}" is not an Info.plist key.`);
		}
		const document = found.info;
		if (remove) {
			xml.dictRemove(document.root, message.key);
		} else {
			const old = xml.dictGet(document.root, message.key);
			const value = message.value;
			xml.dictSet(document.root, message.key, old?.t === 'true' || old?.t === 'false' ? { t: /^(true|yes|1)$/i.test(value) ? 'true' : 'false' } : old?.t === 'integer' && /^-?\d+$/.test(value) ? { t: 'integer', v: Number(value) } : { t: 'string', v: value });
		}
		await edit(async ctx => {
			await writing(found.files.info);
			await ctx.writeExtra(found.files.info, xml.serialize(document));
		}, `Updated ${message.key} of ${target.name}.`);
	}

	async function onMessage(raw) {
		const message = validate(raw);
		if (!message) {
			warn('The page sent a message that was not understood.');
			return;
		}
		try {
			const { project, target } = await context();
			switch (message.type) {
				case 'ready':
					await load();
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
					await setInfoKey(message, false);
					break;
				case 'removeInfoKey':
					await setInfoKey(message, true);
					break;
				case 'listIdentities':
					post({ type: 'identities', lines: await deps.identities() });
					break;
				default:
					break;
			}
		} catch (error) {
			warn(error.message);
			await load().catch(() => {});
		}
	}

	return { load, onMessage };
}

module.exports = { createSession, settingPath };
