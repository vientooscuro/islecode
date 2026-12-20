'use strict';

// A bounded projection for the design canvas. UIKit remains authoritative for Render and Update Frames.
(function () {
	const EPS = 1e-7;
	const BUDGET = Symbol('budget');
	const scalar = (offset = 0) => ({ offset, terms: new Map() });
	const variable = id => ({ offset: 0, terms: new Map([[id, 1]]) });
	function combine(a, b, scale = 1) {
		const out = { offset: a.offset + b.offset * scale, terms: new Map(a.terms) };
		for (const [id, slope] of b.terms) {
			const value = (out.terms.get(id) ?? 0) + slope * scale;
			if (Math.abs(value) < EPS) out.terms.delete(id);
			else out.terms.set(id, value);
		}
		return out;
	}
	function residual(row, values) {
		let value = row.offset;
		for (const [key, coefficient] of row.terms) value += values[key] * coefficient;
		return row.relation === 'greaterThanOrEqual' ? -value : row.relation === 'lessThanOrEqual' ? value : Math.abs(value);
	}

	// Stronger independent equations enter the basis first. Saved sizes then origins resolve free dimensions.
	// Each row references only later pivots, so a single backward pass recovers every frame.
	function solve(rows, count, budget) {
		rows.sort((a, b) => b.priority - a.priority);
		const bounds = rows.filter(row => row.relation !== 'equal');
		const active = new Set();
		let values;
		for (let pass = 0; pass < 9; pass++) {
			const pivots = new Map(), basis = [];
			for (const row of rows) {
				if (row.relation !== 'equal' && !active.has(row)) continue;
				let current = row;
				while (current.terms.size) {
					if ((budget.remaining -= current.terms.size) < 0 || current.terms.size > 256) throw BUDGET;
					let first, pivot, largest = 0;
					for (const [key, coeff] of current.terms) {
						const found = pivots.get(key);
						if (found && (!first || first.index > found.index)) first = found;
						if (Math.abs(coeff) > largest) {
							largest = Math.abs(coeff);
							pivot = key;
						}
					}
					if (first) {
						current = combine(current, first.row, -current.terms.get(first.pivot));
						continue;
					}
					if (!Number.isFinite(largest) || largest < EPS) throw BUDGET;
					const unit = combine(scalar(), current, 1 / current.terms.get(pivot));
					const item = { row: unit, pivot, index: basis.length };
					pivots.set(pivot, item);
					basis.push(item);
					break;
				}
			}
			values = new Float64Array(count);
			for (let i = basis.length - 1; i >= 0; i--) {
				const { row, pivot } = basis[i];
				let value = -row.offset;
				for (const [key, slope] of row.terms) if (key !== pivot) value -= slope * values[key];
				if (!Number.isFinite(value) || Math.abs(value) > 1e7) throw BUDGET;
				values[pivot] = Math.abs(value) < EPS ? 0 : value;
			}
			const violated = bounds.filter(row => !active.has(row) && residual(row, values) > EPS);
			if (!violated.length) break;
			const highest = violated[0].priority;
			for (const row of violated) if (row.priority === highest) active.add(row);
			// For coincident bounds use the tightest violated bound first.
			const distance = new Map(violated.map(row => [row, residual(row, values)]));
			rows.sort((a, b) => b.priority - a.priority || (distance.get(b) ?? 0) - (distance.get(a) ?? 0));
		}
		return values;
	}

	function anchor(view, attribute) {
		if (!view || !attribute) return;
		const { x, y, w, h, node, insets = {} } = view;
		const margin = /Margin/.test(attribute);
		const margins = node.draw?.margins ?? {};
		const side = key => (insets[key] ?? 0) + (margin ? margins[key] ?? 8 : 0);
		const left = side('left'), right = side('right'), top = side('top'), bottom = side('bottom');
		const offset = (pos, n) => n ? combine(pos, scalar(n)) : pos;
		switch (attribute.replace(/(?:WithinMargins|Margin)$/, '')) {
			case 'leading': case 'left': return offset(x, left);
			case 'trailing': case 'right': return offset(combine(x, w), -right);
			case 'top': return offset(y, top);
			case 'bottom': return offset(combine(y, h), -bottom);
			case 'width': return offset(w, -left - right);
			case 'height': return offset(h, -top - bottom);
			case 'centerX': return offset(combine(x, w, .5), (left - right) / 2);
			case 'centerY': return offset(combine(y, h, .5), (top - bottom) / 2);
			case 'firstBaseline': return offset(y, node.draw?.font?.size ?? 17);
			case 'baseline': case 'lastBaseline': return offset(combine(y, h), -(node.draw?.font?.size ?? 17) * .23);
		}
	}
	function measure(node, frame, attribute) {
		const position = anchor({ node, x: scalar(frame.x), y: scalar(frame.y), w: scalar(frame.w), h: scalar(frame.h) }, attribute);
		return position?.offset;
	}
	function multiplier(raw) {
		const [a, b = 1, ...extra] = String(raw ?? 1).split(':').map(Number);
		return !extra.length && a > 0 && b > 0 ? a / b : NaN;
	}

	function stackRules(stack, members, add) {
		if (!members.length) return;
		const { axis, alignment = 'fill', distribution = 'fill', spacing = 0 } = stack.node.draw ?? {};
		const vertical = axis === 'vertical';
		const [start, end, length, center, crossStart, crossEnd, crossCenter] = vertical ?
			['top', 'bottom', 'height', 'centerY', 'left', 'right', 'centerX'] : ['left', 'right', 'width', 'centerX', 'top', 'bottom', 'centerY'];
		const gap = (a, b) => combine(anchor(b, start), anchor(a, end), -1);
		const distance = (a, b) => combine(anchor(b, center), anchor(a, center), -1);
		const align = (a, b, attribute) => add(anchor(a, attribute), anchor(b, attribute), 0, 999);
		align(members[0], stack, start);
		align(members.at(-1), stack, end);
		for (const [index, member] of members.entries()) {
			if (alignment === 'center') align(member, stack, crossCenter);
			else {
				if (!['bottom', 'trailing', 'right'].includes(alignment)) align(member, stack, crossStart);
				if (['fill', 'bottom', 'trailing', 'right'].includes(alignment)) align(member, stack, crossEnd);
			}
			if (!index) continue;
			const previous = members[index - 1];
			if (distribution === 'equalSpacing' || distribution === 'equalCentering') {
				const delta = distribution === 'equalSpacing' ? gap : distance;
				if (index > 1) add(delta(previous, member), delta(members[0], members[1]), 0, 999);
				add(gap(previous, member), scalar(), spacing, 998, 'greaterThanOrEqual');
			} else add(anchor(member, start), anchor(previous, end), spacing, 999);
			if (distribution === 'fillEqually') align(member, members[0], length);
			if (distribution === 'fillProportionally') {
				const dim = vertical ? 3 : 2;
				const ratio = member.node.frame[dim] / members[0].node.frame[dim];
				if (Number.isFinite(ratio) && ratio > 0) add(anchor(member, length), anchor(members[0], length), 0, 749, 'equal', ratio);
			}
		}
	}

	function layout(root, width, height, insets = {}, guides = []) {
		const views = new Map(), rows = [], issues = [], constraints = [], excluded = new Set();
		let count = 0;
		function add(lhs, rhs, constant, priority, relation = 'equal', scale = 1, constraint) {
			if (rows.length > 6000) throw BUDGET;
			if (!lhs || !rhs || !Number.isFinite(constant) || !Number.isFinite(scale) || !Number.isFinite(priority)) {
				if (constraint) issues.push({ id: constraint.id, reason: 'unsupported' });
				return;
			}
			const row = combine(lhs, rhs, -scale);
			row.offset -= constant;
			rows.push({ ...row, priority, relation, constraint });
		}
		function visit(node, parent, depth) {
			if (depth > 64 || count >= 2048 || constraints.length + (node.constraints?.length ?? 0) > 2000) throw BUDGET;
			if (node.excluded) { excluded.add(node.id); return; }
			if (!node.frame) return;
			const index = count;
			const x = parent ? variable(count++) : scalar();
			const y = parent ? variable(count++) : scalar();
			const w = parent ? variable(count++) : scalar(width);
			const h = parent ? variable(count++) : scalar(height);
			const view = { node, index, x: parent ? combine(x, parent.x) : x, y: parent ? combine(y, parent.y) : y, w, h };
			views.set(node.id, view);
			const members = [];
			for (const child of node.children ?? []) {
				if (child.kind === 'guide') {
					if (child.excluded) { excluded.add(child.id); continue; }
					const guide = { ...view, guide: true };
					if (child.guide === 'safeArea') guide.insets = parent ? {} : insets;
					else if (child.guide === 'keyboard' && !parent) {
						// Without a docked keyboard UIKit places this guide at the bottom safe area.
						guide.h = scalar(insets.keyboard ?? insets.bottom);
						guide.y = combine(view.h, guide.h, -1);
					} else if (child.guide === 'contentLayoutGuide') {
						if (count + 2 > 2048) throw BUDGET;
						// The scrollable content may grow past the frame. Prefer the viewport
						// only when its descendants do not determine a size.
						guide.contentIndex = count;
						guide.w = variable(count++);
						guide.h = variable(count++);
						for (const axis of ['w', 'h']) {
							add(guide[axis], view[axis], 0, .01);
							add(guide[axis], scalar(), 0, 1001, 'greaterThanOrEqual');
						}
					} else if (child.guide !== 'frameLayoutGuide') continue;
					views.set(child.id, guide);
					continue;
				}
				const subview = visit(child, view, depth + 1);
				if (subview && !child.draw?.hidden) members.push(subview);
			}
			for (const c of node.constraints ?? []) constraints.push(c);
			if (node.tag === 'stackView') stackRules(view, members, add);
			if (parent) {
				// A flexible edge or dimension shares available space with the other flexible parts of its axis.
				const mask = !node.draw?.al && node.draw?.ar?.split('').map(Number);
				const stay = (field, dim, axis, at, priority) => {
					const total = mask && (mask[axis] + mask[axis + 1] + mask[axis + 2]);
					const share = total ? mask[axis + at] / total : 0;
					const parentDim = axis ? 3 : 2;
					add(field, axis ? parent.h : parent.w, node.frame[dim] - share * parent.node.frame[parentDim], priority, 'equal', share);
				};
				if (node.draw?.intrinsic) {
					for (const [axis, dimension] of [['horizontal', w], ['vertical', h]]) {
						const intrinsic = node.draw.intrinsic[axis];
						if (!intrinsic) continue;
						add(dimension, scalar(), intrinsic.length, intrinsic.hugging, 'lessThanOrEqual');
						add(dimension, scalar(), intrinsic.length, intrinsic.resistance, 'greaterThanOrEqual');
					}
				}
				stay(w, 2, 0, 1, .2 / depth);
				stay(h, 3, 3, 1, .2 / depth);
				// Keep the ancestor still when a descendant is aligned to an item outside its container.
				stay(x, 0, 0, 0, .1 / depth);
				stay(y, 1, 3, 0, .1 / depth);
				add(w, scalar(), 0, 1001, 'greaterThanOrEqual');
				add(h, scalar(), 0, 1001, 'greaterThanOrEqual');
			}
			return view;
		}
		try {
			const top = visit(root, undefined, 0);
			for (const guide of guides) {
				if (guide.guide === 'topLayoutGuide') views.set(guide.id, { ...top, guide: true, h: scalar(insets.top) });
				if (guide.guide === 'bottomLayoutGuide') views.set(guide.id, { ...top, guide: true, y: scalar(height - (insets.bottom ?? 0)), h: scalar(insets.bottom) });
			}
			for (const c of constraints) {
				if (c.isActive === false || excluded.has(c.first) || excluded.has(c.second)) continue;
				const lhs = anchor(views.get(c.first), c.firstAttribute);
				const rhs = c.second ? anchor(views.get(c.second), c.secondAttribute) : scalar();
				add(lhs, rhs, c.constant ?? 0, c.priority ?? 1000, c.relation, multiplier(c.multiplier), c);
			}
			const budget = { remaining: 500000 };
			let values = solve(rows, count, budget);
			const conflicts = rows.filter(row => row.constraint && row.priority >= 1000 && residual(row, values) > .01);
			if (conflicts.length) {
				// A rejected equation may already have pushed a size to its nonnegative bound.
				// Project the consistent subset once, sharing the original work limit.
				for (const row of conflicts) issues.push({ id: row.constraint.id, reason: 'conflict' });
				const rejected = new Set(conflicts);
				values = solve(rows.filter(row => !rejected.has(row)), count, budget);
			}
			const frames = new Map(), guideSizes = new Map();
			for (const [key, view] of views) {
				if (view.contentIndex !== undefined) guideSizes.set(key, Array.from(values.slice(view.contentIndex, view.contentIndex + 2)));
				if (view.guide || view === top) continue;
				frames.set(key, Array.from(values.slice(view.index, view.index + 4)));
			}
			return { frames, guideSizes, issues };
		} catch (error) {
			if (error !== BUDGET) throw error;
			return { frames: new Map(), issues: [{ reason: 'budget' }] };
		}
	}
	// Section nodes have no saved rectangle. Prototype frames can overlap until Interface Builder
	// next lays out the table. Project them in document order without changing the XML.
	function tableRows(table, width, top = 0, saved = false) {
		const rows = [];
		const inset = table.draw?.style === 'insetGrouped' ? 18 : 0;
		const available = Math.max(1, width - inset * 2);
		let y = top;
		function cell(node) {
			if (node.excluded || !node.frame) return;
			const height = [node.draw?.rowHeight, table.draw?.rowHeight, node.frame[3]].find(n => n > 0) ?? 44;
			const frame = saved ? node.frame : [inset, y, available, height];
			rows.push({ ...node, frame, managed: !saved, separator: table.draw?.separator !== 'none' });
			y += height;
		}
		function caption(section, text, footer) {
			if (!text || saved) return;
			rows.push({ id: section.id, tag: 'tableCaption', draw: { text, footer }, managed: true, frame: [inset, y, available, 32], children: [] });
			y += 32;
		}
		function supplement(slot) {
			const view = table.children.find(v => v.slot === slot && v.frame && !v.excluded);
			if (!view || saved) return;
			rows.push({ ...view, managed: true, frame: [0, y, width, view.frame[3]] });
			y += view.frame[3];
		}
		supplement('tableHeaderView');
		for (const child of table.children) {
			if (child.excluded || (!saved && ['tableHeaderView', 'tableFooterView'].includes(child.slot))) continue;
			if (child.tag === 'tableViewSection') {
				y += 16;
				caption(child, child.draw?.header, false);
				const first = rows.length;
				for (const row of child.children) if (row.tag === 'tableViewCell') cell(row);
				if (inset && !saved && rows.length > first) {
					rows[first].roundTop = true;
					rows.at(-1).roundBottom = true;
					rows.at(-1).separator = false;
				}
				caption(child, child.draw?.footer, true);
			} else if (child.tag === 'tableViewCell') cell(child);
			else rows.push(child);
		}
		supplement('tableFooterView');
		return rows;
	}

	// Show one instance of each prototype. A real data source can supply different cells and sections.
	function collectionRows(collection, width, height, top = 0, safe = {}) {
		const full = collection.draw?.fullScreen;
		if (full) {
			const [left, above, right, below] = full.inset ?? [0, 0, 0, 0];
			const w = Math.max(1, width - left - right), h = Math.max(1, height - top - above - below);
			let y = top + above;
			const rows = [];
			for (const node of collection.children) {
				if (!node.frame || node.excluded) continue;
				if (node.slot === 'backgroundView') rows.unshift({ ...node, managed: true, frame: [0, 0, width, height] });
				else if (node.tag === 'collectionViewFullScreenCell') {
					const draw = { radius: full.radius, ...node.draw };
					rows.push({ ...node, managed: true, frame: [left, y, w, h], draw });
					y += h + Math.max(0, full.spacing ?? 0);
				} else rows.push(node);
			}
			return rows;
		}
		const flow = collection.draw?.flow;
		if (!flow) return collection.children;
		const rows = [];
		const visible = collection.children.filter(child => child.frame && !child.excluded);
		const slot = key => visible.find(child => child.slot === key);
		const background = slot('backgroundView');
		if (background) rows.push({ ...background, managed: true, frame: [0, 0, width, height] });
		const across = flow.horizontal ? 1 : 0, along = 1 - across;
		const span = flow.horizontal ? height - top : width;
		const inset = [...(flow.inset ?? [0, 0, 0, 0])];
		if (flow.reference === 'layoutMargins' || flow.reference === 'safeArea') {
			for (const index of [across, across + 2]) {
				const edge = ['left', 'top', 'right', 'bottom'][index];
				if (edge !== 'top') inset[index] += safe[edge] ?? 0;
				if (flow.reference === 'layoutMargins') inset[index] += collection.draw.margins?.[edge] ?? 8;
			}
		}
		const available = span - inset[across] - inset[across + 2];
		let offset = 0;
		const add = (node, start, length, depth, alignment = 0) => {
			const frame = flow.horizontal ? [offset + alignment, top + start, depth, length] : [start, top + offset + alignment, length, depth];
			rows.push({ ...node, managed: true, frame });
		};
		function boundary(node, size) {
			if (!node) return;
			const depth = size?.[along] ?? node.frame[along + 2];
			if (!(depth > 0)) return;
			add(node, 0, span, depth);
			offset += depth;
		}
		boundary(slot('sectionHeaderView'), flow.header);
		offset += inset[along];
		const gap = Math.max(0, flow.spacing ?? 10);
		const line = [];
		let used = 0, maxDepth = 0;
		function flush() {
			if (!line.length) return;
			const step = line.length > 1 ? Math.max(gap, (available - used) / (line.length - 1)) : 0;
			let start = inset[across];
			for (const { cell, length, depth } of line) {
				add(cell, start, length, depth, (maxDepth - depth) / 2);
				start += length + step;
			}
			offset += maxDepth;
			used = 0;
			maxDepth = 0;
			line.length = 0;
		}
		for (const cell of visible) {
			if (cell.tag !== 'collectionViewCell') continue;
			// A prototype has no data source here. For self-sizing use its estimate, then the saved bounds.
			const size = cell.draw?.customSize ?? (cell.draw?.automatic || flow.automatic ? flow.estimated : flow.item);
			const length = size?.[across] > 0 ? size[across] : Math.max(1, cell.frame[across + 2]);
			const depth = size?.[along] > 0 ? size[along] : Math.max(1, cell.frame[along + 2]);
			if (line.length && used + gap * line.length + length > available) {
				flush();
				offset += flow.line ?? 10;
			}
			line.push({ cell, length, depth });
			used += length;
			maxDepth = Math.max(maxDepth, depth);
		}
		flush();
		offset += inset[along + 2];
		boundary(slot('sectionFooterView'), flow.footer);
		for (const child of visible) {
			if (!['backgroundView', 'sectionHeaderView', 'sectionFooterView'].includes(child.slot) && child.tag !== 'collectionViewCell') rows.push(child);
		}
		return rows;
	}

	if (typeof module !== 'undefined') module.exports = { layout, tableRows, collectionRows, measure };
	else globalThis.StoryboardLayout = { layout, tableRows, collectionRows, measure };
})();
