'use strict';
// The controls the panel shows for a kernel's parameters and function constants, the values kept for them, and the
// value trees the helper writes into buffers by reflection.
const { MAX_ARRAY } = require('./parse');

const MAX_CONTROLS = 256;
const COMPONENTS = ['x', 'y', 'z', 'w'];
const INTEGER = new Set(['int', 'uint', 'short', 'ushort', 'char', 'uchar', 'long', 'ulong']);
const RANGES = { uint: [0, 4294967295], ushort: [0, 65535], uchar: [0, 255], ulong: [0, Number.MAX_SAFE_INTEGER], int: [-2147483648, 2147483647], short: [-32768, 32767], char: [-128, 127], long: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER] };

const looksLikeColor = name => /colou?r|tint|rgb/i.test(name);

/** The value a control starts with: the member's initializer, else 0.5 for floats, 1 for integers, identity matrices. */
function defaultValue(type, name, given) {
	const count = type.kind === 'matrix' ? type.columns * type.rows : type.count;
	if (type.base === 'bool') {
		if (count === 1) return typeof given === 'boolean' ? given : Boolean(given ?? false);
		return Array.from({ length: count }, (_, index) => (Array.isArray(given) ? Boolean(given[index] ?? given[0]) : Boolean(given ?? false)));
	}
	if (type.kind === 'matrix') {
		if (Array.isArray(given) && given.length === count) return given.map(Number);
		const diagonal = typeof given === 'number' ? given : 1;
		return Array.from({ length: count }, (_, index) => (index % type.rows === Math.floor(index / type.rows) ? diagonal : 0));
	}
	const fallback = INTEGER.has(type.base) ? 1 : 0.5;
	if (count === 1) return typeof given === 'number' ? given : Array.isArray(given) && typeof given[0] === 'number' ? given[0] : fallback;
	// float4(1) fills every component, as in Metal.
	return Array.from({ length: count }, (_, index) => {
		if (Array.isArray(given)) return Number(given.length === 1 ? given[0] : (given[index] ?? (index === 3 ? 1 : 0)));
		if (typeof given === 'number') return given;
		return looksLikeColor(name) ? 1 : fallback;
	});
}

/**
 * The flat list of controls for a kernel: one per scalar, vector or matrix leaf of each parameter, with a key such as
 * `b0.tint` (buffer 0) or `a1` (Core Image argument 1), then one per function constant (`c3`).
 */
function controls(kernel, constants = []) {
	const list = [];
	const walk = (type, key, label, given, depth) => {
		if (list.length >= MAX_CONTROLS) return;
		if (type.kind === 'struct') {
			for (const field of type.fields) walk(field.type, `${key}.${field.name}`, `${label}.${field.name}`, field.default, depth + 1);
			return;
		}
		if (type.kind === 'array') {
			for (let index = 0; index < Math.min(type.length, MAX_ARRAY); index++) walk(type.element, `${key}[${index}]`, `${label}[${index}]`, Array.isArray(given) ? given[index] : undefined, depth + 1);
			return;
		}
		if (type.kind === 'unknown') {
			list.push({ key, label, kind: 'unknown', type: type.text, readonly: true });
			return;
		}
		const count = type.kind === 'matrix' ? type.columns * type.rows : type.count;
		const integer = INTEGER.has(type.base);
		const control = {
			key,
			label,
			kind: type.base === 'bool' ? 'bool' : integer ? 'int' : 'float',
			base: type.base,
			type: type.text,
			count,
			columns: type.kind === 'matrix' ? type.columns : 1,
			rows: type.kind === 'matrix' ? type.rows : count,
			default: defaultValue(type, label, given),
			step: integer ? 1 : 0.01,
		};
		if (integer) [control.min, control.max] = RANGES[type.base];
		if (control.kind === 'float' && (count === 3 || count === 4) && type.kind === 'vector' && looksLikeColor(label.split('.').pop())) control.color = true;
		control.components = type.kind === 'matrix' ? Array.from({ length: count }, (_, index) => `[${Math.floor(index / type.rows)}][${index % type.rows}]`) : count > 1 ? COMPONENTS.slice(0, count) : [];
		list.push(control);
	};
	for (const param of kernel.params) {
		const root = kernel.kind === 'compute' ? `b${param.slot}` : `a${param.slot}`;
		walk(param.type, root, param.name, undefined, 0);
	}
	for (const constant of constants) walk(constant.type, `c${constant.index}`, `${constant.name} (function constant ${constant.index})`, undefined, 0);
	return list;
}

function clampNumber(control, value) {
	let number = Number(value);
	if (!Number.isFinite(number)) return undefined;
	if (control.kind === 'int') {
		number = Math.round(number);
		number = Math.min(control.max, Math.max(control.min, number));
	}
	return number;
}

/** A stored or sent value for a control, if it fits the control; otherwise undefined. */
function coerce(control, value) {
	if (control.readonly) return undefined;
	if (control.kind === 'bool') {
		if (control.count === 1) return typeof value === 'boolean' ? value : undefined;
		return Array.isArray(value) && value.length === control.count && value.every(item => typeof item === 'boolean') ? value : undefined;
	}
	if (control.count === 1) return clampNumber(control, value);
	if (!Array.isArray(value) || value.length !== control.count) return undefined;
	const numbers = value.map(item => clampNumber(control, item));
	return numbers.every(item => item !== undefined) ? numbers : undefined;
}

/** The values of every control: the kept one when it still fits, else the default. Stale keys are dropped. */
function resolveValues(list, stored = {}) {
	const values = {};
	for (const control of list) {
		if (control.readonly) continue;
		values[control.key] = coerce(control, stored[control.key]) ?? control.default;
	}
	return values;
}

function setPath(tree, segments, value) {
	let node = tree;
	for (let index = 0; index < segments.length - 1; index++) {
		const segment = segments[index];
		const nextIsIndex = typeof segments[index + 1] === 'number';
		node[segment] ??= nextIsIndex ? [] : {};
		node = node[segment];
	}
	node[segments.at(-1)] = value;
}

/** `b0.tint[2].x` as ['b0', 'tint', 2, 'x']. */
function segments(key) {
	return [...key.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map(match => (match[2] !== undefined ? Number(match[2]) : match[1]));
}

/** The parts of a run request that carry values: buffer values by slot, Core Image arguments, function constants. */
function requestValues(kernel, constants, values) {
	const tree = {};
	for (const [key, value] of Object.entries(values)) setPath(tree, segments(key), value);
	const params = kernel.kind === 'compute' ? kernel.params.map(param => ({ slot: param.slot, value: tree[`b${param.slot}`] })) : [];
	const args = kernel.kind === 'compute' ? [] : kernel.arguments.map(argument => (argument.image !== undefined ? { image: argument.image } : { value: tree[`a${kernel.params[argument.param].slot}`] ?? 0 }));
	const constantValues = constants.map(constant => ({ index: constant.index, type: constant.type.text, value: tree[`c${constant.index}`] }));
	return { params, arguments: args, constants: constantValues };
}

module.exports = { controls, resolveValues, coerce, requestValues, segments, defaultValue, MAX_CONTROLS };
