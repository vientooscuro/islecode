'use strict';
// The next step as text to hand to an agent.
const { splitLines, label } = require('./parse');

const LIMIT = 4000;
const cut = (text, length) => (text.length > length ? `${text.slice(0, length)}\n[cut]` : text);

function copyText(rel, text, plan, task) {
	const lines = splitLines(text);
	const chain = [];
	for (let at = task.section; at >= 0; at = plan.sections[at].parent) {
		chain.unshift(plan.sections[at].title);
	}
	const section = plan.sections[task.section];
	let context = '';
	if (section) {
		// What the section says before its first task or subsection.
		const first = plan.tasks.find(other => other.section === task.section).line;
		const sub = plan.sections.find(other => other.line > section.line);
		context = lines.slice(section.line + 1, Math.min(first, sub?.line ?? first)).join('\n').trim();
	}
	const parts = [
		`Do the next step of the plan in \`${rel}\` (line ${task.line + 1}). Tick its box when it is done.`,
		chain.length ? `Section: ${chain.join(' > ')}` : `Plan: ${label(plan.title ?? rel)}`,
		context && cut(context, 1200),
		cut(lines.slice(task.line, task.end).join('\n'), 2400),
	];
	return cut(parts.filter(Boolean).join('\n\n'), LIMIT);
}

module.exports = { copyText, LIMIT };
