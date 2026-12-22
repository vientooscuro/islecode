'use strict';
// The words of a finding: the diagnostic and the request an agent gets.

const clean = (text, limit = 200) => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069`]/g, '').slice(0, limit);
const percent = similarity => `${Math.floor(similarity * 100)}%`;

const HOW = {
	same: () => 'same code',
	near: f => percent(f.similarity),
	entries: f => `${percent(f.similarity)} of entries`,
	fields: f => `${percent(f.similarity)} of fields`,
};

function message({ how, similarity, other }) {
	const where = `${clean(other.name, 80)} in ${clean(other.path)}`;
	return how === 'name' ? `Name matches ${where} (code differs)` : `Similar to ${where} (${HOW[how]({ similarity })})`;
}

/** Bounded, and no code in it: the agent reads both places itself. */
function request({ how, similarity, entry, other }) {
	const added = `\`${clean(entry.name, 80)}\` (${clean(entry.path)}:${entry.line + 1})`;
	const existing = `\`${clean(other.name, 80)}\` (${clean(other.path)}:${other.line + 1})`;
	const alike = how === 'name' ? 'has a name with the same words as' : how === 'same' ? 'repeats the code of' : `is ${HOW[how]({ similarity })} alike`;
	return [
		`The current change adds ${added}, which ${alike} ${existing}.`,
		`Reuse ${existing} instead of adding a second one: point the callers at it and delete ${added}.`,
		'If they differ on purpose, keep both and say what the difference is.',
	].join('\n');
}

module.exports = { message, request, clean };
