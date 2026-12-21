'use strict';
// The canvas: scenes at their saved locations, segue arrows, views drawn at their frames as an HTML approximation, and a
// true rendering (a PNG from a simulator) over a scene when one is available. Only scenes in view are built.
(function () {
	const SIZES = { retina4_0: [320, 568], retina4_7: [375, 667], retina5_5: [414, 736], retina5_9: [375, 812], retina6_0: [390, 844], retina6_1: [414, 896], retina6_12: [393, 852], retina6_3: [402, 874], retina6_5: [414, 896], retina6_7: [428, 926], retina6_69: [430, 932], retina6_9: [440, 956], ipad9_7: [768, 1024], ipad10_2: [810, 1080], ipad10_5: [834, 1112], ipad11_0: [834, 1194], ipad12_9: [1024, 1366] };
	const STYLE_SIZES = { Title0: 34, Title1: 28, Title2: 22, Title3: 20, Headline: 17, Subhead: 15, Body: 17, Callout: 16, Footnote: 13, Caption1: 12, Caption2: 11 };
	const GAP = 60;
	const TITLE_H = 26;

	function h(tag, props, ...kids) {
		const node = document.createElement(tag);
		for (const [key, value] of Object.entries(props ?? {})) {
			if (value === undefined || value === false) continue;
			if (key === 'class') node.className = value;
			else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
			else if (key === 'text') node.textContent = value;
			else if (key === 'style') Object.assign(node.style, value);
			else node.setAttribute(key, String(value));
		}
		for (const kid of kids.flat()) if (kid) node.append(typeof kid === 'string' ? document.createTextNode(kid) : kid);
		return node;
	}
	const rect = (x, y, width, height) => ({ left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
	const svg = (tag, attrs) => {
		const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
		for (const [key, value] of Object.entries(attrs ?? {})) node.setAttribute(key, String(value));
		return node;
	};

	function create(pane, api) {
		const mac = document.body.dataset.mac === 'true';
		const root = pane.appendChild(h('div', { class: 'cv-root', tabindex: '0', role: 'application', 'aria-label': 'Storyboard Canvas. Arrow keys pan, plus and minus zoom, zero resets.' }));
		const world = root.appendChild(h('div', { class: 'cv-world' }));
		const arrows = world.appendChild(svg('svg', { class: 'cv-arrows', width: 1, height: 1 }));
		const bar = h('div', { class: 'cv-bar', role: 'toolbar', 'aria-label': 'Canvas' });
		pane.append(bar);
		const status = h('span', { class: 'cv-status', role: 'status' });
		const view = { x: 40, y: 40, zoom: 0.6 };
		const boxes = new Map();
		let scenes = [];
		let selected, selectedTag;
		let deviceId = '';
		let landscape = false;
		let dark = document.body.classList.contains('vscode-dark');
		let mode = 'approx';
		const rendered = new Map();
		let stale = false;
		const images = new Map(), colors = new Map(), symbols = new Map();
		const variant = item => dark && item?.dark ? item.dark : item?.light;
		function asset(d, button) {
			if (d.symbol) {
				const mask = symbols.get(d.symbolWeight ? d.image + '@' + d.symbolWeight : d.image);
				if (!mask) return;
				const sizeInPoints = d.symbolPointSize || (d.symbolFont && fontCss(d.symbolFont, 17).size) || 17;
				const factor = Math.max(1, Math.min(1000, sizeInPoints)) / 17 *
					(d.symbolScale === 'large' ? 1.25 : d.symbolScale === 'small' ? 0.8 : 1);
				const width = `${mask.width * factor}px`, height = `${mask.height * factor}px`;
				const size = d.mode === 'scaleAspectFill' ? 'cover' : d.mode === 'scaleAspectFit' ? 'contain' : `${width} ${height}`;
				const style = {
					width: button ? width : '100%', height: button ? height : '100%',
					backgroundColor: button ? 'currentColor' : colorOf(d.tint, TINT()),
					mask: `url("data:image/png;base64,${mask.png}") center / ${size} no-repeat`,
				};
				return h('span', { class: 'cv-art cv-symbol', role: 'img', 'aria-label': d.image, style });
			}
			const image = images.get(d.image);
			const src = variant(image);
			if (!src) return;
			const scale = dark && image.dark ? image.darkScale ?? image.scale : image.scale;
			const fit = d.mode === 'scaleAspectFit' ? 'contain' : d.mode === 'scaleAspectFill' ? 'cover' : 'fill';
			const style = button ? { maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' } : { width: '100%', height: '100%', objectFit: fit };
			const img = h('img', { class: 'cv-art', src, alt: d.image, draggable: 'false', style });
			if (button || /^(center|left|right|top|bottom|topLeft|topRight|bottomLeft|bottomRight)$/.test(d.mode)) {
				img.addEventListener('load', () => {
					img.style.width = `${img.naturalWidth / scale}px`;
					img.style.height = `${img.naturalHeight / scale}px`;
					if (button) return;
					const x = /left/i.test(d.mode) ? 0 : /right/i.test(d.mode) ? 100 : 50;
					const y = /top/i.test(d.mode) ? 0 : /bottom/i.test(d.mode) ? 100 : 50;
					Object.assign(img.style, { position: 'absolute', left: `${x}%`, top: `${y}%`, transform: `translate(-${x}%, -${y}%)` });
				});
			}
			return img;
		}

		root.style.setProperty('--title-height', `${TITLE_H}px`);

		const colorOf = (c, fallback) => {
			if (!c) return fallback;
			const table = globalThis.StoryboardColors?.table ?? {};
			let rgba;
			if (c.kind === 'system' && table[c.name]) rgba = table[c.name][dark ? 1 : 0];
			else if (c.kind === 'named') rgba = variant(colors.get(c.name));
			else if (c.kind === 'rgb' && c.space === 'displayP3') return `color(display-p3 ${c.r} ${c.g} ${c.b} / ${c.a})`;
			else if (c.kind === 'rgb') rgba = [c.r, c.g, c.b, c.a];
			else if (c.kind === 'gray') rgba = [c.w, c.w, c.w, c.a];
			if (!rgba) return fallback;
			return `rgba(${Math.round(rgba[0] * 255)},${Math.round(rgba[1] * 255)},${Math.round(rgba[2] * 255)},${rgba[3]})`;
		};
		const TINT = () => colorOf({ kind: 'system', name: 'systemBlueColor' });
		const LABEL = () => (dark ? '#fff' : '#000');
		const bgDefault = tag => (tag === 'view' || tag === 'tableView' ? undefined : undefined);

		function fontCss(font, fallbackSize) {
			if (!font) return { size: fallbackSize, css: `${fallbackSize}px/1.2` };
			if (font.kind === 'style') {
				const name = font.style.replace('UICTFontTextStyle', '');
				const size = STYLE_SIZES[name] ?? 17;
				return { size, css: `${name === 'Headline' ? '600 ' : ''}${size}px/1.2` };
			}
			// IB uses a zero point size for a cell's default system font.
			const size = font.size > 0 ? font.size : fallbackSize;
			const rank = ['ultraLight', 'thin', 'light', 'regular', 'medium', 'semibold', 'bold', 'heavy', 'black'].indexOf(font.weight);
			const weight = font.kind === 'boldSystem' ? '700 ' : font.kind === 'italicSystem' ? 'italic ' : rank >= 0 ? `${(rank + 1) * 100} ` : '';
			return { size, css: `${weight}${size}px/1.2${font.kind === 'custom' ? ` "${String(font.name).replace(/[^\w .-]/g, '')}", ` : ' '}` };
		}

		const fontStyle = (font, size) => fontCss(font, size).css + ' -apple-system, system-ui, sans-serif';

		let textMeasure;
		function fitLabel(element, d, width) {
			if (!(d.minSize || d.minScale) || d.runs?.length || !d.text || width <= 0) return;
			// Do not force DOM layout for every label while rebuilding a scene.
			textMeasure ??= document.createElement('canvas').getContext('2d');
			if (!textMeasure) return;
			textMeasure.font = fontStyle(d.font, 17);
			const natural = textMeasure.measureText(d.text.slice(0, 2048)).width;
			if (natural > width) {
				const size = fontCss(d.font, 17).size;
				const minimum = d.minSize ?? size * d.minScale;
				element.style.fontSize = `${Math.min(size, Math.max(minimum, size * width / natural))}px`;
			}
		}

		function putText(element, text, runs) {
			if (!runs?.length) { element.textContent = text ?? ''; return; }
			for (const run of runs) {
				const style = {};
				if (run.font) style.font = fontStyle(run.font, 17);
				if (run.color) style.color = colorOf(run.color, 'inherit');
				if (run.background) style.backgroundColor = colorOf(run.background);
				if (run.underline || run.strikethrough) style.textDecorationLine = [run.underline && 'underline', run.strikethrough && 'line-through'].filter(Boolean).join(' ');
				if (run.underline && run.underlineColor) style.textDecorationColor = colorOf(run.underlineColor);
				else if (run.strikethrough && run.strikethroughColor) style.textDecorationColor = colorOf(run.strikethroughColor);
				if (run.strokeWidth) {
					style.webkitTextStroke = `${Math.min(1, Math.abs(run.strokeWidth) / 100)}em ${colorOf(run.strokeColor, style.color ?? 'currentColor')}`;
					if (run.strokeWidth > 0) style.webkitTextFillColor = 'transparent';
				}
				if (run.ligature !== undefined) style.fontVariantLigatures = run.ligature ? 'normal' : 'none';
				if (run.obliqueness) style.fontStyle = `oblique ${Math.atan(run.obliqueness)}rad`;
				if (run.expansion) style.fontStretch = `${Math.exp(Math.max(-1, Math.min(1, run.expansion))) * 100}%`;
				if (run.kern !== undefined) style.letterSpacing = `${run.kern}px`;
				if (run.baselineOffset) style.verticalAlign = `${run.baselineOffset}px`;
				element.append(h('span', { style, text: run.text }));
			}
		}

		const controls = globalThis.StoryboardControls({ h, svg, asset, colorOf, fontStyle, embeddedView, accent: TINT, label: LABEL, isDark: () => dark });

		function paintContent(div, node, d, w, hgt, safe) {
			const text = h('div', { class: 'cv-t' });
			const set = (value, f, size, color, align, runs = d.runs) => {
				text.style.font = fontStyle(f, size);
				text.style.color = color;
				text.style.textAlign = align === 'center' ? 'center' : align === 'right' ? 'right' : 'left';
				putText(text, value, runs);
			};
			if (d.backgroundImage) {
				const background = asset(d.backgroundImage, false);
				if (background) {
					Object.assign(background.style, { position: 'absolute', inset: '0', borderRadius: 'inherit' });
					div.append(background);
					text.style.position = 'relative';
				}
			}
			switch (node.tag) {
				case 'refreshControl':
					controls.paint(div, { tag: 'activityIndicatorView' }, { color: d.tint });
					div.classList.add('cv-refresh');
					if (d.text) {
						set(d.text, d.font, 13, dark ? '#aeaeb2' : '#68686d', 'center');
						div.append(text);
					}
					break;
				case 'label':
					set(d.text ?? '', d.font, 17, colorOf(d.color, LABEL()), d.align);
					if (d.lines === 1 || d.lines === undefined) {
						fitLabel(text, d, w);
						text.style.lineHeight = `${hgt}px`;
					}
					if (d.lines !== 0) text.style.whiteSpace = d.lines === 1 || d.lines === undefined ? 'nowrap' : 'pre-wrap';
					div.append(text);
					break;
				case 'textField': {
					const placeholder = !d.text && d.placeholder;
					const value = d.secure && d.text ? '•'.repeat([...d.text].length) : d.text;
					set(placeholder ? d.placeholder : value, d.font, 14, placeholder ? '#8e8e93' : colorOf(d.color, LABEL()), d.align, placeholder ? d.placeholderRuns ?? [] : d.secure ? [] : d.runs);
					text.style.whiteSpace = 'nowrap';
					text.style.lineHeight = `${hgt}px`;
					text.style.padding = '0 5px';
					if (d.border === 'roundedRect') { div.style.border = '1px solid #8e8e9366'; div.style.borderRadius = '5px'; }
					else if (d.border === 'line') div.style.border = '1px solid #8e8e93';
					else if (d.border === 'bezel') div.style.border = '2px inset #8e8e9366';
					div.append(text);
					break;
				}
				case 'textView':
					set(d.text ?? '', d.font, 14, colorOf(d.color, LABEL()), d.align);
					text.style.padding = '4px';
					div.append(text);
					break;
				case 'button': {
					const style = d.style;
					const filled = style === 'filled' || style === 'borderedProminent';
					const tint = colorOf(d.tint, TINT());
					text.style.display = 'flex';
					text.style.alignItems = 'center';
					text.style.justifyContent = 'center';
					set(d.text ?? '', d.font, style ? 17 : 15, colorOf(d.color, filled ? '#fff' : tint));
					if (d.subtitle || d.runs) {
						const align = d.titleAlign === 'leading' ? 'left' : d.titleAlign === 'trailing' ? 'right' : 'center';
						const first = h('span', {}, ...text.childNodes);
						const labels = h('span', { style: { display: 'grid', textAlign: align, rowGap: `${d.titlePadding ?? 0}px` } }, first);
						if (d.subtitle) {
							const second = h('span', { style: { font: fontStyle(d.subtitleFont, 12) } });
							putText(second, d.subtitle, d.subtitleRuns);
							labels.append(second);
						}
						text.replaceChildren(labels);
					}
					const image = asset(d, true);
					if (image) {
						if (d.imagePlacement === 'bottom' || d.imagePlacement === 'trailing') text.append(image);
						else text.prepend(image);
						if (d.imagePlacement === 'top' || d.imagePlacement === 'bottom') text.style.flexDirection = 'column';
						text.style.gap = `${d.imagePadding ?? 6}px`;
					}
					if (filled) div.style.background = tint;
					else if (style === 'gray') div.style.background = dark ? '#3a3a3c' : '#e5e5ea';
					else if (style === 'tinted') div.style.background = tint.replace(/rgba\((.+),[\d.]+\)/, 'rgba($1,0.15)');
					if (d.fill) div.style.backgroundColor = colorOf(d.fill, div.style.backgroundColor);
					if (d.strokeWidth) div.style.boxShadow = `inset 0 0 0 ${d.strokeWidth}px ${colorOf(d.stroke, tint)}`;
					const radius = new Map([['small', 4], ['medium', 8], ['large', 12], ['fixed', d.radius ?? 8]]);
					if (style) div.style.borderRadius = `${radius.get(d.corner) ?? d.radius ?? Math.min(hgt / 2, 100)}px`;
					div.append(text);
					break;
				}
				case 'switch': {
					if (d.style === 'checkbox') {
						const box = h('span', { text: d.on ? '✓' : '', style: { backgroundColor: d.on ? colorOf(d.onTint, TINT()) : 'transparent' } });
						div.classList.add('cv-check');
						div.style.color = LABEL();
						div.append(box, h('span', { text: d.text }));
						break;
					}
					div.style.width = '51px';
					div.style.height = '31px';
					div.style.borderRadius = '16px';
					div.style.background = d.on ? colorOf(d.onTint, '#34c759') : dark ? '#39393d' : '#e9e9ea';
					div.append(h('div', { class: 'cv-thumb', style: { ...rect(d.on ? 22 : 2, 2, 27, 27), background: colorOf(d.thumbTint, '#fff') } }));
					break;
				}
				case 'slider': {
					const min = d.min ?? 0, max = d.max ?? 1, fraction = Math.max(0, Math.min(1, ((d.value ?? 0) - min) / (max - min || 1)));
					const top = `${hgt / 2 - 1}px`;
					const before = d.minimumImage && asset(d.minimumImage, true);
					const after = d.maximumImage && asset(d.maximumImage, true);
					const start = before ? 28 : 0;
					const length = Math.max(1, w - start - (after ? 28 : 0));
					const thumb = Math.min(28, length);
					const offset = start + (length - thumb) * fraction;
					div.style.color = colorOf(d.tint, TINT());
					for (const [image, left] of [[before, 0], [after, w - 21]]) {
						if (!image) continue;
						Object.assign(image.style, { position: 'absolute', ...rect(left, (hgt - 21) / 2, 21, 21) });
						div.append(image);
					}
					const track = { top, left: `${start}px` };
					div.append(h('div', { class: 'cv-track', style: { ...track, width: `${length}px`, background: colorOf(d.trackTint) } }),
						h('div', { class: 'cv-track', style: { ...track, width: `${offset + thumb / 2 - start}px`, background: colorOf(d.progressTint, div.style.color) } }),
						h('div', { class: 'cv-thumb', style: { ...rect(offset, (hgt - thumb) / 2, thumb, thumb), background: colorOf(d.thumbTint, '#fff') } }));
					break;
				}
				case 'progressView': {
					const progress = Math.max(0, Math.min(d.value ?? 0, 1));
					const tint = colorOf(d.progressTint, colorOf(d.tint, TINT()));
					div.append(h('div', { class: 'cv-track progress', style: { background: colorOf(d.trackTint) } }, d.trackImage && asset(d.trackImage, false)),
						h('div', { class: 'cv-track progress', style: { width: `${progress * 100}%`, background: tint } }, d.progressImage && asset(d.progressImage, false)));
					break;
				}
				case 'segmentedControl': {
					div.style.background = dark ? '#1c1c1e' : '#7676801f';
					div.style.borderRadius = '8px';
					div.style.display = 'flex';
					for (const [index, item] of (d.segments ?? []).entries()) {
						const active = index === d.selected;
						const style = { color: LABEL() };
						if (item.width > 0) style.flex = `0 0 ${item.width}px`;
						if (item.disabled) style.opacity = '0.4';
						if (active && d.selectedTint) style.backgroundColor = colorOf(d.selectedTint);
						const image = asset(item, true);
						div.append(h('div', { class: 'cv-segment' + (active ? ' active' : ''), style }, image ?? item.title));
					}
					break;
				}
				case 'tableCaption': {
					set(d.text, undefined, 13, dark ? '#b9b9c1' : '#636369');
					Object.assign(text.style, { padding: '0 12px', fontWeight: d.footer ? '400' : '600' });
					div.append(text);
					break;
				}
				case 'tableViewCell': {
					if (d.content) controls.listContent(div, d, safe);
					if (node.roundTop || node.roundBottom) {
						const top = node.roundTop ? '16px' : '0';
						const bottom = node.roundBottom ? '16px' : '0';
						div.style.borderRadius ||= `${top} ${top} ${bottom} ${bottom}`;
					}
					if (node.separator) {
						const left = (safe.left ?? 0) + 16 + (d.content?.image ? 28 + d.content.imageToTextPadding : 0);
						div.append(h('div', { class: 'cv-separator', style: { left: `${left}px` } }));
					}
					const accessory = { disclosureIndicator: '›', detailDisclosureButton: 'ⓘ  ›', detailButton: 'ⓘ', checkmark: '✓' }[d.accessory];
					if (typeof accessory === 'string') div.append(h('span', { class: 'cv-accessory', text: accessory, style: { color: accessory === '›' ? '#8e8e93' : TINT(), right: `${14 + (safe.right ?? 0)}px` } }));
					break;
				}
				case 'pageControl': {
					div.style.display = 'flex';
					div.style.justifyContent = 'center';
					div.style.alignItems = 'center';
					div.style.gap = '9px';
					for (let i = 0; i < Math.min(d.pages ?? 3, 30); i++) div.append(h('div', { class: 'cv-page', style: { background: i === (d.page ?? 0) ? colorOf(d.activeTint, LABEL()) : colorOf(d.pageTint, '#8e8e9388') } }));
					break;
				}
				case 'imageView': {
					const image = asset(d, false);
					if (image) {
						div.append(image);
						break;
					}
					div.classList.add('cv-ph');
					div.append(h('span', { text: d.image ? `${d.symbol ? '◇ ' : ''}${d.image}` : 'Image' }));
					break;
				}
				default:
					controls.paint(div, node, d.bar && landscape ? { ...d, compact: Math.min(...sceneSize({})) < 600 } : d);
			}
		}

		// Autoresizing: a child of a view whose size differs from the one the document was saved for follows its mask.
		function reflow(frame, mask, from, to) {
			let [x, y, w, hh] = frame;
			const [fl, ws, fr, ft, hs, fb] = mask.split('').map(Number);
			const dx = to[0] - from[0], dy = to[1] - from[1];
			const share = (flexA, sized, flexB, delta) => { const n = flexA + sized + flexB; return n === 0 ? [0, 0] : [delta * flexA / n, delta * sized / n]; };
			const [mx, mw] = share(fl, ws, fr, dx);
			const [my, mh] = share(ft, hs, fb, dy);
			x += mx; w += mw; y += my; hh += mh;
			return [x, y, w, hh];
		}

		function embeddedView(parent, slot) {
			const child = parent.children?.find(v => v.slot === slot && v.frame && !v.excluded);
			if (!child) return;
			const [, , width, height] = child.frame;
			const view = buildNode({ ...child, managed: true }, [0, 0, width, height]);
			view.classList.add('cv-embedded');
			return view;
		}

		function buildNode(node, frame, frames, parentOrig, parentSize, safe = {}, refresh) {
			let [x, y, w, hgt] = frame;
			const d = node.draw ?? {};
			if (!node.managed && !frames && mode === 'approx' && parentOrig && d.ar && !d.al) [x, y, w, hgt] = reflow(frame, d.ar, parentOrig, parentSize);
			const div = h('div', { class: `cv-v${d.clip || node.tag === 'scrollView' || node.tag === 'tableView' || node.tag === 'collectionView' ? ' clip' : ''}`, 'data-id': node.id, style: rect(x, y, w, hgt) });
			if (d.hidden || node.excluded) div.style.display = 'none';
			if (d.disabled || d.alpha !== undefined) div.style.opacity = String((d.alpha ?? 1) * (d.disabled ? 0.45 : 1));
			if (d.bg) div.style.background = colorOf(d.bg);
			if (d.radius) div.style.borderRadius = `${d.radius}px`;
			if (node.tag === 'tableView') div.style.background ||= dark ? '#000' : ['grouped', 'insetGrouped'].includes(d.style) ? '#f2f2f7' : '#fff';
			if (d.cell) div.style.background ||= dark ? '#1c1c1e' : '#fff';
			paintContent(div, node, d, w, hgt, safe);
			if (node.managed) div.dataset.managed = 'true';
			let children = node.children;
			if (node.tag === 'tableView') {
				let top = safe.top ?? 0;
				if (refresh) {
					const height = refresh.frame?.[3] > 0 ? refresh.frame[3] : 60;
					const band = mode === 'approx' ? [0, top, w, height] : refresh.frame;
					if (band) div.append(buildNode({ ...refresh, managed: true }, band));
					if (mode === 'approx') top += height;
				}
				children = globalThis.StoryboardLayout.tableRows(node, w, top, mode === 'frames');
			}
			if (node.tag === 'collectionView' && mode !== 'frames') children = globalThis.StoryboardLayout.collectionRows(node, w, hgt, safe.top, safe);
			for (let child of children) {
				let rect = child.managed ? child.frame : frames?.get(child.id) ?? child.frame;
				if (mode === 'approx' && child.slot === 'contentView' && ['tableViewCell', 'collectionViewCell', 'collectionViewFullScreenCell'].includes(node.tag)) {
					const left = safe.left ?? 0, right = safe.right ?? 0;
					rect = [left, 0, Math.max(1, w - left - right), hgt];
					child = { ...child, managed: true };
				}
				if (!rect || child.excluded) continue;
				const [cx, cy, cw, ch] = rect;
				const nested = mode === 'approx' && !d.edgeToEdge && (safe.left || safe.right || safe.top || safe.bottom) ? {
					left: Math.max(0, (safe.left ?? 0) - cx), top: Math.max(0, (safe.top ?? 0) - cy),
					right: Math.max(0, (safe.right ?? 0) - (w - cx - cw)), bottom: Math.max(0, (safe.bottom ?? 0) - (hgt - cy - ch)),
				} : undefined;
				div.append(buildNode(child, rect, child.managed ? undefined : frames, node.frame.slice(2), [w, hgt], nested));
			}
			return div;
		}

		function simulatedSurface(scene, width, height) {
			// A projection of the presentation, never used by Update Frames. Compact devices adapt to full screen.
			if (mode !== 'approx' || Math.min(width, height) < 600) return;
			const primary = Math.min(400, Math.max(320, Math.round(width / 3)));
			switch (scene.sizeMode) {
				case 'formSheet': {
					const size = scene.preferred;
					return [Math.min(width - 40, size?.width > 0 ? size.width : 540), Math.min(height - 40, size?.height > 0 ? size.height : 620)];
				}
				case 'pageSheet': return [Math.min(width - 40, 768), Math.min(height - 40, 1024)];
				case 'primary': return [primary, height];
				case 'secondary': return [width - primary, height];
			}
		}

		function sceneSize(scene) {
			if (scene.menu) return [558, 268];
			if (scene.objects?.some(node => node.reference)) return [290, 146];
			if (scene.xib) {
				const owner = scene.objects.find(o => o.kind === 'view' || o.kind === 'controller');
				if (!owner) return [320, 120];
				const frame = owner.frame ?? owner.children.find(c => c.frame && !c.draw?.bar)?.frame;
				if (scene.freeform) return [scene.freeform.width, scene.freeform.height];
				if (frame && frame[2] > 0 && frame[3] > 0) return simulatedSurface(scene, frame[2], frame[3]) ?? frame.slice(2);
			}
			if (!deviceId && scene.freeform) {
				const { width, height } = scene.freeform;
				return landscape !== (state().meta?.device?.orientation === 'landscape') ? [height, width] : [width, height];
			}
			const device = deviceId || state().meta?.device?.id || 'retina6_12';
			const base = SIZES[device] ?? SIZES.retina6_12;
			const size = landscape ? [base[1], base[0]] : base;
			return simulatedSurface(scene, ...size) ?? size;
		}
		const state = () => api.state;

		let nextNibX;
		function locate(scene, index) {
			const [w, hgt] = sceneSize(scene);
			if (scene.xib && !scene.canvas) {
				const x = nextNibX;
				nextNibX += w + 72;
				return { x, y: 0, w, h: hgt };
			}
			const c = scene.canvas;
			if (c) return { x: c.x - w / 2, y: c.y - hgt / 2, w, h: hgt };
			return { x: index * (w + GAP), y: 0, w, h: hgt };
		}

		const parents = new Map();
		// Safe areas are a design-time estimate. Only the simulator knows actual device and controller bar geometry.
		function safeInsets(scene, width, height, body) {
			if (state().meta.platform !== 'ios' || !body) return {};
			const projected = !scene.xib && Boolean(simulatedSurface(scene, ...sceneSize({})));
			const custom = scene.xib || Boolean(scene.freeform && !deviceId) || (projected && ['formSheet', 'pageSheet'].includes(scene.sizeMode));
			const tablet = projected || Math.min(width, height) >= 600;
			const compact = !tablet && width > height;
			const long = Math.max(width, height);
			const inset = tablet ? 24 : long < 812 ? 20 : long >= 852 && long !== 896 ? 59 : long === 844 ? 47 : 44;
			const { status, top, bottom } = scene.bars ?? {};
			const hidden = status?.mode === 'none';
			const statusHeight = compact || (hidden && (tablet || long < 812)) ? 0 : custom ? (status && !['none', 'inferred'].includes(status.mode) ? 20 : 0) : inset;
			const left = !custom && compact && long >= 812 ? inset : 0;
			const home = custom ? 0 : tablet ? 20 : long < 812 ? 0 : compact ? 21 : 34;
			const item = body?.children.find(node => node.tag === 'navigationItem');
			let nav, lower, keyboardMode;
			let parent = scene;
			for (let i = 0; parent && i < 8; i++) {
				if (parent.keyboard && parent.keyboard !== 'inferred') keyboardMode ??= parent.keyboard;
				const controller = parent.objects.find(item => item.kind === 'controller');
				const source = tag => controller?.children.find(node => node.tag === tag);
				if (controller?.tag === 'navigationController') {
					if (controller.chrome?.nav !== false) nav ??= source('navigationBar') ?? {};
					if (controller.chrome?.tool) lower ??= source('toolbar') ?? { tag: 'toolbar' };
				}
				if (controller?.tag === 'tabBarController') lower ??= source('tabBar') ?? { tag: 'tabBar' };
				parent = parents.get(parent.id);
			}
			if (top?.mode === 'none') nav = undefined;
			if (top?.mode === 'navigationBar') nav = { draw: { barStyle: top.style, translucent: top.translucent } };
			if (bottom?.mode === 'none' || body?.chrome?.hideBottom) lower = undefined;
			if (bottom?.mode === 'tabBar' || bottom?.mode === 'toolbar') lower = { tag: bottom.mode, draw: { barStyle: bottom.style, translucent: bottom.translucent } };
			const large = nav && !compact && (item?.draw?.largeMode === 'always' || (nav.draw?.large && item?.draw?.largeMode !== 'never'));
			const prompt = nav && (top?.prompted ?? Boolean(item?.draw?.prompt));
			const navHeight = nav ? (compact ? 32 : 44) + (prompt ? 30 : 0) + (large ? 52 : 0) : 0;
			const lowerHeight = lower ? compact ? 32 : lower.tag === 'tabBar' ? 49 : 44 : 0;
			const keyboard = keyboardMode === 'on' ? Math.min(height * .6, tablet ? 320 : compact ? 162 : home ? 291 : 216) : undefined;
			return { compact, keyboard, top: statusHeight + navHeight, bottom: home + lowerHeight, left, right: left,
				nav, item, navHeight, large, prompt, lower, lowerHeight, status, statusHeight, home };
		}

		function drawBars(screen, body, bars) {
			const { nav, item, navHeight, large, prompt, lower, lowerHeight, status, statusHeight, home } = bars;
			const element = (model, style) => h('div', { class: 'cv-navbar' + (model.id ? ' cv-v' : ''), 'data-id': model.id, 'data-managed': 'true', style });
			if (nav) {
				const content = item ?? { tag: 'navigationItem', id: body.title ? body.id : undefined, title: body.title };
				const bar = element(nav, { height: `${navHeight}px`, top: `${statusHeight}px`,
					gridTemplateRows: [prompt && '30px', '1fr', large && '52px'].filter(Boolean).join(' ') });
				controls.bar(bar, { children: [content] }, { ...nav.draw, compact: bars.compact, bar: 'navigationBar', prompted: prompt, showLarge: large });
				screen.append(bar);
			}
			if (statusHeight && status && !['none', 'inferred'].includes(status.mode)) {
				const style = { height: `${statusHeight}px`, color: status.mode === 'lightContent' ? '#fff' : status.mode === 'darkContent' ? '#000' : LABEL() };
				screen.append(h('div', { class: 'cv-status-bar', style, 'aria-hidden': true }, h('span', { text: '9:41' }), h('i', {})));
			}
			if (lower) {
				const bar = element(lower, { height: `${lowerHeight + home}px`, bottom: '0px', paddingBottom: `${home}px` });
				const buttons = body?.children.filter(child => child.tag === 'barButtonItem' || child.tag === 'tabBarItem') ?? [];
				controls.bar(bar, { children: buttons.length ? buttons : lower.children ?? [] }, { ...lower.draw, compact: bars.compact, bar: lower.tag });
				screen.append(bar);
			}
			if (bars.keyboard) screen.append(controls.keyboard(bars.keyboard, home));
		}

		function buildScene(scene, box) {
			box.issues = [];
			box.guideSizes = new Map();
			const screen = box.screen;
			screen.replaceChildren();
			screen.className = `cv-screen${dark ? ' dark' : ''}`;
			const shot = rendered.get(scene.id);
			const [w, hgt] = [box.rect.w, box.rect.h];
			box.refreshMenu = undefined;
			const body = box.body = scene.menu ? scene.objects.find(node => node.id === scene.menu)
				: scene.objects.find(o => o.kind === 'controller') ?? scene.objects.find(o => o.kind === 'view');
			if (scene.menu && body?.menu) {
				box.refreshMenu = globalThis.StoryboardMainMenu(screen, body, api);
				return;
			}
			const insets = box.insets = safeInsets(scene, w, hgt, body);
			if (body?.reference) {
				const { storyboard, identifier, bundle } = body.reference;
				screen.append(h('div', { class: 'cv-v cv-reference', 'data-id': body.id, 'data-managed': 'true', style: rect(0, 0, w, hgt) },
					api.badge({ node: body }),
					h('strong', { text: storyboard || 'Storyboard Reference' }),
					h('span', { text: identifier || 'Initial View Controller' }),
					bundle && h('small', { text: bundle })));
				return;
			}
			if (mode === 'rendered' && shot) {
				screen.append(h('img', { class: `cv-img${stale ? ' stale' : ''}`, src: shot.png, alt: `${scene.title} rendered on the simulator`, draggable: 'false' }));
				for (const [id, frame] of Object.entries(shot.frames)) screen.append(h('div', { class: 'cv-v hit', 'data-id': id, style: rect(...frame.a) }));
			} else {
				const roots = scene.xib && body?.kind === 'view' ? [body] : (body?.children ?? []).filter(c => c.frame || c.tag === 'view');
				const guides = body?.children.filter(c => c.kind === 'guide') ?? [];
				// The controller archives this as a sibling, but UIKit places it inside the table.
				const tableController = body?.tag === 'tableViewController';
				const refresh = tableController && body.children.find(c => c.tag === 'refreshControl' && !c.excluded && !c.draw?.hidden);
				for (const top of roots) {
					if (tableController && top.tag === 'refreshControl') continue;
					if (!top.frame || top.excluded || (top.draw?.bar && body.kind === 'controller')) continue;
					const frame = [0, 0, w, hgt];
					const projection = mode === 'approx' ? globalThis.StoryboardLayout.layout(top, frame[2], frame[3], insets, guides) : undefined;
					if (projection) {
						box.issues.push(...projection.issues);
						for (const [id, size] of projection.guideSizes ?? []) box.guideSizes.set(id, size);
					}
					const div = buildNode(top, frame, projection?.frames.size ? projection.frames : undefined, undefined, undefined, insets, refresh);
					div.dataset.root = 'true';
					screen.append(div);
					if (top.draw?.bg) div.style.background = colorOf(top.draw.bg);
				}
				if (body?.tag === 'lookAroundViewController') {
					const surface = h('div', { class: 'cv-v', 'data-managed': 'true', 'data-id': body.id, style: rect(0, 0, w, hgt) });
					controls.map(surface, body.draw, true);
					screen.append(surface);
				}
				if (mode === 'approx') drawBars(screen, body, insets);
				const nav = scene.objects.find(o => o.kind === 'controller' && /navigationController|tabBarController|splitViewController/.test(o.tag));
				if (nav) screen.append(h('div', { class: 'cv-controller' }, h('span', { text: nav.name })));
			}
		}

		function placeScene(scene, index) {
			let box = boxes.get(scene.id);
			const rect = locate(scene, index);
			if (!box) {
				const title = h('div', { class: 'cv-title', onclick: () => selectScene(box.scene) });
				const screen = h('div', { class: 'cv-screen' });
				const node = h('div', { class: 'cv-scene', 'data-scene': scene.id }, title, screen);
				world.append(node);
				box = { node, title, screen, built: false, rect };
				boxes.set(scene.id, box);
			}
			box.rect = rect;
			box.scene = scene;
			box.index = index;
			Object.assign(box.node.style, { left: `${rect.x}px`, top: `${rect.y - TITLE_H}px`, width: `${rect.w}px` });
			Object.assign(box.screen.style, { width: `${rect.w}px`, height: `${rect.h}px` });
			box.title.textContent = scene.title;
			box.built = false;
			return box;
		}

		function redrawArrows() {
			arrows.replaceChildren();
			const defs = svg('defs');
			const marker = svg('marker', { id: 'cv-arrow', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 9, markerHeight: 9, orient: 'auto-start-reverse' });
			marker.append(svg('path', { d: 'M0,0 L10,5 L0,10 z', fill: '#3b99fc' }));
			defs.append(marker);
			arrows.append(defs);
			const meta = state().meta;
			for (const arrow of meta?.arrows ?? []) {
				const a = boxes.get(arrow.from)?.rect, b = boxes.get(arrow.to)?.rect;
				if (!a || !b) continue;
				const left = b.x > a.x + a.w - 1;
				const sx = left ? a.x + a.w : a.x, sy = a.y + a.h / 2, ex = left ? b.x : b.x + b.w, ey = b.y + b.h / 2;
				const mid = (sx + ex) / 2;
				const path = svg('path', { d: `M${sx},${sy} C${mid},${sy} ${mid},${ey} ${ex},${ey}`, fill: 'none', stroke: '#3b99fc', 'stroke-width': 2.5, 'marker-end': 'url(#cv-arrow)', 'stroke-dasharray': arrow.relationship ? '6 4' : '' });
				const title = svg('title');
				title.textContent = `${arrow.kind}${arrow.identifier ? ` "${arrow.identifier}"` : ''}`;
				path.append(title);
				arrows.append(path);
			}
			for (const { scene, rect: r } of boxes.values()) {
				if (!scene.initial && !scene.initialMenu) continue;
				const y = r.y + (scene.menu ? 18 : r.h / 2);
				arrows.append(svg('path', { d: `M${r.x - 60},${y} L${r.x - 2},${y}`, stroke: '#3b99fc', 'stroke-width': 3, 'marker-end': 'url(#cv-arrow)', fill: 'none' }));
			}
		}

		function apply() {
			world.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.zoom})`;
			status.textContent = `${Math.round(view.zoom * 100)}%`;
			const vw = root.clientWidth, vh = root.clientHeight;
			for (const box of boxes.values()) {
				const sx = box.rect.x * view.zoom + view.x, sy = (box.rect.y - TITLE_H) * view.zoom + view.y;
				const visible = sx < vw && sy < vh && sx + box.rect.w * view.zoom > 0 && sy + (box.rect.h + TITLE_H) * view.zoom > 0;
				if (visible && !box.built) {
					buildScene(box.scene, box);
					box.built = true;
				} else if (!visible && box.built) {
					box.screen.replaceChildren();
					box.refreshMenu = undefined;
					box.built = false;
				}
			}
			markSelection();
		}

		let selectedSceneId, busy = false;
		const highlight = globalThis.StoryboardGuides(svg);
		const highlightConstraint = () => highlight(boxes.get(selectedSceneId), state(), view.zoom);
		function canArrange() {
			const box = boxes.get(selectedSceneId);
			if (box?.scene.menu) {
				const item = box.selectedMenu;
				return item && item.id === selected && (selected === box.scene.menu || !item.menu.system);
			}
			return selected && !['tableViewCellContentView', 'collectionViewCellContentView'].includes(selectedTag);
		}

		function markSelection() {
			const current = selected && root.querySelector(`.cv-v[data-id="${CSS.escape(selected)}"]`);
			for (const previous of root.querySelectorAll('.cv-v.sel')) {
				if (previous === current) continue;
				previous.classList.remove('sel');
				previous.querySelector(':scope > .cv-handle')?.remove();
			}
			if (current && !current.classList.contains('sel')) {
				current.classList.add('sel');
				if (!current.dataset.root && !current.dataset.managed && mode !== 'rendered') {
					current.append(h('span', { class: 'cv-handle', 'aria-hidden': 'true', title: 'Resize' }));
				}
			}
			for (const [id, box] of boxes) {
				if (box.refreshMenu) box.selectedMenu = box.refreshMenu(id === selectedSceneId ? selected : undefined);
				box.title.classList.toggle('sel', id === selectedSceneId);
				box.screen.classList.toggle('sel', id === selectedSceneId && !current);
			}
			const issues = boxes.get(selectedSceneId)?.issues ?? [];
			layoutStatus.hidden = !issues.length;
			if (issues.length) {
				layoutStatus.textContent = issues.length === 1 ? '1 Layout Issue' : `${issues.length} Layout Issues`;
				layoutStatus.title = issues.map(issue => issue.reason === 'budget' ? 'Large layout. Showing saved frames.' :
					issue.reason === 'unsupported' ? 'Cannot estimate this constraint.' + (mac ? ' Render on a simulator.' : '') : 'Conflicting required constraints. Select to inspect.').join('\\n');
				const first = issues.find(issue => issue.id);
				layoutStatus.disabled = !first && !mac;
				layoutStatus.onclick = first ? () => api.revealConstraint(first.id) : mac ? () => renderButton.click() : null;
			}
			arrange.disabled = !canArrange();
			const box = boxes.get(selectedSceneId);
			for (const option of arrange.options) {
				const index = Number(option.value);
				const reorder = (index === 1 || index === 2) && selected !== box?.scene.menu && selectedTag !== 'commandAlternate';
				option.disabled = Boolean(option.value && !actions[index][2] && (box?.body?.reference || (box?.scene.menu && !reorder)));
			}
			highlightConstraint();
		}

		function relayout() {
			const prior = autoFit && boxes.get(fittedScene)?.rect;
			parents.clear();
			for (const arrow of state().meta?.arrows ?? []) {
				if (arrow.relationship) parents.set(arrow.to, state().scenes.get(arrow.from));
			}
			scenes = state().order.map(id => state().scenes.get(id)).filter(Boolean);
			nextNibX = 0;
			if (scenes[0]?.xib) {
				for (const scene of scenes) {
					if (scene.canvas) nextNibX = Math.max(nextNibX, scene.canvas.x + sceneSize(scene)[0] / 2 + 72);
				}
			}
			scenes.forEach((scene, index) => placeScene(scene, index));
			for (const [id, box] of boxes) if (!state().scenes.has(id)) { box.node.remove(); boxes.delete(id); }
			redrawArrows();
			const next = prior && boxes.get(fittedScene)?.rect;
			if (next && (next.x !== prior.x || next.y !== prior.y || next.w !== prior.w || next.h !== prior.h)) fit(fittedScene);
			else apply();
		}

		function contact(event) {
			const hit = document.elementFromPoint(event.clientX, event.clientY);
			const scene = hit?.closest('.cv-scene');
			if (!scene || !root.contains(scene)) return;
			const view = hit.closest('.cv-v');
			if (view) return view;
			const node = state().scenes.get(scene.dataset.scene)?.objects.find(o => o.kind === 'controller');
			if (node) return scene.querySelector('.cv-title');
		}
		function endDrag() {
			window.removeEventListener('pointerup', finishDrag);
			drag?.line?.remove();
			drag?.target?.classList.remove('cv-pair');
			drag = undefined;
		}
		// Control-drag prepares a relationship. The inspector commits only after an explicit choice.
		let drag;
		root.addEventListener('contextmenu', event => {
			if (event.ctrlKey) event.preventDefault();
		});
		function beginDrag(event) {
			if (drag || (event.button !== 0 && !(event.button === 2 && event.ctrlKey))) return;
			root.focus();
			const target = event.target.closest?.('.cv-v');
			const handle = event.target.classList?.contains('cv-handle');
			const title = event.ctrlKey && event.target.closest?.('.cv-title');
			const controller = title && boxes.get(title.parentElement.dataset.scene)?.body;
			const id = handle ? selected : target?.dataset.id ?? (controller?.kind === 'controller' ? controller.id : undefined);
			// Dragging the selected view moves it (its handle resizes it); anything else pans the canvas.
			const edit = Boolean(id) && id === selected && mode !== 'rendered' && target && !target.dataset.root && !target.dataset.managed && event.altKey !== true;
			drag = { x: event.clientX, y: event.clientY, vx: view.x, vy: view.y, moved: false, id, edit: edit || handle, resize: handle, node: target, shift: event.shiftKey };
			if (event.ctrlKey && id && !handle) {
				event.preventDefault();
				const r = root.getBoundingClientRect();
				drag.edit = false;
				drag.line = root.appendChild(h('div', { class: 'cv-lead', 'aria-hidden': 'true', style: {
					left: `${drag.x - r.left}px`, top: `${drag.y - r.top}px`,
				} }));
			} else if (drag.edit) {
				const node = root.querySelector(`.cv-v[data-id="${CSS.escape(selected)}"]`);
				drag.node = node;
				drag.revision = state().inspect?.revision;
				drag.box = node && { left: parseFloat(node.style.left), top: parseFloat(node.style.top), width: parseFloat(node.style.width), height: parseFloat(node.style.height) };
			}
			if (event.pointerId !== undefined) root.setPointerCapture(event.pointerId);
			else window.addEventListener('pointerup', finishDrag);
		}
		root.addEventListener('pointerdown', beginDrag);
		// WKWebView may send only mousedown for the first press after closing a select.
		root.addEventListener('mousedown', beginDrag);
		root.addEventListener('pointermove', event => {
			if (!drag) return;
			const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
			if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
			if (!drag.moved) return;
			if (drag.line) {
				drag.line.style.width = `${Math.hypot(dx, dy)}px`;
				drag.line.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
				const target = contact(event);
				if (drag.target !== target) {
					drag.target?.classList.remove('cv-pair');
					drag.target = target;
					if (target && target !== drag.node) target.classList.add('cv-pair');
				}
				return;
			}
			if (drag.edit && drag.node && drag.box) {
				const ux = dx / view.zoom, uy = dy / view.zoom;
				if (drag.resize) { drag.node.style.width = `${Math.max(1, drag.box.width + ux)}px`; drag.node.style.height = `${Math.max(1, drag.box.height + uy)}px`; }
				else { drag.node.style.left = `${drag.box.left + ux}px`; drag.node.style.top = `${drag.box.top + uy}px`; }
				return;
			}
			autoFit = false;
			view.x = drag.vx + dx; view.y = drag.vy + dy; apply();
		});
		function finishDrag(event) {
			if (drag?.line && drag.moved) {
				const dest = contact(event);
				const scene = state().scenes.get(dest?.closest('.cv-scene')?.dataset.scene);
				const id = dest?.dataset.id ?? scene?.objects.find(o => o.kind === 'controller')?.id;
				if (id) api.pair(drag.id, id);
			} else if (drag && drag.moved && drag.edit && drag.node) {
				const n = drag.node;
				const message = { type: 'setFrame', id: drag.id, revision: drag.revision };
				const round = value => Math.round(parseFloat(value) * 2) / 2;
				if (drag.resize) { message.width = round(n.style.width); message.height = round(n.style.height); }
				else { message.x = round(n.style.left); message.y = round(n.style.top); }
				api.send(message);
			} else if (drag && !drag.moved && drag.id) {
				if (drag.shift && api.secondary) api.secondary(drag.id);
				else api.choose(drag.id);
			}
			endDrag();
		}
		root.addEventListener('pointerup', finishDrag);
		const cancelDrag = () => { if (drag) { endDrag(); relayout(); } };
		window.addEventListener('blur', cancelDrag);
		root.addEventListener('pointercancel', cancelDrag);
		root.addEventListener('lostpointercapture', endDrag);
		root.addEventListener('wheel', event => {
			const list = event.target.closest?.('.cv-menu-popover, .cv-menu-bar');
			if (list && !event.ctrlKey && !event.metaKey && (list.scrollHeight > list.clientHeight || list.scrollWidth > list.clientWidth)) return;
			autoFit = false;
			event.preventDefault();
			if (event.ctrlKey || event.metaKey) {
				const rect = root.getBoundingClientRect();
				zoomAt(view.zoom * Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top);
			} else { view.x -= event.deltaX; view.y -= event.deltaY; apply(); }
		}, { passive: false });
		function zoomAt(next, cx, cy) {
			autoFit = false;
			next = Math.max(0.05, Math.min(4, next));
			view.x = cx - (cx - view.x) * next / view.zoom;
			view.y = cy - (cy - view.y) * next / view.zoom;
			view.zoom = next;
			apply();
		}
		root.addEventListener('keydown', event => {
			const step = 60;
			if (event.key.startsWith('Arrow') || ['0', '+', '-', '='].includes(event.key)) {
				autoFit = false;
				event.preventDefault();
			}
			if (event.key === 'ArrowLeft') view.x += step;
			else if (event.key === 'ArrowRight') view.x -= step;
			else if (event.key === 'ArrowUp') view.y += step;
			else if (event.key === 'ArrowDown') view.y -= step;
			else if (event.key === '+' || event.key === '=') return zoomAt(view.zoom * 1.25, root.clientWidth / 2, root.clientHeight / 2);
			else if (event.key === '-') return zoomAt(view.zoom / 1.25, root.clientWidth / 2, root.clientHeight / 2);
			else if (event.key === '0') { view.zoom = 1; view.x = 40; view.y = 40; }
			else if ((event.key === 'Delete' || event.key === 'Backspace') && canArrange()) { api.send({ type: 'deleteObject', id: selected }); }
			else if (event.key === 'd' && (event.metaKey || event.ctrlKey) && canArrange() && !boxes.get(selectedSceneId)?.scene.menu) { api.send({ type: 'duplicate', id: selected }); }
			else return;
			event.preventDefault();
			apply();
		});

		let fittedScene;
		let autoFit = true;
		function fit(sceneId) {
			if (boxes.size === 0 || !root.clientWidth || !root.clientHeight) return;
			const scene = boxes.get(sceneId);
			const active = scene ? [scene] : boxes.values();
			autoFit = true;
			fittedScene = scene?.scene.id;
			let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
			for (const { rect } of active) {
				minX = Math.min(minX, rect.x);
				minY = Math.min(minY, rect.y - TITLE_H);
				maxX = Math.max(maxX, rect.x + rect.w);
				maxY = Math.max(maxY, rect.y + rect.h);
			}
			const zoom = Math.max(.05, Math.min(1.25, (root.clientWidth - 70) / (maxX - minX || 1), (root.clientHeight - 44) / (maxY - minY || 1)));
			view.zoom = zoom;
			view.x = (root.clientWidth - (maxX + minX) * zoom) / 2;
			view.y = (root.clientHeight - (maxY + minY) * zoom) / 2;
			apply();
		}
		const resize = new ResizeObserver(() => { if (autoFit) fit(fittedScene); else apply(); });
		resize.observe(root);
		function firstScene() {
			return scenes.find(scene => scene.objects.some(node => node.frame || node.children.some(child => child.frame && !child.draw?.bar))) ?? scenes[0];
		}
		function selectScene(scene) {
			if (!scene) return;
			fit(scene.id);
			const first = scene.menu ? scene.objects.find(node => node.id === scene.menu)
				: scene.objects.find(node => node.kind === 'controller') ?? scene.objects.find(node => node.kind === 'view');
			if (first?.id) api.choose(first.id);
		}
		function deviceTraits() {
			const [w, h] = sceneSize({});
			const tablet = Math.min(w, h) >= 600;
			api.deviceTraits(`heightClass=${tablet || h > w ? 'regular' : 'compact'}-widthClass=${tablet || (w > h && h >= 414) ? 'regular' : 'compact'}`);
		}
		function refreshDevice() {
			if (busy) api.send({ type: 'cancelRender' });
			rendered.clear();
			deviceTraits();
			mode = 'approx';
			modeSelect.value = mode;
			relayout();
			fit(fittedScene);
		}

		// Toolbar
		const button = (text, label, onclick) => h('button', { class: 'icon', text, 'aria-label': label, title: label, onclick });
		const device = h('select', { 'aria-label': 'Device', onchange: () => { deviceId = device.value; refreshDevice(); } }, h('option', { value: '', text: 'Document Device' }), ...Object.keys(SIZES).map(id => h('option', { value: id, text: `${id.replace('retina', 'iPhone ').replace('ipad', 'iPad ').replace('_', '.')} (${SIZES[id][0]}×${SIZES[id][1]})` })));
		const orientation = h('button', { text: 'Rotate', title: 'Portrait or landscape', onclick: () => { landscape = !landscape; refreshDevice(); } });
		const appearance = h('button', { text: dark ? 'Dark' : 'Light', title: 'Light or dark appearance', onclick: () => { dark = !dark; appearance.textContent = dark ? 'Dark' : 'Light'; refreshDevice(); } });
		const layoutStatus = h('button', { class: 'quiet layout-warning', hidden: true });
		const modeSelect = h('select', { 'aria-label': 'Drawing', title: 'Design estimates Auto Layout. Frames shows saved coordinates.' + (mac ? ' Simulator renders UIKit.' : ''), onchange: () => { mode = modeSelect.value; if (mode === 'rendered' && (!rendered.size || stale)) renderButton.click(); relayout(); } }, h('option', { value: 'approx', text: 'Design' }), h('option', { value: 'frames', text: 'Frames' }), mac && h('option', { value: 'rendered', text: 'Simulator' }));
		const renderButton = h('button', { text: 'Render', title: 'Render the scenes on a simulator', onclick: () => { api.send({ type: 'render', dark, device: deviceId || undefined, landscape }); } });
		const framesButton = h('button', { class: 'frames', text: 'Update Frames', title: 'Write the frames the simulator laid out into the document', onclick: () => api.send({ type: 'updateFrames', dark, device: deviceId || undefined, landscape }) });
		const library = globalThis.StoryboardLibrary(api, root);
		const actions = [
			['Duplicate', id => ({ type: 'duplicate', id })],
			['Bring Forward', id => ({ type: 'reorder', id, direction: 'forward' })],
			['Send Backward', id => ({ type: 'reorder', id, direction: 'backward' })],
			['Embed in Stack View', id => ({ type: 'embed', ids: [id], kind: 'stackView' })],
			['Embed in Navigation Controller', id => ({ type: 'embedInNavigation', id: api.controllerOf?.(id) ?? id })],
			['Delete', id => ({ type: 'deleteObject', id }), true],
		];
		const arrange = h('select', { 'aria-label': 'Edit Object', onchange: () => {
			if (arrange.value && canArrange()) api.send(actions[Number(arrange.value)][1](selected));
			arrange.value = '';
		} }, h('option', { value: '', text: 'Arrange' }), ...actions.map(([text], value) => h('option', { value, text })));
		const scenePicker = h('select', { 'aria-label': 'Scene', onchange: () => selectScene(state().scenes.get(scenePicker.value)) });
		const viewBar = h('div', { class: 'cv-device', role: 'group', 'aria-label': 'Device and Appearance' }, scenePicker, device, orientation, appearance);
		pane.prepend(viewBar);
		api.tools.append(library.button, arrange);
		if (mac) api.tools.append(renderButton, framesButton);
		bar.append(modeSelect, layoutStatus, h('span', { class: 'spacer' }),
			button('−', 'Zoom out', () => zoomAt(view.zoom / 1.25, root.clientWidth / 2, root.clientHeight / 2)),
			status, button('+', 'Zoom in', () => zoomAt(view.zoom * 1.25, root.clientWidth / 2, root.clientHeight / 2)),
			button('Fit', 'Fit selected scene', () => fit(selectedSceneId ?? firstScene()?.id)), button('All', 'Fit all scenes', () => fit()));

		return {
			showFrames() {
				if (mode !== 'frames') {
					modeSelect.value = mode = 'frames';
					relayout();
				}
			},
			showLayout() {
				if (mode !== 'approx') {
					modeSelect.value = mode = 'approx';
					relayout();
				}
			},
			refreshLibrary: library.refresh,
			setAssets(message) {
				images.clear();
				colors.clear();
				symbols.clear();
				for (const image of message.images) images.set(image.name, image);
				for (const color of message.colors) colors.set(color.name, color);
				for (const symbol of message.symbols ?? []) symbols.set(symbol.name, symbol);
				if (mode !== 'rendered') relayout();
			},
			init() {
				images.clear();
				colors.clear();
				symbols.clear();
				for (const box of boxes.values()) box.node.remove();
				boxes.clear();
				rendered.clear();
				stale = false;
				this.fitted = false;
				const device = state().meta?.device;
				landscape = device?.orientation === 'landscape';
				dark = ['light', 'dark'].includes(device?.appearance) ? device.appearance === 'dark' : document.body.classList.contains('vscode-dark');
				appearance.textContent = dark ? 'Dark' : 'Light';
				library.refresh();
				deviceTraits();
			},
			update() {
				stale = rendered.size > 0;
				if (stale && mode === 'rendered') modeSelect.value = mode = 'approx';
				relayout();
				scenePicker.replaceChildren(...scenes.map(scene => h('option', { value: scene.id, text: scene.title })));
				scenePicker.hidden = scenes.length < 2;
				const menusOnly = scenes.length > 0 && scenes.every(scene => scene.menu);
				device.disabled = orientation.disabled = Boolean(scenes[0]?.xib) || menusOnly;
				renderButton.disabled = framesButton.disabled = menusOnly || busy;
				modeSelect.disabled = menusOnly;
				library.refresh();
				if (!this.fitted && scenes.length && scenes.length >= (state().meta?.count ?? 0)) {
					this.fitted = true;
					selectScene(firstScene());
				} else if (scenes[0]?.xib && selectedSceneId && !boxes.has(selectedSceneId)) {
					const target = selected && api.sceneOf?.(selected);
					if (target) this.select(selected, target.id, selectedTag);
					else selectScene(firstScene());
				} else if (selectedSceneId) scenePicker.value = selectedSceneId;
			},
			highlightConstraint,
			select(id, sceneId, tag) {
				selected = id;
				selectedTag = tag;
				library.refresh();
				if (sceneId && selectedSceneId !== sceneId) {
					scenePicker.value = sceneId;
					selectedSceneId = sceneId;
					if (fittedScene || !boxes.get(sceneId)?.built) fit(sceneId);
				}
				markSelection();
			},
			rendering(message) {
				busy = Boolean(message.text);
				renderButton.disabled = framesButton.disabled = busy || (scenes.length > 0 && scenes.every(scene => scene.menu));
				if (message.text === 'Rendering...') rendered.clear();
				status.textContent = message.text || `${Math.round(view.zoom * 100)}%`;
			},
			rendered(message) {
				rendered.set(message.scene, { png: message.png, frames: message.frames });
				stale = false;
				if (mode !== 'rendered') {
					modeSelect.value = mode = 'rendered';
					relayout();
				} else {
					const box = boxes.get(message.scene);
					if (box) { box.built = false; apply(); }
				}
			},
			fit,
			hasDevice: bgDefault,
		};
	}

	globalThis.StoryboardCanvas = { create };
})();
