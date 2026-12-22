'use strict';
// A request of the .http format for an operation, filled from what the description says.
const { get, text, toValue } = require('./yaml');

const clean = value => String(value).replace(/[\r\n{}]+/g, ' ').trim().slice(0, 100);
const variable = name => String(name).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60);

// The client reads `{{name}}` anywhere in a request, also `{{$dotenv KEY}}`. Text of the description must
// never be one. In JSON the escaped brace is the same value, and only strings can hold two braces in a row.
const literal = json => json.replace(/\{(?=\{)/g, '{\\u007b');

/**
 * A value that fits the schema, from its example when it has one. The budget is one for the whole value,
 * and a schema that holds itself ends where it comes back.
 */
function sample(bundle, node, file, state = { left: 500, path: new Set() }) {
	const schema = bundle.effective(node, file);
	if (--state.left < 0 || !schema.at || state.path.has(schema.at) || state.path.size > 5) {
		return null;
	}
	const given = get(schema.at, 'example') ?? get(schema.at, 'default');
	if (given) {
		return toValue(given, state);
	}
	if (schema.enum) {
		return JSON.parse(schema.enum.keys().next().value ?? 'null');
	}
	const inner = (node, file) => {
		state.path.add(schema.at);
		const value = sample(bundle, node, file, state);
		state.path.delete(schema.at);
		return value;
	};
	if (schema.variants) {
		return inner(schema.variants[0]?.node, schema.variants[0]?.file);
	}
	const type = schema.types?.values().next().value ?? (schema.properties.size ? 'object' : undefined);
	if (type === 'object') {
		const out = [];
		for (const [name, property] of schema.properties) {
			if (state.left <= 0 || out.length >= 40) {
				break;
			}
			if (get(bundle.deref(property.node, property.file)?.node, 'readOnly')?.value !== true) {
				out.push([name, inner(property.node, property.file)]);
			}
		}
		return Object.fromEntries(out);
	}
	if (type === 'array') {
		return schema.items ? [inner(schema.items.node, schema.items.file)] : [];
	}
	return type === 'integer' || type === 'number' ? 0 : type === 'boolean' ? false : type === 'string' ? '' : null;
}

/** The line that names the request, which also finds it again. */
const nameOf = operation => clean(text(operation.node, 'operationId') ?? `${operation.method}${operation.route}`).replace(/\s+/g, '-');

function baseUrl(bundle) {
	const server = text(get(bundle.root, 'servers')?.items?.[0], 'url');
	const swaggerHost = text(bundle.root, 'host');
	const url = clean((server ?? (swaggerHost ? `https://${swaggerHost}${text(bundle.root, 'basePath') ?? ''}` : '')).replace(/\{[^}]*\}/g, 'x'));
	return (/^https?:\/\//.test(url) ? url : `https://example.com${url.startsWith('/') ? url : ''}`).replace(/\/+$/, '');
}

function requestText(bundle, operation) {
	const variables = new Set();
	const use = name => (variables.add(variable(name)), `{{${variable(name)}}}`);
	// Odd parts are the parameters; a brace left over in the others is text.
	let url = operation.route.replace(/\s/g, '%20').split(/\{([^{}/]*)\}/).map((part, i) => i % 2 ? use(part) : part.replace(/\{/g, '%7B').replace(/\}/g, '%7D')).join('');
	const query = [];
	const headers = [];
	for (const parameter of bundle.parameters(operation).values()) {
		if (parameter.required && parameter.in === 'query') {
			query.push(`${encodeURIComponent(parameter.name)}=${use(parameter.name)}`);
		} else if (parameter.required && parameter.in === 'header' && /^[A-Za-z0-9-]+$/.test(parameter.name)) {
			headers.push(`${parameter.name}: ${use(parameter.name)}`);
		}
	}
	url += query.length ? `?${query.join('&')}` : '';

	const body = bundle.requestBody(operation);
	const [media, content] = body && ([...body.content].find(([type]) => type.includes('json')) ?? [...body.content][0]) || [];
	let payload = '';
	if (media) {
		headers.push(`Content-Type: ${clean(media)}`);
		if (media.includes('json')) {
			const given = get(content.node, 'example');
			const value = given ? toValue(given, { left: 2000 }) : sample(bundle, content.schema, body.file);
			// A line starting with ### would begin another request; JSON strings keep theirs inside quotes.
			payload = `\n${literal(JSON.stringify(value, null, 2) ?? 'null')}\n`;
		}
	}
	const summary = clean(text(operation.node, 'summary') ?? `${operation.method.toUpperCase()} ${operation.route}`);
	const defined = [`@baseUrl = ${baseUrl(bundle)}`, ...[...variables].map(name => `@${name} = `)];
	const block = [`### ${summary}`, `# @name ${nameOf(operation)}`, `${operation.method.toUpperCase()} {{baseUrl}}${url}`, 'Accept: application/json', ...headers].join('\n');
	return { name: nameOf(operation), text: `${defined.join('\n')}\n\n${block}\n${payload}` };
}

module.exports = { requestText, nameOf };
