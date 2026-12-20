'use strict';
// Edits of build settings and package dependencies as sweetpad CLI calls. Keys, values, versions and URLs are checked
// first; the CLI takes values after `--` or as `--flag=value`, so none of them can be read as an option.
const { validKey, validValue, validateField } = require('./target-fields');

const VERSION = /^\d+\.\d+\.\d+([-+.][0-9A-Za-z.-]+)?$/;
const URL_LIKE = /^(https?:\/\/|ssh:\/\/|git@|file:\/\/|\/|\.{1,2}\/)[^\s\0]+$/;

function checkKey(key) {
	if (!validKey(key)) {
		throw new Error(`"${key}" is not a build setting key.`);
	}
}

function checkValue(value) {
	if (!validValue(value)) {
		throw new Error('The value must be one line without control characters.');
	}
}

/** `owner` is a target name, or nothing for the project level; `configuration` is a name or nothing for all. */
async function setBuildSetting({ cli }, { target, configuration, key, value }) {
	checkKey(key);
	checkValue(value);
	await cli(['pbxproj', 'settings', 'set'], { ...(target ? { '--target': target } : {}), ...(configuration ? { '--configuration': configuration } : {}) }, [`${key}=${value}`]);
}

async function unsetBuildSetting({ cli }, { target, configuration, key }) {
	checkKey(key);
	await cli(['pbxproj', 'settings', 'unset'], { ...(target ? { '--target': target } : {}), ...(configuration ? { '--configuration': configuration } : {}) }, [key]);
}

/** Sets a common field in every configuration of the target; an empty value removes the target's own setting. */
async function setField(ctx, target, field, value) {
	const error = field.readOnly || validateField(field.id, value);
	if (error) {
		throw new Error(error);
	}
	await (value === '' ? unsetBuildSetting(ctx, { target: target.name, key: field.key }) : setBuildSetting(ctx, { target: target.name, key: field.key, value }));
}

function requirementOptions(requirement) {
	if (!requirement) {
		return {};
	}
	const { kind, version, to, branch, revision } = requirement;
	const checkVersion = text => {
		if (!VERSION.test(text ?? '')) {
			throw new Error('A version looks like 1.2.3.');
		}
		return text;
	};
	switch (kind) {
		case 'from':
			return { '--from': checkVersion(version), ...(to ? { '--to': checkVersion(to) } : {}) };
		case 'exact':
			return { '--exact': checkVersion(version) };
		case 'upToNextMinor':
			return { '--up-to-next-minor-from': checkVersion(version) };
		case 'branch':
			if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch ?? '')) {
				throw new Error('A branch name uses letters, digits, dots, dashes and slashes.');
			}
			return { '--branch': branch };
		case 'revision':
			if (!/^[0-9a-f]{7,40}$/.test(revision ?? '')) {
				throw new Error('A commit is 7 to 40 hexadecimal digits.');
			}
			return { '--revision': revision };
		default:
			throw new Error(`Unknown requirement ${kind}.`);
	}
}

const names = list => list.every(name => typeof name === 'string' && name !== '' && validValue(name));

async function addPackage({ cli }, { url, requirement, products, targets }) {
	if (!URL_LIKE.test(url ?? '')) {
		throw new Error('The package URL is a git URL or the path of a folder with a Package.swift.');
	}
	if (!products?.length || !names(products)) {
		throw new Error('Choose at least one product to link.');
	}
	if (!targets?.length || !names(targets)) {
		throw new Error('Choose at least one target.');
	}
	// The resolve downloads the package with git, which the CLI starts: it is skipped here and left to Xcode or a build.
	await cli(['dependency', 'add'], { ...requirementOptions(requirement), '--product': products, '--target': targets, '--no-resolve': true }, [url]);
}

async function updatePackage({ cli }, { package: name, requirement }) {
	if (!name || !validValue(name)) {
		throw new Error('Choose a package.');
	}
	await cli(['dependency', 'update'], { ...requirementOptions(requirement), '--no-resolve': true }, [name]);
}

async function removePackage({ cli }, { package: name, product, target }) {
	if (!name || !validValue(name) || (product && !validValue(product)) || (target && !validValue(target))) {
		throw new Error('Choose a package.');
	}
	await cli(['dependency', 'remove'], { ...(product ? { '--product': product } : {}), ...(target ? { '--target': target } : {}) }, [name]);
}

module.exports = { setBuildSetting, unsetBuildSetting, setField, addPackage, updatePackage, removePackage };
