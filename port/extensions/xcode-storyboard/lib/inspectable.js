'use strict';
// Only directly declared, writable instance properties with an explicit Interface Builder type.
// The controls supported here are the intersection of Apple's IBInspectable types and edit.runtimeSpec.
const { validClass, validIdent } = require('./codeconn');

const OBJECTS = new Map([['NSString', 'string'], ['UIColor', 'color'], ['UIImage', 'image']]);
const GEOMETRY = new Map([['CGPoint', 'point'], ['CGSize', 'size'], ['CGRect', 'rect']]);
const RESERVED = new Set('_ self super class struct enum if else while for switch case default break continue return static do goto __proto__ constructor prototype'.split(' '));
const SWIFT_RESERVED = new Set('associatedtype deinit extension fileprivate func import init inout internal let open operator private protocol public subscript typealias var false nil true in guard throw throws try defer'.split(' '));
const LIMIT = 256;

// Leave literals as opaque tokens so their contents cannot close a declaration or join two identifiers.
// Swift permits nested comments and quoted expressions inside string interpolation.
function tokenize(source, swift) {
	const words = [];
	const pairs = [];
	const stack = [];
	const breaks = new Set();
	const token = /\s+|[A-Za-z0-9_$\u0080-\uffff]+|#+|\/\/|\/\*|./sy;
	const closing = { '(': ')', '[': ']', '{': '}' };
	let at = 0;
	function next(depth) {
		if (depth > 24 || at >= source.length) return;
		token.lastIndex = at;
		let word = token.exec(source)[0];
		at = token.lastIndex;
		if (/^\s/.test(word)) return '';
		if (word === '//' || (!swift && word.startsWith('#'))) {
			do {
				const end = source.indexOf('\n', at);
				if (end < 0) { at = source.length; break; }
				at = end + 1;
			} while (!swift && source[at - (source[at - 2] === '\r' ? 3 : 2)] === '\\');
			return '';
		}
		if (word === '/*') {
			let level = 1;
			while (level && at < source.length) {
				if (source.startsWith('*/', at)) { level--; at += 2; }
				else if (swift && source.startsWith('/*', at)) { level++; at += 2; }
				else at++;
			}
			return level ? undefined : '';
		}
		if (!swift && /^(?:u8|[uUL])?R$/.test(word) && source[at] === '"') {
			const tag = /^"([^\s()\\]{0,16})\(/.exec(source.slice(at, at + 18));
			if (!tag) return;
			const stop = ')' + tag[1] + '"';
			const end = source.indexOf(stop, at + tag[0].length);
			if (end < 0) return;
			at = end + stop.length;
			return '""';
		}
		let hashes = '';
		if (swift && word.startsWith('#') && source[at] === '"') {
			if (word.length > 32) return;
			hashes = word;
			word = source[at++];
		}
		if (word !== '"' && (swift || word !== "'")) return word;
		if (swift && source.startsWith('""', at)) { word = '"""'; at += 2; }
		const stop = word + hashes;
		const escape = '\\' + hashes;
		while (at < source.length) {
			if (source.startsWith(stop, at)) { at += stop.length; return '""'; }
			if (!source.startsWith(escape, at)) { at++; continue; }
			at += escape.length;
			const escaped = source[at++];
			if (!swift || escaped !== '(') continue;
			let level = 1;
			while (level) {
				const piece = next(depth + 1);
				if (piece === undefined) return;
				if (piece === '(') level++;
				if (piece === ')') level--;
			}
		}
	}
	while (at < source.length) {
		const start = at;
		const word = next(0);
		if (word === undefined || words.length >= 100000) return;
		if (!word) {
			if (/[\r\n]/.test(source.slice(start, at))) breaks.add(words.length);
			continue;
		}
		if (Object.hasOwn(closing, word)) {
			if (stack.length >= LIMIT) return;
			stack.push(words.length);
		} else if (word === ')' || word === ']' || word === '}') {
			const open = stack.pop();
			if (open === undefined || closing[words[open]] !== word) return;
			pairs[open] = words.length;
			pairs[words.length] = open;
		}
		words.push(word);
	}
	if (!stack.length) return { words, pairs, breaks };
}

function accessible({ words, pairs }, index, property) {
	let inspectable = false;
	for (let i = index - 1; i >= 0; i--) {
		if (index - i > 32) return false;
		const word = words[i];
		if (word === ')') {
			const open = pairs[i];
			if (words[open - 2] === '@') {
				if (property && words[open - 1] === 'objc') return false;
				i = open - 2;
				continue;
			}
			if (words[open + 1] !== 'set') break;
			i = open;
		} else if (words[i - 1] === '@') {
			if (word === 'IBInspectable') inspectable = true;
			else if (property && !['objc', 'MainActor'].includes(word)) return false;
			i--;
		} else if (['private', 'fileprivate', 'package', 'class', 'static'].includes(word)) {
			return false;
		} else if (!['open', 'public', 'internal', 'final', 'dynamic', 'override', 'lazy'].includes(word)) break;
	}
	return !property || inspectable;
}

function writableAccessors({ words, pairs }, start) {
	let get = false;
	let set = false;
	let observer = false;
	for (let i = start + 1; i < pairs[start];) {
		const name = words[i++];
		if (name === 'get') get = true;
		else if (name === 'set') set = true;
		else if (name === 'didSet' || name === 'willSet') observer = true;
		else return false;
		if (words[i] === '(') i = pairs[i] + 1;
		if (words[i] !== '{') return false;
		i = pairs[i] + 1;
	}
	return observer || (get && set);
}

function swiftType(stream, index) {
	const { words, breaks } = stream;
	let name = words[index++];
	if (words[index] === '.') {
		const module = name;
		name = words[index + 1];
		index += 2;
		const expected = GEOMETRY.has(name) || name === 'CGFloat' ? 'CoreGraphics' : name === 'NSString' ? 'Foundation' : ['UIColor', 'UIImage'].includes(name) ? 'UIKit' : 'Swift';
		if (module !== expected) return;
	}
	const optional = words[index] === '?' || words[index] === '!';
	if (optional) index++;
	const after = words[index];
	if (after === '{') {
		if (!writableAccessors(stream, index)) return;
	} else if (!['=', ';', '}'].includes(after) && !(breaks.has(index) && (after === '@' || validIdent(after)))) return;
	if (name === 'String') return 'string';
	if (OBJECTS.has(name)) return OBJECTS.get(name);
	if (optional) return;
	if (name === 'Bool') return 'boolean';
	if (/^(?:U?Int(?:8|16|32|64)?|Float|Double|CGFloat)$/.test(name)) return 'number';
	return GEOMETRY.get(name);
}

function swiftProperties(stream, className, add) {
	const { words, pairs } = stream;
	const short = className.split('.').pop();
	for (let i = 0; i < words.length; i++) {
		if (pairs[i] > i) { i = pairs[i]; continue; }
		if (!['class', 'extension'].includes(words[i]) || words[i - 1] === '.' || !accessible(stream, i, false)) continue;
		let name = words[i + 1];
		let open = i + 2;
		while (words[i] === 'extension' && words[open] === '.' && open < i + 9) {
			name += '.' + words[open + 1];
			open += 2;
		}
		if (name !== short && name !== className) continue;
		if (words[open] === ':') {
			while (open - i < 100 && words[open] && !['{', '}', ';', 'class', 'extension', 'struct', 'func'].includes(words[open])) open++;
		}
		if (words[open] !== '{') continue;
		for (let j = open + 1; j < pairs[open]; j++) {
			if (pairs[j] > j) { j = pairs[j]; continue; }
			if (words[j] === 'var' && words[j + 2] === ':' && accessible(stream, j, true)) add(words[j + 1], swiftType(stream, j + 3));
		}
		i = pairs[open];
	}
}

function objcProperty(words, start, end, add) {
	if (end - start > 48 || words[end] !== ';') return;
	const parts = words.slice(start, end);
	if (parts[0] === '(') {
		const close = parts.indexOf(')');
		if (close < 0 || parts.slice(0, close).some(word => ['readonly', 'class', 'setter'].includes(word))) return;
		parts.splice(0, close + 1);
	}
	if (parts.shift() !== 'IBInspectable') return;
	const key = parts.pop();
	const type = parts.filter(word => !['_Nullable', '_Nonnull', '_Null_unspecified', '__nullable', '__nonnull'].includes(word)).join(' ');
	if (['BOOL', 'bool', '_Bool'].includes(type)) add(key, 'boolean');
	else if (/^(?:CGFloat|NSU?Integer|float|double|u?int(?:8|16|32|64)_t|(?:(?:un)?signed )?(?:int|(?:short|long|long long)(?: int)?))$/.test(type)) add(key, 'number');
	else if (type.endsWith(' *')) add(key, OBJECTS.get(type.slice(0, -2)));
	else add(key, GEOMETRY.get(type));
}

function objcProperties({ words, pairs }, className, add) {
	const short = className.split('.').pop();
	for (let i = 0; i < words.length; i++) {
		if (pairs[i] > i) { i = pairs[i]; continue; }
		if (words[i] !== '@' || words[i + 1] !== 'interface' || words[i + 2] !== short) continue;
		let start = i + 3;
		if (words[start] === '(') {
			if (pairs[start] !== start + 1 && (pairs[start] !== start + 2 || !validIdent(words[start + 1]))) continue;
			start = pairs[start] + 1;
		}
		if (![':', '<', '{', '@'].includes(words[start])) continue;
		let end = start;
		while (end < words.length && !(words[end] === '@' && ['end', 'interface', 'implementation'].includes(words[end + 1]))) end++;
		if (words[end + 1] !== 'end') { i = end - 1; continue; }
		for (let j = start; j < end; j++) {
			if (pairs[j] > j) { j = pairs[j]; continue; }
			if (words[j] !== '@' || words[j + 1] !== 'property') continue;
			const from = j + 2;
			let stop = from;
			while (stop < end && ![';', '@', '{'].includes(words[stop])) stop++;
			objcProperty(words, from, stop, add);
			j = stop - 1;
		}
		i = end + 1;
	}
}

function inspectableProperties(source, language, className) {
	if (typeof source !== 'string' || source.length > 1024 * 1024 || !source.includes('IBInspectable') || !validClass(className)) return [];
	const swift = language === 'swift';
	if (!swift && !['objc', 'objective-c', 'objective-cpp', 'objcpp'].includes(language)) return [];
	const stream = tokenize(source, swift);
	if (!stream) return [];
	const found = new Map();
	const add = (name, type) => {
		if (!type || !validIdent(name) || RESERVED.has(name) || (swift && SWIFT_RESERVED.has(name))) return;
		if (found.has(name)) {
			if (found.get(name) !== type) found.set(name, undefined);
		} else if (found.size < LIMIT) found.set(name, type);
	};
	(swift ? swiftProperties : objcProperties)(stream, className, add);
	return [...found].filter(([, type]) => type).map(([name, type]) => ({ name, type }));
}

module.exports = { inspectableProperties };
