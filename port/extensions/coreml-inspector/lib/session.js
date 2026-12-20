'use strict';
// One inspector editor: answers the page, reads the model's report, and runs Load, Compute Plan and Measure Latency
// through the shared native services (compile cache and helper). At most one action runs per editor; it is cancelled
// by Cancel, by hiding the editor and by closing it. Results are kept so that a page recreated after hiding gets
// them back without running anything.
const { summarizePlan } = require('./plan');
const { summarizeRuns } = require('./stats');
const format = require('../webview/format');

const ACTIONS = new Set(['load', 'plan', 'measure']);
const UNITS = ['cpuOnly', 'cpuAndGPU', 'cpuAndNeuralEngine', 'all'];

function clampIterations(value, fallback) {
	const number = Math.floor(Number(value));
	return Number.isFinite(number) ? Math.min(10000, Math.max(1, number)) : fallback;
}

class InspectorSession {
	/**
	 * `services`: inspect(file), nativeReason() (why native work cannot run here, or undefined), compiled(report,
	 * { signal, onCompile }), request(method, params, { signal, onProgress, onBuild }), iterations(), reveal(path).
	 */
	constructor({ file, post, services }) {
		this.file = file;
		this.post = post;
		this.services = services;
		this.report = undefined;
		this.results = {};
		this.running = undefined;
		this.disposed = false;
	}

	async onMessage(message) {
		switch (message?.type) {
			case 'ready':
				return this.sendReport();
			case 'run':
				return this.run(message.action, message.options ?? {});
			case 'cancel':
				return this.cancel();
			case 'reveal':
				if (typeof message.path === 'string') this.services.reveal?.(message.path);
				return undefined;
			default:
				return undefined;
		}
	}

	nativeState(report) {
		const reason = this.services.nativeReason();
		if (reason) return { available: false, reason };
		if (!report.loadable) {
			const problem = report.problems.find(item => item.severity === 'error') ?? report.problems.find(item => item.severity === 'warning');
			return { available: false, reason: problem?.message ?? 'The model cannot be loaded.' };
		}
		return { available: true };
	}

	async sendReport() {
		try {
			this.report = await this.services.inspect(this.file);
		} catch (error) {
			this.post({ type: 'failed', message: String(error?.message ?? error) });
			return;
		}
		if (this.disposed) return;
		this.post({ type: 'report', report: this.report, native: this.nativeState(this.report), iterations: this.services.iterations(), units: UNITS, results: this.results, running: this.running?.action });
	}

	status(action, text, extra = {}) {
		this.post({ type: 'status', action, text, ...extra });
	}

	async run(action, options) {
		if (!ACTIONS.has(action) || this.running || !this.report) return;
		const native = this.nativeState(this.report);
		if (!native.available) {
			this.post({ type: 'result', action, error: native.reason });
			return;
		}
		const controller = new AbortController();
		this.running = { action, controller };
		const signal = controller.signal;
		const onBuild = () => this.status(action, 'Building the Core ML helper with Xcode (once per Xcode version)…');
		try {
			this.status(action, 'Preparing…', { running: true });
			const compiled = await this.services.compiled(this.report, { signal, onBuild, onCompile: () => this.status(action, 'Compiling the model with coremlcompiler…', { running: true }) });
			let result;
			if (action === 'load') {
				this.status(action, 'Loading the model with Core ML…', { running: true });
				const answer = await this.services.request('describe', { path: compiled, computeUnits: 'all' }, { signal, onBuild });
				result = { loadMs: answer.loadMs, description: answer.description };
			} else if (action === 'plan') {
				const units = UNITS.includes(options.computeUnits) ? options.computeUnits : 'all';
				this.status(action, 'Loading the compute plan…', { running: true });
				result = { computeUnits: units, ...summarizePlan(await this.services.request('computePlan', { path: compiled, computeUnits: units }, { signal, onBuild })) };
			} else {
				const units = Array.isArray(options.computeUnits) ? UNITS.filter(unit => options.computeUnits.includes(unit)) : UNITS;
				if (!units.length) throw Object.assign(new Error('Choose at least one compute unit setting.'), { code: 'bad-request' });
				const iterations = clampIterations(options.iterations, this.services.iterations());
				const onProgress = progress => {
					const phase = progress.phase === 'load' ? 'loading' : progress.phase === 'done' ? 'done' : `prediction ${progress.done} of ${progress.total}`;
					this.status(action, `Measuring ${format.COMPUTE_UNITS[progress.computeUnits] ?? progress.computeUnits}: ${phase}`, { running: true, progress });
				};
				result = summarizeRuns(await this.services.request('measure', { path: compiled, computeUnits: units, iterations, warmup: 3 }, { signal, onProgress, onBuild }));
			}
			this.results[action] = result;
			this.post({ type: 'result', action, result });
		} catch (error) {
			const cancelled = error?.code === 'cancelled' || signal.aborted;
			const message = cancelled ? (this.running?.reason ?? 'Cancelled.') : String(error?.message ?? error);
			this.results[action] = { error: message, cancelled };
			this.post({ type: 'result', action, error: message, cancelled });
		} finally {
			this.running = undefined;
		}
	}

	cancel(reason = 'Cancelled.') {
		if (!this.running) return;
		this.running.reason = reason;
		this.running.controller.abort();
	}

	hidden() {
		this.cancel('Cancelled when the editor was hidden.');
	}

	dispose() {
		this.disposed = true;
		this.cancel();
	}
}

module.exports = { InspectorSession, UNITS, clampIterations };
