'use strict';
const { fields, entry } = require('./parse');
const W = 'System.Windows.Forms.';
const base = fields(`Dock:enum(None|Top|Bottom|Left|Right|Fill)=None Anchor:set(Top|Bottom|Left|Right)=Top|Left Enabled:bool=true Visible:bool=true TabIndex:int TabStop:bool=true Font:font ForeColor:color BackColor:color AutoSize:bool Cursor:enum(Default|Hand|IBeam|WaitCursor|Cross|No|SizeAll)=Default`);
base.Dock.of = `${W}DockStyle`; base.Anchor.of = `${W}AnchorStyles`; base.Cursor.of = `${W}Cursors`;
const T = 'Text:str';
const TA = 'TopLeft|TopCenter|TopRight|MiddleLeft|MiddleCenter|MiddleRight|BottomLeft|BottomCenter|BottomRight';
const CA = 'System.Drawing.ContentAlignment';
const TEXT = { text: 'Text' };
const box = { container: true };
const FLAT = 'FlatStyle:enum(Flat|Popup|Standard|System)=Standard', BORDER = 'BorderStyle:enum(None|FixedSingle|Fixed3D)';
const list = {
	Button: entry('Common Controls', 'button', [75, 23], 'Click', `${T} ${FLAT} TextAlign:enum(${TA})=MiddleCenter UseVisualStyleBackColor:bool DialogResult:enum(None|OK|Cancel|Abort|Retry|Ignore|Yes|No)=None`, TEXT),
	CheckBox: entry('Common Controls', 'checkbox', [83, 19], 'CheckedChanged', `${T} Checked:bool=false ThreeState:bool=false UseVisualStyleBackColor:bool`, TEXT),
	RadioButton: entry('Common Controls', 'radio', [94, 19], 'CheckedChanged', `${T} Checked:bool=false UseVisualStyleBackColor:bool`, TEXT),
	Label: entry('Common Controls', 'label', [38, 15], 'Click', `${T} TextAlign:enum(${TA})=TopLeft ${BORDER}=None`, TEXT),
	LinkLabel: entry('Common Controls', 'link', [60, 15], 'LinkClicked', T, TEXT),
	TextBox: entry('Common Controls', 'edit', [100, 23], 'TextChanged', `${T} PlaceholderText:str Multiline:bool=false ReadOnly:bool=false MaxLength:int=32767 UseSystemPasswordChar:bool=false ScrollBars:enum(None|Horizontal|Vertical|Both)=None ${BORDER}=Fixed3D`, TEXT),
	MaskedTextBox: entry('Common Controls', 'edit', [100, 23], 'TextChanged', `${T} Mask:str`, TEXT),
	RichTextBox: entry('Common Controls', 'memo', [100, 96], 'TextChanged', `${T} ReadOnly:bool=false`, TEXT),
	ComboBox: entry('Common Controls', 'combo', [121, 23], 'SelectedIndexChanged', `${T} Items:strings DropDownStyle:enum(Simple|DropDown|DropDownList)=DropDown FormattingEnabled:bool=false Sorted:bool=false`, TEXT),
	ListBox: entry('Common Controls', 'listbox', [120, 94], 'SelectedIndexChanged', 'Items:strings SelectionMode:enum(None|One|MultiSimple|MultiExtended)=One FormattingEnabled:bool=false Sorted:bool=false'),
	CheckedListBox: entry('Common Controls', 'listbox', [120, 94], 'SelectedIndexChanged', 'Items:strings CheckOnClick:bool=false FormattingEnabled:bool=false'),
	ListView: entry('Data', 'listbox', [121, 97], 'SelectedIndexChanged', 'View:enum(LargeIcon|Details|SmallIcon|List|Tile)=LargeIcon FullRowSelect:bool=false GridLines:bool=false MultiSelect:bool=true'),
	TreeView: entry('Data', 'tree', [121, 97], 'AfterSelect', 'CheckBoxes:bool=false ShowLines:bool=true'),
	DataGridView: entry('Data', 'grid', [240, 150], 'CellContentClick', 'ReadOnly:bool=false AllowUserToAddRows:bool=true AllowUserToDeleteRows:bool=true RowHeadersVisible:bool=true AutoSizeColumnsMode:enum(None|AllCells|DisplayedCells|Fill)=None', { init: true }),
	NumericUpDown: entry('Common Controls', 'spin', [120, 23], 'ValueChanged', 'Value:decimal=0 Minimum:decimal=0 Maximum:decimal=100 Increment:decimal=1 DecimalPlaces:int=0', { init: true, text: 'Value' }),
	DateTimePicker: entry('Common Controls', 'date', [200, 23], 'ValueChanged', 'Format:enum(Long|Short|Time|Custom)=Long CustomFormat:str ShowUpDown:bool=false'),
	MonthCalendar: entry('Common Controls', 'calendar', [227, 162], 'DateChanged'),
	ProgressBar: entry('Common Controls', 'progress', [100, 23], '', 'Value:int=0 Minimum:int=0 Maximum:int=100 Step:int=10 Style:enum(Blocks|Continuous|Marquee)=Blocks'),
	TrackBar: entry('Common Controls', 'slider', [104, 45], 'Scroll', 'Value:int=0 Minimum:int=0 Maximum:int=10 TickFrequency:int=1 Orientation:enum(Horizontal|Vertical)=Horizontal', { init: true }),
	HScrollBar: entry('Common Controls', 'scrollbar', [80, 17], 'Scroll', 'Value:int=0 Minimum:int=0 Maximum:int=100'),
	VScrollBar: entry('Common Controls', 'scrollbar', [17, 80], 'Scroll', 'Value:int=0 Minimum:int=0 Maximum:int=100'),
	PictureBox: entry('Common Controls', 'image', [100, 50], 'Click', `SizeMode:enum(Normal|StretchImage|AutoSize|CenterImage|Zoom)=Normal ${BORDER}=None`, { init: true }),
	WebBrowser: entry('Common Controls', 'web', [250, 250], 'DocumentCompleted'),
	PropertyGrid: entry('Common Controls', 'grid', [130, 130], 'PropertyValueChanged'),
	Panel: entry('Containers', 'panel', [200, 100], 'Paint', `AutoScroll:bool=false ${BORDER}=None`, box),
	GroupBox: entry('Containers', 'group', [200, 100], 'Enter', T, { ...box, ...TEXT }),
	TabControl: entry('Containers', 'tabs', [200, 100], 'SelectedIndexChanged', 'Alignment:enum(Top|Bottom|Left|Right)=Top Multiline:bool=false SelectedIndex:int', { ...box, page: 'TabPage' }),
	TabPage: entry('', 'panel', [192, 72], 'Click', `${T} UseVisualStyleBackColor:bool`, { ...box, ...TEXT, isPage: true }),
	SplitContainer: entry('Containers', 'spacer', [150, 100], 'SplitterMoved', 'Orientation:enum(Horizontal|Vertical)=Vertical SplitterDistance:int=50 SplitterWidth:int=4', { ...box, init: true }),
	SplitterPanel: entry('', 'panel', [], '', '', { ...box, isPage: true }),
	FlowLayoutPanel: entry('Containers', 'panel', [200, 100], 'Paint', 'FlowDirection:enum(LeftToRight|TopDown|RightToLeft|BottomUp)=LeftToRight WrapContents:bool=true AutoScroll:bool=false', { ...box, layout: 'flow' }),
	TableLayoutPanel: entry('Containers', 'panel', [200, 100], 'Paint', 'ColumnCount:int=0 RowCount:int=0 CellBorderStyle:enum(None|Single|Inset|InsetDouble|Outset|OutsetDouble)=None', { ...box, layout: 'table' }),
	Splitter: entry('', 'splitter', [3, 100], 'SplitterMoved'),
	MenuStrip: entry('Menus and Toolbars', 'menubar', [800, 24], 'ItemClicked', T, { strip: 'Top' }),
	ToolStrip: entry('Menus and Toolbars', 'toolbar', [800, 25], 'ItemClicked', T, { strip: 'Top' }),
	StatusStrip: entry('Menus and Toolbars', 'statusbar', [800, 22], 'ItemClicked', T, { strip: 'Bottom' }),
	ContextMenuStrip: entry('Components', 'component', [], 'Opening', '', { components: true }),
	ToolStripMenuItem: entry('', 'component', [], 'Click', `${T} Checked:bool=false Enabled:bool=true`, { ...TEXT, item: true }),
	ToolStripButton: entry('', 'component', [], 'Click', `${T} Enabled:bool=true`, { ...TEXT, item: true }), ToolStripLabel: entry('', 'component', [], 'Click', T, { ...TEXT, item: true }), ToolStripStatusLabel: entry('', 'component', [], 'Click', T, { ...TEXT, item: true }), ToolStripSeparator: entry('', 'component', [], '', '', { item: true }), ToolStripComboBox: entry('', 'component', [], '', '', { item: true }), ToolStripTextBox: entry('', 'component', [], '', '', { item: true }), ToolStripDropDownButton: entry('', 'component', [], 'Click', T, { ...TEXT, item: true }), ToolStripSplitButton: entry('', 'component', [], 'ButtonClick', T, { ...TEXT, item: true }), ToolStripProgressBar: entry('', 'component', [], '', '', { item: true }),
	Timer: entry('Components', 'component', [], 'Tick', 'Enabled:bool=false Interval:int=100', { components: true }),
	ToolTip: entry('Components', 'component', [], '', 'Active:bool=true AutoPopDelay:int=5000 InitialDelay:int=500', { components: true }),
	ErrorProvider: entry('Components', 'component', [], '', '', { components: true }),
	ImageList: entry('Components', 'component', [], '', '', { components: true }),
	NotifyIcon: entry('Components', 'component', [], 'MouseDoubleClick', `${T} Visible:bool=false`, { ...TEXT, components: true }),
	BindingSource: entry('Components', 'component', [], 'CurrentChanged', '', { components: true }),
	OpenFileDialog: entry('Components', 'component', [], 'FileOk', 'FileName:str Filter:str Title:str'),
	SaveFileDialog: entry('Components', 'component', [], 'FileOk', 'FileName:str Filter:str Title:str'),
	FolderBrowserDialog: entry('Components', 'component', [], '', 'Description:str'),
	ColorDialog: entry('Components', 'component', [], '', ''), FontDialog: entry('Components', 'component', [], '', ''),
};
/** The enumeration a field's values belong to, as the designer writes them. */
const OF = {
	FlatStyle: `${W}FlatStyle`, TextAlign: CA, DialogResult: `${W}DialogResult`, BorderStyle: `${W}BorderStyle`, ScrollBars: `${W}ScrollBars`, DropDownStyle: `${W}ComboBoxStyle`, SelectionMode: `${W}SelectionMode`, View: `${W}View`, AutoSizeColumnsMode: `${W}DataGridViewAutoSizeColumnsMode`, Format: `${W}DateTimePickerFormat`,
	Style: `${W}ProgressBarStyle`, Orientation: `${W}Orientation`, SizeMode: `${W}PictureBoxSizeMode`, Alignment: `${W}TabAlignment`, FlowDirection: `${W}FlowDirection`, CellBorderStyle: `${W}TableLayoutPanelCellBorderStyle`, FormBorderStyle: `${W}FormBorderStyle`, StartPosition: `${W}FormStartPosition`, WindowState: `${W}FormWindowState`,
};
const classes = {};
for (const [name, spec] of Object.entries(list)) {
	for (const field of Object.values(spec.fields)) { if (OF[field.name]) field.of = OF[field.name]; if (field.type === 'decimal') { field.type = 'num'; field.decimal = true; } }
	classes[name] = spec;
}
const form = { look: 'form', event: 'Load', container: true, text: 'Text', fields: fields(`${T} FormBorderStyle:enum(None|FixedSingle|Fixed3D|FixedDialog|Sizable|FixedToolWindow|SizableToolWindow)=Sizable StartPosition:enum(Manual|CenterScreen|WindowsDefaultLocation|WindowsDefaultBounds|CenterParent)=WindowsDefaultLocation WindowState:enum(Normal|Minimized|Maximized)=Normal Font:font ForeColor:color BackColor:color MaximizeBox:bool=true MinimizeBox:bool=true ShowInTaskbar:bool=true ShowIcon:bool=true TopMost:bool=false KeyPreview:bool=false AcceptButton:ref CancelButton:ref Opacity:num=1`) };
for (const field of Object.values(form.fields)) if (OF[field.name]) field.of = OF[field.name];

const E = 'EventArgs', M = 'MouseEventArgs', K = 'KeyEventArgs';
const DELEGATES = { [E]: 'System.EventHandler', [M]: `${W}MouseEventHandler`, [K]: `${W}KeyEventHandler`, KeyPressEventArgs: `${W}KeyPressEventHandler`, PaintEventArgs: `${W}PaintEventHandler`, LinkLabelLinkClickedEventArgs: `${W}LinkLabelLinkClickedEventHandler`, FormClosingEventArgs: `${W}FormClosingEventHandler`, FormClosedEventArgs: `${W}FormClosedEventHandler`, TreeViewEventArgs: `${W}TreeViewEventHandler`, DataGridViewCellEventArgs: `${W}DataGridViewCellEventHandler`, DateRangeEventArgs: `${W}DateRangeEventHandler`, ToolStripItemClickedEventArgs: `${W}ToolStripItemClickedEventHandler`, SplitterEventArgs: `${W}SplitterEventHandler`, ScrollEventArgs: `${W}ScrollEventHandler`, WebBrowserDocumentCompletedEventArgs: `${W}WebBrowserDocumentCompletedEventHandler`, PropertyValueChangedEventArgs: `${W}PropertyValueChangedEventHandler`, 'System.ComponentModel.CancelEventArgs': 'System.ComponentModel.CancelEventHandler' };
const control = { Click: E, DoubleClick: E, MouseDown: M, MouseUp: M, MouseMove: M, MouseClick: M, MouseEnter: E, MouseLeave: E, KeyDown: K, KeyUp: K, KeyPress: 'KeyPressEventArgs', Enter: E, Leave: E, TextChanged: E, SizeChanged: E, Paint: 'PaintEventArgs' };
const formEvents = { Load: E, Shown: E, Activated: E, Deactivate: E, FormClosing: 'FormClosingEventArgs', FormClosed: 'FormClosedEventArgs', Resize: E, ...control };
const special = { LinkClicked: 'LinkLabelLinkClickedEventArgs', AfterSelect: 'TreeViewEventArgs', CellContentClick: 'DataGridViewCellEventArgs', DateChanged: 'DateRangeEventArgs', ItemClicked: 'ToolStripItemClickedEventArgs', SplitterMoved: 'SplitterEventArgs', DocumentCompleted: 'WebBrowserDocumentCompletedEventArgs', PropertyValueChanged: 'PropertyValueChangedEventArgs', MouseDoubleClick: M, Opening: 'System.ComponentModel.CancelEventArgs', FileOk: 'System.ComponentModel.CancelEventArgs' };
function events(cls, isForm, visual) {
	if (isForm) return formEvents;
	const first = classes[cls]?.event;
	const own = first ? { [first]: first === 'Scroll' && cls !== 'TrackBar' ? 'ScrollEventArgs' : special[first] ?? control[first] ?? E } : {};
	return visual ? { ...own, ...Object.fromEntries(Object.entries(control).filter(([name]) => !(name in own))) } : own;
}
const COLORS = {};
for (const item of 'SystemColors.Control:f0f0f0 SystemColors.ControlText:000000 SystemColors.ControlLight:e3e3e3 SystemColors.ControlLightLight:ffffff SystemColors.ControlDark:a0a0a0 SystemColors.ControlDarkDark:696969 SystemColors.Window:ffffff SystemColors.WindowText:000000 SystemColors.Highlight:0078d7 SystemColors.HighlightText:ffffff SystemColors.GrayText:6d6d6d SystemColors.Info:ffffe1 SystemColors.AppWorkspace:ababab SystemColors.ActiveCaption:99b4d1 SystemColors.ButtonFace:f0f0f0 Color.Black:000000 Color.White:ffffff Color.Red:ff0000 Color.Green:008000 Color.Blue:0000ff Color.Yellow:ffff00 Color.Orange:ffa500 Color.Gray:808080 Color.LightGray:d3d3d3 Color.DarkGray:a9a9a9 Color.Silver:c0c0c0 Color.Navy:000080 Color.Maroon:800000 Color.Purple:800080 Color.Teal:008080 Color.Firebrick:b22222 Color.SteelBlue:4682b4 Color.DodgerBlue:1e90ff Color.WhiteSmoke:f5f5f5 Color.Gainsboro:dcdcdc Color.LightBlue:add8e6 Color.LightGreen:90ee90 Color.Lime:00ff00 Color.Transparent:f0f0f0'.split(' ')) { const [name, hex] = item.split(':'); COLORS[name] = `#${hex}`; }
module.exports = { label: 'Windows Forms', base, classes, form, events, DELEGATES, COLORS };
