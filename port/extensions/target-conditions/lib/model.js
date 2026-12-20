'use strict';
// From a scanned document and the targets' settings to what the editor shows: the inactive ranges of the chosen target
// and, for a directive, which application targets take its branch. Pure functions over plain data.
const { evaluate } = require('./expr');
const { compute } = require('./regions');
const { swiftEnv, cEnv } = require('./platform');

/** Every Swift condition and C macro any of the given targets sets: the names that are false where they are not set. */
function knownNames(targetLists) {
	const swift = new Set();
	const objc = new Set();
	for (const targets of targetLists) {
		for (const target of targets ?? []) {
			for (const name of target.swift) swift.add(name);
			for (const [name] of target.objc) objc.add(name);
		}
	}
	return { swift, objc };
}

/** The evaluation environment of one target for one scanned document. */
function envFor(target, scanned, languageId, { known, compiler, chosenSdk }) {
	return scanned.dialect === 'swift'
		? swiftEnv(target, { known: known.swift, compiler, chosenSdk })
		: cEnv(target, { knownMacros: known.objc, defines: scanned.defines, languageId, chosenSdk });
}

function regionsFor(scanned, env, lineCount) {
	return compute(scanned.directives, (directive, unknowns) => evaluate(scanned.dialect, directive.parsed, env, unknowns), lineCount);
}

/**
 * For the if/elseif/else directive on `line`: [{ name, member, state, unknowns }] for each application target, the
 * chosen one first. `members` holds the names of the targets the file is compiled in.
 */
function branchRows(scanned, line, languageId, { targets, members, chosen, context, lineCount }) {
	const apps = targets.filter(target => target.productType === 'com.apple.product-type.application' || target.name === chosen);
	apps.sort((a, b) => (a.name === chosen ? -1 : b.name === chosen ? 1 : a.name.localeCompare(b.name)));
	return apps.map(target => {
		const clause = regionsFor(scanned, envFor(target, scanned, languageId, context), lineCount).clauses.get(line);
		return { name: target.name, member: members.has(target.name), state: clause?.state, unknowns: clause?.unknowns ?? [] };
	});
}

/** The directive whose lines include `line`, or undefined. */
function directiveAt(scanned, line) {
	return scanned.directives.find(directive => directive.line <= line && line <= directive.endLine);
}

module.exports = { knownNames, envFor, regionsFor, branchRows, directiveAt };
