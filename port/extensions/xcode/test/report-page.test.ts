import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const { createLog } = require('../lib/report-log');

// Exercise the actual message handler and accessibility tree without a browser.
class Element {
	attrs: Record<string, string> = {};
	children: Element[] = [];
	className = '';
	dataset = {};
	id = '';
	value = '';
	textContent = '';
	constructor(readonly tag: string) {}
	get text(): string { return this.textContent + this.children.map(child => child.text).join(''); }
	get lastChild() { return this.children.at(-1); }
	get firstElementChild() { return this.children[0]; }
	get childElementCount() { return this.children.length; }
	setAttribute(key: string, value: string) { this.attrs[key] = value; }
	removeAttribute(key: string) { delete this.attrs[key]; }
	append(...children: (Element | string)[]) {
		this.children.push(...children.map(child => typeof child === 'string' ? Object.assign(new Element('text'), { textContent: child }) : child));
	}
	replaceChildren(...children: (Element | string)[]) { this.textContent = ''; this.children = []; this.append(...children); }
	find(predicate: (item: Element) => boolean): Element | undefined {
		if (predicate(this)) return this;
		for (const child of this.children) {
			const match = child.find(predicate);
			if (match) return match;
		}
	}
}

test('a failed report shows operation icons and distinct issue marks without duplicated headings or invented success', () => {
	const log = createLog({ project: 'RouteKit', roots: ['/w'], cwd: '/w' });
	for (const line of ['CreateBuildDirectory /w/Build/Products', 'SwiftCompile normal arm64 App.swift', 'warning: unused', 'error: failed']) {
		log.append(line + " (in target 'RouteKit' from project 'RouteKit')");
	}
	const root = new Element('div');
	const handlers: Record<string, (event: any) => void> = {};
	runInNewContext(readFileSync(import.meta.dir + '/../webview/reports.js', 'utf8'), {
		document: { createElement: (name: string) => new Element(name), createElementNS: (_: unknown, name: string) => new Element(name), getElementById: () => root },
		window: { addEventListener: (name: string, handler: (event: any) => void) => handlers[name] = handler },
		acquireVsCodeApi: () => ({ getState() {}, postMessage() {} }), requestAnimationFrame() {}, clearInterval() {},
	});
	handlers.message({ data: {
		type: 'state', report: { id: 1, project: 'RouteKit', scheme: 'RouteKit', action: 'Build', started: 1, finished: 2500, status: 'failed' },
		offset: 0, rows: log.rows, groups: log.groups,
	} });
	const row = (id: string) => root.find(item => item.id === id)!;
	expect(root.find(item => item.className === 'crumbs')!.text.match(/RouteKit/g)).toHaveLength(1);
	expect(row('target-0').text.match(/RouteKit/g)).toHaveLength(1);
	expect(row('row-1').children[0].attrs.class).toBe('icon folder');
	expect(row('row-2').children[0].attrs.class).toBe('icon compile');
	expect(row('row-2').text).toBe('Compile Swift App.swift');
	const marks = ['row-3', 'row-4'].map(id => row(id).children[0]);
	expect(marks.map(icon => icon.attrs['aria-label'])).toEqual(['Warning', 'Error']);
	expect(marks.map(icon => icon.tag)).toEqual(['svg', 'svg']);
	expect(marks[0].children[0].attrs.d).not.toBe(marks[1].children[0].attrs.d);
	expect(root.text).not.toContain('✓');
});
