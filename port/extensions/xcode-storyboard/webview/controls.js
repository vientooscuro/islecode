'use strict';
// Design-time UIKit controls. These are selectable illustrations, not live pickers or search inputs.
globalThis.StoryboardControls = function ({ h, svg, asset, colorOf, label, accent, isDark, fontStyle, embeddedView }) {
	const systemTitles = {
		add: '+', edit: 'Edit', done: 'Done', cancel: 'Cancel', save: 'Save', close: '×', play: '▶', pause: 'Ⅱ', stop: '■',
		refresh: '↻', reply: '↩', undo: '↶', redo: '↷', rewind: '◀◀', fastForward: '▶▶', more: '•••',
	};
	const itemTitle = d => d.text ?? (Object.hasOwn(systemTitles, d.systemItem) ? systemTitles[d.systemItem] :
		d.systemItem?.replace(/([A-Z])/g, ' $1').replace(/^./, first => first.toUpperCase()));
	const fill = () => isDark() ? '#76768052' : '#7676801f';

	function listContent(div, d, safe) {
		const c = d.content;
		const secondary = isDark() ? '#aeaeb2' : '#68686d';
		const header = /Header$/.test(c.style);
		const caption = c.style === 'groupedHeader' || /Footer$/.test(c.style);
		const side = c.prefersSideBySideTextAndSecondaryText || c.style === 'valueCell';
		const sidebar = /sidebar/i.test(c.style);
		const style = { color: caption ? secondary : label(), fontSize: caption ? '13px' : sidebar ? '16px' : '17px',
			paddingLeft: `${16 + (safe.left ?? 0)}px`, paddingRight: `${(d.accessory && d.accessory !== 'none' ? 40 : 16) + (safe.right ?? 0)}px` };
		const row = h('div', { class: 'cv-list-content', style });
		const image = c.image && asset(c.image, true);
		if (image) {
			const style = { marginRight: `${c.imageToTextPadding}px`, color: colorOf(d.tint, accent()) };
			row.append(h('span', { class: 'cv-list-image', style }, image));
		}
		const copy = h('div', { class: 'cv-list-copy', style: { flexDirection: side ? 'row' : 'column' } });
		if (c.text) copy.append(h('span', { text: c.text, style: { fontWeight: header ? '600' : '400' } }));
		if (c.secondaryText) {
			const secondaryStyle = { color: secondary, fontSize: side ? '1em' : '13px' };
			if (side) secondaryStyle.marginLeft = `${c.textToSecondaryTextHorizontalPadding}px`;
			else secondaryStyle.marginTop = `${c.textToSecondaryTextVerticalPadding}px`;
			if (c.style === 'valueCell') Object.assign(secondaryStyle, { flex: '1', textAlign: 'right' });
			copy.append(h('span', { text: c.secondaryText, style: secondaryStyle }));
		}
		row.append(copy);
		div.append(row);
	}

	function keyboard(height, bottom) {
		const key = (text, flex = 1, modifier = false) => h('span', { text, class: modifier ? 'special' : '', style: { flex: String(flex) } });
		const letters = row => Array.from(row, c => key(c));
		return h('div', { class: 'cv-keyboard', 'aria-hidden': 'true', style: { height: `${height}px`, paddingBottom: `${Math.min(bottom, height / 6) + 6}px` } },
			h('div', {}, letters('QWERTYUIOP')),
			h('div', { style: { marginInline: '5%' } }, letters('ASDFGHJKL')),
			h('div', {}, key('⇧', 1.4, true), letters('ZXCVBNM'), key('⌫', 1.4, true)),
			h('div', {}, key('123', 2, true), key('space', 5), key('return', 2, true)));
	}

	function barItem(item, tint, tab = false, selected = false, compact = false) {
		const d = item.draw ?? {};
		const space = d.systemItem === 'flexibleSpace' || d.systemItem === 'fixedSpace';
		const style = { color: colorOf(d.tint, tint) };
		if (space) style.flex = d.systemItem === 'flexibleSpace' ? '1' : `0 0 ${d.width ?? 16}px`;
		if (d.disabled) style.opacity = '0.45';
		if (d.hidden) style.display = 'none';
		if (d.style === 'done') style.fontWeight = '600';
		const custom = !tab && embeddedView(item, 'customView');
		if (custom) return h('span', { class: 'cv-v cv-item', style, 'data-managed': 'true', 'data-id': item.id }, custom);
		const alternate = compact && d.landscapeImage && !(selected && d.selectedImage);
		const image = asset(alternate ? d.landscapeImage : selected && d.selectedImage ? d.selectedImage : d, true);
		const insets = alternate ? d.landscapeImageInsets : d.imageInsets;
		if (image && insets) {
			const [left, top, right, bottom] = insets;
			image.style.transform = `translate(${(left - right) / 2}px, ${(top - bottom) / 2}px)`;
		}
		const title = space ? '' : itemTitle(d);
		const badge = d.badge && h('span', { class: 'cv-badge', text: d.badge, style: { backgroundColor: colorOf(d.badgeColor, '#ff3b30') } });
		const label = (!image || tab) && h('span', { text: title });
		if (label && d.titleOffset) label.style.transform = `translate(${d.titleOffset[0]}px, ${d.titleOffset[1]}px)`;
		if (tab && compact) style.flexDirection = 'row';
		const content = badge ? h('span', { class: 'cv-badged' }, image ?? label, badge) : image;
		return h('span', { class: 'cv-v cv-item' + (tab ? ' tab' : ''), style, 'data-managed': 'true', 'data-id': item.id },
			content, (!badge || image) && label);
	}

	function navigation(div, item, tint, d = {}) {
		if (!item) return;
		const groups = (item.children ?? []).filter(child => child.tag === 'barButtonItemGroup');
		const buttons = (item.children ?? []).filter(button => button.tag === 'barButtonItem' && button.draw?.placement !== 'backBarButtonItem');
		const left = buttons.filter(b => b.draw?.placement?.startsWith('left'));
		const right = buttons.filter(b => !left.includes(b));
		const side = group => h('div', { class: 'cv-actions' }, group.map(button => barItem(button, tint, false, false, d.compact)));
		const text = item.title ?? item.draw?.text ?? '';
		const title = (style, large) => h('span', { class: 'cv-v cv-item nav' + (large ? ' large' : ''), 'data-managed': 'true', 'data-id': item.id, text,
			style: {
				color: colorOf(style?.color, div.style.color || label()),
				font: style?.font ? fontStyle(style.font, large ? 34 : 17) : '',
				textShadow: style?.shadow ? `${style.x ?? 0}px ${style.y ?? 0}px ${colorOf(style.shadow)}` : '',
			} });
		if (d.prompted) div.append(h('span', { class: 'cv-nav-prompt', text: item.draw?.prompt ?? '' }));
		const grouped = groups.length ? h('div', { class: 'cv-center' }, groups.map(group => {
			const items = group.children.filter(child => child.tag === 'barButtonItem');
			const representative = items.find(button => button.draw?.placement === 'representativeItem');
			const members = items.filter(button => button !== representative);
			const draw = button => barItem(button, tint, false, false, d.compact);
			return h('span', { class: 'cv-v cv-item cv-group', 'data-managed': 'true', 'data-id': group.id },
				representative && h('span', { class: 'cv-collapsed' }, draw(representative)),
				members.length > 0 && h('span', { class: 'cv-members' }, members.map(draw)));
		})) : undefined;
		const center = embeddedView(item, 'titleView') ?? grouped ?? (d.showLarge ? h('span', {}) : title(d.titleStyle, false));
		div.append(side(left), center, side(right));
		if (d.showLarge) div.append(title(d.largeStyle, true));
	}

	function search(div, d, tint) {
		div.classList.add('cv-search');
		if (d.prompt) div.append(h('span', { class: 'cv-prompt', text: d.prompt }));
		const field = h('span', { class: 'cv-search-field', style: { background: fill() } },
			h('span', { class: 'cv-glass' }), h('span', { text: d.text || d.placeholder || 'Search', style: { color: d.text ? label() : '#8e8e93' } }),
			d.bookmark && h('span', { class: 'cv-bookmark', style: { color: tint } }));
		div.append(h('div', { class: 'cv-search-line' }, field, d.cancel && h('span', { text: 'Cancel', style: { color: tint } })));
		if (d.scopes?.length) div.append(h('div', { class: 'cv-search-line scopes', style: { background: fill() } },
			d.scopes.map((title, i) => h('span', { class: 'cv-segment' + (i === (d.selected ?? 0) ? ' active' : ''), text: title }))));
	}

	function bar(div, node, d) {
		const tint = colorOf(d.tint, accent());
		div.classList.add('cv-chrome');
		const dark = isDark() || d.barStyle === 'black';
		const background = dark ? '#1c1c1e' : '#f9f9f9';
		if (!d.bg && d.style !== 'minimal') div.style.backgroundColor = colorOf(d.fill, background + (d.translucent ? 'e6' : ''));
		div.style.color = dark ? '#fff' : '#000';
		if (d.bar === 'searchBar') return search(div, d, tint);
		if (d.bar === 'navigationBar') {
			div.classList.add('cv-nav');
			return navigation(div, node.children.filter(item => item.tag === 'navigationItem').at(-1), tint, d);
		}
		div.style.borderTop = '1px solid #8e8e9344';
		const tab = d.bar === 'tabBar';
		for (const [index, item] of node.children.filter(item => item.tag === (tab ? 'tabBarItem' : 'barButtonItem')).entries()) {
			div.append(barItem(item, tab && index > 0 ? '#8e8e93' : tint, tab, index === 0, d.compact));
		}
	}

	function dateParts(d) {
		const seconds = d.seconds;
		const instant = seconds === undefined ? new Date() : new Date(Date.UTC(2001, 0, 1) + 1000 * seconds);
		if (!Number.isFinite(instant.getTime())) return;
		const interval = Math.max(1, Math.min(30, d.interval ?? 1));
		instant.setMinutes(Math.floor(instant.getMinutes() / interval) * interval);
		let locale;
		if (d.locale && d.locale.length <= 80) {
			try { locale = Intl.getCanonicalLocales(d.locale.replaceAll('_', '-'))[0]; } catch {}
		}
		const format = (options, value = instant) => value.toLocaleString(locale, options);
		const date = (day, minutes) => {
			const shifted = new Date(instant);
			shifted.setDate(shifted.getDate() + day);
			shifted.setMinutes(shifted.getMinutes() + minutes);
			return shifted;
		};
		const day = d.mode !== 'time' && d.mode !== 'countDownTimer';
		const time = d.mode !== 'date' && d.mode !== 'countDownTimer';
		const parts = (index = 0) => {
			const strings = [];
			if (day) strings.push(format({ month: 'short', day: 'numeric', year: 'numeric' }, date(index, 0)));
			if (time) strings.push(format({ hour: 'numeric', minute: '2-digit' }, date(0, interval * index)));
			if (!day && !time) {
				const total = (Math.floor((d.duration ?? 0) / 60) + 1440 + index * interval) % 1440;
				strings.push(`${Math.floor(total / 60)} h`, `${total % 60} min`);
			}
			return strings;
		};
		return { parts, instant, format, day };
	}

	function picker(div, data) {
		div.classList.add('cv-wheel');
		for (let index = -2; index <= 2; index++) {
			const style = { opacity: String([1, 0.43, 0.18][Math.abs(index)]) };
			if (!index) style.background = fill();
			const cells = data ? data.parts(index).map(text => h('span', { text })) : [h('span', { class: 'cv-wheel-empty' })];
			div.append(h('div', { style }, cells));
		}
	}

	function calendar(div, data, tint) {
		const { instant, format } = data;
		const date = new Date(instant);
		date.setDate(1);
		const starts = date.getDay();
		const month = date.getMonth();
		const grid = h('div', { class: 'cv-calendar' });
		div.append(h('div', { class: 'cv-month', text: format({ month: 'long', year: 'numeric' }) }), grid);
		for (let i = 0; i < 7; i++) {
			const ref = new Date(2023, 0, 1 + i);
			grid.append(h('span', { class: 'cv-weekday', text: format({ weekday: 'short' }, ref) }));
		}
		for (let i = 0; i < starts; i++) grid.append(h('span'));
		for (let i = 1; i <= 31 && date.getMonth() === month; i++) {
			const style = i === instant.getDate() ? { background: tint, color: '#fff' } : {};
			grid.append(h('span', { text: String(i), style }));
			date.setDate(i + 1);
		}
	}

	function systemControl(div, tag, d, tint) {
		const paste = tag === 'pasteControl';
		const titles = {
			currentLocation: 'Current Location', sendCurrentLocation: 'Send Current Location', sendMyCurrentLocation: 'Send My Current Location',
			shareCurrentLocation: 'Share Current Location', shareMyCurrentLocation: 'Share My Current Location',
		};
		const text = paste ? (d.displayMode !== 'iconOnly' && 'Paste') : (Object.hasOwn(titles, d.label) && titles[d.label]);
		const icon = paste ? d.displayMode !== 'labelOnly' : ['arrowFilled', 'arrowOutline'].includes(d.icon);
		const radii = { small: 4, medium: 8, large: 14, capsule: 1000, fixed: d.cornerRadius ?? 0 };
		const radius = paste && Object.hasOwn(radii, d.cornerStyle) ? radii[d.cornerStyle] : d.cornerRadius ?? 8;
		div.classList.add('cv-system-button');
		div.style.borderRadius = Math.max(0, Math.min(radius, 1000)) + 'px';
		div.style.backgroundColor ||= colorOf(d.baseBackground, tint);
		div.style.color = colorOf(d.baseColor, '#fff');
		if (d.fontSize > 0) div.style.fontSize = Math.min(256, d.fontSize) + 'px';
		if (icon) {
			const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
			svg.setAttribute('viewBox', '0 0 20 20');
			const path = document.createElementNS(svg.namespaceURI, 'path');
			path.setAttribute('d', paste ? 'M7 4H4Q3 4 3 5V17Q3 18 4 18H16Q17 18 17 17V5Q17 4 16 4H13M7 2H13V6H7ZM7 10H13M7 14H11' : 'M2 9L18 2 11 18 9 11Z');
			path.setAttribute('fill', d.icon === 'arrowFilled' ? 'currentColor' : 'none');
			svg.append(path);
			div.append(svg);
		}
		if (text) div.append(h('span', { text }));
	}

	// A local diagram shows the settings without requesting tiles or a location.
	function map(div, d, look = false) {
		const config = d.map ?? {};
		const imagery = ['hybrid', 'imagery'].includes(config.configuration);
		const dark = isDark();
		const muted = config.muted;
		const water = imagery ? '#12415c' : dark ? '#133956' : '#afdafa';
		const land = imagery ? '#455f49' : dark ? '#2b3039' : '#f1eee8';
		const park = imagery ? '#304d3c' : dark ? '#284439' : '#cce6be';
		const roads = imagery ? '#dfd7c7' : dark ? '#565965' : '#fff';
		const view = svg('svg', { viewBox: '0 0 360 280', 'aria-hidden': 'true', preserveAspectRatio: 'xMidYMid slice' });
		const path = (d, fill, stroke = 'none', width = 0) => view.append(svg('path', { d, fill, stroke, 'stroke-width': width, 'stroke-linecap': 'round' }));
		const layer = h('div', { class: 'cv-map', role: 'img', 'aria-label': look ? 'Look Around Preview' : 'Map Preview' }, view);
		if (look) {
			path('M0 0H360V280H0Z', dark ? '#30435c' : '#c1e0ef');
			path('M0 147L48 95L88 113L142 69L201 124L276 80L360 137V280H0Z', dark ? '#3d505d' : '#86aca1');
			path('M0 129L56 117L184 139L260 107L360 120V280H0Z', dark ? '#203a33' : '#709471');
			path('M0 280L174 141H190L360 258V280Z', dark ? '#49494b' : '#878783');
			path('M175 158L174 167M171 184L167 204M162 233L155 280', 'none', '#f9f1cf', 2);
			if (d.labels) layer.append(h('span', { class: 'cv-road', text: 'Road' }));
			if (d.navigation) path('M154 208L180 199L206 208', 'none', '#fff', 4);
		} else {
			path('M0 0H360V280H0Z', water);
			path('M0 0H298Q245 40 266 90L279 117L247 129L234 110L217 127L233 163L264 151L284 179Q322 185 360 178V280H0Z', land);
			path('M0 0H130L106 46L55 71L0 50ZM0 183L66 156L98 225L0 258ZM213 280L230 221L302 213L360 246V280Z', park);
			if (config.realistic) path('M-10 36Q47 73 73 34T140 -10M-10 23Q39 60 64 24T121 -10M-10 205Q62 150 65 185T-10 245', 'none', '#6c996f', 2);
			if (config.configuration !== 'imagery') {
				path('M-4 92L244 1M0 132L245 42M0 211L211 132M127 280L286 193M37 0L142 280M102 0L200 280M170 0L213 116M0 59L88 280M76 280L256 172M0 167L251 72', 'none', roads, 4);
				const coast = 'M246 -7Q188 50 205 119C241 238 270 182 367 200M-6 174L205 96';
				path(coast, 'none', dark ? '#676b70' : '#dad5c9', 10);
				path(coast, 'none', muted ? roads : dark ? '#989582' : '#fff6cc', 7);
				if (config.showsTraffic) path('M3 171L75 144M202 99Q204 128 226 161', 'none', '#ff8245', 4);
			}
			if (d.location) {
				view.append(svg('circle', { cx: 158, cy: 125, r: 24, fill: '#007aff26' }));
				view.append(svg('circle', { cx: 158, cy: 125, r: 7, fill: '#007aff', stroke: 'white', 'stroke-width': 2 }));
			}
			if (d.tracking) layer.append(h('b', { text: '➤' }));
			if (d.pitch) layer.append(h('b', { text: '3D' }));
		}
		if (d.points !== false && config.configuration !== 'imagery') {
			const categories = config.filter === 'inclusion' ? config.categories : ['cafe', 'park', 'marina'].filter(key => !config.categories?.includes(key));
			const positions = look ? [[31, 42], [68, 40]] : [[37, 27], [18, 70], [63, 60]];
			categories.slice(0, positions.length).forEach((key, index) => {
				const [x, y] = positions[index];
				const title = key.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase());
				layer.append(h('span', { class: 'cv-poi', text: title, style: { left: x + '%', top: y + '%', opacity: muted ? '.68' : '1' } }));
			});
		}
		layer.append(h('small', { text: look ? 'Look Around Preview' : 'Map Preview' }));
		div.append(layer);
	}

	function paint(div, node, d) {
		const tint = colorOf(d.tint, accent());
		div.style.color = label();
		if (d.bar) return bar(div, node, d);
		switch (node.tag) {
			case 'pickerView':
				picker(div);
				break;
			case 'datePicker': {
				const data = dateParts(d);
				if (!data) break;
				if (d.style === 'wheels' || d.mode === 'countDownTimer') picker(div, data);
				else if (d.style === 'inline' && data.day) {
					div.classList.add('cv-dates');
					calendar(div, data, tint);
					if (data.parts().length > 1) div.append(h('span', { text: data.parts()[1] }));
				} else {
					div.classList.add('cv-date');
					for (const text of data.parts()) div.append(h('span', { text, style: { background: fill() } }));
				}
				break;
			}
			case 'stepper': {
				div.classList.add('cv-stepper');
				div.style.backgroundColor ||= fill();
				for (const [text, atLimit] of [['−', (d.value ?? 0) <= (d.min ?? 0)], ['+', (d.value ?? 0) >= (d.max ?? 100)]]) {
					div.append(h('span', { text, style: { opacity: atLimit && !d.wraps ? '0.3' : '1' } }));
				}
				break;
			}
			case 'activityIndicatorView': {
				const large = ['large', 'whiteLarge'].includes(d.style);
				const size = large ? 36 : 20;
				const color = colorOf(d.color, d.style?.startsWith('white') ? '#fff' : '#8e8e93');
				const spinner = h('div', { class: 'cv-spinner' + (d.animating ? ' moving' : ''), style: { width: `${size}px`, height: `${size}px` } });
				for (let i = 0; i < 8; i++) spinner.append(h('span', { style: { background: color, opacity: String((i + 1) / 8), transform: `rotate(${45 * i}deg)` } }));
				div.append(spinner);
				break;
			}
			case 'visualEffectView': {
				const dark = /dark/i.test(d.blur) || (!/light/i.test(d.blur) && isDark());
				div.style.backdropFilter = 'blur(18px) saturate(1.6)';
				div.style.backgroundColor ||= (dark ? '#202022' : '#f0f0f4') + (/thin/i.test(d.blur) ? '55' : 'b0');
				break;
			}
			case 'colorWell': {
				const well = h('span', { class: 'cv-color-well' }, h('i', { style: { backgroundColor: colorOf(d.color, 'transparent') } }));
				div.classList.add('cv-color-host');
				div.append(well);
				break;
			}
			case 'clLocationButton':
			case 'pasteControl':
				systemControl(div, node.tag, d, tint);
				break;
			case 'arskView':
			case 'mtkView':
			case 'glkView':
			case 'skView':
				div.classList.add('cv-graphics');
				if (d.clear) div.style.backgroundColor = colorOf(d.clear);
				div.append(h('span', { text: d.scene || node.cls }));
				break;
			case 'mapView':
				if (d.map) map(div, d);
				else div.append(h('span', { text: node.cls }));
				break;
			case 'wkWebView':
			case 'webView':
			case 'roomCaptureView':
			case 'arView':
			case 'arscnView':
			case 'sceneKitView':
				div.classList.add('cv-ph');
				div.append(h('span', { text: d.scene || node.cls }));
				break;
		}
	}
	return { paint, navigation, bar, listContent, keyboard, map };
};
