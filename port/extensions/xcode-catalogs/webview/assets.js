// The Asset Catalog page for image sets, app icons and color sets. File content only goes through textContent, value
// or the src of an image the extension resolved (asWebviewUri); never into markup.
(function () {
	const vscode = acquireVsCodeApi();
	const MAX_FILE = 64 * 1024 * 1024;
	const IDIOMS = [['universal', 'Universal'], ['iphone', 'iPhone'], ['ipad', 'iPad'], ['mac', 'Mac'], ['watch', 'Apple Watch'], ['tv', 'Apple TV'], ['vision', 'Apple Vision'], ['car', 'CarPlay'], ['ios-marketing', 'iOS Marketing']];
	const SCALES = ['1x', '2x', '3x'];
	const TAGS = [['', 'Any Appearance'], ['dark', 'Dark'], ['light', 'Light'], ['tinted', 'Tinted'], ['high', 'High Contrast']];
	const SPACES = [['srgb', 'sRGB'], ['display-p3', 'Display P3'], ['gray-gamma-22', 'Gray Gamma 2.2'], ['extended-srgb', 'Extended sRGB'], ['extended-linear-srgb', 'Extended Linear sRGB'], ['extended-gray', 'Extended Gray']];
	const ICON_SIZES = ['20x20', '29x29', '40x40', '60x60', '76x76', '83.5x83.5', '1024x1024'];
	const LABEL = Object.fromEntries([...IDIOMS, ...TAGS, ...SPACES]);
	let model;
	const root = document.createElement('div');
	root.className = 'assets';
	document.body.append(root);

	function h(tag, props = {}, ...children) {
		const el = document.createElement(tag);
		for (const [name, value] of Object.entries(props)) {
			if (name === 'class') el.className = value;
			else if (name.startsWith('on')) el.addEventListener(name.slice(2), value);
			else if (name === 'text') el.textContent = value;
			else if (value === true) el.setAttribute(name, '');
			else if (value !== false && value !== undefined) el.setAttribute(name, String(value));
		}
		for (const child of children) el.append(child);
		return el;
	}
	const send = message => vscode.postMessage(message);
	const option = (value, label, selected) => h('option', { value, text: label, selected });
	const select = (label, options, current) => h('select', { 'aria-label': label }, ...options.map(([value, text]) => option(value, text, value === current)));
	const tagLabel = ap => (ap.length ? ap.map(tag => LABEL[tag] ?? tag).join(' + ') : 'Any Appearance');

	function toolbar() {
		const type = { colorset: 'Color Set', imageset: 'Image Set', appiconset: 'App Icon' }[model?.kind] ?? 'Asset Catalog';
		return h('header', { class: 'toolbar' },
			h('div', {}, h('h1', { text: model?.name || type }), model?.name ? h('span', { class: 'dim', text: type }) : ''), h('button', { class: 'secondary', text: 'Open as Text', onclick: () => send({ type: 'openText' }) }));
	}

	function readFile(file, index) {
		if (file.size > MAX_FILE) {
			root.prepend(h('div', { class: 'error', role: 'alert', text: 'That file is larger than 64 MB.' }));
			return;
		}
		file.arrayBuffer().then(data => send({ type: 'dropFile', index, name: file.name, data }));
	}

	function slotCard(slot, title) {
		const preview = h('div', { class: 'preview' });
		if (slot.src) {
			const img = h('img', { src: slot.src, alt: `${title}: ${slot.filename}` });
			img.addEventListener('error', () => { img.replaceWith(h('span', { class: 'dim', text: slot.filename })); });
			preview.append(img);
		} else {
			preview.append(h('span', { class: 'dim', text: slot.filename ? slot.filename : 'Drop an Image Here' }));
		}
		const card = h('div', { class: 'card', 'data-slot': slot.i, role: 'group', 'aria-label': title, tabindex: 0 }, preview, h('div', { class: 'title', text: title }), h('div', { class: 'file dim', title: slot.filename ?? '', text: slot.filename ?? 'No File' }),
			h('div', { class: 'actions' },
				h('button', { text: 'Choose File...', onclick: () => send({ type: 'pickFile', index: slot.i }) }),
				slot.filename ? h('button', { class: 'secondary', text: 'Remove File', onclick: () => send({ type: 'clearFile', index: slot.i }) }) : '',
				h('button', { class: 'secondary', text: 'Remove Slot', onclick: () => send({ type: 'removeSlot', index: slot.i }) })));
		card.addEventListener('dragover', event => { event.preventDefault(); card.classList.add('over'); });
		card.addEventListener('dragleave', () => card.classList.remove('over'));
		card.addEventListener('drop', event => {
			event.preventDefault();
			card.classList.remove('over');
			const file = event.dataTransfer?.files?.[0];
			if (file) readFile(file, slot.i);
		});
		return card;
	}

	function addSlotRow(kind) {
		const idiom = select('Idiom', IDIOMS, 'universal');
		const scale = select('Scale', [['', 'No Scale'], ...SCALES.map(value => [value, value])], kind === 'imageset' ? '1x' : '');
		const ap = select('Appearance', TAGS, '');
		const size = kind === 'appiconset' ? select('Size', ICON_SIZES.map(value => [value, value]), '60x60') : undefined;
		return h('div', { class: 'add', role: 'group', 'aria-label': 'Add Slot' }, idiom, ...(size ? [size] : []), scale, ap, h('button', {
			text: 'Add Slot',
			onclick: () => {
				const message = { type: 'addSlot', idiom: idiom.value, ap: ap.value ? [ap.value] : [] };
				if (scale.value) message.scale = scale.value;
				if (size) message.size = size.value;
				send(message);
			},
		}));
	}

	function renderImageSet() {
		const slots = model.images.map(slot => slotCard(slot, `${LABEL[slot.idiom] ?? slot.idiom ?? 'Universal'}${slot.scale ? ` ${slot.scale}` : ''} - ${tagLabel(slot.ap)}`));
		const render = select('Render As', [['default', 'Default'], ['original', 'Original Image'], ['template', 'Template Image']], model.template);
		render.addEventListener('change', () => send({ type: 'setProp', name: 'template-rendering-intent', value: render.value }));
		const vector = h('input', { type: 'checkbox', checked: model.vector, 'aria-label': 'Preserve Vector Data', onchange: event => send({ type: 'setProp', name: 'preserves-vector-representation', value: event.target.checked }) });
		return [h('section', { 'aria-label': 'Images' }, h('h2', { text: 'Images' }), h('div', { class: 'grid' }, ...slots), addSlotRow('imageset')),
			h('section', { 'aria-label': 'Attributes' }, h('h2', { text: 'Attributes' }), h('label', { class: 'field' }, h('span', { text: 'Render As' }), render), h('label', { class: 'field checkbox' }, vector, h('span', { text: ' Preserve Vector Data' })))];
	}

	function renderAppIcon() {
		const main = model.images.filter(slot => slot.size === '1024x1024' && slot.idiom === 'universal');
		const others = model.images.filter(slot => !main.includes(slot));
		const section = [['', 'Any Appearance'], ['dark', 'Dark'], ['tinted', 'Tinted']].map(([tag, label]) => {
			const slot = main.find(item => (item.ap.length === 1 ? item.ap[0] : '') === tag);
			return slot ? slotCard(slot, `${label} (1024 x 1024)`) : h('div', { class: 'card empty', role: 'group', 'aria-label': label }, h('div', { class: 'title', text: label }), h('button', { text: `Add ${label} Icon`, onclick: () => send({ type: 'addSlot', idiom: 'universal', platform: 'ios', size: '1024x1024', ap: tag ? [tag] : [] }) }));
		});
		return [h('section', { 'aria-label': 'App Icon' }, h('h2', { text: 'App Icon' }), h('div', { class: 'grid' }, ...section)),
			h('section', { 'aria-label': 'Other Sizes' }, h('h2', { text: 'Other Sizes' }), h('div', { class: 'grid' }, ...others.map(slot => slotCard(slot, `${LABEL[slot.idiom] ?? slot.idiom} ${slot.size ?? ''}${slot.scale ? ` @${slot.scale}` : ''}${slot.platform ? ` (${slot.platform})` : ''} - ${tagLabel(slot.ap)}`))), addSlotRow('appiconset'))];
	}

	const byte = value => Math.round(Math.min(1, Math.max(0, value)) * 255);
	function css(color) {
		const { red = 0, green = 0, blue = 0, white, alpha = 1 } = color.comps ?? {};
		const [r, g, b] = white === undefined ? [red, green, blue] : [white, white, white];
		return color.space === 'display-p3' ? `color(display-p3 ${r} ${g} ${b} / ${alpha})` : `rgba(${byte(r)}, ${byte(g)}, ${byte(b)}, ${alpha})`;
	}

	function parseHex(text) {
		const match = /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(text.trim());
		if (!match) return undefined;
		let digits = match[1];
		if (digits.length <= 4) digits = [...digits].map(char => char + char).join('');
		const [r, g, b, a] = [0, 2, 4, 6].map(at => (digits.length > at ? parseInt(digits.slice(at, at + 2), 16) / 255 : 1));
		return { r, g, b, a };
	}

	function colorCard(color, count) {
		const title = tagLabel(color.ap);
		const swatch = h('div', { class: 'swatch', role: 'img', 'aria-label': `${title}: ${color.hex ?? 'no color'}` }, h('div', { class: 'fill' }));
		const card = h('div', { class: 'card color', 'data-slot': color.i, role: 'group', 'aria-label': title }, h('div', { class: 'title', text: title }), swatch);
		if (color.ref) {
			card.append(h('p', { class: 'dim', text: `System Color: ${color.ref} (read only)` }), h('button', { text: 'Set Custom Color', onclick: () => send({ type: 'setColor', index: color.i, space: 'srgb', comps: { red: 0, green: 0, blue: 0, alpha: 1 } }) }));
		} else if (!color.comps) {
			card.append(h('p', { class: 'dim', text: 'No color is set.' }), h('button', { text: 'Set Color', onclick: () => send({ type: 'setColor', index: color.i, space: 'srgb', comps: { red: 0, green: 0, blue: 0, alpha: 1 } }) }));
		} else {
			swatch.firstChild.style.background = css(color);
			const space = select('Color Space', SPACES, color.space ?? 'srgb');
			const gray = String(color.space ?? '').includes('gray');
			const fields = gray ? ['white', 'alpha'] : ['red', 'green', 'blue', 'alpha'];
			const inputs = {};
			const row = h('div', { class: 'comps' });
			for (const name of fields) {
				const alpha = name === 'alpha';
				const input = h('input', { type: 'number', min: 0, max: alpha ? 100 : 255, step: 1, 'aria-label': `${name[0].toUpperCase()}${name.slice(1)}${alpha ? ' (%)' : ' (0-255)'}` });
				input.value = String(alpha ? Math.round(color.comps.alpha * 100) : byte(color.comps[name]));
				inputs[name] = input;
				row.append(h('label', {}, h('span', { text: name === 'alpha' ? 'A %' : name[0].toUpperCase() }), input));
			}
			const hex = h('input', { type: 'text', 'aria-label': 'Hex', size: 10, spellcheck: 'false' });
			hex.value = color.hex ?? '';
			const picker = h('input', { type: 'color', 'aria-label': 'Pick Color' });
			picker.value = (color.hex ?? '#000000').slice(0, 7).toLowerCase();
			const commit = comps => send({ type: 'setColor', index: color.i, space: space.value, comps });
			const fromInputs = () => {
				const comps = {};
				for (const name of fields) {
					const value = Number(inputs[name].value);
					if (!Number.isFinite(value) || inputs[name].value === '') return undefined;
					comps[name] = Math.min(1, Math.max(0, name === 'alpha' ? value / 100 : value / 255));
				}
				return comps;
			};
			row.addEventListener('change', () => { const comps = fromInputs(); if (comps) commit(comps); });
			space.addEventListener('change', () => {
				const to = String(space.value).includes('gray');
				const comps = fromInputs() ?? { alpha: 1 };
				if (to === gray) commit(comps);
				else commit(to ? { white: comps.red ?? comps.white ?? 0, alpha: comps.alpha } : { red: comps.white ?? 0, green: comps.white ?? 0, blue: comps.white ?? 0, alpha: comps.alpha });
			});
			const fromHex = text => {
				const parsed = parseHex(text);
				hex.setAttribute('aria-invalid', String(!parsed));
				if (!parsed) return;
				commit(gray ? { white: parsed.r, alpha: parsed.a } : { red: parsed.r, green: parsed.g, blue: parsed.b, alpha: parsed.a });
			};
			hex.addEventListener('change', () => fromHex(hex.value));
			picker.addEventListener('change', () => { const parsed = parseHex(picker.value); if (parsed) commit(gray ? { white: parsed.r, alpha: color.comps.alpha } : { red: parsed.r, green: parsed.g, blue: parsed.b, alpha: color.comps.alpha }); });
			card.append(h('label', { class: 'field' }, h('span', { text: 'Color Space' }), space), row, h('div', { class: 'hexrow' }, h('label', {}, h('span', { text: 'Hex' }), hex), picker));
		}
		if (count > 1) card.append(h('button', { class: 'danger', text: 'Remove Color', onclick: () => send({ type: 'removeColor', index: color.i }) }));
		return card;
	}

	function renderColorSet() {
		const ap = select('Appearance', TAGS.filter(([value]) => value && value !== 'tinted'), 'dark');
		return [h('section', { 'aria-label': 'Colors' }, h('h2', { text: 'Colors' }), h('div', { class: 'grid' }, ...model.colors.map(color => colorCard(color, model.colors.length))),
			h('div', { class: 'add', role: 'group', 'aria-label': 'Add Color' }, ap, h('button', { text: 'Add Color', onclick: () => send({ type: 'addColor', ap: [ap.value] }) })))];
	}

	function render() {
		const focus = document.activeElement?.getAttribute('aria-label');
		const slot = document.activeElement?.closest('[data-slot]')?.dataset.slot;
		const scroll = window.scrollY;
		root.textContent = '';
		const body = model.kind === 'colorset' ? renderColorSet() : model.kind === 'appiconset' ? renderAppIcon() : renderImageSet();
		root.append(toolbar(), ...body);
		if (focus) {
			const scope = slot === undefined ? root : root.querySelector(`[data-slot="${CSS.escape(slot)}"]`);
			scope?.querySelector(`[aria-label="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
		}
		window.scrollTo(0, scroll);
	}

	window.addEventListener('message', ({ data }) => {
		if (!data || typeof data !== 'object') return;
		if (data.type === 'error') {
			root.textContent = '';
			root.append(toolbar(), h('div', { class: 'error', role: 'alert', text: `This file cannot be shown: ${data.message}. It was left as it is. Use Open as Text to fix it.` }));
		} else if (data.type === 'model') {
			model = data.view;
			render();
		}
	});
	window.addEventListener('dragover', event => event.preventDefault());
	window.addEventListener('drop', event => event.preventDefault());
	vscode.postMessage({ type: 'ready' });
})();
