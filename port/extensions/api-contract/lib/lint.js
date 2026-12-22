'use strict';
// Only what breaks a client generator or a reader: broken references, repeated operationId, path
// parameters nobody declares and examples that contradict their schema.
const { get, text, toValue } = require('./yaml');
const { refsOf } = require('./spec');
const { flat } = require('./safe');

const MAX_PROBLEMS = 200;
const short = value => JSON.stringify(value)?.slice(0, 40) ?? 'nothing';

const kind = value => value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;

/** Why the example does not fit, or nothing. */
function mismatch(bundle, node, schemaNode, file, path, budget) {
	if (--budget.left < 0 || !node) {
		return;
	}
	const schema = bundle.effective(schemaNode, file);
	if (!schema.at) {
		return;
	}
	const at = path || 'the value';
	const value = node.type === 'scalar' ? node.value : node.type === 'seq' ? [] : {};
	const type = kind(value);
	if (value === null) {
		return schema.nullable || !schema.types ? undefined : { node, message: `${at} is null and the schema does not allow it.` };
	}
	if (schema.variants) {
		const fits = schema.variants.some(variant => !mismatch(bundle, node, variant.node, variant.file, path, budget));
		if (!fits) {
			return { node, message: `${at} fits none of the shapes of oneOf or anyOf.` };
		}
	}
	if (schema.types && !schema.types.has(type) && !(type === 'integer' && schema.types.has('number'))) {
		// An unquoted date is still text to the tools that read it.
		return { node, message: `${at} is ${type}, the schema says ${[...schema.types].join(' or ')}.` };
	}
	if (schema.enum && !schema.enum.has(JSON.stringify(toValue(node)))) {
		return { node, message: `${at} is ${short(toValue(node))}, which is not in enum.` };
	}
	if (node.type === 'seq' && schema.items) {
		for (const [index, item] of node.items.entries()) {
			const found = mismatch(bundle, item, schema.items.node, schema.items.file, `${path}[${index}]`, budget);
			if (found) {
				return found;
			}
		}
	}
	if (node.type === 'map') {
		for (const name of schema.required.keys()) {
			const property = schema.properties.get(name);
			const optional = property && ['readOnly', 'writeOnly'].some(flag => get(bundle.deref(property.node, property.file)?.node, flag)?.value === true);
			if (!node.pairs.has(name) && !optional && !schema.variants) {
				return { node, message: `${at} has no ${name}, which is required.` };
			}
		}
		for (const [name, pair] of node.pairs) {
			const property = schema.properties.get(name);
			if (property) {
				const found = mismatch(bundle, pair.value, property.node, property.file, path ? `${path}.${name}` : name, budget);
				if (found) {
					return found;
				}
			} else if (schema.closed && !schema.variants) {
				return { node: pair.value, message: `${at} has ${name}, and additionalProperties is false.` };
			}
		}
	}
}

function lint(bundle) {
	const problems = [];
	const add = (file, at, message, severity = 'warning') => {
		if (problems.length < MAX_PROBLEMS) {
			problems.push({ file, at, message: flat(message, 300), severity });
		}
	};
	for (const [file, { root, error }] of bundle.files) {
		if (error) {
			add(file, error, `API Contract cannot read this file: ${error.message}`, 'information');
			continue;
		}
		if (root) {
			refsOf(root, (node, ref) => {
				const target = bundle.step(ref, file);
				if (target.broken) {
					add(file, node, `Unresolved $ref. ${target.broken}`, 'error');
				}
			});
		}
	}
	if (!bundle.root) {
		return problems;
	}

	const ids = new Map();
	const budget = { left: 50_000 };
	const example = (holder, schema, file) => {
		const examples = [get(holder, 'example')];
		for (const [, pair] of get(holder, 'examples')?.pairs ?? []) {
			const found = bundle.deref(pair.value, file);
			examples.push(get(found?.node, 'value'));
		}
		for (const node of examples) {
			const found = node && schema && mismatch(bundle, node, schema, file, '', budget);
			if (found) {
				add(file, found.node, `The example does not match its schema: ${found.message}`);
			}
		}
	};

	const operations = bundle.operations();
	for (const operation of operations) {
		const id = operation.node.pairs.get('operationId');
		if (id && typeof id.value.value === 'string') {
			const first = ids.get(id.value.value);
			if (first) {
				add(operation.file, id.value, `Duplicate operationId ${id.value.value}, first used by ${first}.`, 'error');
			} else {
				ids.set(id.value.value, `${operation.method.toUpperCase()} ${operation.route}`);
			}
		}
		const parameters = [...bundle.parameters(operation).values()];
		const templated = new Set([...operation.route.matchAll(/\{([^}/]*)\}/g)].map(match => match[1]));
		for (const name of templated) {
			if (!parameters.some(parameter => parameter.in === 'path' && parameter.name === name)) {
				add(operation.file, operation.at, `The path parameter {${name}} is not declared.`, 'error');
			}
		}
		for (const parameter of parameters) {
			if (parameter.in === 'path' && !templated.has(parameter.name)) {
				add(operation.file, parameter.at, `The path has no {${parameter.name}} for this parameter.`);
			}
			example(parameter.node, get(parameter.node, 'schema'), parameter.file);
		}
		const body = bundle.requestBody(operation);
		for (const media of body?.content.values() ?? []) {
			example(media.node, media.schema, body.file);
		}
		for (const response of bundle.responses(operation).values()) {
			for (const media of response.content.values()) {
				example(media.node, media.schema, response.file);
			}
		}
	}

	// Examples written inside the schemas themselves.
	const schemas = get(get(bundle.root, 'components'), 'schemas') ?? get(bundle.root, 'definitions');
	for (const [, pair] of schemas?.pairs ?? []) {
		example(pair.value, pair.value, bundle.entry);
		for (const [, property] of get(pair.value, 'properties')?.pairs ?? []) {
			if (text(property.value, '$ref') === undefined) {
				example(property.value, property.value, bundle.entry);
			}
		}
	}
	return problems;
}

module.exports = { lint };
