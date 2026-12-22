'use strict';
// The catalogs are lines of text: `Caption:str Enabled:bool=true Align:enum(alNone|alTop)=alNone`.
function fields(...lines) {
	const out = {};
	for (const item of lines.join(' ').match(/[\w.:-]+:[a-z]+(?:\([^)]*\))?(?:=\S+)?/g) ?? []) {
		const [, name, type, options, fallback] = /^(.+):([a-z]+)(?:\(([^)]*)\))?(?:=(\S+))?$/.exec(item);
		const value = fallback === undefined ? undefined : type === 'bool' ? fallback === 'true' : type === 'int' || type === 'num' ? Number(fallback) : type === 'set' ? fallback.split('|').filter(part => part !== '-') : fallback;
		out[name] = { name, type, ...(options ? { options: options.split('|') } : {}), ...(value === undefined ? {} : { fallback: value }) };
	}
	return out;
}

/** A class: palette group ('' hides it), look, start size, default event, its own fields and more (`text`, `header`, ...). */
const entry = (group, look, size, event, own = '', more = {}) => ({ group, look, size, event, fields: fields(own), ...more });

module.exports = { fields, entry };
