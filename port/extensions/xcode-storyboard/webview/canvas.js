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
			else node.setAttribute(key, String(value));
		}
		for (const kid of kids.flat()) if (kid) node.append(typeof kid === 'string' ? document.createTextNode(kid) : kid);
		return node;
	}
	const svg = (tag, attrs) => {
		const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
		for (const [key, value] of Object.entries(attrs ?? {})) node.setAttribute(key, String(value));
		return node;
	};

	function create(pane, api) {
		const root = pane.appendChild(h('div', { class: 'cv-root', tabindex: '0', role: 'application', 'aria-label': 'Storyboard Canvas. Arrow keys pan, plus and minus zoom, zero resets.' }));
		const world = root.appendChild(h('div', { class: 'cv-world' }));
		const arrows = world.appendChild(svg('svg', { class: 'cv-arrows', width: 1, height: 1 }));
		const bar = h('div', { class: 'cv-bar', role: 'toolbar', 'aria-label': 'Canvas' });
		pane.append(bar);
		const status = h('span', { class: 'cv-status', role: 'status' });
		const view = { x: 40, y: 40, zoom: 0.6 };
		const boxes = new Map();
		let scenes = [];
		let selected;
		let deviceId = '';
		let landscape = false;
		let dark = document.body.classList.contains('vscode-dark');
		let mode = 'approx';
		const rendered = new Map();
		let stale = false;

		const style = document.createElement('style');
		style.textContent = '.cv-root{position:absolute;inset:0;overflow:hidden;cursor:grab;touch-action:none}.cv-world{position:absolute;left:0;top:0;transform-origin:0 0}.cv-arrows{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}.cv-scene{position:absolute}.cv-title{height:' + TITLE_H + 'px;line-height:' + TITLE_H + 'px;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--vscode-foreground)}.cv-title.sel{font-weight:600}.cv-screen{position:relative;overflow:hidden;background:#fff;box-shadow:0 0 0 1px var(--vscode-panel-border,#8886),0 4px 16px #0004;border-radius:2px}.cv-screen.dark{background:#000}.cv-screen.sel{box-shadow:0 0 0 2px var(--vscode-focusBorder),0 4px 16px #0004}.cv-v{position:absolute;box-sizing:border-box;font-family:-apple-system,system-ui,sans-serif;white-space:pre-wrap;overflow:visible}.cv-v.clip{overflow:hidden}.cv-v.hit{outline:1px solid transparent}.cv-v.sel{outline:2px solid #3b99fc;outline-offset:-1px}.cv-v.sel::after{content:"";position:absolute;inset:0;background:#3b99fc22;pointer-events:none}.cv-t{overflow:hidden;text-overflow:ellipsis;width:100%;height:100%}.cv-bar{position:absolute;right:8px;bottom:8px;display:flex;gap:4px;align-items:center;background:var(--vscode-editorWidget-background);border:1px solid var(--vscode-panel-border,#8886);padding:3px 6px;border-radius:4px;flex-wrap:wrap;max-width:calc(100% - 16px)}.cv-status{opacity:.8;margin-left:4px}.cv-img{position:absolute;inset:0;width:100%;height:100%;image-rendering:auto}.cv-img.stale{opacity:.45}.cv-ph{display:flex;align-items:center;justify-content:center;background:#8883;color:#888;font-size:11px;border:1px dashed #8886}.cv-entry{position:absolute;left:-36px;top:50%}';
		pane.append(style);

		const colorOf = (c, fallback) => {
			if (!c) return fallback;
			const table = globalThis.StoryboardColors?.table ?? {};
			let rgba;
			if (c.kind === 'system' && table[c.name]) rgba = table[c.name][dark ? 1 : 0];
			else if (c.kind === 'rgb') rgba = [c.r, c.g, c.b, c.a];
			else if (c.kind === 'gray') rgba = [c.w, c.w, c.w, c.a];
			else return fallback;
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
			const size = font.size ?? fallbackSize;
			const weight = font.kind === 'boldSystem' ? '700 ' : font.kind === 'italicSystem' ? 'italic ' : '';
			return { size, css: `${weight}${size}px/1.2${font.kind === 'custom' ? ` "${String(font.name).replace(/[^\w .-]/g, '')}", ` : ' '}` };
		}

		function paintContent(div, node, d, w, hgt) {
			const text = h('div', { class: 'cv-t' });
			const set = (value, f, size, color, align) => {
				const font = fontCss(f, size);
				text.style.font = font.css + (font.css.endsWith(', ') ? '-apple-system, sans-serif' : ' -apple-system, system-ui, sans-serif');
				text.style.color = color;
				text.style.textAlign = align === 'center' ? 'center' : align === 'right' ? 'right' : 'left';
				text.textContent = value;
			};
			switch (node.tag) {
				case 'label':
					set(d.text ?? '', d.font, 17, colorOf(d.color, LABEL()), d.align);
					if (d.lines !== 0) text.style.whiteSpace = d.lines === 1 || d.lines === undefined ? 'nowrap' : 'pre-wrap';
					div.append(text);
					break;
				case 'textField': {
					const placeholder = !d.text && d.placeholder;
					set(placeholder ? d.placeholder : d.text ?? '', d.font, 14, placeholder ? '#8e8e93' : colorOf(d.color, LABEL()), d.align);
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
					set(d.text ?? '', d.font, 14, colorOf(d.color, LABEL()));
					text.style.padding = '4px';
					div.append(text);
					break;
				case 'button': {
					const style = d.style;
					const filled = style === 'filled' || style === 'borderedProminent';
					const tint = d.tint ? colorOf(d.tint) : TINT();
					text.style.display = 'flex';
					text.style.alignItems = 'center';
					text.style.justifyContent = 'center';
					set(d.text ?? '', d.font, style ? 17 : 15, filled ? '#fff' : colorOf(d.color, tint));
					if (filled) div.style.background = tint;
					else if (style === 'gray') div.style.background = dark ? '#3a3a3c' : '#e5e5ea';
					else if (style === 'tinted') div.style.background = tint.replace(/rgba\((.+),[\d.]+\)/, 'rgba($1,0.15)');
					if (style) div.style.borderRadius = `${d.corner === 'fixed' ? 8 : Math.min(hgt / 2, 100)}px`;
					div.append(text);
					break;
				}
				case 'switch': {
					div.style.width = '51px';
					div.style.height = '31px';
					div.style.borderRadius = '16px';
					div.style.background = d.on ? '#34c759' : dark ? '#39393d' : '#e9e9ea';
					div.append(h('div', { style: `position:absolute;top:2px;left:${d.on ? 22 : 2}px;width:27px;height:27px;border-radius:50%;background:#fff;box-shadow:0 2px 4px #0004` }));
					break;
				}
				case 'slider': {
					const min = d.min ?? 0, max = d.max ?? 1, fraction = Math.max(0, Math.min(1, ((d.value ?? 0) - min) / (max - min || 1)));
					div.append(h('div', { style: `position:absolute;left:0;right:0;top:${hgt / 2 - 1}px;height:3px;border-radius:2px;background:#8e8e9355` }), h('div', { style: `position:absolute;left:0;width:${fraction * 100}%;top:${hgt / 2 - 1}px;height:3px;border-radius:2px;background:${TINT()}` }), h('div', { style: `position:absolute;left:calc(${fraction * 100}% - 14px);top:${hgt / 2 - 14}px;width:28px;height:28px;border-radius:50%;background:#fff;box-shadow:0 1px 4px #0005` }));
					break;
				}
				case 'progressView': {
					div.append(h('div', { style: `position:absolute;left:0;right:0;top:0;height:4px;border-radius:2px;background:#8e8e9355` }), h('div', { style: `position:absolute;left:0;width:${(d.value ?? 0) * 100}%;top:0;height:4px;border-radius:2px;background:${TINT()}` }));
					break;
				}
				case 'segmentedControl': {
					div.style.background = dark ? '#1c1c1e' : '#7676801f';
					div.style.borderRadius = '8px';
					div.style.display = 'flex';
					(d.segments?.length ? d.segments : ['First', 'Second']).forEach((title, index) => div.append(h('div', { style: `flex:1;margin:2px;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:13px;color:${LABEL()};${index === (d.selected ?? 0) ? 'background:' + (dark ? '#636366' : '#fff') + ';box-shadow:0 1px 3px #0003' : ''}`, text: title })));
					break;
				}
				case 'pageControl': {
					div.style.display = 'flex';
					div.style.justifyContent = 'center';
					div.style.alignItems = 'center';
					div.style.gap = '9px';
					for (let i = 0; i < Math.min(d.pages ?? 3, 30); i++) div.append(h('div', { style: `width:7px;height:7px;border-radius:50%;background:${i === (d.page ?? 0) ? LABEL() : '#8e8e9388'}` }));
					break;
				}
				case 'imageView':
					div.classList.add('cv-ph');
					div.append(h('span', { text: d.image ? `${d.symbol ? '◇ ' : ''}${d.image}` : 'Image' }));
					break;
				default:
					if (d.bar) {
						div.style.background = dark ? '#1c1c1ecc' : '#f9f9f9cc';
						div.style.borderBottom = d.bar === 'navigationBar' ? '1px solid #8e8e9344' : '';
						div.style.borderTop = d.bar === 'tabBar' ? '1px solid #8e8e9344' : '';
					} else if (['wkWebView', 'mapView', 'datePicker', 'pickerView', 'webView', 'sceneKitView', 'stepper', 'activityIndicatorView', 'visualEffectView'].includes(node.tag)) {
						div.classList.add('cv-ph');
						div.append(h('span', { text: node.cls }));
					}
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

		function buildNode(node, parentSize, parentOrig, depth) {
			let [x, y, w, hgt] = node.frame;
			const d = node.draw ?? {};
			if (parentOrig && (parentOrig[0] !== parentSize[0] || parentOrig[1] !== parentSize[1]) && d.ar && !d.al) [x, y, w, hgt] = reflow(node.frame, d.ar, parentOrig, parentSize);
			const div = h('div', { class: `cv-v${d.clip || node.tag === 'scrollView' || node.tag === 'tableView' ? ' clip' : ''}`, 'data-id': node.id, style: `left:${x}px;top:${y}px;width:${w}px;height:${hgt}px` });
			if (d.hidden) div.style.display = 'none';
			if (d.alpha !== undefined) div.style.opacity = String(d.alpha);
			if (d.bg) div.style.background = colorOf(d.bg);
			if (d.radius) div.style.borderRadius = `${d.radius}px`;
			if (node.tag === 'tableView') div.style.background ||= dark ? '#000' : '#fff';
			if (d.cell) div.style.background ||= dark ? '#1c1c1e' : '#fff';
			paintContent(div, node, d, w, hgt);
			for (const child of node.children) if (child.frame) div.append(buildNode(child, [w, hgt], node.frame.slice(2), depth + 1));
			return div;
		}

		function sceneSize(scene) {
			if (scene.xib) {
				const top = scene.objects.find(o => o.frame);
				return top ? [top.frame[2], top.frame[3]] : [320, 120];
			}
			const device = deviceId || state().meta?.device?.id || 'retina6_12';
			const base = SIZES[device] ?? SIZES.retina6_12;
			const orientation = landscape || (!deviceId && state().meta?.device?.orientation === 'landscape');
			return orientation ? [base[1], base[0]] : base;
		}
		const state = () => api.state;

		function locate(scene, index) {
			const [w, hgt] = sceneSize(scene);
			if (scene.xib) return { x: 0, y: 0, w, h: hgt };
			const c = scene.canvas;
			if (c) return { x: c.x - w / 2, y: c.y - hgt / 2, w, h: hgt };
			return { x: index * (w + GAP), y: 0, w, h: hgt };
		}

		function buildScene(scene, box) {
			const screen = box.screen;
			screen.replaceChildren();
			screen.className = `cv-screen${dark ? ' dark' : ''}${selectedScene(scene) ? ' sel' : ''}`;
			const shot = rendered.get(scene.id);
			const [w, hgt] = [box.rect.w, box.rect.h];
			if (mode === 'rendered' && shot) {
				screen.append(h('img', { class: `cv-img${stale ? ' stale' : ''}`, src: shot.png, alt: `${scene.title} rendered on the simulator`, draggable: 'false' }));
				for (const [id, frame] of Object.entries(shot.frames)) screen.append(h('div', { class: 'cv-v hit', 'data-id': id, style: `left:${frame.a[0]}px;top:${frame.a[1]}px;width:${frame.a[2]}px;height:${frame.a[3]}px` }));
			} else {
				const body = scene.objects.find(o => o.kind === 'controller') ?? scene.objects.find(o => o.frame);
				const roots = scene.xib ? scene.objects.filter(o => o.frame) : (body?.children ?? []).filter(c => c.frame || c.tag === 'view');
				const orig = (c) => c.frame ? [c.frame[2], c.frame[3]] : undefined;
				for (const top of roots) {
					if (!top.frame) continue;
					const rootNode = { ...top, frame: scene.xib ? top.frame : [0, 0, w, hgt] };
					const div = buildNode(rootNode, [w, hgt], undefined, 0);
					screen.append(div);
					// The root view fills the screen; its children follow their masks from the saved size.
					div.querySelectorAll(':scope > .cv-v').forEach(() => {});
					if (!scene.xib && orig(top) && (orig(top)[0] !== w || orig(top)[1] !== hgt)) {
						div.replaceChildren();
						for (const child of top.children) if (child.frame) div.append(buildNode(child, [w, hgt], orig(top), 1));
						paintContent(div, top, top.draw ?? {}, w, hgt);
					}
					if (top.draw?.bg) div.style.background = colorOf(top.draw.bg);
				}
				const nav = scene.objects.find(o => o.kind === 'controller' && /navigationController|tabBarController|splitViewController/.test(o.tag));
				if (nav) screen.append(h('div', { class: 'cv-v cv-ph', style: 'left:0;top:0;width:100%;height:100%' }, h('span', { text: nav.name })));
			}
		}
		const selectedScene = scene => selected && JSON.stringify(scene.objects).includes(`"id":"${selected}"`) && false;

		function placeScene(scene, index) {
			let box = boxes.get(scene.id);
			const rect = locate(scene, index);
			if (!box) {
				const title = h('div', { class: 'cv-title' });
				const screen = h('div', { class: 'cv-screen' });
				const node = h('div', { class: 'cv-scene', 'data-scene': scene.id }, title, screen);
				world.append(node);
				box = { node, title, screen, built: false, rect };
				boxes.set(scene.id, box);
			}
			box.rect = rect;
			box.scene = scene;
			box.index = index;
			box.node.style.cssText = `left:${rect.x}px;top:${rect.y - TITLE_H}px;width:${rect.w}px`;
			box.screen.style.cssText = `width:${rect.w}px;height:${rect.h}px`;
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
			const initial = [...boxes.values()].find(box => box.scene.initial);
			if (initial) {
				const r = initial.rect;
				arrows.append(svg('path', { d: `M${r.x - 60},${r.y + r.h / 2} L${r.x - 2},${r.y + r.h / 2}`, stroke: '#3b99fc', 'stroke-width': 3, 'marker-end': 'url(#cv-arrow)', fill: 'none' }));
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
					box.built = false;
				}
			}
			markSelection();
		}

		function markSelection() {
			root.querySelectorAll('.cv-v.sel').forEach(node => node.classList.remove('sel'));
			if (selected) for (const node of root.querySelectorAll(`.cv-v[data-id="${CSS.escape(selected)}"]`)) node.classList.add('sel');
			for (const box of boxes.values()) box.title.classList.toggle('sel', Boolean(selected) && box.screen.querySelector(`[data-id="${CSS.escape(selected ?? '')}"]`) !== null);
		}

		function relayout() {
			scenes = state().order.map(id => state().scenes.get(id)).filter(Boolean);
			scenes.forEach((scene, index) => placeScene(scene, index));
			for (const [id, box] of boxes) if (!state().scenes.has(id)) { box.node.remove(); boxes.delete(id); }
			redrawArrows();
			apply();
		}

		// Pan and zoom
		let drag;
		root.addEventListener('pointerdown', event => {
			if (event.button !== 0) return;
			root.focus();
			const target = event.target.closest?.('.cv-v');
			const handle = event.target.classList?.contains('cv-handle');
			const id = handle ? selected : target?.dataset.id;
			// Dragging the selected view moves it (its handle resizes it); anything else pans the canvas.
			const edit = Boolean(id) && id === selected && mode === 'approx' && target && !target.dataset.root && event.altKey !== true;
			drag = { x: event.clientX, y: event.clientY, vx: view.x, vy: view.y, moved: false, id, edit: edit || handle, resize: handle, node: handle ? target : target, shift: event.shiftKey };
			if (drag.edit) {
				const node = root.querySelector(`.cv-v[data-id="${CSS.escape(selected)}"]`);
				drag.node = node;
				drag.box = node && { left: parseFloat(node.style.left), top: parseFloat(node.style.top), width: parseFloat(node.style.width), height: parseFloat(node.style.height) };
			}
			root.setPointerCapture(event.pointerId);
		});
		root.addEventListener('pointermove', event => {
			if (!drag) return;
			const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
			if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
			if (!drag.moved) return;
			if (drag.edit && drag.node && drag.box) {
				const ux = dx / view.zoom, uy = dy / view.zoom;
				if (drag.resize) { drag.node.style.width = `${Math.max(1, drag.box.width + ux)}px`; drag.node.style.height = `${Math.max(1, drag.box.height + uy)}px`; }
				else { drag.node.style.left = `${drag.box.left + ux}px`; drag.node.style.top = `${drag.box.top + uy}px`; }
				return;
			}
			view.x = drag.vx + dx; view.y = drag.vy + dy; apply();
		});
		root.addEventListener('pointerup', () => {
			if (drag && drag.moved && drag.edit && drag.node) {
				const n = drag.node;
				const message = { type: 'setFrame', id: selected };
				const round = value => Math.round(parseFloat(value) * 2) / 2;
				if (drag.resize) { message.width = round(n.style.width); message.height = round(n.style.height); }
				else { message.x = round(n.style.left); message.y = round(n.style.top); }
				api.send(message);
			} else if (drag && !drag.moved && drag.id) {
				if (drag.shift && api.secondary) api.secondary(drag.id);
				else api.choose(drag.id);
			}
			drag = undefined;
		});
		root.addEventListener('wheel', event => {
			event.preventDefault();
			if (event.ctrlKey || event.metaKey) {
				const rect = root.getBoundingClientRect();
				zoomAt(view.zoom * Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top);
			} else { view.x -= event.deltaX; view.y -= event.deltaY; apply(); }
		}, { passive: false });
		function zoomAt(next, cx, cy) {
			next = Math.max(0.05, Math.min(4, next));
			view.x = cx - (cx - view.x) * next / view.zoom;
			view.y = cy - (cy - view.y) * next / view.zoom;
			view.zoom = next;
			apply();
		}
		root.addEventListener('keydown', event => {
			const step = 60;
			if (event.key === 'ArrowLeft') view.x += step;
			else if (event.key === 'ArrowRight') view.x -= step;
			else if (event.key === 'ArrowUp') view.y += step;
			else if (event.key === 'ArrowDown') view.y -= step;
			else if (event.key === '+' || event.key === '=') return zoomAt(view.zoom * 1.25, root.clientWidth / 2, root.clientHeight / 2);
			else if (event.key === '-') return zoomAt(view.zoom / 1.25, root.clientWidth / 2, root.clientHeight / 2);
			else if (event.key === '0') { view.zoom = 1; view.x = 40; view.y = 40; }
			else if ((event.key === 'Delete' || event.key === 'Backspace') && selected) { api.send({ type: 'deleteObject', id: selected }); }
			else if (event.key === 'd' && (event.metaKey || event.ctrlKey) && selected) { api.send({ type: 'duplicate', id: selected }); }
			else return;
			event.preventDefault();
			apply();
		});

		function fit() {
			if (boxes.size === 0) return;
			let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
			for (const { rect } of boxes.values()) { minX = Math.min(minX, rect.x); minY = Math.min(minY, rect.y - TITLE_H); maxX = Math.max(maxX, rect.x + rect.w); maxY = Math.max(maxY, rect.y + rect.h); }
			const zoom = Math.max(0.05, Math.min(1, Math.min((root.clientWidth - 80) / (maxX - minX), (root.clientHeight - 80) / (maxY - minY))));
			view.zoom = zoom;
			view.x = 40 - minX * zoom + Math.max(0, (root.clientWidth - 80 - (maxX - minX) * zoom) / 2);
			view.y = 40 - minY * zoom;
			apply();
		}

		// Toolbar
		const button = (text, label, onclick) => h('button', { class: 'icon', text, 'aria-label': label, title: label, onclick });
		const device = h('select', { 'aria-label': 'Device', onchange: () => { deviceId = device.value; relayout(); } }, h('option', { value: '', text: 'Document Device' }), ...Object.keys(SIZES).map(id => h('option', { value: id, text: `${id.replace('retina', 'iPhone ').replace('ipad', 'iPad ').replace('_', '.')} (${SIZES[id][0]}×${SIZES[id][1]})` })));
		const orientation = h('button', { text: 'Rotate', title: 'Portrait or landscape', onclick: () => { landscape = !landscape; relayout(); } });
		const appearance = h('button', { text: dark ? 'Dark' : 'Light', title: 'Light or dark appearance', onclick: () => { dark = !dark; appearance.textContent = dark ? 'Dark' : 'Light'; relayout(); } });
		const modeSelect = h('select', { 'aria-label': 'Drawing', onchange: () => { mode = modeSelect.value; relayout(); } }, h('option', { value: 'approx', text: 'Approximate' }), h('option', { value: 'rendered', text: 'Rendered' }));
		const renderButton = h('button', { text: 'Render', title: 'Render the scenes on a simulator', onclick: () => { api.send({ type: 'render', dark, device: deviceId || undefined, landscape }); } });
		const framesButton = h('button', { text: 'Update Frames', title: 'Write the frames the simulator laid out into the document', onclick: () => api.send({ type: 'updateFrames' }) });
		const KINDS = [['label', 'Label'], ['button', 'Button'], ['imageView', 'Image View'], ['textField', 'Text Field'], ['textView', 'Text View'], ['switch', 'Switch'], ['slider', 'Slider'], ['segmentedControl', 'Segmented Control'], ['stackView', 'Stack View'], ['scrollView', 'Scroll View'], ['pageControl', 'Page Control'], ['progressView', 'Progress View'], ['activityIndicatorView', 'Activity Indicator'], ['view', 'View']];
		const library = h('select', { 'aria-label': 'Add Object', onchange: () => { if (library.value && selected) api.send({ type: 'addObject', parent: api.containerOf?.(selected) ?? selected, kind: library.value }); library.value = ''; } }, h('option', { value: '', text: 'Add...' }), ...KINDS.map(([value, text]) => h('option', { value, text })));
		const op = (text, label, message) => h('button', { text, title: label, 'aria-label': label, onclick: () => { if (selected) api.send(message(selected)); } });
		const ops = [op('Delete', 'Delete the selected object', id => ({ type: 'deleteObject', id })), op('Duplicate', 'Duplicate the selected view', id => ({ type: 'duplicate', id })), op('Forward', 'Bring the view forward', id => ({ type: 'reorder', id, direction: 'forward' })), op('Back', 'Send the view backward', id => ({ type: 'reorder', id, direction: 'backward' })), op('Embed Stack', 'Embed the view in a stack view', id => ({ type: 'embed', ids: [id], kind: 'stackView' })), op('Embed Nav', 'Embed the scene in a navigation controller', id => ({ type: 'embedInNavigation', id: api.controllerOf?.(id) ?? id }))];
		bar.append(library, ...ops, button('−', 'Zoom out', () => zoomAt(view.zoom / 1.25, root.clientWidth / 2, root.clientHeight / 2)), status, button('+', 'Zoom in', () => zoomAt(view.zoom * 1.25, root.clientWidth / 2, root.clientHeight / 2)), button('Fit', 'Fit all scenes', fit), device, orientation, appearance, modeSelect, renderButton, framesButton);

		return {
			init() { for (const box of boxes.values()) box.node.remove(); boxes.clear(); rendered.clear(); stale = false; this.fitted = false; },
			update() { relayout(); const total = state().meta?.count ?? 0; if (!this.fitted && boxes.size > 0 && boxes.size >= total) { this.fitted = true; fit(); } stale = rendered.size > 0; },
			select(id) { selected = id; markSelection(); },
			rendering(message) { status.textContent = message.text ?? ''; },
			rendered(message) { rendered.set(message.scene, { png: message.png, frames: message.frames }); stale = false; if (mode !== 'rendered') { mode = 'rendered'; modeSelect.value = 'rendered'; } const box = boxes.get(message.scene); if (box) { box.built = false; apply(); } },
			fit,
			hasDevice: bgDefault,
		};
	}

	globalThis.StoryboardCanvas = { create };
})();
