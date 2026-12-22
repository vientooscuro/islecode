'use strict';
// Changes to permissions.allow that keep every other byte. Deny and ask rules are never touched: taking one out widens.
const { parse, valueOf, nodeAt, splice, removeAt, indentOf } = require('./jsonc');
const { parseRule, covers, opens } = require('./rules');

const list = text => {
	const node = nodeAt(parse(text), ['permissions', 'allow']);
	return node?.t === 'a' ? node : undefined;
};
const indexOf = (text, node, rule) => node.m.findIndex(item => valueOf(text, item.v) === rule);

/** The file without the allow rule, or undefined when it does not hold it. */
function removeRule(text, rule) {
	let node = list(text);
	let found = false;
	for (let index = node ? indexOf(text, node, rule) : -1; index >= 0; index = indexOf(text, node, rule)) {
		text = removeAt(text, node, index);
		node = list(text);
		found = true;
	}
	return found ? text : undefined;
}

/** The narrower rules take the place of the first occurrence; any others are removed. */
function replaceRule(text, rule, narrower) {
	const node = list(text);
	const index = node ? indexOf(text, node, rule) : -1;
	if (index < 0) {
		return undefined;
	}
	const present = new Set(node.m.map(item => valueOf(text, item.v)));
	const added = narrower.filter(item => !present.has(item));
	if (!added.length) {
		return removeRule(text, rule);
	}
	const item = node.m[index];
	const multiline = text.slice(node.s, node.e).includes('\n');
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const separator = multiline ? `,${eol}${indentOf(text, item.s)}` : ', ';
	const result = splice(text, item.s, item.e, added.map(value => JSON.stringify(value)).join(separator));
	return removeRule(result, rule) ?? result;
}

const NARROWER = {
	git: ['git status *', 'git diff *', 'git log *', 'git show *', 'git add *', 'git commit *'],
	npm: ['npm test *', 'npm run test *', 'npm run build *', 'npm run lint *'],
	docker: ['docker ps *', 'docker images *', 'docker logs *'],
	python: ['python -m pytest *'],
	python3: ['python3 -m pytest *'],
	node: ['node --test *'],
	any: ['git status *', 'git diff *', 'git log *', 'npm test *', 'npm run build *'],
};

/** Narrower allow rules that could stand in for a wide one. Every one is a subset of it. */
function tightenings(rule) {
	if (rule.tool !== 'Bash' || rule.broken) {
		return [];
	}
	const spec = rule.spec ?? '*';
	const program = spec === '*' ? 'any' : /^([a-z0-9]+)(?: \*|:\*)$/.exec(spec)?.[1];
	if (!program || (program !== 'any' && program !== 'npm' && !opens(rule))) {
		return [];
	}
	return (Object.hasOwn(NARROWER, program) ? NARROWER[program] : [])
		.map(command => `Bash(${command})`)
		.filter(narrow => covers(rule, parseRule(narrow)));
}

module.exports = { removeRule, replaceRule, tightenings };
