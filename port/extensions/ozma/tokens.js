'use strict';

// Shared by the editor provider and the database panel. Offsets in both APIs are UTF-16.
(function () {
	const types = ['keyword', 'comment', 'number', 'string', 'operator', 'namespace', 'type', 'interface',
		'property', 'parameter', 'variable', 'function', 'decorator', 'enumMember'];
	const sql = new Set(('select from join left right full outer inner cross lateral on as where with recursive and or not is in exists ' +
		'between like ilike similar to union all except intersect case when then else end distinct by order group having asc desc ' +
		'nulls first last offset limit fetch for update insert into values delete returning set conflict do nothing create drop ' +
		'table alter view begin commit rollback over partition filter cast default only inherited of using any some window').split(' '));
	const js = new Set(('import export default from const let var class extends function async await yield for if else of in while return ' +
		'switch case break continue throw try catch finally this new typeof instanceof delete void static get set').split(' '));
	const dataTypes = new Set('bool boolean integer int bigint decimal numeric float json jsonb uuid date datetime localdatetime timestamp interval string text reference'.split(' '));
	const cache = new WeakMap();

	function lookup(catalog) {
		if (!catalog) return new Map();
		if (cache.has(catalog)) return cache.get(catalog);
		const relations = new Map();
		for (const item of catalog) {
			if (item.kind !== 'Entity' && item.kind !== 'View' && item.kind !== 'Table') continue;
			const name = item.name.toLowerCase();
			const relation = { type: item.kind === 'View' ? 'interface' : 'type', fields: item.fields };
			relations.set(name, relations.has(name) ? null : relation);
			if (item.schema) relations.set(item.schema.toLowerCase() + '.' + name, relation);
		}
		cache.set(catalog, relations);
		return relations;
	}

	// OzmaDB/src/OzmaQL/OzmaQLLex.fsl permits nested block comments and doubled identifier quotes.
	function lex(text, script, json) {
		const tokens = [];
		const atom = /\s+|\/\*|=>|::|\|\||<>|!=|<=|>=|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[$@]{0,2}[\p{L}_][\p{L}\p{N}_$]*|\S/gu;
		let match;
		while ((match = atom.exec(text))) {
			const start = match.index;
			let word = match[0], type, identifier = false;
			if (/^\s/.test(word)) continue;
			let end = atom.lastIndex;
			if ((script && text.startsWith('//', start)) || (!script && !json && text.startsWith('--', start))) {
				while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end++;
				type = 'comment';
			} else if (word === '/*') {
				let depth = 1;
				while (end < text.length && depth) {
					if (text.startsWith('*/', end)) { depth--; end += 2; }
					else if (!script && text.startsWith('/*', end)) { depth++; end += 2; }
					else end++;
				}
				type = 'comment';
			} else if (word === "'" || word === '"' || word === '`') {
				const quote = word;
				while (end < text.length) {
					const ch = text[end++];
					if (ch === '\\' && end < text.length) end++;
					else if (ch === quote) {
						if (!script && text[end] === quote) end++;
						else break;
					}
				}
				if (!script && !json && quote !== "'") {
					word = text.slice(start + 1, end - 1).replaceAll(quote + quote, quote).toLowerCase();
					identifier = true;
				} else type = 'string';
			} else if (/^\d/.test(word)) type = 'number';
			else if (word.startsWith('$') && !script) type = 'parameter';
			else if (word.startsWith('@')) type = 'decorator';
			else if (/^[\p{L}_]/u.test(word)) {
				if (!script) word = word.toLowerCase();
				if (/^(true|false|null|undefined)$/.test(word)) type = 'enumMember';
				else if ((script ? js : sql).has(word)) type = 'keyword';
				else identifier = true;
			} else if (!'()[]{},;'.includes(word)) type = 'operator';
			atom.lastIndex = end;
			tokens.push({ start, end, word, type, identifier });
		}
		return tokens;
	}

	function classify(tokens, relations, script) {
		const aliases = new Set(), fields = new Set();
		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i], prev = tokens[i - 1]?.word, next = tokens[i + 1]?.word;
			if (token.type === 'string' && next === ':') token.type = 'property';
			if (!token.identifier) continue;
			if (next === '(') token.type = 'function';
			else if (prev === '=>' || prev === '.' || next === ':') token.type = 'property';
			if (script) continue;
			const source = ['from', 'join', 'into', 'update', '&'].includes(prev) ||
				(prev === '(' && tokens[i - 2]?.word === 'reference');
			const qualified = next === '.' && tokens[i + 2]?.identifier;
			const relation = relations.get(qualified ? token.word + '.' + tokens[i + 2].word : token.word);
			if (source || (qualified && relation)) {
				if (qualified) { token.type = 'namespace'; i += 2; }
				tokens[i].type = relation?.type || (prev === '&' ? 'interface' : 'type');
				if (!source || prev === '&') continue;
				for (const name of relation?.fields || []) fields.add(name.toLowerCase());
				const alias = tokens[i + (tokens[i + 1]?.word === 'as' ? 2 : 1)];
				if (alias?.identifier) aliases.add(alias.word);
			} else if (prev === 'as') token.type = 'variable';
			else if (prev === '::' || (!token.type && dataTypes.has(token.word))) token.type = 'type';
		}
		// A select list can precede the declarations of every alias that it uses.
		for (const token of tokens) {
			if (!token.identifier || token.type) continue;
			if (aliases.has(token.word)) token.type = 'variable';
			else if (fields.has(token.word)) token.type = 'property';
		}
	}

	function scan(text, catalog = [], mode = 'funql') {
		const script = mode === 'javascript', json = ['filter', 'view', 'json'].includes(mode);
		const tokens = lex(text, script, json);
		classify(tokens.filter(token => token.type !== 'comment'), lookup(catalog), script || json);
		const spans = [];
		for (const token of tokens) {
			if (!token.type) continue;
			let start = token.start;
			for (let i = start; i <= token.end; i++) {
				if (i === token.end || text[i] === '\n' || text[i] === '\r') {
					if (i > start) spans.push({ start, length: i - start, type: token.type });
					start = i + 1;
				}
			}
		}
		return spans;
	}

	function register(vscode, context) {
		const changed = new vscode.EventEmitter();
		const legend = new vscode.SemanticTokensLegend(types, []);
		let catalog = [];
		const provider = {
			onDidChangeSemanticTokens: changed.event,
			provideDocumentSemanticTokens(document, cancellation) {
				if (cancellation.isCancellationRequested) return;
				const builder = new vscode.SemanticTokensBuilder(legend);
				for (const span of scan(document.getText(), catalog)) {
					const pos = document.positionAt(span.start);
					builder.push(pos.line, pos.character, span.length, types.indexOf(span.type), 0);
				}
				return builder.build();
			}
		};
		context.subscriptions.push(changed, vscode.languages.registerDocumentSemanticTokensProvider('funql', provider, legend));
		return items => { catalog = items || []; changed.fire(); };
	}

	const api = { scan, types, register };
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
	else globalThis.ozmaTokens = api;
})();
