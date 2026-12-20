// The Metal Sandbox page: kernel picker, inputs, output size, parameter controls and the result viewer (input, output
// or their difference, a pixel probe and the GPU time). The host owns every value; the page only draws and asks.
(() => {
	const vscode = acquireVsCodeApi();
	const app = document.querySelector('#app');
	const saved = vscode.getState() ?? {};
	const view = { mode: saved.mode ?? 'output', input: saved.input ?? 0, output: saved.output ?? 0, gain: saved.gain ?? 4 };
	let model;
	let result;
	let probe;
	let diffToken = 0;

	const el = (tag, props = {}, ...children) => {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props)) {
			if (key === 'class') node.className = value;
			else if (key === 'text') node.textContent = value;
			else if (key.startsWith('data-')) node.setAttribute(key, value);
			else if (key === 'hidden') node.hidden = Boolean(value);
			else node[key] = value;
		}
		for (const child of children) if (child) node.append(child);
		return node;
	};
	const post = message => vscode.postMessage(message);
	const keepView = () => vscode.setState(view);
	const format = (value, digits = 3) => (Number.isInteger(value) ? String(value) : Number(value).toFixed(digits).replace(/\.?0+$/, '') || '0');

	// Static frame; the parts below are filled per message.
	const kernelSelect = el('select', { class: 'kernel', title: 'Kernel' });
	const kind = el('span', { class: 'kind' });
	const runButton = el('button', { class: 'run', text: 'Run', 'data-action': 'run', title: 'Compile the saved file and run the kernel' });
	const revealButton = el('button', { class: 'secondary', text: 'Go to Kernel', 'data-action': 'reveal' });
	const status = el('span', { class: 'status' });
	const errorBox = el('div', { class: 'error', hidden: true });
	const inputsSection = el('section', { class: 'inputs' });
	const sizeSection = el('section', { class: 'size' });
	const paramsSection = el('section', { class: 'params' });
	const unsupported = el('details', { class: 'unsupported', hidden: true });
	const tabs = el('div', { class: 'tabs' });
	const stage = el('div', { class: 'stage' });
	const image = el('img', { class: 'image', alt: '' });
	const canvas = el('canvas', { class: 'image', hidden: true });
	const probeBox = el('div', { class: 'probe' });
	const timing = el('div', { class: 'timing' });
	const empty = el('div', { class: 'placeholder', text: 'Open a .metal file in the sandbox to run its kernels.' });
	stage.append(image, canvas, empty);
	app.append(
		el('header', { class: 'bar' }, kernelSelect, kind, runButton, revealButton, status),
		errorBox,
		el('div', { class: 'layout' }, el('aside', { class: 'side' }, inputsSection, sizeSection, paramsSection, unsupported), el('main', { class: 'viewer' }, tabs, stage, probeBox, timing)),
	);

	kernelSelect.addEventListener('change', () => post({ type: 'select', name: kernelSelect.value }));
	runButton.addEventListener('click', () => post({ type: 'run' }));
	revealButton.addEventListener('click', () => {
		const kernel = model?.kernels.find(item => item.name === model.selected);
		if (kernel) post({ type: 'reveal', line: kernel.line });
	});

	function renderModel() {
		kernelSelect.replaceChildren(...model.kernels.map(kernel => el('option', { value: kernel.name, text: kernel.name, selected: kernel.name === model.selected })));
		kernelSelect.disabled = !model.kernels.length;
		revealButton.disabled = !model.kernels.length;
		const kernel = model.kernels.find(item => item.name === model.selected);
		kind.textContent = kernel ? kernel.kindLabel : '';
		empty.textContent = model.kernels.length ? 'Run the kernel to see its output.' : `No kernel in ${model.file} that the sandbox can run.`;
		renderInputs(kernel);
		renderSize(kernel);
		renderParams(kernel);
		renderUnsupported();
	}

	const sizeLabel = ([width, height]) => `${width} × ${height}`;

	function renderInputs(kernel) {
		inputsSection.replaceChildren();
		if (!kernel?.inputs.length) return;
		inputsSection.append(el('h3', { text: kernel.inputs.length === 1 ? 'Input' : 'Inputs' }));
		kernel.inputs.forEach((name, index) => {
			const source = model.inputs[index];
			const pattern = el('select', { class: 'pattern', title: `Image for ${name}`, 'data-index': String(index) });
			for (const item of model.patterns) pattern.append(el('option', { value: item.id, text: item.label, selected: source?.pattern === item.id }));
			if (source?.file) pattern.append(el('option', { value: 'file', text: source.label, selected: true }));
			pattern.append(el('option', { value: 'pick', text: 'Choose Image...' }));
			const size = el('select', { class: 'pattern-size', title: 'Pattern size', disabled: Boolean(source?.file) });
			for (const pair of model.sizes) size.append(el('option', { value: pair.join('x'), text: sizeLabel(pair), selected: source?.width === pair[0] && source?.height === pair[1] }));
			const send = () => {
				if (pattern.value === 'pick') {
					pattern.value = source?.file ? 'file' : source?.pattern;
					post({ type: 'input', index, pick: true });
					return;
				}
				if (pattern.value === 'file') return;
				const [width, height] = size.value.split('x').map(Number);
				post({ type: 'input', index, source: { pattern: pattern.value, width, height } });
			};
			pattern.addEventListener('change', send);
			size.addEventListener('change', send);
			inputsSection.append(el('div', { class: 'row' }, el('label', { text: name }), pattern, size));
		});
	}

	function renderSize(kernel) {
		sizeSection.replaceChildren();
		if (!kernel) return;
		const select = el('select', { class: 'output-size', title: 'Output size' });
		kernel.inputs.forEach((name, index) => select.append(el('option', { value: `input:${index}`, text: `Same as ${name}`, selected: model.size?.input === index })));
		for (const pair of model.sizes) select.append(el('option', { value: pair.join('x'), text: sizeLabel(pair), selected: model.size?.width === pair[0] && model.size?.height === pair[1] }));
		select.addEventListener('change', () => {
			const [first, second] = select.value.split(/[:x]/);
			post({ type: 'size', size: first === 'input' ? { input: Number(second) } : { width: Number(first), height: Number(second) } });
		});
		sizeSection.append(el('h3', { text: 'Output Size' }), el('div', { class: 'row' }, select));
	}

	const hex = value => Math.round(Math.min(1, Math.max(0, value)) * 255).toString(16).padStart(2, '0');

	function numberField(control, value, onValue) {
		const input = el('input', { type: 'number', step: String(control.step), value: format(value, 4) });
		if (control.min !== undefined) input.min = String(control.min);
		if (control.max !== undefined) input.max = String(control.max);
		input.addEventListener('input', () => {
			if (input.value.trim() === '' || !Number.isFinite(Number(input.value))) return;
			onValue(Number(input.value));
		});
		return input;
	}

	function renderControl(control, value) {
		const row = el('div', { class: 'control', 'data-key': control.key });
		row.append(el('label', { text: control.label, title: control.type }));
		if (control.readonly) {
			row.append(el('span', { class: 'readonly', text: `${control.type} (zero)` }));
			return row;
		}
		const send = next => post({ type: 'value', key: control.key, value: next });
		if (control.kind === 'bool') {
			const values = control.count === 1 ? [value] : value;
			const boxes = values.map((item, index) => {
				const box = el('input', { type: 'checkbox', checked: Boolean(item), title: control.components[index] ?? control.label });
				box.addEventListener('change', () => send(control.count === 1 ? box.checked : boxes.map(other => other.checked)));
				return box;
			});
			row.append(el('div', { class: 'fields' }, ...boxes));
			return row;
		}
		if (control.count === 1) {
			let current = value;
			const field = numberField(control, value, next => {
				current = next;
				if (slider) {
					widen(slider, next);
					slider.value = String(next);
				}
				send(next);
			});
			let slider;
			if (control.kind === 'float') {
				slider = el('input', { type: 'range', step: 'any' });
				widen(slider, current, true);
				slider.value = String(current);
				slider.addEventListener('input', () => {
					current = Number(slider.value);
					field.value = format(current, 4);
					send(current);
				});
			}
			row.append(el('div', { class: 'fields' }, slider, field));
			return row;
		}
		const values = [...value];
		const fields = values.map((item, index) =>
			numberField(control, item, next => {
				values[index] = next;
				if (picker) picker.value = `#${hex(values[0])}${hex(values[1])}${hex(values[2])}`;
				send([...values]);
			}),
		);
		fields.forEach((field, index) => (field.title = control.components[index] ?? ''));
		let picker;
		if (control.color) {
			picker = el('input', { type: 'color', value: `#${hex(values[0])}${hex(values[1])}${hex(values[2])}`, title: 'Color' });
			picker.addEventListener('input', () => {
				for (let index = 0; index < 3; index++) {
					values[index] = parseInt(picker.value.slice(1 + index * 2, 3 + index * 2), 16) / 255;
					fields[index].value = format(values[index], 4);
				}
				send([...values]);
			});
		}
		const grid = el('div', { class: control.columns > 1 ? 'fields matrix' : 'fields' });
		if (control.columns > 1) grid.style.gridTemplateColumns = `repeat(${control.columns}, 1fr)`;
		// A matrix is drawn as rows and columns but its values are column after column, as Metal keeps them.
		if (control.columns > 1) {
			for (let row = 0; row < control.rows; row++) for (let column = 0; column < control.columns; column++) grid.append(fields[column * control.rows + row]);
		} else {
			grid.append(...fields);
		}
		if (picker) grid.append(picker);
		row.append(grid);
		return row;
	}

	/** A slider's range: 0 to 1, widened to hold the value. */
	function widen(slider, value, reset) {
		let min = reset ? 0 : Number(slider.min);
		let max = reset ? 1 : Number(slider.max);
		if (value < min) min = value < 0 ? value * 2 : 0;
		if (value > max) max = value * 2;
		slider.min = String(min);
		slider.max = String(max);
	}

	function renderParams(kernel) {
		paramsSection.replaceChildren();
		if (!kernel) return;
		const reset = el('button', { class: 'link', text: 'Reset', 'data-action': 'reset', title: 'Reset every parameter to its default' });
		reset.addEventListener('click', () => post({ type: 'reset' }));
		paramsSection.append(el('h3', {}, el('span', { text: 'Parameters' }), model.controls.length ? reset : null));
		if (!model.controls.length) paramsSection.append(el('div', { class: 'hint', text: 'This kernel takes no parameters.' }));
		for (const control of model.controls) paramsSection.append(renderControl(control, model.values[control.key]));
		if (kernel.note) paramsSection.append(el('div', { class: 'hint', text: kernel.note }));
	}

	function renderUnsupported() {
		unsupported.replaceChildren();
		unsupported.hidden = !model.unsupported.length;
		unsupported.append(el('summary', { text: `Not Runnable (${model.unsupported.length})` }));
		const list = el('ul');
		for (const item of model.unsupported) {
			const link = el('a', { href: '#', text: item.name });
			link.addEventListener('click', event => {
				event.preventDefault();
				post({ type: 'reveal', line: item.line });
			});
			list.append(el('li', {}, link, el('span', { text: ` ${item.reason}` })));
		}
		unsupported.append(list);
	}

	function renderTabs() {
		tabs.replaceChildren();
		if (!result) return;
		const tab = (mode, label) => {
			const button = el('button', { class: view.mode === mode ? 'tab selected' : 'tab', text: label, 'data-mode': mode });
			button.addEventListener('click', () => {
				view.mode = mode;
				keepView();
				renderTabs();
				renderImage();
			});
			return button;
		};
		tabs.append(tab('input', 'Input'), tab('output', 'Output'), tab('difference', 'Difference'));
		if (result.inputs.length > 1 && view.mode !== 'output') tabs.append(picker(result.inputs, 'input'));
		if (result.outputs.length > 1 && view.mode !== 'input') tabs.append(picker(result.outputs, 'output'));
		if (view.mode === 'difference') {
			const gain = el('input', { type: 'range', min: '1', max: '32', step: '1', value: String(view.gain), class: 'gain', title: 'Gain' });
			const label = el('span', { class: 'gain-label', text: `×${view.gain}` });
			gain.addEventListener('input', () => {
				view.gain = Number(gain.value);
				label.textContent = `×${view.gain}`;
				keepView();
				renderImage();
			});
			tabs.append(gain, label);
		}
	}

	function picker(items, which) {
		const select = el('select', { class: `which-${which}` });
		items.forEach((item, index) => select.append(el('option', { value: String(index), text: item.name, selected: view[which] === index })));
		select.addEventListener('change', () => {
			view[which] = Number(select.value);
			keepView();
			renderImage();
		});
		return select;
	}

	const dataUrl = item => (item?.png ? `data:image/png;base64,${item.png}` : '');
	const loadImage = src =>
		new Promise((resolve, reject) => {
			const img = new Image();
			img.onload = () => resolve(img);
			img.onerror = reject;
			img.src = src;
		});

	function renderImage() {
		empty.hidden = Boolean(result);
		image.hidden = true;
		canvas.hidden = true;
		if (!result) return;
		const input = result.inputs[Math.min(view.input, result.inputs.length - 1)];
		const output = result.outputs[Math.min(view.output, result.outputs.length - 1)];
		if (view.mode === 'input' && !input) view.mode = 'output';
		if (view.mode === 'difference' && !input) view.mode = 'output';
		if (view.mode !== 'difference') {
			image.src = dataUrl(view.mode === 'input' ? input : output);
			image.hidden = false;
			return;
		}
		const token = ++diffToken;
		Promise.all([loadImage(dataUrl(input)), loadImage(dataUrl(output))]).then(([a, b]) => {
			if (token !== diffToken) return;
			const width = b.naturalWidth;
			const height = b.naturalHeight;
			canvas.width = width;
			canvas.height = height;
			const context = canvas.getContext('2d', { willReadFrequently: true });
			context.drawImage(a, 0, 0, width, height);
			const first = context.getImageData(0, 0, width, height);
			context.clearRect(0, 0, width, height);
			context.drawImage(b, 0, 0);
			const second = context.getImageData(0, 0, width, height);
			const out = context.createImageData(width, height);
			for (let index = 0; index < out.data.length; index += 4) {
				for (let channel = 0; channel < 3; channel++) out.data[index + channel] = Math.min(255, Math.abs(second.data[index + channel] - first.data[index + channel]) * view.gain);
				out.data[index + 3] = 255;
			}
			context.putImageData(out, 0, 0);
			canvas.hidden = false;
		}, () => {});
	}

	function onPick(event) {
		if (!result) return;
		const rect = event.currentTarget.getBoundingClientRect();
		const x = Math.min(result.width - 1, Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * result.width)));
		const y = Math.min(result.height - 1, Math.max(0, Math.floor(((event.clientY - rect.top) / rect.height) * result.height)));
		post({ type: 'probe', x, y });
	}
	image.addEventListener('click', onPick);
	canvas.addEventListener('click', onPick);

	function renderProbe() {
		probeBox.replaceChildren();
		if (!probe || !result) return;
		probeBox.append(el('div', { class: 'probe-title', text: `Pixel ${probe.x}, ${probe.y}` }));
		for (const value of probe.values) {
			const rgba = value.rgba.map(item => format(item, 4)).join('  ');
			probeBox.append(el('div', { class: 'probe-row' }, el('span', { class: 'probe-name', text: `${value.name} (${value.role === 'input' ? 'input' : 'output'})` }), el('span', { class: 'probe-value', text: rgba })));
		}
	}

	function renderTiming() {
		timing.replaceChildren();
		if (!result) return;
		const t = result.timing ?? {};
		const size = `${result.width} × ${result.height}`;
		if (!t.count) {
			timing.textContent = `${size}. No GPU time was measured.`;
			return;
		}
		timing.append(
			el('span', { class: 'gpu', text: `GPU time on this Mac (${result.device}): ` }),
			el('strong', { class: 'median', text: `median ${format(t.median, 3)} ms` }),
			el('span', { text: ` · p90 ${format(t.p90, 3)} ms · min ${format(t.min, 3)} ms · ${t.count} runs · ${size}` }),
		);
		if (result.linkedWith?.length) timing.append(el('div', { class: 'linked', text: `Linked with ${result.linkedWith.join(', ')}` }));
	}

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message?.type) {
			case 'model':
				model = message;
				renderModel();
				return;
			case 'result':
				result = message;
				probe = undefined;
				errorBox.hidden = true;
				renderTabs();
				renderImage();
				renderProbe();
				renderTiming();
				return;
			case 'empty':
				result = undefined;
				errorBox.hidden = true;
				renderTabs();
				renderImage();
				renderProbe();
				renderTiming();
				return;
			case 'probe':
				probe = message;
				renderProbe();
				return;
			case 'error':
				errorBox.replaceChildren(el('div', { class: 'message', text: message.message ?? 'The run failed.' }), message.hint ? el('div', { class: 'hint', text: message.hint }) : null);
				errorBox.hidden = false;
				return;
			case 'status':
				status.textContent = message.text ?? '';
				status.classList.toggle('busy', Boolean(message.busy));
				return;
		}
	});
	renderImage();
	post({ type: 'ready' });
})();
