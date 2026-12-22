'use strict';
// An API description with the files its $ref reach, read once and then walked without touching the disk.
const path = require('node:path').posix;
const { parse, get, text, toValue } = require('./yaml');

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 60;
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** Whether the text looks like an API description, without parsing it. */
function isApiText(content) {
	const head = content.slice(0, 64 * 1024);
	if (/^(openapi|swagger)[ \t]*:/m.test(head)) {
		return true;
	}
	return head.trimStart().startsWith('{') && /"(openapi|swagger)"[ \t\r\n]*:[ \t\r\n]*"[23]/.test(head);
}

/** `file.yaml#/a/b` seen from `from`, as a file of the same tree and a list of keys. */
function splitRef(ref, from) {
	if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
		return { remote: true };
	}
	const hash = ref.indexOf('#');
	let file = hash < 0 ? ref : ref.slice(0, hash);
	const pointer = hash < 0 ? '' : ref.slice(hash + 1);
	if (file) {
		file = path.normalize(path.join(path.dirname(from), decode(file)));
		if (file === '..' || file.startsWith('../') || path.isAbsolute(file)) {
			return { outside: true };
		}
	}
	return { file: file || from, keys: pointer.split('/').slice(1).map(part => decode(part).replace(/~1/g, '/').replace(/~0/g, '~')) };
}

function decode(part) {
	try {
		return decodeURIComponent(part);
	} catch {
		return part;
	}
}

/** Every `$ref` of a tree. Aliases share nodes, so each is visited once. */
function refsOf(root, visit) {
	const seen = new Set();
	const stack = [root];
	while (stack.length) {
		const node = stack.pop();
		if (!node || node.type === 'scalar' || seen.has(node)) {
			continue;
		}
		seen.add(node);
		if (node.type === 'seq') {
			for (let i = node.items.length - 1; i >= 0; i--) {
				stack.push(node.items[i]);
			}
			continue;
		}
		for (const [name, pair] of [...node.pairs].reverse()) {
			// An example is data: its `$ref` is not a reference.
			if (name === '$ref' && typeof pair.value.value === 'string') {
				visit(pair.value, pair.value.value);
			} else if (name !== 'example' && name !== 'examples') {
				stack.push(pair.value);
			}
		}
	}
}

/**
 * `read(file)` gives the content of a file of the tree, or nothing. Resolves a bundle: `files` maps a
 * path to `{ root }`, `{ error }` or `{ missing }`.
 */
async function load(entry, read) {
	const files = new Map();
	const queue = [entry];
	let bytes = 0;
	while (queue.length && files.size < MAX_FILES) {
		const file = queue.shift();
		if (files.has(file)) {
			continue;
		}
		const content = await read(file);
		if (content === undefined || content === null) {
			files.set(file, { missing: true });
			continue;
		}
		bytes += content.length;
		if (bytes > MAX_BYTES) {
			files.set(file, { error: { message: 'The description is too large to read (over 8 MB).', line: 0, column: 0 } });
			continue;
		}
		try {
			const root = parse(content);
			files.set(file, { root });
			refsOf(root, (node, ref) => {
				const target = splitRef(ref, file);
				if (target.file && !files.has(target.file)) {
					queue.push(target.file);
				}
			});
		} catch (error) {
			if (error.line === undefined) {
				throw error;
			}
			files.set(file, { error });
		}
	}
	return new Bundle(entry, files);
}

class Bundle {
	constructor(entry, files) {
		this.entry = entry;
		this.files = files;
		this.root = files.get(entry)?.root;
		const version = text(this.root, 'openapi') ?? String(get(this.root, 'openapi')?.value ?? '');
		this.swagger = String(get(this.root, 'swagger')?.value ?? '').startsWith('2');
		this.isApi = this.swagger || version.startsWith('3');
	}

	/** The node a `$ref` names, one step. */
	step(ref, from) {
		const target = splitRef(ref, from);
		if (target.remote) {
			return { remote: true };
		}
		const file = target.file && this.files.get(target.file);
		if (!file?.root) {
			return { broken: target.outside ? 'It points outside the folder.' : file?.error ? `${target.file} cannot be read.` : file ? `${target.file} does not exist.` : 'The file was not read.' };
		}
		let node = file.root;
		let key;
		for (const part of target.keys) {
			const pair = node.pairs?.get(part);
			const next = pair ? pair.value : node.items?.[Number(part)];
			if (!next) {
				return { broken: `Nothing is at #/${target.keys.join('/')} in ${target.file}.` };
			}
			key = pair?.key ?? next;
			node = next;
		}
		return { node, file: target.file, key: key ?? node, name: target.keys[target.keys.length - 1] ?? target.file };
	}

	/** Follows a node that is a `$ref` to what it stands for; nothing for a broken or circular chain. */
	deref(node, file) {
		const seen = new Set();
		let name;
		while (node) {
			const ref = text(node, '$ref');
			if (ref === undefined) {
				return { node, file, name };
			}
			if (seen.has(node)) {
				return;
			}
			seen.add(node);
			const next = this.step(ref, file);
			if (!next.node) {
				return;
			}
			({ node, file, name } = next);
		}
	}

	/** Every operation, with its parameters, request body and responses in one shape for 2.0 and 3.x. */
	operations() {
		const out = [];
		for (const [route, pathPair] of get(this.root, 'paths')?.pairs ?? []) {
			if (!route.startsWith('/')) {
				continue;
			}
			const item = this.deref(pathPair.value, this.entry);
			for (const [method, pair] of item?.node.pairs ?? []) {
				if (METHODS.includes(method) && pair.value.type === 'map') {
					out.push({ route, method, file: item.file, node: pair.value, at: pair.key, item: item.node, pathAt: pathPair.key });
				}
			}
		}
		return out;
	}

	parameters(operation) {
		const found = new Map();
		for (const owner of [operation.item, operation.node]) {
			for (const raw of get(owner, 'parameters')?.items ?? []) {
				const parameter = this.deref(raw, operation.file);
				const name = text(parameter?.node, 'name');
				const where = text(parameter?.node, 'in');
				if (name && where) {
					found.set(`${where} ${where === 'header' ? name.toLowerCase() : name}`, { ...parameter, name, in: where, at: raw, required: where === 'path' || get(parameter.node, 'required')?.value === true });
				}
			}
		}
		return found;
	}

	/** `{ required, at, file, content: Map(media → { schema, at, node }) }` or nothing. */
	requestBody(operation) {
		if (this.swagger) {
			const body = [...this.parameters(operation).values()].find(parameter => parameter.in === 'body');
			const schema = get(body?.node, 'schema');
			return body && { required: body.required, at: body.at, file: body.file, content: new Map([['application/json', { schema, at: body.at, node: body.node }]]) };
		}
		const pair = operation.node.pairs.get('requestBody');
		const body = pair && this.deref(pair.value, operation.file);
		return body && { required: get(body.node, 'required')?.value === true, at: pair.key, file: body.file, content: this.content(body.node) };
	}

	content(node) {
		return new Map([...(get(node, 'content')?.pairs ?? [])].map(([media, pair]) => [media, { schema: get(pair.value, 'schema'), at: pair.key, node: pair.value }]));
	}

	responses(operation) {
		const out = new Map();
		for (const [status, pair] of get(operation.node, 'responses')?.pairs ?? []) {
			const response = this.deref(pair.value, operation.file);
			if (!response || status.startsWith('x-')) {
				continue;
			}
			const schema = get(response.node, 'schema');
			const content = this.swagger ? new Map(schema ? [['application/json', { schema, at: pair.key, node: response.node }]] : []) : this.content(response.node);
			out.set(status, { at: pair.key, file: response.file, content, headers: get(response.node, 'headers')?.pairs ?? new Map(), node: response.node });
		}
		return out;
	}

	/** The schema with `$ref` followed and `allOf` merged into one set of facts. */
	effective(node, file) {
		const out = { types: undefined, nullable: false, properties: new Map(), required: new Map(), enum: undefined, items: undefined, variants: undefined, limits: new Map(), closed: false, format: undefined, at: undefined, file };
		const seen = new Set();
		const merge = (node, file) => {
			const found = this.deref(node, file);
			if (!found || seen.has(found.node) || seen.size > 200) {
				return;
			}
			seen.add(found.node);
			const schema = found.node;
			file = found.file;
			if (!out.at) {
				out.at = schema;
				out.file = file;
				out.name = found.name;
			}
			const type = get(schema, 'type');
			if (type) {
				const types = new Set((type.type === 'seq' ? type.items.map(item => item.value) : [type.value]).map(String));
				if (types.delete('null')) {
					out.nullable = true;
				}
				out.types = types;
				out.typeAt = { at: type, file };
			}
			if (get(schema, 'nullable')?.value === true || get(schema, 'x-nullable')?.value === true) {
				out.nullable = true;
			}
			const format = text(schema, 'format');
			if (format) {
				out.format = format;
			}
			const values = get(schema, 'enum');
			const constant = get(schema, 'const');
			if (values?.items || constant) {
				const list = values?.items ?? [constant];
				out.enum = new Map(list.map(item => [JSON.stringify(toValue(item)), { at: item, file }]));
				out.enumAt = { at: values ?? constant, file };
			}
			for (const [name, pair] of get(schema, 'properties')?.pairs ?? []) {
				if (!out.properties.has(name)) {
					out.properties.set(name, { node: pair.value, at: pair.key, file });
				}
			}
			for (const item of get(schema, 'required')?.items ?? []) {
				out.required.set(String(item.value), { at: item, file });
			}
			const items = get(schema, 'items');
			if (items) {
				out.items = { node: items, file };
			}
			const additional = get(schema, 'additionalProperties');
			if (additional?.value === false) {
				out.closed = { at: additional, file };
			}
			for (const name of ['minimum', 'exclusiveMinimum', 'minLength', 'minItems', 'minProperties', 'maximum', 'exclusiveMaximum', 'maxLength', 'maxItems', 'maxProperties', 'pattern']) {
				const limit = get(schema, name);
				if (limit && typeof limit.value !== 'boolean') {
					out.limits.set(name, { value: limit.value, at: limit, file });
				}
			}
			for (const key of ['oneOf', 'anyOf']) {
				const options = get(schema, key);
				if (options?.items) {
					out.variants = options.items.map((item, index) => ({ node: item, file, index }));
					out.variantsAt = { at: options, file };
				}
			}
			for (const part of get(schema, 'allOf')?.items ?? []) {
				merge(part, file);
			}
		};
		merge(node, file);
		return out;
	}
}

module.exports = { load, isApiText, splitRef, refsOf, METHODS };
