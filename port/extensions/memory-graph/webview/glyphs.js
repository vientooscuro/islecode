'use strict';
const graphUI = (() => {
	function el(tag, cls, ...children) {
		const node = document.createElement(tag);
		if (cls) node.className = cls;
		node.append(...children);
		return node;
	}
	function svg(tag, attrs, ...children) {
		const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
		for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
		node.append(...children);
		return node;
	}
	const paths = {
		left: 'M12 5L7 10L12 15', right: 'M8 5L13 10L8 15', down: 'M5 8L10 13L15 8',
		incoming: 'M2.5 10H16M11 5L16 10L11 15M18 4V16', outgoing: 'M2 4V16M4 10H17M12 5L17 10L12 15',
		zoomOut: 'M4 10H16', zoomIn: 'M4 10H16M10 4V16',
		center: 'M10 1V5M19 10H15M10 19V15M1 10H5M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0M12 10a2 2 0 1 1-4 0a2 2 0 1 1 4 0',
		fit: 'M2.5 7V3H7M13 3H17.5V7M17.5 13V17H13M7 17H2.5V13M6 7H14V13H6Z',
		navigator: 'M4 3H16Q18 3 18 5V15Q18 17 16 17H4Q2 17 2 15V5Q2 3 4 3ZM7.5 3V17',
		details: 'M4 3H16Q18 3 18 5V15Q18 17 16 17H4Q2 17 2 15V5Q2 3 4 3ZM12.5 3V17',
		find: 'M14 8.5a5.5 5.5 0 1 1-11 0a5.5 5.5 0 1 1 11 0M12.5 12.5L17.5 17.5',
		cycle: 'M17 3V8H12M3 17V12H8M17 8a7.2 7.2 0 0 0-13-2M3 12a7.2 7.2 0 0 0 13 2',
		weak: 'M8 7L6.5 7a3 3 0 0 0 0 6H8M12 7H14a3 3 0 0 1 0 6H12M7 10H8M11 10H13M10 3V5M10 15V17',
		help: 'M18 10a8 8 0 1 1-16 0a8 8 0 1 1 16 0M7.5 7.5a2.5 2.5 0 1 1 4 2C10.5 10 10 10.5 10 11.5M10 14H10.1',
		close: 'M5 5L15 15M15 5L5 15',
		more: 'M4 10H4.3M10 10H10.3M16 10H16.3',
	};
	function icon(name) {
		return svg('svg', { 'aria-hidden': true, class: 'icon', viewBox: '0 0 20 20' }, svg('path', { d: paths[name] }));
	}
	function button(title, name, onclick, cls = '') {
		const node = el('button', cls, ...(name ? [icon(name)] : []));
		node.title = title;
		node.setAttribute('aria-label', title);
		node.onclick = onclick;
		return node;
	}
	function glyph(kind) {
		const shape = svg('svg', { 'aria-hidden': true, class: 'glyph ' + kind, viewBox: '0 0 40 40' });
		const part = (d, opacity = 1) => shape.append(svg('path', { d, opacity }));
		const stroke = (d, width = 2.7) => shape.append(svg('path', { d, fill: 'none', stroke: 'var(--cut)', 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
		switch (kind) {
			case 'scope': case 'stack':
				shape.append(svg('circle', { cx: 20, cy: 20, r: 19 }));
				part('M9 16L20 9L31 16L20 23Z');
				shape.lastChild.setAttribute('fill', 'var(--cut)');
				stroke('M10 21L20 27L30 21M10 26L20 32L30 26', 2.2);
				break;
			case 'group': case 'region':
				part('M5 10C5 0 35 0 35 10V30C35 40 5 40 5 30Z');
				stroke('M6 10C6 19 34 19 34 10M6 21C6 30 34 30 34 21', 2.1);
				break;
			case 'closure':
				shape.append(svg('rect', { x: 3, y: 3, width: 34, height: 34, rx: 8 }));
				stroke('M16 11C10 11 16 20 10 20C16 20 10 29 16 29M24 11C30 11 24 20 30 20C24 20 30 29 24 29', 3.2);
				break;
			case 'array':
				part('M20 2L38 12L20 22L2 12Z');
				part('M2 20L7 17L20 25L33 17L38 20L20 30Z', .8);
				part('M2 28L7 25L20 33L33 25L38 28L20 38Z', .62);
				break;
			case 'allocation':
				part('M19 3L2 30L19 37Z');
				part('M21 3L38 30L21 37Z', .65);
				break;
			default:
				part('M20 1L36.5 10.5L20 20L3.5 10.5Z');
				part('M2.8 12.8L18.8 22V39L2.8 30Z', .85);
				part('M37.2 12.8L21.2 22V39L37.2 30Z', .60);
		}
		return shape;
	}
	const number = new Intl.NumberFormat();
	const count = n => number.format(n);
	const address = item => item.address ?? '#' + (item.id + 1);
	const bytes = size => size == null ? '' : size < 1024 ? size + ' B' :
		size < 1048576 ? (size / 1024).toFixed(1) + ' KiB' : (size / 1048576).toFixed(1) + ' MiB';
	const description = item => [item.type, address(item), bytes(item.size), item.cycle && 'In a reference cycle'].filter(Boolean).join(' · ');
	return { el, svg, icon, button, glyph, count, bytes, address, description };
})();
