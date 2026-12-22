import { expect, test } from 'bun:test';
import { newForm } from '../lib/templates.js';
import { workspace } from './helpers';

const KINDS = {
	vcl: { button: 'TButton', name: 'Button1', event: 'OnClick', text: 'Caption', panel: 'TPanel', code: '.cpp', body: '::saveClick(TObject *Sender)', decl: 'TButton *save;' },
	fmx: { button: 'TButton', name: 'Button1', event: 'OnClick', text: 'Text', panel: 'TPanel', code: '.cpp', body: '::saveClick(TObject *Sender)', decl: 'TButton *save;' },
	winforms: { button: 'Button', name: 'button1', event: 'Click', text: 'Text', panel: 'Panel', code: 'Main.cs', body: 'void save_Click(object sender, EventArgs e)', decl: '' },
	avalonia: { button: 'Button', name: 'button1', event: 'Click', text: 'Content', panel: 'StackPanel', code: '.axaml.cs', body: 'void Save_OnClick(object sender, Avalonia.Interactivity.RoutedEventArgs e)', decl: '' },
	qt: { button: 'QPushButton', name: 'pushButton', event: 'clicked', text: 'text', panel: 'QFrame', code: '.cpp', body: 'void Main::on_save_clicked()', decl: '' },
	fxml: { button: 'Button', name: 'button1', event: 'onAction', text: 'text', panel: 'Pane', code: '.java', body: 'void onSaveAction(ActionEvent event)', decl: 'private Button save;' },
	swing: { button: 'javax.swing.JButton', name: 'button1', event: 'action', text: 'text', panel: 'javax.swing.JPanel', code: '.java', body: 'void onSaveAction(ActionEvent event)', decl: 'private JButton save;' },
};

for (const [kind, want] of Object.entries(KINDS)) {
	test(`${kind}: a component is added, renamed, set, moved, wired to code and removed`, async () => {
		const made = Object.fromEntries(Object.entries(newForm(kind, 'Main', 'app')).map(([name, text]) => [`/p/app/${name}`, text as string]));
		const path = Object.keys(made)[0];
		const at = workspace(path, made);
		const code = () => at.files[Object.keys(made).find(name => name !== path && name.endsWith(want.code))!];
		await at.send({ type: 'ready' });
		const root = at.view().root, host = kind === 'avalonia' ? at.view().nodes[1].id : root;
		const before = at.files[path];
		await at.send({ type: 'add', parent: host, cls: want.button, rect: { x: 24, y: 40 } });
		expect(at.infos).toEqual([]);
		expect(at.node(want.name)).toMatchObject({ look: 'button', visual: true });
		await at.send({ type: 'rename', id: want.name, name: 'save' });
		const label = 'Сохранить "всё" <&> \\';
		await at.send({ type: 'setField', ids: ['save'], field: want.text, value: label });
		expect(at.node('save').text).toBe(label);
		await at.send({ type: 'openEvent', id: 'save', event: want.event });
		expect(code()).toContain(want.body);
		expect(at.opened).toHaveLength(1);
		expect(Object.values(at.files).join('\n')).toContain(want.decl);
		// The second open goes to the same handler and changes nothing.
		const done = structuredClone(at.files);
		await at.send({ type: 'openEvent', id: 'save', event: want.event });
		expect(at.files).toEqual(done);
		expect(at.opened).toHaveLength(2);
		await at.send({ type: 'add', parent: host, cls: want.panel, rect: { x: 100, y: 100 } });
		const panel = at.view().selected[0];
		await at.send({ type: 'move', id: 'save', parent: panel, rect: { x: 8, y: 8 } });
		expect(at.node('save').parent).toBe(panel);
		expect(at.node('save').text).toBe(label);
		await at.send({ type: 'copy', ids: ['save'] });
		expect(at.view().nodes.filter((node: any) => node.look === 'button')).toHaveLength(2);
		await at.send({ type: 'remove', ids: [panel] });
		expect(at.view().nodes.some((node: any) => node.look === 'button')).toBe(false);
		expect(at.infos).toEqual([]);
		if (!['fxml', 'swing'].includes(kind)) expect(at.files[path]).toBe(before);
		if (want.decl) expect(Object.values(at.files).join('\n')).not.toContain(want.decl);
	});
}

test('one change of several components is one edit, and an unknown value never reaches the file', async () => {
	const files = newForm('vcl', 'Main', '');
	const at = workspace('/MainUnit.dfm', { '/MainUnit.dfm': files['MainUnit.dfm'] });
	await at.send({ type: 'ready' });
	for (const x of [8, 100]) await at.send({ type: 'add', parent: 'Main', cls: 'TButton', rect: { x, y: 8 } });
	const { applied } = at.state;
	await at.send({ type: 'setFrames', frames: { Button1: { y: 60 }, Button2: { y: 60, w: 90 } } });
	expect(at.state.applied).toBe(applied + 1);
	expect(at.node('Button2').frame).toEqual({ x: 100, y: 60, w: 90, h: 25 });
	const text = at.files['/MainUnit.dfm'];
	await at.send({ type: 'setField', ids: ['Button1'], field: 'Enabled', value: 'maybe' });
	await at.send({ type: 'setField', ids: ['Button1'], field: 'Nope', value: 1 });
	await at.send({ type: 'rename', id: 'Button1', name: 'Button2' });
	await at.send({ type: 'rename', id: 'Button1', name: "x'; end" });
	await at.send({ type: 'setFrames', frames: { Button1: { x: Number.NaN } } });
	expect(at.files['/MainUnit.dfm']).toBe(text);
	expect(at.infos).toHaveLength(4);
});

test('a component of another vendor is drawn as the control it stands for, and the file keeps it', async () => {
	const form = newForm('vcl', 'Main', '')['MainUnit.dfm'].replace(/end\r\n$/, "  object Go: TAcmeGoButton\r\n    Left = 8\r\n    Top = 8\r\n    Width = 80\r\n    Height = 25\r\n    Glow.Amount = 3\r\n  end\r\n  object Box: TAcmeFancy\r\n    Left = 8\r\n    Top = 48\r\n    Width = 80\r\n    Height = 25\r\n  end\r\nend\r\n");
	const at = workspace('/MainUnit.dfm', { '/MainUnit.dfm': form });
	at.state.bases.set('TAcmeFancy', 'TCustomCheckBox');
	await at.send({ type: 'ready' });
	await Bun.sleep(1);
	expect(at.node('Go')).toMatchObject({ look: 'button', standIn: 'name' });
	expect(at.node('Box')).toMatchObject({ look: 'checkbox' });
	await at.send({ type: 'setStandIn', cls: 'TAcmeGoButton', look: 'switch' });
	expect(at.node('Go')).toMatchObject({ look: 'switch', standIn: 'chosen' });
	await at.send({ type: 'select', ids: ['Go'] });
	expect(at.posted.findLast(message => message.type === 'inspect').data.others).toContainEqual({ name: 'Glow.Amount', value: '3' });
	expect(at.files['/MainUnit.dfm']).toBe(form);
});

test('a file that is no form is named, not changed', async () => {
	const at = workspace('/App.axaml', { '/App.axaml': '<Application xmlns="https://github.com/avaloniaui" />' });
	await at.send({ type: 'ready' });
	expect(at.posted.at(-1)).toMatchObject({ type: 'error', message: 'This file is an Application, not a window or a control.' });
	await at.send({ type: 'remove', ids: ['x'] });
	expect(at.state.applied).toBe(0);
});

test('InitializeComponent is read in both styles of Visual Studio', async () => {
	const text = `partial class F\n{\n    private void InitializeComponent()\n    {\n        ok = new Button();\n        rows = new ComboBox();\n        SuspendLayout();\n        // \n        // ok\n        // \n        ok.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;\n        ok.BackColor = Color.FromArgb(255, 136, 0);\n        ok.Location = new Point(8, 9);\n        ok.Name = "ok";\n        ok.Size = new Size(75, 23);\n        ok.Text = "a; // \\"b\\"";\n        ok.Click += ok_Click;\n        // \n        // rows\n        // \n        rows.Items.AddRange(new object[] { "one", "two" });\n        rows.Location = new Point(8, 60);\n        rows.Name = "rows";\n        rows.Size = new Size(120, 23);\n        // \n        // F\n        // \n        ClientSize = new Size(300, 200);\n        Controls.Add(rows);\n        Controls.Add(ok);\n        Name = "F";\n        ResumeLayout(false);\n    }\n\n    private Button ok;\n    private ComboBox rows;\n}\n`;
	const at = workspace('/F.Designer.cs', { '/F.Designer.cs': text });
	await at.send({ type: 'ready' });
	expect(at.node('ok')).toMatchObject({ frame: { x: 8, y: 9, w: 75, h: 23 }, text: 'a; // "b"', back: '#ff8800' });
	expect(at.node('rows').items).toEqual(['one', 'two']);
	expect(at.view().nodes).toHaveLength(3);
	await at.send({ type: 'remove', ids: ['ok'] });
	expect(at.files['/F.Designer.cs']).not.toContain('ok');
	expect(at.files['/F.Designer.cs']).toContain('Controls.Add(rows);');
	await at.send({ type: 'add', parent: '$form', cls: 'Button', rect: { x: 8, y: 8 } });
	expect(at.files['/F.Designer.cs']).toContain('        button1.Location = new Point(8, 8);');
	expect(at.files['/F.Designer.cs']).toContain('    private Button button1;');
});

test('renaming a button leaves another C# class in the same file alone', async () => {
	const made = newForm('winforms', 'Main', 'app');
	const other = 'class Other { Button button1; }';
	const at = workspace('Main.Designer.cs', {
		'Main.Designer.cs': made['Main.Designer.cs'] + 'class Extra { Button button1; }',
		'Main.cs': made['Main.cs'].replace('InitializeComponent();', 'InitializeComponent(); this.button1.Focus();') + other,
	});
	await at.send({ type: 'ready' });
	await at.send({ type: 'add', parent: at.view().root, cls: 'Button', rect: {} });
	await at.send({ type: 'rename', id: 'button1', name: 'save' });
	expect(at.files['Main.cs']).toContain('this.save.Focus();');
	expect(at.files['Main.cs']).toContain(other);
	expect(at.files['Main.Designer.cs']).toContain('class Extra { Button button1; }');
});

test('adding the first child of an FXML container preserves comments', async () => {
	const made = newForm('fxml', 'Main', 'app');
	const path = 'Main.fxml';
	const at = workspace(path, { [path]: made[path].replace('<children>', '<children>\n      <!-- keep -->') });
	await at.send({ type: 'ready' });
	await at.send({ type: 'add', parent: at.view().root, cls: 'Button', rect: {} });
	expect(at.node('button1')).toBeDefined();
	expect(at.files[path]).toContain('<!-- keep -->');
});

test('a form changed during code lookup does not receive a stale handler', async () => {
	const path = 'Main.Designer.cs';
	const at = workspace(path, newForm('winforms', 'Main', 'app'));
	await at.send({ type: 'ready' });
	await at.send({ type: 'add', parent: at.view().root, cls: 'Button', rect: {} });
	const action = at.send({ type: 'openEvent', id: 'button1', event: 'Click' });
	await Promise.resolve();
	at.files[path] = at.files[path].replaceAll('Button', 'CheckBox');
	at.state.version++;
	at.session.documentChanged();
	const before = structuredClone(at.files);
	await action;
	expect(at.files).toEqual(before);
	expect(at.infos[0]).toContain('file changed');
});
