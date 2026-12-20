'use strict';
// The Core ML Inspector page. Everything it draws comes from the host's messages (lib/session.js) through
// textContent; the page keeps only the choices of the run controls (vscode.setState).
(function () {
	const vscode = acquireVsCodeApi();
	const F = window.CoreMLFormat;
	const app = document.getElementById('app');
	const saved = vscode.getState() ?? {};
	const state = {
		report: undefined,
		native: undefined,
		results: {},
		status: {},
		running: undefined,
		units: ['cpuOnly', 'cpuAndGPU', 'cpuAndNeuralEngine', 'all'],
		choices: { planUnits: saved.planUnits ?? 'all', measureUnits: saved.measureUnits ?? ['cpuOnly', 'cpuAndGPU', 'cpuAndNeuralEngine', 'all'], iterations: saved.iterations },
	};

	function el(tag, props, ...children) {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props ?? {})) {
			if (value === undefined || value === null || value === false) continue;
			if (key === 'class') node.className = value;
			else if (key === 'text') node.textContent = value;
			else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
			else if (value === true) node.setAttribute(key, '');
			else node.setAttribute(key, String(value));
		}
		for (const child of children.flat()) {
			if (child === undefined || child === null || child === false) continue;
			node.append(child instanceof Node ? child : document.createTextNode(String(child)));
		}
		return node;
	}

	const section = (title, ...children) => el('section', { class: 'section' }, el('h2', { text: title }), ...children);

	function table(headers, rows, className) {
		return el('table', { class: className ?? 'grid' },
			el('thead', {}, el('tr', {}, headers.map(header => el('th', { text: header })))),
			el('tbody', {}, rows.map(cells => el('tr', {}, cells.map(cell => (cell instanceof Node ? el('td', {}, cell) : el('td', { text: cell ?? '' })))))));
	}

	function save() {
		vscode.setState({ planUnits: state.choices.planUnits, measureUnits: state.choices.measureUnits, iterations: state.choices.iterations });
	}

	function header(report) {
		const badges = [
			F.KINDS[report.kind],
			report.type?.label,
			report.encrypted ? 'Encrypted' : undefined,
			report.isUpdatable ? 'Updatable' : undefined,
		].filter(Boolean);
		const facts = [];
		if (report.specificationVersion) facts.push(`Specification ${report.specificationVersion}${report.coreMLVersion ? ` (${report.coreMLVersion})` : ''}`);
		if (report.availability?.iOS) facts.push(`iOS ${report.availability.iOS}+`);
		if (report.availability?.macOS) facts.push(`macOS ${report.availability.macOS}+`);
		facts.push(`${F.bytes(report.size)} on disk${report.weightsSize ? ` (weights ${F.bytes(report.weightsSize)})` : ''}`);
		facts.push(report.compiled ? 'Compiled' : 'Not compiled');
		if (report.computePrecision) facts.push(`Compute precision ${report.computePrecision}`);
		return el('header', { class: 'head' },
			el('h1', { text: report.name }),
			el('div', { class: 'badges' }, badges.map(badge => el('span', { class: `badge${badge === 'Encrypted' ? ' warn' : ''}`, text: badge }))),
			el('p', { class: 'facts', text: facts.join(' · ') }),
			report.description?.metadata?.shortDescription ? el('p', { class: 'summary', text: report.description.metadata.shortDescription }) : null);
	}

	function problems(report) {
		if (!report.problems.length) return null;
		return el('div', { class: 'problems' }, report.problems.map(problem => el('p', { class: `problem ${problem.severity}`, role: problem.severity === 'error' ? 'alert' : undefined, text: problem.message })));
	}

	function unitSelect() {
		return el('select', { class: 'plan-units', 'aria-label': 'Compute Units', onchange: event => { state.choices.planUnits = event.target.value; save(); } },
			state.units.map(unit => el('option', { value: unit, selected: unit === state.choices.planUnits, text: F.COMPUTE_UNITS[unit] })));
	}

	function actions() {
		const native = state.native ?? { available: false };
		const busy = Boolean(state.running);
		const disabled = !native.available || busy;
		const iterations = el('input', { class: 'iterations', type: 'number', min: 1, max: 10000, value: state.choices.iterations ?? state.iterations ?? 50, 'aria-label': 'Iterations', onchange: event => { state.choices.iterations = Number(event.target.value); save(); } });
		const boxes = state.units.map(unit => el('label', { class: 'unit' },
			el('input', { type: 'checkbox', value: unit, checked: state.choices.measureUnits.includes(unit), onchange: event => {
				const set = new Set(state.choices.measureUnits);
				if (event.target.checked) set.add(unit);
				else set.delete(unit);
				state.choices.measureUnits = state.units.filter(item => set.has(item));
				save();
			} }),
			F.COMPUTE_UNITS[unit]));
		const status = state.running ? state.status[state.running] : undefined;
		return section('Run on This Mac',
			el('p', { class: 'note', text: 'Load, Compute Plan and Measure Latency compile the model if needed and run Core ML on this Mac. The numbers describe this Mac, not an iPhone.' }),
			!native.available ? el('p', { class: 'problem info', text: native.reason ?? 'Not available here.' }) : null,
			el('div', { class: 'row' },
				el('button', { class: 'action load', disabled, onclick: () => run('load'), text: 'Load' }),
				el('span', { class: 'hint', text: 'Checks that Core ML loads the model and reads its description.' })),
			el('div', { class: 'row' },
				el('button', { class: 'action plan', disabled, onclick: () => run('plan', { computeUnits: state.choices.planUnits }), text: 'Compute Plan' }),
				unitSelect(),
				el('span', { class: 'hint', text: 'Where each operation runs (macOS 14.4 or later).' })),
			el('div', { class: 'row' },
				el('button', { class: 'action measure', disabled, onclick: () => run('measure', { computeUnits: state.choices.measureUnits, iterations: Number(iterations.value) }), text: 'Measure Latency' }),
				iterations, el('span', { class: 'hint', text: 'iterations' }), boxes),
			busy ? el('div', { class: 'row running' }, el('span', { class: 'status', role: 'status', text: status ?? 'Running…' }), el('button', { class: 'action cancel', onclick: () => vscode.postMessage({ type: 'cancel' }), text: 'Cancel' })) : null);
	}

	function run(action, options) {
		if (state.running) return;
		state.running = action;
		state.status[action] = 'Starting…';
		render();
		vscode.postMessage({ type: 'run', action, options: options ?? {} });
	}

	function errorBlock(result) {
		return el('p', { class: `problem ${result.cancelled ? 'info' : 'error'}`, role: result.cancelled ? undefined : 'alert', text: result.error });
	}

	function loadResult() {
		const result = state.results.load;
		if (!result) return null;
		if (result.error) return section('Load', errorBlock(result));
		return section('Load', el('p', { class: 'ok', text: `Core ML loaded the model in ${F.ms(result.loadMs)} on this Mac (all compute units).` }));
	}

	function shareBar(devices, key) {
		const order = ['neuralEngine', 'gpu', 'cpu', 'unknown'];
		return el('div', { class: 'bar', role: 'img', 'aria-label': order.filter(device => devices[device]?.[key] > 0).map(device => `${F.DEVICES[device]} ${F.percent(devices[device][key])}`).join(', ') },
			order.filter(device => devices[device]?.[key] > 0).map(device => {
				const part = el('span', { class: `part ${device}`, title: `${F.DEVICES[device]} ${F.percent(devices[device][key])}` });
				part.style.width = `${(devices[device][key] * 100).toFixed(2)}%`;
				return part;
			}));
	}

	function planResult() {
		const result = state.results.plan;
		if (!result) return null;
		if (result.error) return section('Compute Plan', errorBlock(result));
		const devices = result.devices;
		const rows = ['neuralEngine', 'gpu', 'cpu', 'unknown'].filter(device => devices[device].count > 0 || device !== 'unknown').map(device => [F.DEVICES[device], String(devices[device].count), F.percent(devices[device].share), result.hasCost ? F.percent(devices[device].costShare) : '–']);
		const listed = result.notOnNeuralEngine.listed;
		return section('Compute Plan',
			el('p', { class: 'note', text: `${F.COMPUTE_UNITS[result.computeUnits] ?? result.computeUnits} on this Mac: the device Core ML prefers for each of ${result.operations} ${result.structure === 'program' ? 'operations' : 'layers'}${result.constants ? ` (${result.constants} constants not counted)` : ''}. Plan loaded in ${F.ms(result.loadMs)}. An iPhone's Neural Engine may place operations differently.` }),
			el('div', { class: 'bars' },
				el('div', { class: 'bar-row' }, el('span', { class: 'bar-label', text: 'Operations' }), shareBar(devices, 'share')),
				result.hasCost ? el('div', { class: 'bar-row' }, el('span', { class: 'bar-label', text: 'Estimated cost' }), shareBar(devices, 'costShare')) : null),
			table(['Preferred Device', 'Operations', 'Share', 'Estimated Cost'], rows),
			result.truncated ? el('p', { class: 'problem warning', text: 'The model has more operations than the plan lists; the shares cover the listed ones.' }) : null,
			el('h3', { text: result.notOnNeuralEngine.count ? `Cannot Run on the Neural Engine: ${result.notOnNeuralEngine.count}${result.hasCost ? ` (${F.percent(result.notOnNeuralEngine.cost)} of the estimated cost)` : ''}` : 'Every operation can run on the Neural Engine' }),
			result.supportedOnNeuralEngineElsewhere ? el('p', { class: 'note', text: `${result.supportedOnNeuralEngineElsewhere} more could run on the Neural Engine but are placed on another device.` }) : null,
			result.notOnNeuralEngineByType.length ? table(['Type', 'Count', 'Estimated Cost'], result.notOnNeuralEngineByType.map(group => [group.type, String(group.count), result.hasCost ? F.percent(group.costShare) : '–']), 'grid compact') : null,
			listed.length ? el('details', { class: 'blocked' },
				el('summary', { text: `Operations${listed.length < result.notOnNeuralEngine.count ? ` (the ${listed.length} costliest)` : ''}` }),
				table(['Type', 'Output', 'Function', 'Preferred', 'Supported', 'Estimated Cost'], listed.map(item => [item.type, item.name, item.function, F.DEVICES[item.preferred] ?? item.preferred, item.supported.map(device => F.DEVICES[device] ?? device).join(', '), result.hasCost ? F.percent(item.costShare) : '–']), 'grid compact')) : null);
	}

	function measureResult() {
		const result = state.results.measure;
		if (!result) return null;
		if (result.error) return section('Latency', errorBlock(result));
		const rows = result.runs.map(item => item.error
			? [F.COMPUTE_UNITS[item.computeUnits] ?? item.computeUnits, el('span', { class: 'problem-inline', text: item.error }), '', '', '', '', '']
			: [F.COMPUTE_UNITS[item.computeUnits] ?? item.computeUnits, F.ms(item.loadMs), F.ms(item.firstMs), F.ms(item.stats.median), F.ms(item.stats.p90), `${F.ms(item.stats.min)} – ${F.ms(item.stats.max)}`, String(item.stats.count)]);
		const inputs = result.runs.find(item => item.inputs?.length)?.inputs ?? [];
		return section('Latency on This Mac',
			el('p', { class: 'note warn-note', text: 'Measured on this Mac, not on an iPhone: a phone\'s Neural Engine, GPU and thermal limits give other numbers. Use these to compare compute units and versions of a model.' }),
			table(['Compute Units', 'Load', 'First Prediction', 'Median', 'p90', 'Range', 'Predictions'], rows, 'grid numbers'),
			el('p', { class: 'note', text: `${result.iterations} timed predictions after ${result.warmup} untimed ones per setting. p90 is the nearest-rank 90th percentile.${inputs.length ? ` Generated inputs: ${inputs.map(input => input.kind === 'image' ? `${input.name} ${input.width} × ${input.height} ${input.pixelFormat}` : input.shape ? `${input.name} ${input.shape.join(' × ')}` : `${input.name} ${input.kind}`).join(', ')}.` : ''}` }));
	}

	function metadata(description) {
		const meta = description?.metadata;
		if (!meta) return null;
		const rows = [['Description', meta.shortDescription], ['Author', meta.author], ['Version', meta.version], ['License', meta.license]].filter(([, value]) => value);
		for (const entry of meta.userDefined ?? []) rows.push([entry.key, entry.value]);
		if (!rows.length) return section('Metadata', el('p', { class: 'note', text: 'The model has no metadata.' }));
		return section('Metadata', table(['Key', 'Value'], rows, 'grid keys'));
	}

	function features(title, list) {
		if (!list?.length) return null;
		return section(title, table(['Name', 'Type', 'Constraints', 'Description'], list.map(item => [item.name, F.featureType(item.type), F.constraints(item.type).join('; '), item.description ?? ''])));
	}

	function histogram(title, list) {
		if (!list?.length) return null;
		return el('div', {}, el('h3', { text: title }), table(['Type', 'Count'], list.map(item => [item.type, String(item.count)]), 'grid compact'));
	}

	function structure(report) {
		const details = report.details ?? {};
		const parts = [];
		if (details.layers !== undefined) {
			parts.push(el('p', { text: `${details.layers} layers${details.truncated ? ' (counting stopped)' : ''}.` }));
			if (details.classLabels?.count) parts.push(el('p', { text: `${details.classLabels.count} class labels: ${details.classLabels.sample.join(', ')}${details.classLabels.count > details.classLabels.sample.length ? ', …' : ''}` }));
			parts.push(histogram('Layer Types', details.layerTypes));
		}
		for (const fn of details.functions ?? []) {
			parts.push(el('p', { text: `Function ${fn.name}: opset ${fn.opset ?? 'unknown'}, ${fn.operations} operations${fn.specializations.length > 1 ? `, specializations ${fn.specializations.join(', ')}` : ''}.` }));
			parts.push(histogram(`Operation Types of ${fn.name}`, fn.operationTypes));
		}
		if (details.models?.length) {
			parts.push(table(['Model', 'Type', 'Specification', 'Layers or Operations'], details.models.map((model, index) => [model.name ?? `model${index}`, model.type?.label ?? 'Unknown', model.specificationVersion ? String(model.specificationVersion) : '', model.details?.layers !== undefined ? `${model.details.layers} layers` : model.details?.functions ? `${model.details.functions.reduce((sum, fn) => sum + fn.operations, 0)} operations` : ''])));
		}
		if (details.className) parts.push(el('p', { text: `Custom model class ${details.className}.` }));
		if (details.fileName) parts.push(el('p', { text: `Linked model ${details.fileName}${details.searchPath ? ` (search path ${details.searchPath})` : ''}.` }));
		if (!details.layers && !details.functions && report.histogram?.length) parts.push(histogram('Layer or Operation Types (from the compiled model)', report.histogram));
		if (!parts.length) return null;
		return section('Structure', ...parts);
	}

	function files(report) {
		return el('details', { class: 'section files' },
			el('summary', { text: `Files: ${report.files.length}${report.filesTruncated ? '+' : ''}, ${F.bytes(report.size)}` }),
			el('button', { class: 'action reveal', onclick: () => vscode.postMessage({ type: 'reveal', path: '.' }), text: 'Reveal in Finder' }),
			table(['Path', 'Size'], report.files.map(file => [file.path, F.bytes(file.size)]), 'grid files-table numbers'));
	}

	function render() {
		const report = state.report;
		if (!report) return;
		const description = report.description ?? state.results.load?.description;
		const scroll = document.scrollingElement?.scrollTop ?? 0;
		app.replaceChildren(
			header(report),
			problems(report),
			actions(),
			loadResult(),
			planResult(),
			measureResult(),
			metadata(description),
			features('Inputs', description?.inputs),
			features('Outputs', description?.outputs),
			features('States', description?.states),
			...(description?.functions ?? []).flatMap(fn => [features(`Inputs of ${fn.name}`, fn.inputs), features(`Outputs of ${fn.name}`, fn.outputs)]),
			!description ? section('Inputs and Outputs', el('p', { class: 'note', text: report.encrypted ? 'An encrypted model does not show its inputs and outputs.' : 'The files do not describe the inputs and outputs; Load reads them from Core ML.' })) : null,
			structure(report),
			files(report));
		if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
	}

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message?.type) {
			case 'report':
				state.report = message.report;
				state.native = message.native;
				state.iterations = message.iterations;
				state.units = message.units ?? state.units;
				state.results = message.results ?? {};
				state.running = message.running;
				render();
				break;
			case 'status': {
				state.status[message.action] = message.text;
				const line = app.querySelector('.running .status');
				// Progress arrives a few times a second: only the line changes, so the controls keep their focus.
				if (line && state.running === message.action) {
					line.textContent = message.text;
					break;
				}
				if (message.running) state.running = message.action;
				render();
				break;
			}
			case 'result':
				state.results[message.action] = message.result ?? { error: message.error, cancelled: message.cancelled };
				if (state.running === message.action) state.running = undefined;
				render();
				break;
			case 'failed':
				app.replaceChildren(el('p', { class: 'problem error', role: 'alert', text: message.message }));
				break;
		}
	});

	vscode.postMessage({ type: 'ready' });
})();
