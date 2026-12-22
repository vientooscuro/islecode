'use strict';
// The designer of one document without the vscode API: it reads the text, turns the page's messages into edits of the
// form and of its code, and sends the page the form again after each change (test/session.test.ts). `host` is
// { path, getText, getVersion, post, apply(docEdits, codeEdits, version, files), loadCode(form), loadBases(classes),
//   standIns(), setStandIn(cls, look), openCode(path, offset), openText, showInfo }.
const { openForm } = require('./lib/open');
const { describe, inspect, palette } = require('./lib/view');
const { languageOf } = require('./lib/code/index');
const { LOOKS } = require('./lib/looks');
const { FormError, applyEdits, need } = require('./lib/util');

const id = value => typeof value === 'string' && value.length > 0 && value.length < 2000;
const ids = value => Array.isArray(value) && value.length > 0 && value.length <= 5000 && value.every(id);
const number = value => value === undefined || Number.isFinite(value) && Math.abs(value) < 1e6;
const rect = value => value === undefined || typeof value === 'object' && value !== null && ['x', 'y', 'w', 'h', 'row', 'col'].every(key => number(value[key])) && (value.before === undefined || id(value.before)) && (value.slot === undefined || id(value.slot));
const MESSAGES = {
	ready: () => true, openText: () => true, openCode: () => true,
	select: m => Array.isArray(m.ids) && (m.ids.length === 0 || ids(m.ids)),
	setField: m => ids(m.ids) && id(m.field), setFrames: m => typeof m.frames === 'object' && m.frames !== null && Object.entries(m.frames).every(([key, value]) => id(key) && rect(value)),
	add: m => id(m.parent) && id(m.cls) && rect(m.rect), remove: m => ids(m.ids), move: m => id(m.id) && id(m.parent) && rect(m.rect),
	rename: m => id(m.id) && id(m.name), setTitle: m => id(m.id) && typeof m.title === 'string' && m.title.length < 1000, copy: m => ids(m.ids) && (m.parent === undefined || id(m.parent)),
	openEvent: m => id(m.id) && id(m.event) && (m.handler === undefined || id(m.handler)), clearEvent: m => id(m.id) && id(m.event),
	setStandIn: m => id(m.cls) && (m.look === undefined || LOOKS.includes(m.look)),
	measure: m => typeof m.sizes === 'object' && m.sizes !== null && Object.entries(m.sizes).every(([key, value]) => id(key) && value && Number.isFinite(value.w) && Number.isFinite(value.h)),
};

function createSession(host) {
	let form, version = -1, started = false, selected = [], disposed = false, sentPalette = false;
	let measured = new Map(), bases = new Map();
	const asked = new Set();
	let queue = Promise.resolve(), turn = 0;

	function parse() {
		version = host.getVersion();
		try { form = openForm(host.path, host.getText()); return undefined; }
		catch (error) { form = undefined; return error.message; }
	}
	function send() {
		const problem = parse();
		if (!form) return host.post({ type: 'error', message: problem });
		const view = describe(form, { standIns: host.standIns(), bases: new Map([...(form.promoted ?? []), ...bases]), measured });
		selected = selected.filter(item => form.nodes.has(item));
		host.post({ type: 'form', ...view, ...(sentPalette ? {} : { palette: palette(form.catalog), looks: LOOKS.filter(look => !['form', 'component', 'unknown'].includes(look)) }), selected });
		sentPalette = true;
		void sendInspect();
		const wanted = view.unknown.filter(cls => !asked.has(cls));
		if (wanted.length) {
			wanted.forEach(cls => asked.add(cls));
			void host.loadBases(form, wanted).then(found => { if (disposed || !found?.size) return; for (const [cls, base] of found) if (!bases.has(cls)) bases.set(cls, base); send(); }, () => {});
		}
	}
	async function sendInspect() {
		const now = ++turn;
		const data = form && selected.length ? inspect(form, selected) : undefined;
		host.post({ type: 'inspect', data });
		if (!data?.events.some(event => event.auto)) return;
		// Qt and Swing keep the handlers in the code alone.
		const at = form, files = await host.loadCode(form);
		if (disposed || now !== turn || at !== form) return;
		const language = languageOf(form);
		for (const event of data.events) if (event.auto && language.locate(files, form, event.auto)) event.handler = event.auto;
		if (data.events.some(event => event.handler)) host.post({ type: 'inspect', data });
	}

	/** One user action is one undo step over the form and its code. */
	async function commit(docEdits, codeEdits = [], files = []) {
		if (!docEdits.length && !codeEdits.length) return false;
		if (!await host.apply(docEdits, codeEdits, version, files)) throw new FormError('The file changed while it was edited. Try again.');
		return true;
	}
	/** Several steps, each on the result of the one before, as one replacement. */
	function steps(run) {
		const before = host.getText();
		let text = before, current = form;
		const step = edits => { text = applyEdits(text, edits); current = openForm(host.path, text); describe(current, { measured }); return current; };
		const result = run(() => current, step);
		let start = 0, end = 0;
		while (start < before.length && before[start] === text[start]) start++;
		while (end < before.length - start && end < text.length - start && before[before.length - 1 - end] === text[text.length - 1 - end]) end++;
		return { result, form: current, edits: start === before.length && text.length === before.length ? [] : [{ start, end: before.length - end, text: text.slice(start, text.length - end) }] };
	}

	const handlers = {
		ready() { started = true; sentPalette = false; send(); },
		openText: () => host.openText(),
		select(m) { selected = m.ids.filter(item => form?.nodes.has(item)); void sendInspect(); },
		measure(m) {
			let changed = false;
			for (const [key, { w, h }] of Object.entries(m.sizes)) { const old = measured.get(key); if (!old || Math.abs(old.w - w) > 1 || Math.abs(old.h - h) > 1) { measured.set(key, { w, h }); changed = true; } }
			if (changed) send();
		},
		async setField(m) {
			const { edits } = steps((now, step) => { for (const item of m.ids) step(now().setChecked(item, m.field, m.value)); });
			await commit(edits);
		},
		async setFrames(m) {
			const { edits } = steps((now, step) => { for (const [item, value] of Object.entries(m.frames)) step(now().setFrame(item, value)); });
			await commit(edits);
		},
		async setTitle(m) { await commit(need(form.setPageTitle, 'This page has no title.').call(form, form.node(m.id), m.title)); },
		async add(m) {
			const { name, edits } = form.add(m.parent, m.cls, m.rect);
			const after = openForm(host.path, applyEdits(host.getText(), edits));
			const node = after.nodes.get(name);
			await finish(edits, (language, files) => node ? language.add(files, after, node) : []);
			selected = [name];
			send();
		},
		async copy(m) {
			const sources = form.tops(m.ids).filter(node => form.canRemove(node) && form.isVisual(node));
			if (!sources.length) return;
			const added = [];
			const { edits, form: after, result } = steps((now, step) => {
				const clone = (source, parentId, shift) => {
					const cls = form.catalog.classes[source.cls] ? source.cls : form.shortClass(source.cls);
					if (!form.catalog.classes[cls]) throw new FormError(`${source.cls} is not in the palette, so it cannot be copied here. Copy it as text.`);
					const frame = form.sizes.get(source.id) ?? form.frame(source);
					const made = now().add(parentId, cls, { x: frame.x + shift, y: frame.y + shift, w: frame.w, h: frame.h });
					step(made.edits);
					added.push(made.name);
					for (const field of Object.values(form.fields(source))) {
						const value = form.get(source, field);
						if (value === undefined || ['TabOrder', 'TabIndex', 'ActivePage', 'ActiveTab', 'fx:id'].includes(field.name) || now().get(now().node(made.name), now().field(now().node(made.name), field.name)) !== undefined && field.type === 'str' && value === source.name) continue;
						try { step(now().setChecked(made.name, field.name, value)); } catch (error) { if (!(error instanceof FormError)) throw error; }
					}
					for (const kid of form.kids(source)) if (form.isVisual(kid) && !form.isLayout?.(kid) && !kid.fixed) clone(kid, form.spec(source)?.page ? now().kids(now().node(made.name))[0]?.id ?? made.name : made.name, 0);
					return made.name;
				};
				return sources.map(source => clone(source, m.parent && form.nodes.has(m.parent) && !form.isInside(source, form.node(m.parent)) ? m.parent : source.parent.id, 8));
			});
			await finish(edits, (language, files) => { let list = files, all = []; for (const name of added) { const more = language.add(list, after, after.node(name)); list = patched(list, more); all = more.length ? [...all, 1] : all; } return whole(files, list); });
			selected = result;
			send();
		},
		async remove(m) {
			const top = form.tops(m.ids).filter(node => node !== form.root).map(node => node.id);
			if (!top.length) return;
			const gone = [...form.closure(top)];
			const parent = form.node(top[0]).parent?.id;
			await finish(form.remove(top), (language, files) => language.remove(files, form, gone));
			selected = parent ? [parent] : [];
			send();
		},
		async move(m) { await commit(form.move(m.id, m.parent, m.rect)); },
		async rename(m) {
			const node = form.node(m.id);
			if (node.name === m.name) return;
			const edits = form.rename(m.id, m.name), from = node.name;
			await finish(edits, (language, files) => from ? language.rename(files, form, from, m.name) : language.add(files, { ...proxy(form) }, { ...node, name: m.name }));
			selected = [m.name];
			send();
		},
		async openEvent(m) {
			const node = form.node(m.id);
			const event = need(form.eventList(node).find(item => item.name === m.event), 'This component has no such event.');
			const name = m.handler ?? event.handler ?? form.handlerName(node, m.event);
			if (!/^[A-Za-z_]\w{0,126}$/.test(name)) throw new FormError('The name of a handler has only letters, digits and underscores.');
			const language = languageOf(form);
			let files = await loadForEdit();
			if (!files.length) return host.showInfo(language.missing);
			const code = language.locate(files, form, name) ? [] : language.handler(files, form, node, { name, params: event.params, listener: event.listener });
			if (!code.length && !language.locate(files, form, name)) return host.showInfo(language.missing);
			const edits = event.handler === name ? [] : form.setEvent(m.id, m.event, name);
			await commit(edits, code, files);
			files = patched(files, code);
			const at = language.locate(files, form, name);
			if (at) await host.openCode(at.path, at.offset);
		},
		async clearEvent(m) { await commit(form.setEvent(m.id, m.event, undefined)); },
		async openCode() {
			const files = await host.loadCode(form);
			const main = files.find(file => /\.(?:cpp|cc|cxx|cs|java)$/i.test(file.path)) ?? files[0];
			if (!main) return host.showInfo(languageOf(form).missing);
			await host.openCode(main.path);
		},
		async setStandIn(m) { await host.setStandIn(m.cls, m.look); send(); },
	};
	const proxy = target => ({ codeClass: target.codeClass, className: target.className, catalog: target.catalog, fullClass: cls => target.fullClass(cls), root: target.root });
	const patched = (files, edits) => files.map(file => { const own = edits.filter(edit => edit.path === file.path); return own.length ? { ...file, text: applyEdits(file.text, own) } : file; });
	const whole = (files, list) => files.flatMap((file, index) => file.text === list[index].text ? [] : [{ path: file.path, start: 0, end: file.text.length, text: list[index].text }]);

	/** Commits the form with the declarations its code needs; a form without code changes alone. */
	async function finish(edits, code) {
		const files = await loadForEdit();
		await commit(edits, files.length ? code(languageOf(form), files) : [], files);
	}

	async function loadForEdit() {
		const at = form, files = await host.loadCode(form);
		if (disposed || at !== form || version !== host.getVersion()) throw new FormError('The file changed while it was edited. Try again.');
		return files;
	}

	async function run(message) {
		const check = message && Object.hasOwn(MESSAGES, message.type) && MESSAGES[message.type];
		if (!check || !check(message)) return;
		if (!form && !['ready', 'openText'].includes(message.type)) return;
		if (form && version !== host.getVersion()) parse();
		if (!form && !['ready', 'openText'].includes(message.type)) return send();
		if (form && !form.sizes) describe(form, { measured });
		try { await handlers[message.type](message); }
		catch (error) { host.showInfo(error.message); if (started) send(); if (!(error instanceof FormError)) throw error; }
	}

	return {
		get form() { return form; },
		/** One message at a time: an edit is worked out on the text that the one before left. */
		onMessage(message) { const next = queue.then(() => disposed ? undefined : run(message)); queue = next.catch(() => {}); return next; },
		documentChanged() { if (started && version !== host.getVersion()) send(); },
		refresh() { if (started) send(); },
		select(list) { selected = list; if (started) send(); },
		dispose() { disposed = true; },
	};
}
module.exports = { createSession };
