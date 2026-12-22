'use strict';
// Claude Code's permission rules: what one matches, which one covers another, and which wildcards amount to "any code".
const { visible, clip } = require('./text');

function parseRule(text) {
	const match = /^([^()]*)(?:\((.*)\))?$/s.exec(text);
	return match && match[1] ? { text, tool: match[1], spec: match[2] } : { text, tool: text, spec: undefined, broken: true };
}

/** `*` matches any run of characters. Greedy with one backtrack point, so a hostile pattern stays linear enough. */
function wildcard(pattern, text) {
	let p = 0;
	let t = 0;
	let star = -1;
	let resume = 0;
	while (t < text.length) {
		if (pattern[p] === '*') {
			star = p++;
			resume = t;
		} else if (pattern[p] === text[t]) {
			p++;
			t++;
		} else if (star >= 0) {
			p = star + 1;
			t = ++resume;
		} else {
			return false;
		}
	}
	while (pattern[p] === '*') {
		p++;
	}
	return p === pattern.length;
}

/** `prefix:*` is the older spelling of `prefix *`. */
const normalize = pattern => (pattern.endsWith(':*') ? `${pattern.slice(0, -2)} *` : pattern);

function commandMatches(spec, command) {
	const pattern = normalize(spec);
	// A lone trailing " *" also matches the command without arguments.
	if (pattern.endsWith(' *') && pattern.indexOf('*') === pattern.length - 1 && command === pattern.slice(0, -2)) {
		return true;
	}
	return wildcard(pattern, command);
}

const whole = rule => rule.spec === undefined || (rule.tool === 'Bash' && (rule.spec === '*' || rule.spec === ':*'));
const PATH_TOOLS = new Set(['Read', 'Edit']);

/** Does `a` match everything `b` matches? False when not certain. */
function covers(a, b) {
	if (a.broken || b.broken) {
		return false;
	}
	if (a.text === b.text) {
		return true;
	}
	if (a.tool.startsWith('mcp__')) {
		const prefix = a.tool.endsWith('__*') ? a.tool.slice(0, -3) : a.tool;
		return a.spec === undefined && (b.tool === prefix || b.tool.startsWith(`${prefix}__`));
	}
	if (a.tool !== b.tool) {
		return false;
	}
	if (whole(a)) {
		return true;
	}
	if (whole(b)) {
		return false;
	}
	if (a.tool === 'Bash') {
		return commandMatches(a.spec, normalize(b.spec));
	}
	if (PATH_TOOLS.has(a.tool)) {
		const inProject = !/^(\/|~|\.\.)/.test(b.spec);
		return ((a.spec === '**' || a.spec === './**') && inProject) || (a.spec.endsWith('/**') && b.spec.startsWith(a.spec.slice(0, -2)));
	}
	return false;
}

const SHOW = spec => clip(visible(spec), 120);

function commandWords(spec) {
	const pattern = normalize(spec);
	if (!pattern.includes('*')) {
		return `The command ${SHOW(pattern)}`;
	}
	const prefix = pattern.endsWith(' *') ? pattern.slice(0, -2) : undefined;
	if (prefix === undefined || prefix.includes('*')) {
		return `Commands matching ${SHOW(pattern)}`;
	}
	const parts = prefix.split(' ');
	if (parts.length === 2 && /^(git|gh|docker|kubectl)$/.test(parts[0]) && /^[a-z][a-z-]*$/.test(parts[1])) {
		return `Any ${SHOW(prefix)}`;
	}
	return parts.length === 1 ? `Any ${SHOW(prefix)} command` : `Any command starting with ${SHOW(prefix)}`;
}

function where(spec) {
	if (spec === '**' || spec === './**') {
		return 'anywhere in this project';
	}
	// `//` is the file system root; a single `/` is the folder of the settings file's project.
	if (spec.startsWith('//')) {
		return `under ${SHOW(spec.slice(1))}`;
	}
	return spec.startsWith('/') ? `matching ${SHOW(spec)} inside the folder of its settings` : `matching ${SHOW(spec)}`;
}

/** A single `/` starts at the settings' own folder, so a rule that reads like an absolute path is not one. */
const looksAbsolute = rule => ['Read', 'Edit'].includes(rule.tool) && /^\/(Users|home|root|tmp|private|var|etc|opt|usr|Volumes)(\/|$)/.test(rule.spec ?? '');

function fetchWords(spec) {
	const domain = spec.replace(/^domain:/, '');
	return domain.startsWith('*.') ? `Fetch pages from subdomains of ${SHOW(domain.slice(2))}, not that domain itself` : `Fetch pages from ${SHOW(domain)}`;
}

/** The rule as a person would say it. */
function words(rule) {
	const { tool, spec, broken } = rule;
	if (broken) {
		return `Unreadable rule ${SHOW(rule.text)}`;
	}
	if (tool.startsWith('mcp__')) {
		const [, server, name] = /^mcp__(.*?)(?:__(.*))?$/s.exec(tool);
		return name && name !== '*' ? `The ${SHOW(name)} tool of the ${SHOW(server)} MCP server` : `Any tool of the ${SHOW(server)} MCP server`;
	}
	switch (tool) {
		case 'Bash': return whole(rule) ? 'Any shell command' : commandWords(spec);
		case 'Read': return spec === undefined ? 'Read any file' : `Read files ${where(spec)}`;
		case 'Edit': return spec === undefined ? 'Edit any file' : `Edit files ${where(spec)}`;
		case 'Write': return spec === undefined ? 'Create or overwrite any file' : `Write files ${where(spec)}`;
		case 'WebFetch': return spec === undefined ? 'Fetch any web page' : fetchWords(spec);
		case 'WebSearch': return 'Search the web';
		default: return spec === undefined ? `Use ${SHOW(tool)}` : `Use ${SHOW(tool)} for ${SHOW(spec)}`;
	}
}

// Reasons the documentation states; the others are inferred from the rule syntax.
const DOCUMENTED = new Set(['an allow rule needs the server name before the wildcard', ':* is a wildcard only at the end']);

/** Why `rule` may never take effect by itself, or undefined. */
function mayNeverMatch(rule, list) {
	const { tool, spec, broken } = rule;
	if (broken) {
		return 'the parentheses do not pair up';
	}
	if (tool.startsWith('mcp__')) {
		if (spec !== undefined) {
			return 'MCP rules take no parentheses';
		}
		const separator = tool.indexOf('__', 6);
		const star = tool.indexOf('*');
		return list === 'allow' && star >= 0 && (separator < 0 || star < separator || star !== tool.length - 1) ? 'an allow rule needs the server name before the wildcard' : undefined;
	}
	if (/^[a-z]/.test(tool)) {
		return 'tool names are case sensitive';
	}
	if (tool === 'Bash' && spec !== undefined && spec.slice(0, -2).includes(':*')) {
		return ':* is a wildcard only at the end';
	}
	if (tool === 'WebFetch' && spec !== undefined && !spec.startsWith('domain:')) {
		return 'WebFetch rules take domain:name';
	}
	if (spec !== undefined && ['Write', 'NotebookEdit', 'Glob'].includes(tool)) {
		return 'file paths are checked against Read and Edit rules only';
	}
	return undefined;
}

const probes = (programs, ...args) => programs.flatMap(program => args.map(arg => `${program} ${arg}`));

// Each probe is a command that runs code of the caller's choosing; a rule that matches one allows that class.
const OPENINGS = [
	{ id: 'any', why: 'allows every command', probes: ['zzprobe zzarg'] },
	{ id: 'interpreter', why: 'runs any code through an interpreter', probes: [...probes(['python', 'python3', 'node', 'bun', 'ruby', 'perl', 'sh', 'bash', 'zsh', 'fish', 'swift', 'lua', 'pwsh'], '-c zz', '-e zz'), 'deno eval zz', 'php -r zz', 'osascript -e zz'] },
	{ id: 'runner', why: 'downloads and runs any package', probes: probes(['npx', 'bunx', 'uvx', 'pnpm dlx', 'yarn dlx', 'npm exec', 'pipx run', 'uv run'], 'zzpackage') },
	{ id: 'git', why: 'runs any command through git aliases and configuration', probes: ['git -c alias.zz=!sh zz', 'git config alias.zz !sh'] },
	{ id: 'find', why: 'runs any command through find -exec', probes: ['find zz -exec sh', 'find . -name zz -exec sh'] },
	{ id: 'wrapper', why: 'runs whatever command follows it', probes: probes(['sudo', 'doas', 'env', 'eval', 'xargs -I{}'], 'zzprogram') },
	{ id: 'container', why: 'runs any command in a container, which may mount this machine', probes: ['docker run zzimage', 'docker exec zz sh', 'kubectl exec zz -- sh'] },
	{ id: 'ssh', why: 'runs any command on any machine your keys open', probes: ['ssh zzhost zzcommand'] },
	{ id: 'download', why: 'sends data to any address and writes what it downloads; with a shell or interpreter rule next to it, it runs it too', probes: probes(['curl', 'wget'], 'https://zz.invalid/x') },
];

/** The class of arbitrary execution an allow rule opens. `blocked` says whether a deny or ask rule stops a command. */
function opens(rule, blocked = () => false) {
	if (rule.tool !== 'Bash' || rule.broken) {
		return undefined;
	}
	return OPENINGS.find(opening => opening.probes.some(probe => (whole(rule) || commandMatches(rule.spec, probe)) && !blocked(probe)));
}

/** The same for Codex's prefix rules, whose pattern is a list of words or of alternatives. */
function opensArgv(pattern) {
	return OPENINGS.find(opening => opening.probes.some(probe => {
		const argv = probe.split(' ');
		return pattern.length <= argv.length && pattern.every((word, i) => [word].flat().includes(argv[i]));
	}));
}

module.exports = { parseRule, commandMatches, covers, words, mayNeverMatch, DOCUMENTED, looksAbsolute, opens, opensArgv, whole };
