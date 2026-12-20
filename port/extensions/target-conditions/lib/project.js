'use strict';
// The few facts of a project.pbxproj this extension needs: its targets (id, name, product type) and its
// configurations, read from the objects Xcode writes one per block at two tabs. The rscode.xcode extension keeps a full
// model of the project, but its API gives target ids only (README, "The Xcode extension's API").

const OBJECT = /^\t\t([A-Za-z0-9_]+|"[^"\n]*")(?: \/\*.*?\*\/)? = \{/gm;
const unquote = value => (value?.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, '$1') : value);

function field(body, key) {
	const match = new RegExp(`\\n\\t\\t\\t${key} = ("(?:\\\\.|[^"\\\\])*"|[^;\\n]*);`).exec(body);
	if (!match) return undefined;
	return match[1].startsWith('"') ? unquote(match[1]) : match[1].replace(/\/\*.*?\*\//g, '').trim();
}

function list(body, key) {
	const match = new RegExp(`\\n\\t\\t\\t${key} = \\(([^)]*)\\);`).exec(body);
	if (!match) return [];
	return match[1].split(',').map(item => item.replace(/\/\*.*?\*\//g, '').trim()).filter(Boolean).map(unquote);
}

/** { targets: [{ id, name, productType, app }], configurations, defaultConfiguration } of a project.pbxproj text. */
function readProject(text) {
	const objects = new Map();
	OBJECT.lastIndex = 0;
	for (let match; (match = OBJECT.exec(text));) {
		const end = text.indexOf('\n\t\t};', OBJECT.lastIndex);
		if (end === -1) break;
		objects.set(unquote(match[1]), text.slice(OBJECT.lastIndex, end));
		OBJECT.lastIndex = end;
	}
	const targets = [];
	for (const [id, body] of objects) {
		if (!/\n\t\t\tisa = PBXNativeTarget;/.test(body)) continue;
		const productType = field(body, 'productType') ?? '';
		targets.push({ id, name: field(body, 'name') ?? id, productType, app: productType === 'com.apple.product-type.application' });
	}
	const root = /\n\trootObject = ([A-Za-z0-9_]+|"[^"\n]*")/.exec(text)?.[1];
	const project = objects.get(unquote(root ?? ''));
	const configList = project && objects.get(field(project, 'buildConfigurationList') ?? '');
	const configurations = configList ? list(configList, 'buildConfigurations').map(id => objects.get(id) && field(objects.get(id), 'name')).filter(Boolean) : [];
	const defaultConfiguration = configList ? field(configList, 'defaultConfigurationName') : undefined;
	return { targets, configurations, defaultConfiguration };
}

const attribute = (tag, name) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];

/**
 * The application a scheme runs: { id, name, container } of the BuildableReference its LaunchAction runs, else of the
 * first `.app` it builds. `container` is the ReferencedContainer path without `container:`.
 */
function schemeApp(text) {
	const launch = /<LaunchAction\b[\s\S]*?<\/LaunchAction>/.exec(text)?.[0] ?? '';
	const references = source => [...source.matchAll(/<BuildableReference\b[^>]*>/g)].map(match => match[0]);
	const pick = tag => ({ id: attribute(tag, 'BlueprintIdentifier'), name: attribute(tag, 'BlueprintName'), container: attribute(tag, 'ReferencedContainer')?.replace(/^container:/, '') });
	const app = tag => attribute(tag, 'BuildableName')?.endsWith('.app');
	const found = references(launch).find(app) ?? references(text).find(app);
	return found ? pick(found) : undefined;
}

module.exports = { readProject, schemeApp };
