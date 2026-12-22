'use strict';

// The text documents of a fake vscode: untitled ones, and those of the registered file system providers.
function withDocuments(vscode, documents, options = {}) {
	class Emitter {
		listeners = [];
		event = listener => {
			this.listeners.push(listener);
			return { dispose: () => { this.listeners = this.listeners.filter(one => one !== listener); } };
		};
		fire(value) { for (const listener of [...this.listeners]) listener(value); }
		dispose() {}
	}
	vscode.EventEmitter ??= Emitter;
	const uriOf = (scheme, path) => ({ scheme, path, fsPath: path, toString: () => scheme + ':' + encodeURI(path) });
	const providers = new Map(), opened = new Emitter(), changed = new Emitter(), closed = new Emitter(), saving = new Emitter();
	const text = bytes => new TextDecoder().decode(bytes);
	class FileSystemError extends Error {}
	for (const kind of ['FileNotFound', 'NoPermissions', 'Unavailable']) FileSystemError[kind] = message => new FileSystemError(typeof message === 'string' ? message : kind);
	Object.assign(vscode, { FileSystemError, FileType: { File: 1 }, FileChangeType: { Changed: 1 }, TextDocumentSaveReason: { Manual: 1, AfterDelay: 2 } });
	vscode.Uri = { ...vscode.Uri, from: ({ scheme, path }) => uriOf(scheme, path), parse: value => uriOf(value.slice(0, value.indexOf(':')), decodeURI(value.slice(value.indexOf(':') + 1))) };
	vscode.languages = { ...vscode.languages, async setTextDocumentLanguage(document, language) { document.languageId = language; return document; } };

	function document(uri, languageId, content, isDirty) {
		const own = {
			uri, languageId, text: content, isDirty, isClosed: false,
			getText() { return this.text; },
			edit(next, dirty = true) { this.text = next; this.isDirty = dirty; changed.fire({ document: this }); },
			// Answers the error a save would show.
			async save(reason = 1) {
				saving.fire({ document: this, reason });
				const written = this.text;
				try { await providers.get(uri.scheme).writeFile(uri, new TextEncoder().encode(written)); } catch (error) { return error.message; }
				if (this.text === written) this.edit(written, false);
			},
			async revert() { this.edit(text(await providers.get(uri.scheme).readFile(uri)), false); },
			close() { this.isClosed = true; documents.splice(documents.indexOf(this), 1); closed.fire(this); },
		};
		documents.push(own);
		opened.fire(own);
		options.onCreate?.();
		return own;
	}
	Object.assign(vscode.workspace, {
		onDidOpenTextDocument: opened.event, onDidChangeTextDocument: changed.event, onDidCloseTextDocument: closed.event, onWillSaveTextDocument: saving.event,
		registerFileSystemProvider(scheme, provider) {
			providers.set(scheme, provider);
			// A clean document follows its file.
			provider.onDidChangeFile(async events => {
				for (const { uri } of events) {
					const open = documents.find(one => one.uri.toString() === uri.toString());
					if (open && !open.isDirty) await open.revert();
				}
			});
			return { dispose() {} };
		},
		async openTextDocument(target) {
			if (!target.scheme) return document(uriOf('untitled', 'Untitled-' + (documents.length + 1)), target.language, target.content, true);
			const known = documents.find(one => one.uri.toString() === target.toString());
			if (known) return known;
			const content = text(await providers.get(target.scheme).readFile(target));
			return document(target, target.path.endsWith('.funql') ? 'funql' : 'javascript', content, false);
		},
	});
	// What the workbench opens from its backup after a restart.
	return { providers, restore: (uri, content) => document(vscode.Uri.parse(uri), 'javascript', content, true) };
}

module.exports = { withDocuments };
