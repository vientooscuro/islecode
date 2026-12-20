'use strict';
// Design-time UIKit controls. These are selectable illustrations, not live pickers or search inputs.
globalThis.StoryboardControls = function ({ h, asset, colorOf, label, accent, isDark, fontStyle, embeddedView }) {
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

	function barItem(item, tint, tab = false, selected = false) {
		const d = item.draw ?? {};
		const space = d.systemItem === 'flexibleSpace' || d.systemItem === 'fixedSpace';
		const style = { color: colorOf(d.tint, tint) };
		if (space) style.flex = d.systemItem === 'flexibleSpace' ? '1' : `0 0 ${d.width ?? 16}px`;
		if (d.disabled) style.opacity = '0.45';
		if (d.hidden) style.display = 'none';
		if (d.style === 'done') style.fontWeight = '600';
		const custom = !tab && embeddedView(item, 'customView');
		if (custom) return h('span', { class: 'cv-v cv-item', style, 'data-managed': 'true', 'data-id': item.id }, custom);
		const image = asset(selected && d.selectedImage ? d.selectedImage : d, true);
		const title = space ? '' : itemTitle(d);
		const badge = d.badge && h('span', { class: 'cv-badge', text: d.badge, style: { backgroundColor: colorOf(d.badgeColor, '#ff3b30') } });
		const label = (!image || tab) && h('span', { text: title });
		const content = badge ? h('span', { class: 'cv-badged' }, image ?? label, badge) : image;
		return h('span', { class: 'cv-v cv-item' + (tab ? ' tab' : ''), style, 'data-managed': 'true', 'data-id': item.id },
			content, (!badge || image) && label);
	}

	function navigation(div, item, tint, d = {}) {
		if (!item) return;
		const buttons = (item.children ?? []).filter(button => button.tag === 'barButtonItem');
		const left = buttons.filter(b => b.draw?.placement?.startsWith('left'));
		const right = buttons.filter(b => !left.includes(b));
		const side = group => h('div', { class: 'cv-actions' }, group.map(button => barItem(button, tint)));
		const text = item.title ?? item.draw?.text ?? '';
		const title = (style, large) => h('span', { class: 'cv-v cv-item nav' + (large ? ' large' : ''), 'data-managed': 'true', 'data-id': item.id, text,
			style: {
				color: colorOf(style?.color, div.style.color || label()),
				font: style?.font ? fontStyle(style.font, large ? 34 : 17) : '',
				textShadow: style?.shadow ? `${style.x ?? 0}px ${style.y ?? 0}px ${colorOf(style.shadow)}` : '',
			} });
		if (d.prompted) div.append(h('span', { class: 'cv-nav-prompt', text: item.draw?.prompt ?? '' }));
		const center = embeddedView(item, 'titleView') ?? (d.showLarge ? h('span', {}) : title(d.titleStyle, false));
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
			div.append(barItem(item, tab && index > 0 ? '#8e8e93' : tint, tab, index === 0));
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
			case 'wkWebView':
			case 'webView':
			case 'mapView':
			case 'roomCaptureView':
			case 'arView':
			case 'arscnView':
			case 'sceneKitView':
				div.classList.add('cv-ph');
				div.append(h('span', { text: d.scene || node.cls }));
				break;
		}
	}
	return { paint, navigation, bar, listContent, keyboard };
};
