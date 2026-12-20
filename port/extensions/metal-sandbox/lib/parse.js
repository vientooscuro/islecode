'use strict';
// Kernel signatures from Metal source, without a compiler: compute kernels (`kernel void` or `[[kernel]]`, explicit
// template instantiations by their [[host_name]]), Core Image kernels (`[[stitchable]]`, and the functions of a
// `namespace coreimage` block built with -fcikernel), the structs and aliases their parameters name, the function
// constants and the #include lines. The helper takes buffer layouts from the pipeline's reflection, so this only has to
// name the controls the panel shows.
const path = require('node:path');

const TEXTURE = /^(texture1d|texture1d_array|texture2d|texture2d_array|texture2d_ms|texture2d_ms_array|texture3d|texturecube|texturecube_array|texture_buffer|depth2d|depth2d_array|depth2d_ms|depth2d_ms_array|depthcube|depthcube_array)\s*<\s*([\w\s]+?)\s*(?:,\s*access\s*::\s*(\w+)\s*)?>$/;
const SCALARS = new Set(['float', 'half', 'int', 'uint', 'short', 'ushort', 'char', 'uchar', 'bool', 'long', 'ulong']);
const SCALAR_ALIASES = { 'unsigned int': 'uint', unsigned: 'uint', 'unsigned short': 'ushort', 'unsigned char': 'uchar', 'signed char': 'char', int32_t: 'int', uint32_t: 'uint', int16_t: 'short', uint16_t: 'ushort', int8_t: 'char', uint8_t: 'uchar', size_t: 'ulong', float32_t: 'float', half_t: 'half' };
const VECTOR = /^(float|half|int|uint|short|ushort|char|uchar|bool)([234])$/;
const MATRIX = /^(float|half)([234])x([234])$/;
const BUILTIN = /^(thread|threads|threadgroup|threadgroups|simdgroup|simdgroups|quadgroup|quadgroups|dispatch|grid|thread_execution)_/;
const MAX_DEPTH = 6;
const MAX_ARRAY = 64;
const MAX_INCLUDES = 64;
const MAX_INCLUDE_BYTES = 2 * 1024 * 1024;

/** The text with comments and preprocessor lines turned into spaces, so offsets and line numbers still match. */
function blank(text) {
	let out = '';
	let i = 0;
	const includes = [];
	let lineStart = true;
	while (i < text.length) {
		const c = text[i];
		const next = text[i + 1];
		if (c === '/' && next === '/') {
			while (i < text.length && text[i] !== '\n') {
				out += ' ';
				i++;
			}
			continue;
		}
		if (c === '/' && next === '*') {
			const end = text.indexOf('*/', i + 2);
			const stop = end < 0 ? text.length : end + 2;
			for (; i < stop; i++) out += text[i] === '\n' ? '\n' : ' ';
			continue;
		}
		if (c === '"' || (c === "'" && !/\w/.test(text[i - 1] ?? ''))) {
			// A literal keeps its text (a [[host_name("...")]] needs it) without the brackets that would open a scope.
			let j = i + 1;
			while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
			out += c + text.slice(i + 1, Math.min(j, text.length)).replace(/[{}()[\];<>]/g, ' ') + (j < text.length && text[j] === c ? c : '');
			i = j < text.length && text[j] === c ? j + 1 : j;
			lineStart = false;
			continue;
		}
		if (lineStart && c === '#') {
			// A directive, with its continuation lines, comments inside it removed.
			let j = i;
			let directive = '';
			while (j < text.length) {
				if (text[j] === '\\' && text[j + 1] === '\n') {
					directive += ' ';
					j += 2;
					continue;
				}
				if (text[j] === '/' && text[j + 1] === '*') {
					const end = text.indexOf('*/', j + 2);
					j = end < 0 ? text.length : end + 2;
					directive += ' ';
					continue;
				}
				if (text[j] === '/' && text[j + 1] === '/') {
					while (j < text.length && text[j] !== '\n') j++;
					break;
				}
				if (text[j] === '\n') break;
				directive += text[j++];
			}
			const include = /^#\s*(?:include|import)\s*([<"])([^>"]+)[>"]/.exec(directive);
			if (include) includes.push({ path: include[2], system: include[1] === '<', line: lineOf(text, i) });
			for (; i < j; i++) out += text[i] === '\n' ? '\n' : ' ';
			continue;
		}
		if (c === '\n') lineStart = true;
		else if (!/\s/.test(c)) lineStart = false;
		out += c;
		i++;
	}
	return { code: out, includes };
}

function lineOf(text, offset) {
	let line = 0;
	for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) line++;
	return line;
}

function lineIndex(text) {
	const starts = [0];
	for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
	return offset => {
		let low = 0;
		let high = starts.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (starts[mid] <= offset) low = mid;
			else high = mid - 1;
		}
		return low;
	};
}

/** The index just past the bracket that closes the one at `open`. */
function matching(code, open, left = '{', right = '}') {
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		if (code[i] === left) depth++;
		else if (code[i] === right && --depth === 0) return i + 1;
	}
	return code.length;
}

/** Splits on commas outside <>, (), [] and {}. */
function splitTop(text, separator = ',') {
	const parts = [];
	let depth = 0;
	let current = '';
	for (const c of text) {
		if ('<([{'.includes(c)) depth++;
		else if ('>)]}'.includes(c)) depth = Math.max(0, depth - 1);
		if (c === separator && depth === 0) {
			parts.push(current);
			current = '';
		} else {
			current += c;
		}
	}
	parts.push(current);
	return parts.map(part => part.trim()).filter(Boolean);
}

const squash = text => text.replace(/\s+/g, ' ').trim();
const stripNamespaces = text => text.replace(/\b(?:metal|simd|coreimage)\s*::\s*/g, '').replace(/^\s*::\s*/, '');

/** Attributes `[[a, b(1)]]` of a declaration and the text without them. */
function attributes(text) {
	const list = [];
	const rest = text.replace(/\[\[([\s\S]*?)\]\]/g, (_, inner) => {
		for (const part of splitTop(inner)) list.push(squash(part));
		return ' ';
	});
	return { list, rest: squash(rest) };
}

/** One source file: its structs, aliases, function constants, functions (definitions and explicit instantiations). */
function parseSource(text) {
	const { code, includes } = blank(text);
	const line = lineIndex(code);
	const structs = new Map();
	const aliases = new Map();
	const constants = [];
	const functions = [];
	const scopes = [];
	let start = 0;
	let i = 0;
	const declaration = segment => {
		const flat = squash(segment);
		const constant = /^constant\s+([\w:]+)\s+(\w+)\s*\[\[\s*function_constant\s*\(\s*(\w+)\s*\)\s*\]\]$/.exec(flat);
		if (constant) {
			constants.push({ name: constant[2], type: stripNamespaces(constant[1]), index: Number(constant[3]), line: line(start + segment.search(/\S/)) });
			return;
		}
		const typedef = /^typedef\s+([\w:<>,\s]+?)\s+(\w+)$/.exec(flat);
		if (typedef && !/^(struct|union|enum)\b/.test(typedef[1])) {
			aliases.set(typedef[2], typedef[1]);
			return;
		}
		const using = /^using\s+(\w+)\s*=\s*([\w:<>,\s]+)$/.exec(flat);
		if (using) {
			aliases.set(using[1], using[2].trim());
			return;
		}
		if (/^template\s*\[\[/.test(flat) || /^template\s+(?!<)/.test(flat)) {
			const fn = functionHead(segment, start, line, scopes);
			if (fn) functions.push({ ...fn, instantiation: true });
		}
	};
	while (i < code.length) {
		const c = code[i];
		if (c === ';') {
			declaration(code.slice(start, i));
			start = ++i;
			continue;
		}
		if (c === '}') {
			scopes.pop();
			start = ++i;
			continue;
		}
		if (c !== '{') {
			i++;
			continue;
		}
		const head = squash(code.slice(start, i));
		const namespace = /(?:^|\s)namespace\s*([\w:]*)$/.exec(head);
		if (namespace) {
			scopes.push({ kind: 'namespace', name: namespace[1] });
			start = ++i;
			continue;
		}
		if (/^extern\s*"[^"]*"$/.test(head)) {
			scopes.push({ kind: 'extern' });
			start = ++i;
			continue;
		}
		const struct = /^(?:typedef\s+)?(?:template\s*<[^>]*>\s*)?(?:struct|class|union)\s*(?:\[\[[^\]]*\]\]\s*)?(\w*)\s*(?::[^{]*)?$/.exec(head);
		if (struct) {
			const end = matching(code, i);
			const tail = code.indexOf(';', end);
			const after = squash(code.slice(end, tail < 0 ? code.length : tail));
			const name = /^typedef/.test(head) ? (/^(\w+)/.exec(after)?.[1] ?? struct[1]) : struct[1];
			if (name && !/^template/.test(head.replace(/^typedef\s+/, ''))) structs.set(name, parseFields(code.slice(i + 1, end - 1)));
			i = tail < 0 ? code.length : tail + 1;
			start = i;
			continue;
		}
		if (/\)\s*(?:const\s*)?(?:\[\[[^\]]*\]\]\s*)*$/.test(head)) {
			const end = matching(code, i);
			const fn = functionHead(code.slice(start, i), start, line, scopes);
			if (fn) functions.push({ ...fn, body: code.slice(i + 1, end - 1) });
			i = end;
			start = end;
			continue;
		}
		// An initializer or an enum body: skip it and keep reading the statement.
		i = matching(code, i);
	}
	return { structs, aliases, constants, functions, includes };
}

/** A function's attributes, return type, name and parameters, from the text before its body or semicolon. */
function functionHead(segment, offset, line, scopes) {
	const close = segment.lastIndexOf(')');
	if (close < 0) return undefined;
	let depth = 0;
	let open = close;
	for (; open >= 0; open--) {
		if (segment[open] === ')') depth++;
		else if (segment[open] === '(' && --depth === 0) break;
	}
	if (open < 0) return undefined;
	const before = segment.slice(0, open);
	const named = /([A-Za-z_]\w*)\s*(<[^()]*>)?\s*$/.exec(before);
	if (!named) return undefined;
	const prefix = before.slice(0, named.index);
	const { list, rest } = attributes(prefix);
	const template = /^\s*template\b/.test(rest);
	const words = rest.replace(/^template\s*(<[^>]*>)?/, ' ').replace(/\b(static|inline|constexpr|extern|"C"|__attribute__\s*\(\(.*?\)\))\b/g, ' ');
	const stage = /\b(kernel|vertex|fragment|visible|object|mesh|intersection)\b/.exec(words)?.[1];
	const returnType = squash(stripNamespaces(words.replace(/\b(kernel|vertex|fragment|visible|object|mesh|intersection)\b/g, ' ')));
	const hostName = list.map(item => /^host_name\s*\(\s*"([^"]+)"\s*\)$/.exec(item)?.[1]).find(Boolean);
	const nameOffset = offset + before.length - named[0].length + named[0].indexOf(named[1]);
	return {
		name: hostName ?? named[1],
		sourceName: named[1],
		templateArguments: named[2],
		line: line(nameOffset),
		stage: list.includes('kernel') ? 'kernel' : stage,
		stitchable: list.includes('stitchable'),
		template: template && /^\s*template\s*</.test(rest),
		templateParameters: splitTop(/^\s*template\s*<(.*)>/.exec(rest)?.[1] ?? '').map(item => /(\w+)\s*(?:=.*)?$/.exec(item)?.[1]),
		returnType,
		parameters: splitTop(segment.slice(open + 1, close)),
		coreImageScope: scopes.some(scope => scope.kind === 'namespace' && /(^|::)coreimage$/.test(scope.name)),
	};
}

/** The members of a struct body, with a default when the member has a literal initializer. */
function parseFields(body) {
	let flat = '';
	for (let i = 0; i < body.length; i++) {
		if (body[i] === '{') {
			const end = matching(body, i);
			// A method body or a nested type ends the member before it.
			flat += ';';
			i = end - 1;
			continue;
		}
		flat += body[i];
	}
	const fields = [];
	for (const statement of splitTop(flat, ';')) {
		const { rest } = attributes(statement);
		if (!rest || /\(/.test(rest.replace(/=.*$/, '')) || /^(static|using|typedef|friend|public|private|protected|template|struct|enum|union)\b/.test(rest)) continue;
		const declarators = splitTop(rest);
		const first = /^((?:const\s+)?[\w:]+(?:\s*<[^>]*>)?(?:\s+(?:int|short|char))?)\s+(.+)$/.exec(declarators[0]);
		if (!first) continue;
		const type = first[1].replace(/^const\s+/, '');
		for (const declarator of [first[2], ...declarators.slice(1)]) {
			const parsed = /^(\w+)\s*((?:\[\s*\w*\s*\]\s*)*)(?:=\s*(.*))?$/.exec(declarator.trim());
			if (!parsed) continue;
			const dims = [...parsed[2].matchAll(/\[\s*(\w*)\s*\]/g)].map(match => match[1]);
			fields.push({ name: parsed[1], type, dims, initializer: parsed[3]?.trim() });
		}
	}
	return fields;
}

/** The numbers of an initializer such as `0.5`, `float2(1, 0)`, `{1, 2}` or `true`, else undefined. */
function literal(text) {
	if (!text) return undefined;
	const value = text.trim();
	if (value === 'true' || value === 'false') return value === 'true';
	const parts = /^(?:[\w:]+\s*)?[({]([^(){}]*)[)}]$/.exec(value)?.[1] ?? value;
	const numbers = splitTop(parts).map(part => Number(part.replace(/[fhuUlL]+$/, '').replace(/^\+/, '')));
	if (!numbers.length || numbers.some(number => !Number.isFinite(number))) return undefined;
	return numbers.length === 1 ? numbers[0] : numbers;
}

/** A type's tree: scalar, vector, matrix, struct, array or unknown, aliases and simd spellings resolved. */
function resolveType(text, context, depth = 0) {
	let name = squash(stripNamespaces(String(text).replace(/\b(const|constant|device|thread|threadgroup|volatile)\b/g, ' ')));
	for (let hops = 0; context.aliases.has(name) && hops < 8; hops++) name = squash(stripNamespaces(context.aliases.get(name)));
	name = SCALAR_ALIASES[name] ?? name;
	const simd = /^(?:simd_|vector_|matrix_|packed_)(\w+)$/.exec(name);
	if (simd && (VECTOR.test(simd[1]) || MATRIX.test(simd[1]) || SCALARS.has(simd[1]))) name = simd[1];
	const vec = /^vec\s*<\s*(\w+)\s*,\s*([234])\s*>$/.exec(name);
	if (vec) name = `${vec[1]}${vec[2]}`;
	if (SCALARS.has(name)) return { kind: 'scalar', base: name, count: 1, text: name };
	let match = VECTOR.exec(name);
	if (match) return { kind: 'vector', base: match[1], count: Number(match[2]), text: name };
	match = MATRIX.exec(name);
	if (match) return { kind: 'matrix', base: match[1], columns: Number(match[2]), rows: Number(match[3]), text: name };
	const struct = context.structs.get(name);
	if (struct && depth < MAX_DEPTH) {
		return {
			kind: 'struct',
			name,
			text: name,
			fields: struct.map(field => {
				let type = resolveType(field.type, context, depth + 1);
				for (const dim of [...field.dims].reverse()) {
					const length = /^\d+$/.test(dim) ? Number(dim) : undefined;
					type = length ? { kind: 'array', length, element: type, text: `${type.text}[${length}]` } : { kind: 'unknown', text: `${field.type}[${dim}]` };
				}
				return { name: field.name, type, default: literal(field.initializer) };
			}),
		};
	}
	return { kind: 'unknown', text: name };
}

const hasUnknown = type => type.kind === 'unknown' || (type.kind === 'struct' && type.fields.some(field => hasUnknown(field.type))) || (type.kind === 'array' && hasUnknown(type.element));

/** A parameter: its attributes, address space, reference or pointer, type text and name. */
function parseParameter(text) {
	const { list, rest } = attributes(text);
	const named = /^(.*?)([A-Za-z_]\w*)$/.exec(rest);
	const typeText = named ? named[1].trim() : rest;
	const space = /\b(device|constant|threadgroup|thread|object_data|ray_data)\b/.exec(typeText)?.[1];
	const reference = /\*\s*(const\s*)?$/.test(typeText) ? 'pointer' : /&\s*$/.test(typeText) ? 'reference' : undefined;
	const type = squash(stripNamespaces(typeText.replace(/[&*]/g, ' ').replace(/\b(const|device|constant|threadgroup|thread|object_data|ray_data|volatile|restrict)\b/g, ' ')));
	return { name: named ? named[2] : rest, attributes: list, space, reference, type, text: squash(text) };
}

function binding(attributeList, kind) {
	for (const item of attributeList) {
		const match = /^(texture|buffer|sampler|threadgroup)\s*\(\s*(\d+)\s*\)$/.exec(item);
		if (match && match[1] === kind) return Number(match[2]);
	}
	return undefined;
}

/** A compute kernel's inputs, outputs, samplers and parameters, or the reason the sandbox cannot run it. */
function classifyCompute(fn, context) {
	const base = { name: fn.name, line: fn.line };
	if (fn.template && !fn.instantiation) {
		return { ...base, reason: 'A template kernel: the sandbox runs its explicit instantiations, named with [[host_name("...")]].' };
	}
	const parameters = fn.parameters.map(parseParameter);
	const inputs = [];
	const outputs = [];
	const samplers = [];
	const params = [];
	const taken = { texture: new Set(), buffer: new Set(), sampler: new Set() };
	const pending = [];
	for (const parameter of parameters) {
		for (const kind of ['texture', 'buffer', 'sampler']) {
			const index = binding(parameter.attributes, kind);
			if (index !== undefined) taken[kind].add(index);
		}
	}
	const slot = (parameter, kind) => {
		const index = binding(parameter.attributes, kind);
		if (index !== undefined) return index;
		// Without an index the compiler gives the first free one, in the order of the arguments.
		let free = 0;
		while (taken[kind].has(free)) free++;
		taken[kind].add(free);
		return free;
	};
	for (const parameter of parameters) {
		const builtin = parameter.attributes.find(item => BUILTIN.test(item) && !/^threadgroup\s*\(/.test(item));
		if (builtin) continue;
		const texture = TEXTURE.exec(parameter.type);
		if (texture) {
			const [, shape, element, access = 'sample'] = texture;
			if (shape !== 'texture2d') return { ...base, reason: `${parameter.name} is a ${shape}: the sandbox binds 2D textures only.` };
			if (!['float', 'half'].includes(element.trim())) return { ...base, reason: `${parameter.name} is a texture of ${element.trim()}: the sandbox binds float and half textures only.` };
			const entry = { name: parameter.name, slot: slot(parameter, 'texture') };
			if (access === 'write' || access === 'read_write') outputs.push(entry);
			else inputs.push(entry);
			continue;
		}
		if (/^sampler$/.test(parameter.type)) {
			samplers.push(slot(parameter, 'sampler'));
			continue;
		}
		if (binding(parameter.attributes, 'threadgroup') !== undefined || parameter.space === 'threadgroup') {
			return { ...base, reason: `${parameter.name} is threadgroup memory, which the sandbox does not size.` };
		}
		const other = parameter.attributes.find(item => !/^(buffer)\s*\(/.test(item));
		if (other) return { ...base, reason: `${parameter.name} [[${other}]] is not an argument a compute dispatch provides.` };
		if (parameter.reference === 'pointer') {
			return { ...base, reason: `${parameter.name} is a pointer (${parameter.text}): array data the sandbox cannot make up.` };
		}
		if (/^(texture|depth)\w*\s*</.test(parameter.type) || /^(array|array_ref)\s*</.test(parameter.type)) {
			return { ...base, reason: `${parameter.name} (${parameter.type}) is not a texture2d the sandbox binds.` };
		}
		if (binding(parameter.attributes, 'buffer') === undefined && !parameter.space) {
			return { ...base, reason: `${parameter.name} has no [[buffer(n)]], [[texture(n)]] or built-in attribute.` };
		}
		pending.push(parameter);
	}
	for (const parameter of pending) {
		const type = resolveType(parameter.type, context);
		if (type.kind === 'unknown') {
			return { ...base, reason: `The type ${parameter.type} of ${parameter.name} is not declared in the file or its includes.` };
		}
		params.push({ name: parameter.name, slot: slot(parameter, 'buffer'), type });
	}
	if (!outputs.length) return { ...base, reason: 'It writes no texture2d (access::write or read_write): the sandbox shows a texture the kernel writes.' };
	return { ...base, kind: 'compute', ciLegacy: false, inputs, outputs, samplers, params, arguments: [] };
}

const CI_IMAGE = { sample_t: 'color', sample_h: 'color', sampler: 'general', sampler_h: 'general' };
const CI_VALUES = new Set(['float', 'float2', 'float3', 'float4', 'half', 'half2', 'half3', 'half4']);

/** A Core Image kernel: color (sample_t), general (sampler) or warp (float2 with destination). */
function classifyCoreImage(fn) {
	const base = { name: fn.name, line: fn.line };
	const parameters = fn.parameters.map(parseParameter);
	const types = parameters.map(parameter => parameter.type);
	const images = types.filter(type => CI_IMAGE[type]);
	const destination = types.includes('destination');
	if (!images.length && !destination) {
		return fn.stitchable ? { ...base, reason: 'A stitchable function without sample_t, sampler or destination arguments (a SwiftUI shader?): not a Core Image kernel the sandbox runs.' } : undefined;
	}
	const returns = fn.returnType;
	// In a -fcikernel block every function looks alike: one that does not return a kernel's type, or that another
	// function calls, is a helper and not listed.
	if (!fn.stitchable && (!/^(float|half)[24]$/.test(returns) || fn.calledByOthers)) return undefined;
	let kind;
	if (/^(float|half)2$/.test(returns)) {
		if (images.length) return { ...base, reason: 'A warp kernel (returns float2) takes no sample_t or sampler arguments.' };
		if (!destination) return { ...base, reason: 'A warp kernel needs a destination argument.' };
		kind = 'ci-warp';
	} else if (/^(float|half)4$/.test(returns)) {
		const kinds = new Set(images.map(type => CI_IMAGE[type]));
		if (kinds.size > 1) return { ...base, reason: 'It mixes sample_t and sampler arguments.' };
		kind = kinds.has('color') ? 'ci-color' : 'ci-general';
	} else {
		return { ...base, reason: `It returns ${returns || 'nothing'}: a Core Image kernel returns float4 (color or general) or float2 (warp).` };
	}
	const inputs = [];
	const params = [];
	const args = [];
	for (const [index, parameter] of parameters.entries()) {
		if (parameter.type === 'destination') continue;
		if (CI_IMAGE[parameter.type]) {
			args.push({ image: inputs.length });
			inputs.push({ name: parameter.name, slot: index });
			continue;
		}
		if (!CI_VALUES.has(parameter.type)) {
			return { ...base, reason: `${parameter.name} is ${parameter.type}: Core Image passes float, float2, float3, float4, sample_t, sampler and destination.` };
		}
		args.push({ param: params.length });
		params.push({ name: parameter.name, slot: index, type: resolveType(parameter.type, { aliases: new Map(), structs: new Map() }) });
	}
	if (kind === 'ci-warp') inputs.push({ name: 'Image', slot: -1 });
	return { ...base, kind, ciLegacy: !fn.stitchable, inputs, outputs: [{ name: 'Output', slot: 0 }], samplers: [], params, arguments: args };
}

/**
 * An explicit instantiation takes its attributes from the template's definition: its parameters with the template's
 * parameters replaced by the instantiation's arguments.
 */
function instantiate(fn, functions) {
	const definition = functions.find(other => other.template && !other.instantiation && other.sourceName === fn.sourceName);
	const args = splitTop(/^<(.*)>$/.exec(fn.templateArguments?.trim() ?? '')?.[1] ?? '');
	if (!definition || args.length !== definition.templateParameters.length) return fn;
	const parameters = definition.parameters.map(parameter => definition.templateParameters.reduce((text, name, index) => (name ? text.replace(new RegExp(`\\b${name}\\b`, 'g'), args[index]) : text), parameter));
	return { ...fn, parameters };
}

/** Kernels and unsupported functions of a file, given the declarations of its includes. */
function classify(parsed, context) {
	const kernels = [];
	const unsupported = [];
	const seen = new Set();
	for (const fn of parsed.functions) {
		let result;
		if (fn.stage === 'kernel') result = classifyCompute(fn.instantiation ? instantiate(fn, parsed.functions) : fn, context);
		else if (fn.stitchable || fn.coreImageScope) {
			const call = new RegExp(`\\b${fn.sourceName}\\s*\\(`);
			result = classifyCoreImage({ ...fn, calledByOthers: parsed.functions.some(other => other !== fn && other.body && call.test(other.body)) });
		}
		if (!result || seen.has(result.name)) continue;
		seen.add(result.name);
		if (result.reason) unsupported.push(result);
		else {
			kernels.push(result);
			if (result.params.some(param => hasUnknown(param.type))) result.note = 'Members of a type the sandbox does not know stay zero.';
		}
	}
	return { kernels, unsupported };
}

/**
 * Parses a file and the headers it includes (quoted ones next to the file first, then `includeDirs`; angled ones in
 * `includeDirs` only). `read(file)` resolves the text or rejects; headers are read in the extension host's thread
 * pool, never synchronously.
 */
async function analyze({ text, file, includeDirs = [], read }) {
	const context = { structs: new Map(), aliases: new Map() };
	const constants = [];
	const included = [];
	const visited = new Set([file]);
	const visit = async (parsed, from) => {
		for (const include of parsed.includes) {
			if (included.length >= MAX_INCLUDES) return;
			const candidates = [...(include.system ? [] : [path.join(path.dirname(from), include.path)]), ...includeDirs.map(dir => path.join(dir, include.path))];
			for (const candidate of candidates) {
				if (visited.has(candidate)) break;
				let source;
				try {
					source = await read(candidate);
				} catch {
					continue;
				}
				visited.add(candidate);
				if (source.length > MAX_INCLUDE_BYTES) break;
				included.push(candidate);
				const header = parseSource(source);
				await visit(header, candidate);
				merge(header);
				break;
			}
		}
	};
	const merge = parsed => {
		for (const [name, fields] of parsed.structs) context.structs.set(name, fields);
		for (const [name, target] of parsed.aliases) context.aliases.set(name, target);
		constants.push(...parsed.constants);
	};
	const parsed = parseSource(text);
	await visit(parsed, file);
	merge(parsed);
	const { kernels, unsupported } = classify(parsed, context);
	const functionConstants = [];
	for (const constant of constants) {
		const type = resolveType(constant.type, context);
		if ((type.kind === 'scalar' || type.kind === 'vector') && !functionConstants.some(item => item.index === constant.index)) {
			functionConstants.push({ name: constant.name, index: constant.index, type });
		}
	}
	return { kernels, unsupported, constants: functionConstants, includes: included, coreImageLegacy: kernels.some(kernel => kernel.ciLegacy) };
}

module.exports = { analyze, parseSource, parseParameter, resolveType, literal, blank, splitTop, classify, MAX_ARRAY };
