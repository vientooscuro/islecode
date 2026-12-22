import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from './headless/harness.js';
import { newForm } from '../lib/templates.js';
import { workspace } from './helpers';

const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Runs `script` in the page of a form; it ends with `finish(value)`. */
async function run(name: string, text: string, script: string, select: string[] = []) {
	const folder = mkdtempSync(join(tmpdir(), 'form-designer-'));
	try {
		writeFileSync(join(folder, name), text);
		const page = await build(join(folder, name), folder, 'light', { select, script: `
			const finish = value => { document.body.replaceChildren(Object.assign(document.createElement('pre'), { id: 'out', textContent: JSON.stringify(value) })); };
			const box = id => document.querySelector('.fd[data-id="' + id + '"]').getBoundingClientRect();
			const at = (type, target, x, y, more) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, ...more }));
			const drag = (target, x, y, dx, dy) => { at('pointerdown', target, x, y); at('pointermove', window, x + dx / 2, y + dy / 2); at('pointermove', window, x + dx, y + dy); at('pointerup', window, x + dx, y + dy); };
			const last = type => window.sent.findLast(message => message.type === type);
			setTimeout(() => { try { ${script} } catch (error) { finish(String(error.stack)); } }, 300);` });
		const result = spawnSync(chrome, ['--headless=new', '--no-first-run', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${folder}/profile`, '--window-size=1400,900', '--virtual-time-budget=1500', '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', timeout: 20000 });
		return JSON.parse(/<pre id="out">(.*?)<\/pre>/s.exec(result.stdout)![1].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'));
	} finally { rmSync(folder, { recursive: true, force: true }); }
}

test.skipIf(!existsSync(chrome))('the mouse adds, moves, sizes and reparents components', async () => {
	const at = workspace('/MainUnit.dfm', { '/MainUnit.dfm': newForm('vcl', 'Main', '')['MainUnit.dfm'] });
	await at.send({ type: 'ready' });
	await at.send({ type: 'add', parent: 'Main', cls: 'TPanel', rect: { x: 200, y: 100, w: 200, h: 120 } });
	await at.send({ type: 'add', parent: 'Main', cls: 'TButton', rect: { x: 24, y: 40 } });
	// The move lands on 100, not on the grid's 104: the top edge of the panel is nearer.
	const got = await run('MainUnit.dfm', at.files['/MainUnit.dfm'], `
		const button = document.querySelector('.fd[data-id="Button1"]'), r = box('Button1'), panel = box('Panel1');
		const found = { size: [r.width, r.height], inspector: document.getElementById('component-name').value };
		drag(document.querySelector('.h-se'), r.right, r.bottom, 24, 16);
		found.sized = last('setFrames').frames;
		drag(button, r.left + 5, r.top + 5, 8, 64);
		found.moved = last('setFrames').frames;
		drag(button, r.left + 5, r.top + 5, panel.left - r.left + 16, panel.top - r.top + 16);
		found.into = last('move');
		drag(document.querySelector('.palette-item[data-cls="TEdit"]'), 40, 200, panel.left + 24 - 40, panel.top + 32 - 200);
		found.added = last('add');
		const canvas = document.querySelector('.scroller');
		canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
		found.removed = last('remove');
		finish(found);`, ['Button1']);
	expect(got).toMatchObject({ size: [75, 25], inspector: 'Button1', sized: { Button1: { w: 96, h: 40 } }, moved: { Button1: { x: 32, y: 100 } }, into: { id: 'Button1', parent: 'Panel1', rect: { x: 16, y: 16 } }, added: { parent: 'Panel1', cls: 'TEdit', rect: { x: 24, y: 32 } }, removed: { ids: ['Button1'] } });
}, 25000);

test.skipIf(!existsSync(chrome))('a drop on a layout names the place in it', async () => {
	const got = await run('MainWindow.axaml', `<Window xmlns="https://github.com/avaloniaui" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" Width="600" Height="400"><DockPanel><StackPanel x:Name="side" DockPanel.Dock="Left" Width="200"><Button x:Name="a" Content="A"/><Button x:Name="b" Content="B"/></StackPanel><Grid x:Name="grid" RowDefinitions="*,*" ColumnDefinitions="100,*"><TextBox x:Name="field" Grid.Row="1" Grid.Column="1"/></Grid></DockPanel></Window>`, `
		const side = box('side'), grid = box('grid'), field = box('field'), b = box('b'), tool = document.querySelector('.palette-item[data-cls="CheckBox"]');
		const found = { side: [side.left - grid.left, side.width], field: [Math.round(field.left - grid.left), Math.round(field.top - grid.top)] };
		drag(tool, 40, 200, b.left + 3 - 40, b.top + 2 - 200);
		found.before = last('add');
		drag(tool, 40, 200, grid.left + 300 - 40, grid.top + 50 - 200);
		found.cell = last('add');
		finish(found);`);
	expect(got).toMatchObject({ side: [-200, 200], field: [100, 200], before: { parent: 'side', rect: { before: 'b' } }, cell: { parent: 'grid', rect: { row: 0, col: 1 } } });
}, 25000);
