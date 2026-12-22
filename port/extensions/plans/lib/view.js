'use strict';
// The tree: groups, plans, sections, tasks and what a task names.
const path = require('node:path');
const { label, occurrence, nextTask, inSection } = require('./parse');
const { age } = require('./status');

const GROUPS = [['progress', 'In Progress'], ['notStarted', 'Not Started'], ['done', 'Done'], ['stale', 'Stale']];
const ICONS = { progress: ['play-circle', 'charts.blue'], notStarted: ['circle-large-outline'], done: ['pass', 'charts.green'], stale: ['history', 'list.warningForeground'] };

const maybeDone = plan => plan.tasks.filter(task => task.evidence).length;

function planDescription(plan, now) {
	const elsewhere = plan.elsewhere;
	const maybe = maybeDone(plan);
	return [
		elsewhere ? `${elsewhere.done} of ${elsewhere.total} in ${elsewhere.branch}` : `${plan.done} of ${plan.total}`,
		age(plan.touched, now),
		maybe ? `${maybe} maybe done` : '',
		plan.next ? label(plan.next.text) : '',
	].filter(Boolean).join(' · ');
}

class PlanProvider {
	constructor(vscode, plans, now) {
		this.vscode = vscode;
		this.plans = plans;
		this.now = now;
		this.emitter = new vscode.EventEmitter();
		this.onDidChangeTreeData = this.emitter.event;
	}

	refresh() {
		this.emitter.fire(undefined);
	}

	uri(plan, rel = plan.rel) {
		return this.vscode.Uri.file(path.join(plan.root, rel));
	}

	tasks(plan, section, parent) {
		return plan.tasks.flatMap((task, index) => (task.parent === parent && (parent >= 0 || task.section === section) ? [{ type: 'task', plan, task, index }] : []));
	}

	sections(plan, parent) {
		return plan.sections.flatMap((section, index) => (section.parent === parent && section.total ? [{ type: 'section', plan, section, index }] : []));
	}

	getChildren(node) {
		if (!node) {
			return GROUPS.map(([id, name]) => ({ type: 'group', id, name, plans: this.plans().filter(plan => plan.group === id) })).filter(group => group.plans.length);
		}
		const { plan } = node;
		switch (node.type) {
			case 'group':
				return node.plans.map(item => ({ type: 'plan', plan: item }));
			case 'plan': {
				let parent = -1;
				// A lone top heading is the plan's own title: its content stands directly under the plan.
				const top = this.sections(plan, -1);
				if (top.length === 1 && top[0].section.title === plan.title && !plan.tasks.some(task => task.section === -1)) {
					parent = top[0].index;
				}
				return [...this.tasks(plan, parent, -1), ...this.sections(plan, parent)];
			}
			case 'section':
				return [...this.tasks(plan, node.index, -1), ...this.sections(plan, node.index)];
			case 'task':
				return [
					...this.tasks(plan, node.task.section, node.index),
					...node.task.shown.files.map(file => ({ type: 'file', plan, file })),
					...node.task.shown.commits.map(commit => ({ type: 'commit', plan, commit })),
				];
			default:
				return [];
		}
	}

	getTreeItem(node) {
		const { vscode } = this;
		const { None, Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
		const icon = (id, color) => new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);
		const item = (name, state) => new vscode.TreeItem(name, state);
		const open = (result, plan, line, rel) => {
			result.command = { command: 'vscode.open', title: 'Open', arguments: [this.uri(plan, rel), line === undefined ? {} : { selection: new vscode.Range(line, 0, line, 0) }] };
			return result;
		};
		const { plan } = node;
		if (node.type === 'group') {
			const result = item(node.name, node.id === 'done' ? Collapsed : Expanded);
			result.id = node.id;
			result.description = String(node.plans.length);
			return result;
		}
		if (node.type === 'plan') {
			const result = item(plan.title, Collapsed);
			result.id = plan.rel;
			result.iconPath = icon(...ICONS[plan.group]);
			result.description = planDescription(plan, this.now());
			// Repository text is escaped and never trusted.
			const tooltip = new vscode.MarkdownString();
			tooltip.appendText(`${plan.rel}\n\n${plan.done} of ${plan.total} done`);
			if (plan.elsewhere) {
				tooltip.appendText(`\n\n${plan.elsewhere.done} of ${plan.elsewhere.total} in ${plan.elsewhere.branch}`);
			}
			if (plan.next) {
				tooltip.appendText(`\n\nNext: ${label(plan.next.text)}`);
			}
			result.tooltip = tooltip;
			result.contextValue = plan.next ? 'plan.open' : 'plan';
			return open(result, plan, plan.next?.line);
		}
		if (node.type === 'section') {
			const { section } = node;
			const next = nextTask(plan);
			const result = item(section.title || 'Untitled', next && inSection(plan, next, node.index) ? Expanded : Collapsed);
			result.id = `${plan.rel}\0${section.line}\0${section.title}`;
			result.description = `${section.done} of ${section.total}`;
			result.iconPath = section.done === section.total ? icon('pass', 'charts.green') : icon('list-unordered');
			return open(result, plan, section.line);
		}
		if (node.type === 'task') {
			const { task } = node;
			const children = this.getChildren(node).length;
			const next = nextTask(plan);
			const result = item(label(task.text) || 'Empty task', !children ? None : next && (next === task || next.parent === node.index) ? Expanded : Collapsed);
			result.id = `${plan.rel}\0${task.text}\0${occurrence(plan, task)}`;
			result.checkboxState = task.checked ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
			result.description = task.evidence ? 'Maybe done' : next === task ? 'Next' : '';
			const tooltip = new vscode.MarkdownString();
			tooltip.appendText(task.text);
			if (task.evidence) {
				tooltip.appendText('\n\nMaybe done: every file it names was changed after the plan was added.');
				for (const commit of task.evidence) {
					tooltip.appendText(`\n\n${commit.sha} ${commit.subject}`);
				}
			}
			result.tooltip = tooltip;
			// The description is cut in a narrow side bar; the icon is not.
			result.iconPath = task.evidence ? icon('git-commit', 'list.warningForeground') : undefined;
			result.contextValue = 'task';
			return open(result, plan, task.line);
		}
		if (node.type === 'file') {
			const result = item(path.posix.basename(node.file), None);
			result.resourceUri = this.uri(plan, node.file);
			result.iconPath = vscode.ThemeIcon.File;
			result.description = path.posix.dirname(node.file) === '.' ? '' : path.posix.dirname(node.file);
			return open(result, plan, undefined, node.file);
		}
		const result = item(node.commit.subject || node.commit.sha, None);
		result.iconPath = icon('git-commit');
		result.description = node.commit.sha;
		return result;
	}
}

module.exports = { PlanProvider, planDescription };
