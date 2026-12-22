'use strict';
// What a change of the description does to the clients of the previous one. A request is what a client
// sends, a response what it reads: tightening the first breaks it, and so does loosening the second.
const { get, text } = require('./yaml');
const { flat, code, word } = require('./safe');

const MAX_CHANGES = 2000;
const enumText = key => code(key.startsWith('"') ? JSON.parse(key) : key);

const change = (level, direction, message, where, path = '') => ({ level, direction, message, at: where.at, file: where.file, path });

function compare(before, after) {
	const memo = new Map();
	const found = new Map();

	const add = (operation, entry) => {
		const key = `${entry.file}:${entry.at?.line}:${entry.at?.column}:${entry.direction}:${entry.message}`;
		let known = found.get(key);
		if (!known) {
			if (found.size >= MAX_CHANGES) {
				return;
			}
			known = { ...entry, operations: new Set() };
			found.set(key, known);
		}
		known.operations.add(operation);
	};

	/** The changes of a schema, with paths relative to it. A cycle ends where it closes. */
	function schema(oldNode, oldFile, newNode, newFile, direction) {
		const a = before.effective(oldNode, oldFile);
		const b = after.effective(newNode, newFile);
		if (!a.at || !b.at) {
			return [];
		}
		let byNew = memo.get(a.at);
		if (!byNew) {
			memo.set(a.at, byNew = new Map());
		}
		let byDirection = byNew.get(b.at);
		if (!byDirection) {
			byNew.set(b.at, byDirection = {});
		}
		if (byDirection[direction]) {
			return byDirection[direction];
		}
		const out = byDirection[direction] = [];
		const request = direction === 'request';
		const push = (level, message, where, path) => out.push(change(level, direction, message, where, path));
		const here = { at: b.at, file: b.file };
		const nest = (segment, list) => {
			for (const entry of list) {
				if (out.length < MAX_CHANGES) {
					out.push({ ...entry, path: entry.path ? `${segment}${entry.path.startsWith('[') ? '' : '.'}${entry.path}` : segment });
				}
			}
		};

		// A type is what may be on the wire: a request must keep accepting it, a response must not grow.
		const wider = (from, to) => [...from].filter(type => !to.has(type) && !(type === 'integer' && to.has('number')));
		if (a.types && b.types) {
			const lost = request ? wider(a.types, b.types) : wider(b.types, a.types);
			const where = b.typeAt ?? here;
			const types = set => [...set].map(word).join(' or ');
			if (lost.length) {
				push('breaking', request ? `Clients that send ${types(new Set(lost))} now fail: the type is ${types(b.types)}.` : `Clients that expect ${types(a.types)} can now get ${types(new Set(lost))}.`, where);
			} else if (types(a.types) !== types(b.types)) {
				push('compatible', `The type changes from ${types(a.types)} to ${types(b.types)}.`, where);
			}
		}
		if (a.nullable !== b.nullable) {
			const breaks = request ? a.nullable : b.nullable;
			push(breaks ? 'breaking' : 'compatible', breaks ? (request ? 'Clients that send null now fail.' : 'Clients can now get null here.') : (request ? 'null is now accepted.' : 'The value is no longer null.'), b.typeAt ?? here);
		}
		if (a.format !== b.format) {
			push('risky', `The format changes from ${code(a.format ?? 'none')} to ${code(b.format ?? 'none')}.`, here);
		}

		if (a.enum && b.enum) {
			for (const key of a.enum.keys()) {
				if (!b.enum.has(key)) {
					push(request ? 'breaking' : 'compatible', request ? `Clients that send ${enumText(key)} now fail.` : `${enumText(key)} is no longer returned.`, b.enumAt);
				}
			}
			for (const [key, value] of b.enum) {
				if (!a.enum.has(key)) {
					push(request ? 'compatible' : 'risky', request ? `${enumText(key)} is now accepted.` : `Clients can now get ${enumText(key)}, which they do not know.`, value);
				}
			}
		} else if (b.enum) {
			push(request ? 'breaking' : 'compatible', request ? 'Clients that send a value outside the new list now fail.' : 'The values are now a fixed list.', b.enumAt);
		} else if (a.enum) {
			push(request ? 'compatible' : 'risky', request ? 'Any value is now accepted.' : 'Clients can now get values outside the old list.', here);
		}

		for (const name of new Set([...a.limits.keys(), ...b.limits.keys()])) {
			const old = a.limits.get(name);
			const next = b.limits.get(name);
			if (old?.value === next?.value) {
				continue;
			}
			const lower = name.startsWith('min') || name === 'exclusiveMinimum';
			const tighter = !old ? true : !next ? false : name === 'pattern' ? undefined : lower ? next.value > old.value : next.value < old.value;
			const label = `${code(name)} ${old && next ? `changes from ${code(old.value)} to ${code(next.value)}` : next ? `${code(next.value)} is new` : 'is removed'}`;
			const level = request ? (tighter === false ? 'compatible' : tighter ? 'breaking' : 'risky') : (tighter === true ? 'compatible' : 'risky');
			push(level, level === 'breaking' ? `Clients that send values outside it now fail: ${label}.` : `${label}.`, next ?? here);
		}

		if (request && b.closed && !a.closed) {
			push('breaking', 'Clients that send extra fields now fail: `additionalProperties` is false.', b.closed);
		}

		// readOnly fields are never sent, writeOnly fields never returned.
		const skipped = (bundle, property) => get(bundle.deref(property.node, property.file)?.node, request ? 'readOnly' : 'writeOnly')?.value === true;
		for (const [name, old] of a.properties) {
			const next = b.properties.get(name);
			if (skipped(before, old)) {
				continue;
			}
			if (!next) {
				const level = request ? (b.closed ? 'breaking' : 'risky') : a.required.has(name) ? 'breaking' : 'risky';
				const message = request ? (b.closed ? `Clients that send ${code(name)} now fail: the field is removed.` : `${code(name)} is no longer part of the request: it may be ignored or rejected.`) : `Clients that read ${code(name)} no longer get it.`;
				push(level, message, here, name);
				continue;
			}
			nest(name, schema(old.node, old.file, next.node, next.file, direction));
			const was = a.required.has(name);
			const is = b.required.has(name);
			if (was === is || skipped(after, next)) {
				continue;
			}
			if (is) {
				push(request ? 'breaking' : 'compatible', request ? `Clients that send no ${code(name)} now fail.` : `${code(name)} is now always returned.`, b.required.get(name), name);
			} else {
				push(request ? 'compatible' : 'breaking', request ? `${code(name)} is now optional.` : `Clients that expect ${code(name)} may no longer get it.`, next, name);
			}
		}
		for (const [name, next] of b.properties) {
			if (a.properties.has(name) || skipped(after, next)) {
				continue;
			}
			const breaks = request && b.required.has(name);
			push(breaks ? 'breaking' : 'compatible', breaks ? `Clients that send no ${code(name)} now fail: the field is new and required.` : `${code(name)} is new.`, next, name);
		}

		if (a.items && b.items) {
			nest('[]', schema(a.items.node, a.items.file, b.items.node, b.items.file, direction));
		}

		if (a.variants || b.variants) {
			const label = (bundle, variant) => {
				const effective = bundle.effective(variant.node, variant.file);
				return effective.name ?? text(effective.at, 'title') ?? (effective.types ? [...effective.types].join(' or ') : `option ${variant.index + 1}`);
			};
			const keyed = (bundle, list, whole) => {
				const map = new Map();
				for (const variant of list ?? [{ ...whole, index: 0 }]) {
					let key = label(bundle, variant);
					while (map.has(key)) {
						key += `, option ${variant.index + 1}`;
					}
					map.set(key, variant);
				}
				return map;
			};
			const olds = keyed(before, a.variants, { node: a.at, file: a.file });
			const news = keyed(after, b.variants, { node: b.at, file: b.file });
			for (const [key, variant] of olds) {
				const next = news.get(key);
				if (!next) {
					push(request ? 'breaking' : 'compatible', request ? `Clients that send the ${code(key)} shape now fail.` : `The ${code(key)} shape is no longer returned.`, b.variantsAt ?? here);
				} else if (variant.node !== a.at) {
					nest(`(${key})`, schema(variant.node, variant.file, next.node, next.file, direction));
				}
			}
			for (const [key, variant] of news) {
				if (!olds.has(key)) {
					push(request ? 'compatible' : 'risky', request ? `The ${code(key)} shape is now accepted.` : `Clients can now get the ${code(key)} shape, which they do not know.`, { at: variant.node, file: variant.file });
				}
			}
		}
		return out;
	}

	function content(operation, label, direction, oldContent, newContent, newOwner) {
		for (const [media, old] of oldContent) {
			const next = newContent.get(media);
			if (!next) {
				add(operation, change('breaking', direction, direction === 'request' ? `Clients that send ${code(media)} now fail.` : `Clients that read ${code(media)} no longer get it.`, newOwner, label));
				continue;
			}
			for (const entry of schema(old.schema, oldContent.file, next.schema, newContent.file, direction)) {
				add(operation, { ...entry, path: entry.path ? `${label}${entry.path.startsWith('[') ? '' : '.'}${entry.path}` : label });
			}
		}
		for (const [media, next] of newContent) {
			if (!oldContent.has(media)) {
				add(operation, change('compatible', direction, `${code(media)} is new.`, { at: next.at, file: newContent.file }, label));
			}
		}
	}

	// A renamed path parameter is the same route to a client.
	const keyOf = operation => `${operation.method} ${operation.route.replace(/\{[^}/]*\}/g, '{}')}`;
	const nameOf = operation => `${operation.method.toUpperCase()} ${operation.route}`;
	const olds = new Map(before.operations().map(operation => [keyOf(operation), operation]));
	const news = new Map(after.operations().map(operation => [keyOf(operation), operation]));
	const paths = get(after.root, 'paths');

	for (const [key, old] of olds) {
		const next = news.get(key);
		if (!next) {
			const sibling = [...news.values()].find(operation => operation.route === old.route);
			const where = { at: sibling?.pathAt ?? after.root.pairs.get('paths')?.key ?? paths ?? after.root, file: after.entry };
			add(nameOf(old), change('breaking', 'request', `Clients that call ${code(nameOf(old))} now fail: it is removed.`, where));
			continue;
		}
		const operation = nameOf(next);
		const here = { at: next.at, file: next.file };
		const push = (level, direction, message, where, path) => add(operation, change(level, direction, message, where, path));

		if (get(next.node, 'deprecated')?.value === true && get(old.node, 'deprecated')?.value !== true) {
			push('compatible', 'request', 'The operation is deprecated.', here);
		}
		const secured = (bundle, node) => {
			const security = get(node, 'security') ?? get(bundle.root, 'security');
			return new Set((security?.items ?? []).map(item => [...(item.pairs?.keys() ?? [])].sort().join(' and ')));
		};
		const oldSecurity = secured(before, old.node);
		const newSecurity = secured(after, next.node);
		const open = set => !set.size || set.has('');
		if (!open(newSecurity) && (open(oldSecurity) || [...oldSecurity].some(scheme => !newSecurity.has(scheme)))) {
			push('breaking', 'request', `Clients must now authenticate with ${[...newSecurity].map(name => code(name)).join(' or ')}.`, here);
		}

		// Path parameters are matched by their place in the route.
		const placed = (bundle, source) => {
			const names = [...source.route.matchAll(/\{([^}/]*)\}/g)].map(match => match[1]);
			return new Map([...bundle.parameters(source)].filter(([, parameter]) => parameter.in !== 'body').map(([name, parameter]) => [parameter.in === 'path' ? `path #${names.indexOf(parameter.name)}` : name, parameter]));
		};
		const oldParameters = placed(before, old);
		const newParameters = placed(after, next);
		const schemaOf = (bundle, parameter) => get(parameter.node, 'schema') ?? (bundle.swagger ? parameter.node : undefined);
		for (const [name, parameter] of oldParameters) {
			const other = newParameters.get(name);
			if (!other) {
				push('risky', 'request', `The ${word(parameter.in)} parameter ${code(parameter.name)} is removed: it may be ignored or rejected.`, here);
				continue;
			}
			const where = { at: other.at, file: next.file };
			if (other.required && !parameter.required) {
				push('breaking', 'request', `Clients that send no ${code(other.name)} now fail: the ${word(other.in)} parameter is required.`, where);
			} else if (parameter.required && !other.required) {
				push('compatible', 'request', `The ${word(other.in)} parameter ${code(other.name)} is now optional.`, where);
			}
			for (const entry of schema(schemaOf(before, parameter), parameter.file, schemaOf(after, other), other.file, 'request')) {
				add(operation, { ...entry, path: `${other.in} ${other.name}${entry.path ? ` ${entry.path}` : ''}` });
			}
		}
		for (const [name, parameter] of newParameters) {
			if (!oldParameters.has(name)) {
				push(parameter.required ? 'breaking' : 'compatible', 'request', parameter.required ? `Clients that send no ${code(parameter.name)} now fail: the ${word(parameter.in)} parameter is new and required.` : `The optional ${word(parameter.in)} parameter ${code(parameter.name)} is new.`, { at: parameter.at, file: next.file });
			}
		}

		const oldBody = before.requestBody(old);
		const newBody = after.requestBody(next);
		if (oldBody && newBody) {
			if (newBody.required && !oldBody.required) {
				push('breaking', 'request', 'Clients that send no body now fail.', { at: newBody.at, file: next.file });
			}
			content(operation, 'body', 'request', Object.assign(oldBody.content, { file: oldBody.file }), Object.assign(newBody.content, { file: newBody.file }), { at: newBody.at, file: next.file });
		} else if (newBody) {
			push(newBody.required ? 'breaking' : 'compatible', 'request', newBody.required ? 'Clients that send no body now fail: it is new and required.' : 'An optional body is accepted.', { at: newBody.at, file: next.file });
		} else if (oldBody) {
			push('risky', 'request', 'The request body is removed: it may be ignored or rejected.', here);
		}

		const oldResponses = before.responses(old);
		const newResponses = after.responses(next);
		const responsesAt = { at: next.node.pairs.get('responses')?.key ?? next.at, file: next.file };
		const success = status => /^2/.test(status);
		for (const [status, response] of oldResponses) {
			const other = newResponses.get(status);
			if (!other) {
				push(success(status) ? 'breaking' : 'risky', 'response', success(status) ? `Clients that expect ${word(status)} no longer get it.` : `The ${word(status)} response is no longer described.`, responsesAt);
				continue;
			}
			const where = { at: other.at, file: next.file };
			content(operation, status, 'response', Object.assign(response.content, { file: response.file }), Object.assign(other.content, { file: other.file }), where);
			const lower = map => new Map([...map].map(([name, pair]) => [name.toLowerCase(), pair]));
			const headers = lower(other.headers);
			for (const name of lower(response.headers).keys()) {
				if (!headers.has(name)) {
					push('risky', 'response', `Clients that read the ${code(name)} header no longer get it.`, where, status);
				}
			}
		}
		for (const [status, response] of newResponses) {
			if (!oldResponses.has(status)) {
				push(success(status) ? 'risky' : 'compatible', 'response', success(status) ? `Clients can now get ${word(status)}, which they may not handle.` : `The ${word(status)} response is new.`, { at: response.at, file: next.file });
			}
		}
	}
	for (const [key, next] of news) {
		if (!olds.has(key)) {
			add(nameOf(next), change('compatible', 'request', `${code(nameOf(next))} is new.`, { at: next.at, file: next.file }));
		}
	}

	const order = { breaking: 0, risky: 1, compatible: 2 };
	return [...found.values()]
		.map(entry => ({ ...entry, operations: [...entry.operations] }))
		.sort((x, y) => order[x.level] - order[y.level]);
}

const count = (changes, level) => changes.filter(entry => entry.level === level).length;

/** `2 breaking · 1 risky · 5 compatible`. */
function headline(changes) {
	const parts = ['breaking', 'risky', 'compatible'].map(level => [count(changes, level), level]).filter(([n]) => n).map(([n, level]) => `${n} ${level}`);
	return parts.join(' · ') || 'No API changes';
}

const escape = value => flat(value, 500).replace(/[\\`*_[\]<>#|~&@]/g, '\\$&');

/** The sentence keeps its code spans, the rest of the data is escaped. */
const sentence = message => message.split(/(`[^`]*`)/).map((part, i) => i % 2 ? part : escape(part)).join('');

function markdown(file, label, changes) {
	const lines = [`# API changes: ${escape(file)}`, '', `Compared with ${escape(label)}. ${headline(changes)}.`];
	for (const [level, title] of [['breaking', 'Breaking'], ['risky', 'Risky'], ['compatible', 'Compatible']]) {
		const list = changes.filter(entry => entry.level === level);
		if (!list.length) {
			continue;
		}
		lines.push('', `## ${title}`, '');
		for (const entry of list) {
			const names = entry.operations.slice(0, 4).map(name => code(name)).join(', ');
			const more = entry.operations.length > 4 ? ` and ${entry.operations.length - 4} more` : '';
			const where = entry.path ? ` ${code(entry.path, 160)}` : '';
			lines.push(`- ${names}${more}, ${entry.direction}${where}: ${sentence(entry.message)}`);
		}
	}
	return `${lines.join('\n')}\n`;
}

module.exports = { compare, headline, markdown };
