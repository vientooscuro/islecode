'use strict';
// A sandbox for one .metal file: parses its kernels, compiles it on save, runs the chosen kernel in the helper and
// tells the page. It knows nothing of the vscode module; lib/panel.js gives it the editor's services.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyze } = require('./parse');
const { compile, diagnosticsByFile } = require('./compile');
const { controls, resolveValues, coerce, requestValues } = require('./params');
const { RunScheduler } = require('./scheduler');

const STORE_LIMIT = 100;
const MAX_COMPANIONS = 32;
const PATTERNS = [
	{ id: 'gradient', label: 'Gradient' },
	{ id: 'checkerboard', label: 'Checkerboard' },
	{ id: 'bars', label: 'Color Bars' },
	{ id: 'face', label: 'Face' },
	{ id: 'noise', label: 'Noise' },
];
const SIZES = [
	[512, 512],
	[1024, 1024],
	[1080, 1920],
	[1920, 1080],
	[2160, 3840],
	[3840, 2160],
];
const PREVIEW_SIDE = 1024;
const KIND_LABELS = { compute: 'Compute', 'ci-color': 'Core Image Color', 'ci-general': 'Core Image', 'ci-warp': 'Core Image Warp' };

const validSize = (width, height) => SIZES.some(([w, h]) => w === width && h === height);
const patternIds = new Set(PATTERNS.map(pattern => pattern.id));

/** A kept input or output-size choice, if it is one the panel offers. */
function readSource(value, index) {
	if (value && typeof value.file === 'string' && path.isAbsolute(value.file)) return { file: value.file };
	if (value && patternIds.has(value.pattern) && validSize(value.width, value.height)) return { pattern: value.pattern, width: value.width, height: value.height };
	return { pattern: PATTERNS[index % PATTERNS.length].id, width: 1024, height: 1024 };
}

function readSize(value, inputs) {
	if (value && Number.isInteger(value.input) && value.input >= 0 && value.input < inputs) return { input: value.input };
	if (value && validSize(value.width, value.height)) return { width: value.width, height: value.height };
	return inputs ? { input: 0 } : { width: 1024, height: 1024 };
}

class SandboxSession {
	/**
	 * @param services { readText(file), run(command, args, options), helper(onBuild) -> Promise<HelperClient>,
	 *   store: { get(), update(value) }, post(message), setDiagnostics(file, Map), settings() -> { includeDirs,
	 *   compilerArguments, iterations }, pickImage() -> Promise<string | undefined>, revealLine(file, line) }
	 */
	constructor({ file, services, delay = 300 }) {
		this.file = file;
		this.services = services;
		this.analysis = undefined;
		this.selected = undefined;
		this.libraries = {};
		this.previews = new Map();
		this.lastResult = undefined;
		this.lastError = undefined;
		this.status = '';
		this.scratch = undefined;
		this.compiles = 0;
		this.persistTimer = undefined;
		this.store = services.store.get() ?? {};
		this.scheduler = new RunScheduler({ run: (signal, reasons) => this.run(signal, reasons), delay });
	}

	get kernel() {
		return this.analysis?.kernels.find(kernel => kernel.name === this.selected) ?? this.analysis?.kernels[0];
	}

	key(kernel = this.kernel) {
		return `${this.file}::${kernel?.name}`;
	}

	/** The kept state of a kernel, every part checked against what the kernel takes now. */
	state(kernel = this.kernel) {
		const kept = this.store.entries?.[this.key(kernel)] ?? {};
		const list = controls(kernel, this.analysis.constants);
		return {
			controls: list,
			values: resolveValues(list, kept.values),
			inputs: kernel.inputs.map((_, index) => readSource(kept.inputs?.[index], index)),
			size: readSize(kept.size, kernel.inputs.length),
		};
	}

	keep(kernel, change) {
		const entries = { ...(this.store.entries ?? {}) };
		entries[this.key(kernel)] = { ...entries[this.key(kernel)], ...change, used: Date.now() };
		const names = Object.keys(entries);
		if (names.length > STORE_LIMIT) {
			names.sort((a, b) => (entries[a].used ?? 0) - (entries[b].used ?? 0));
			for (const name of names.slice(0, names.length - STORE_LIMIT)) delete entries[name];
		}
		this.store = { ...this.store, entries };
		clearTimeout(this.persistTimer);
		this.persistTimer = setTimeout(() => void this.services.store.update(this.store), 500);
	}

	keepSelection(name) {
		this.store = { ...this.store, selected: { ...(this.store.selected ?? {}), [this.file]: name } };
		clearTimeout(this.persistTimer);
		this.persistTimer = setTimeout(() => void this.services.store.update(this.store), 500);
	}

	setVisible(visible) {
		this.scheduler.setActive(visible);
	}

	request(reason, delay) {
		this.scheduler.request(reason, delay);
	}

	post(message) {
		this.services.post(message);
	}

	setStatus(text, busy = false) {
		this.status = text;
		this.post({ type: 'status', text, busy });
	}

	modelMessage() {
		if (!this.analysis) return { type: 'model', file: path.basename(this.file), kernels: [], unsupported: [], patterns: PATTERNS, sizes: SIZES };
		const kernel = this.kernel;
		const state = kernel ? this.state(kernel) : undefined;
		return {
			type: 'model',
			file: path.basename(this.file),
			kernels: this.analysis.kernels.map(item => ({ name: item.name, kind: item.kind, kindLabel: KIND_LABELS[item.kind], line: item.line, inputs: item.inputs.map(input => input.name), outputs: item.outputs.map(output => output.name), note: item.note })),
			unsupported: this.analysis.unsupported.map(item => ({ name: item.name, line: item.line, reason: item.reason })),
			selected: kernel?.name,
			controls: state?.controls ?? [],
			values: state?.values ?? {},
			inputs: state?.inputs.map(source => (source.file ? { file: source.file, label: path.basename(source.file) } : source)) ?? [],
			size: state?.size,
			patterns: PATTERNS,
			sizes: SIZES,
		};
	}

	async reload() {
		const { includeDirs } = this.services.settings();
		const text = await this.services.readText(this.file);
		this.analysis = await analyze({ text, file: this.file, includeDirs, read: file => this.services.readText(file) });
		if (!this.analysis.kernels.some(kernel => kernel.name === this.selected)) {
			const kept = this.store.selected?.[this.file];
			this.selected = this.analysis.kernels.some(kernel => kernel.name === kept) ? kept : this.analysis.kernels[0]?.name;
		}
		this.post(this.modelMessage());
	}

	/** The files whose save re-runs the sandbox: the file and the headers it includes. */
	watches(file) {
		return file === this.file || Boolean(this.analysis?.includes.includes(file));
	}

	/** The .metal files in the folders of the headers the file includes and of the include paths: where a function a
	 * header declares is defined. */
	async companions(includeDirs) {
		const dirs = [...new Set([...this.analysis.includes.map(file => path.dirname(file)), ...includeDirs])];
		const found = [];
		for (const dir of dirs) {
			const names = await fs.promises.readdir(dir).catch(() => []);
			for (const name of names.sort()) {
				const file = path.join(dir, name);
				if (name.endsWith('.metal') && file !== this.file && found.length < MAX_COMPANIONS) found.push(file);
			}
		}
		return found;
	}

	async scratchDir() {
		if (!this.scratch) {
			const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rscode-metal-sandbox-'));
			// Closed while the folder was being made: nobody will remove it later.
			if (this.disposed) {
				await fs.promises.rm(dir, { recursive: true, force: true });
				throw Object.assign(new Error('Closed.'), { name: 'AbortError' });
			}
			this.scratch ??= dir;
		}
		return this.scratch;
	}

	async compileVariant(coreImage, signal) {
		const variant = coreImage ? 'ci' : 'metal';
		if (this.libraries[variant]) return { ok: true, library: this.libraries[variant] };
		const { includeDirs, compilerArguments } = this.services.settings();
		this.setStatus('Compiling...', true);
		const result = await compile({ file: this.file, scratch: await this.scratchDir(), includeDirs, coreImage, extra: compilerArguments, run: this.services.run, signal, name: `sandbox-${++this.compiles}`, companions: () => this.companions(includeDirs) });
		if (signal.aborted) return undefined;
		this.services.setDiagnostics(this.file, diagnosticsByFile(result.diagnostics, this.file));
		this.linkedWith = (result.linkedWith ?? []).map(file => path.basename(file));
		if (result.ok) {
			const previous = this.libraries[variant];
			this.libraries[variant] = result.library;
			if (previous) void fs.promises.rm(previous, { force: true });
		}
		return result;
	}

	fail(message, hint) {
		this.lastError = { message, hint };
		this.post({ type: 'error', message, hint });
		this.setStatus('');
	}

	async run(signal, reasons) {
		try {
			if (reasons.has('source') || !this.analysis) {
				this.libraries = {};
				await this.reload();
				if (signal.aborted) return;
			}
			const kernel = this.kernel;
			if (!kernel) {
				// Nothing to run, but the user still gets the compiler's diagnostics.
				const compiled = await this.compileVariant(this.analysis.coreImageLegacy, signal);
				if (!compiled) return;
				if (!compiled.ok) return this.fail(compiled.message, compiled.hint);
				this.lastResult = undefined;
				this.lastError = undefined;
				this.post({ type: 'empty' });
				return this.setStatus(this.analysis.unsupported.length ? 'No kernel here the sandbox can run.' : 'No compute or Core Image kernel in this file.');
			}
			const compiled = await this.compileVariant(kernel.ciLegacy, signal);
			if (!compiled) return;
			if (!compiled.ok) return this.fail(compiled.message, compiled.hint);
			const helper = await this.services.helper(() => this.setStatus('Building the sandbox helper with Xcode (once)...', true));
			if (signal.aborted) return;
			const request = await this.runRequest(kernel, compiled.library);
			this.setStatus(`Running ${kernel.name}...`, true);
			const reply = await helper.request(request, { signal });
			if (signal.aborted) return;
			if (!reply.ok) return this.fail(reply.error, reply.stage === 'pipeline' || reply.stage === 'library' ? 'The kernel compiled for this Mac but its pipeline did not build; an iOS-only feature or a function constant without a value is a common cause.' : undefined);
			this.acceptResult(kernel, reply);
		} catch (error) {
			if (error?.name === 'AbortError' || signal.aborted) return;
			this.fail(error?.message ?? String(error));
		}
	}

	async runRequest(kernel, library) {
		const state = this.state(kernel);
		const { iterations } = this.services.settings();
		const inputs = [];
		for (const [index, input] of kernel.inputs.entries()) {
			const source = state.inputs[index];
			let key;
			if (source.file) {
				const stat = await fs.promises.stat(source.file).catch(() => undefined);
				if (!stat) throw new Error(`The image ${source.file} is gone. Choose another for ${input.name}.`);
				key = `file:${source.file}:${stat.mtimeMs}:${stat.size}`;
			} else {
				key = `pattern:${source.pattern}:${source.width}x${source.height}`;
			}
			inputs.push({ slot: input.slot, name: input.name, key, source });
		}
		const values = requestValues(kernel, this.analysis.constants, state.values);
		return {
			op: 'run',
			kind: kernel.kind,
			library,
			function: kernel.name,
			inputs,
			outputs: kernel.outputs,
			samplers: kernel.samplers,
			params: values.params,
			arguments: values.arguments,
			constants: values.constants,
			size: state.size,
			iterations,
			preview: PREVIEW_SIDE,
			known: inputs.map(input => input.key).filter(key => this.previews.has(key)),
		};
	}

	acceptResult(kernel, reply) {
		const used = new Set();
		const inputs = reply.inputs.map(input => {
			if (input.png) this.previews.set(input.key, { png: input.png, previewWidth: input.previewWidth, previewHeight: input.previewHeight });
			used.add(input.key);
			return { ...input, ...this.previews.get(input.key) };
		});
		for (const key of this.previews.keys()) if (!used.has(key)) this.previews.delete(key);
		this.lastError = undefined;
		this.lastResult = { type: 'result', kernel: kernel.name, width: reply.width, height: reply.height, device: reply.device, timing: reply.timing, inputs, outputs: reply.outputs, linkedWith: this.linkedWith ?? [] };
		this.post(this.lastResult);
		this.setStatus('');
	}

	async probe(x, y) {
		if (!this.lastResult) return;
		try {
			const helper = await this.services.helper();
			const reply = await helper.request({ op: 'probe', x, y });
			if (reply.ok) this.post({ type: 'probe', x: reply.x, y: reply.y, values: reply.values });
		} catch {}
	}

	/** A message from the page, checked field by field: the page is never trusted to send a well-formed one. */
	async receive(message) {
		if (!message || typeof message !== 'object') return;
		const kernel = this.kernel;
		switch (message.type) {
			case 'ready':
				this.post(this.modelMessage());
				if (this.lastResult) this.post(this.lastResult);
				if (this.lastError) this.post({ type: 'error', ...this.lastError });
				this.post({ type: 'status', text: this.status, busy: Boolean(this.status) });
				return;
			case 'select':
				if (typeof message.name === 'string' && this.analysis?.kernels.some(item => item.name === message.name) && message.name !== kernel?.name) {
					this.selected = message.name;
					this.keepSelection(message.name);
					this.lastResult = undefined;
					this.post(this.modelMessage());
					this.request('kernel', 0);
				}
				return;
			case 'value': {
				if (!kernel || typeof message.key !== 'string') return;
				const state = this.state(kernel);
				const control = state.controls.find(item => item.key === message.key);
				const value = control && coerce(control, message.value);
				if (value === undefined) return;
				this.keep(kernel, { values: { ...state.values, [message.key]: value } });
				this.request('values', 120);
				return;
			}
			case 'reset':
				if (!kernel) return;
				this.keep(kernel, { values: {} });
				this.post(this.modelMessage());
				this.request('values', 0);
				return;
			case 'input': {
				if (!kernel || !Number.isInteger(message.index) || message.index < 0 || message.index >= kernel.inputs.length) return;
				const state = this.state(kernel);
				let source;
				if (message.pick) {
					const file = await this.services.pickImage();
					if (!file) return;
					source = { file };
				} else {
					source = readSource(message.source, message.index);
					// The page picks patterns only; a file comes from the open dialog.
					if (!source.pattern || source.pattern !== message.source?.pattern) return;
				}
				const inputs = [...state.inputs];
				inputs[message.index] = source;
				this.keep(kernel, { inputs });
				this.post(this.modelMessage());
				this.request('inputs', 0);
				return;
			}
			case 'size': {
				if (!kernel) return;
				const size = readSize(message.size, kernel.inputs.length);
				this.keep(kernel, { size });
				this.request('size', 0);
				return;
			}
			case 'run':
				this.request('source', 0);
				return;
			case 'probe':
				if (Number.isInteger(message.x) && Number.isInteger(message.y)) await this.probe(message.x, message.y);
				return;
			case 'reveal':
				if (Number.isInteger(message.line) && message.line >= 0) this.services.revealLine(this.file, message.line);
				return;
		}
	}

	dispose() {
		this.disposed = true;
		this.scheduler.dispose();
		if (this.persistTimer) {
			clearTimeout(this.persistTimer);
			void this.services.store.update(this.store);
		}
		if (this.scratch) void fs.promises.rm(this.scratch, { recursive: true, force: true });
	}
}

module.exports = { SandboxSession, PATTERNS, SIZES, readSource, readSize };
