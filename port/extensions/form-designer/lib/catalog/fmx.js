'use strict';
const { fields, entry } = require('./parse');

const base = fields('Align:enum(None|Top|Bottom|Left|Right|Client|Contents|Center|MostTop|MostBottom|MostLeft|MostRight|VertCenter|HorzCenter|Horizontal|Vertical|Scale|Fit)=None Anchors:set(akLeft|akTop|akRight|akBottom)=akLeft|akTop Enabled:bool=true Visible:bool=true Opacity:num=1 HitTest:bool=true Hint:str Tag:int=0');
const look = 'Font:font';
const tab = 'TabOrder:int';
const std = { header: 'FMX.StdCtrls', text: 'Text' }, obj = { header: 'FMX.Objects' };
const FILL = 'Fill.Color:color Stroke.Color:color Stroke.Thickness:num=1';
const classes = {
	TButton: entry('Standard', 'button', [80, 22], 'OnClick', `Text:str ${look} Default:bool=false Cancel:bool=false StyleLookup:str ${tab}`, std),
	TSpeedButton: entry('Standard', 'button', [80, 22], 'OnClick', `Text:str ${look} StyleLookup:str GroupName:str`, std),
	TCornerButton: entry('Standard', 'button', [80, 22], 'OnClick', `Text:str ${look} XRadius:num=3 YRadius:num=3 ${tab}`, std),
	TLabel: entry('Standard', 'label', [120, 17], 'OnClick', `Text:str ${look} AutoSize:bool=false TextSettings.HorzAlign:enum(Leading|Center|Trailing)=Leading TextSettings.WordWrap:bool=true`, std),
	TText: entry('Standard', 'label', [50, 50], 'OnClick', `Text:str ${look} TextSettings.HorzAlign:enum(Leading|Center|Trailing)=Center`, { ...obj, text: 'Text' }),
	TEdit: entry('Standard', 'edit', [100, 22], 'OnChange', `Text:str TextPrompt:str ${look} ReadOnly:bool=false Password:bool=false MaxLength:int=0 KeyboardType:enum(Default|NumbersAndPunctuation|NumberPad|PhonePad|Alphabet|URL|EmailAddress)=Default ${tab}`, { header: 'FMX.Edit', text: 'Text' }),
	TMemo: entry('Standard', 'memo', [100, 50], 'OnChange', `Lines:strings ${look} ReadOnly:bool=false ${tab}`, { header: 'FMX.Memo', items: 'Lines' }),
	TCheckBox: entry('Standard', 'checkbox', [120, 19], 'OnChange', `Text:str IsChecked:bool=false ${look} ${tab}`, std),
	TRadioButton: entry('Standard', 'radio', [120, 19], 'OnChange', `Text:str IsChecked:bool=false GroupName:str ${look} ${tab}`, std),
	TSwitch: entry('Standard', 'switch', [78, 27], 'OnSwitch', `IsChecked:bool=false ${tab}`, { header: 'FMX.StdCtrls' }),
	TComboBox: entry('Standard', 'combo', [100, 22], 'OnChange', `Items:strings ItemIndex:int=-1 ${tab}`, { header: 'FMX.ListBox' }),
	TComboEdit: entry('Standard', 'combo', [100, 22], 'OnChange', `Items:strings Text:str ItemIndex:int=-1 ${tab}`, { header: 'FMX.ComboEdit', text: 'Text' }),
	TListBox: entry('Standard', 'listbox', [200, 200], 'OnChange', `Items:strings ItemIndex:int=-1 MultiSelect:bool=false ${tab}`, { header: 'FMX.ListBox', container: true }),
	TListBoxItem: entry('', 'label', [200, 19], 'OnClick', `Text:str ${look}`, { header: 'FMX.ListBox', text: 'Text' }),
	TListView: entry('Standard', 'listbox', [200, 200], 'OnItemClick', tab, { header: 'FMX.ListView' }),
	TPanel: entry('Containers', 'panel', [100, 50], 'OnClick', tab, { header: 'FMX.StdCtrls', container: true }),
	TLayout: entry('Containers', 'spacer', [50, 50], 'OnResize', tab, { header: 'FMX.Layouts', container: true }),
	TScrollBox: entry('Containers', 'panel', [100, 50], 'OnClick', tab, { header: 'FMX.Layouts', container: true }),
	TVertScrollBox: entry('Containers', 'panel', [100, 50], 'OnClick', tab, { header: 'FMX.Layouts', container: true }),
	TGroupBox: entry('Containers', 'group', [120, 100], 'OnClick', `Text:str ${look} ${tab}`, { ...std, container: true }),
	TTabControl: entry('Containers', 'tabs', [200, 200], 'OnChange', `ActiveTab:str TabIndex:int TabPosition:enum(Top|Bottom|None|Dots|PlatformDefault)=Top ${tab}`, { header: 'FMX.TabControl', container: true, page: 'TTabItem' }),
	TTabItem: entry('', 'panel', [], 'OnClick', 'Text:str', { header: 'FMX.TabControl', container: true, isPage: true, text: 'Text' }),
	TToolBar: entry('Containers', 'toolbar', [600, 40], 'OnClick', tab, { header: 'FMX.StdCtrls', container: true, dock: 'Top' }),
	TStatusBar: entry('Containers', 'statusbar', [600, 22], 'OnClick', '', { header: 'FMX.StdCtrls', container: true, dock: 'Bottom' }),
	TSplitter: entry('Containers', 'splitter', [8, 100], '', 'MinSize:num=20', { header: 'FMX.StdCtrls' }),
	TRectangle: entry('Shapes', 'shape', [50, 50], 'OnClick', `${FILL} XRadius:num=0 YRadius:num=0`, { ...obj, container: true }),
	TRoundRect: entry('Shapes', 'shape', [50, 50], 'OnClick', FILL, { ...obj, container: true }),
	TCircle: entry('Shapes', 'shape', [50, 50], 'OnClick', FILL, { ...obj, container: true }),
	TEllipse: entry('Shapes', 'shape', [50, 50], 'OnClick', FILL, { ...obj, container: true }),
	TLine: entry('Shapes', 'line', [50, 50], 'OnClick', 'LineType:enum(Diagonal|Top|Left|Bottom|Right)=Diagonal Stroke.Color:color Stroke.Thickness:num=1', obj),
	TImage: entry('Shapes', 'image', [50, 50], 'OnClick', 'WrapMode:enum(Original|Fit|Stretch|Tile|Center|Place)=Fit', obj),
	TSpinBox: entry('Input', 'spin', [100, 22], 'OnChange', `Value:num=0 Min:num=0 Max:num=10 Increment:num=1 ${tab}`, { header: 'FMX.SpinBox', text: 'Value' }),
	TNumberBox: entry('Input', 'spin', [100, 22], 'OnChange', `Value:num=0 Min:num=0 Max:num=10 ${tab}`, { header: 'FMX.NumberBox', text: 'Value' }),
	TTrackBar: entry('Input', 'slider', [100, 20], 'OnChange', `Value:num=0 Min:num=0 Max:num=100 Orientation:enum(Horizontal|Vertical)=Horizontal ${tab}`, { header: 'FMX.StdCtrls' }),
	TDateEdit: entry('Input', 'date', [100, 22], 'OnChange', `Format:str ${tab}`, { header: 'FMX.DateTimeCtrls' }),
	TCalendar: entry('Input', 'calendar', [180, 160], 'OnChange', tab, { header: 'FMX.Calendar' }),
	TProgressBar: entry('Input', 'progress', [100, 20], '', 'Value:num=0 Min:num=0 Max:num=100 Orientation:enum(Horizontal|Vertical)=Horizontal', { header: 'FMX.StdCtrls' }),
	TStringGrid: entry('Data', 'grid', [320, 200], 'OnSelectCell', `RowCount:int=100 ReadOnly:bool=false ${tab}`, { header: 'FMX.Grid' }),
	TTreeView: entry('Data', 'tree', [200, 200], 'OnChange', tab, { header: 'FMX.TreeView', container: true }),
	TTreeViewItem: entry('', 'label', [200, 19], 'OnClick', 'Text:str IsExpanded:bool=false', { header: 'FMX.TreeView', text: 'Text', container: true }),
	TWebBrowser: entry('Data', 'web', [300, 200], 'OnDidFinishLoad', 'URL:str', { header: 'FMX.WebBrowser' }),
	TMainMenu: entry('Components', 'component', [], '', '', { header: 'FMX.Menus' }),
	TPopupMenu: entry('Components', 'component', [], 'OnPopup', '', { header: 'FMX.Menus' }),
	TMenuItem: entry('', 'component', [], 'OnClick', 'Text:str IsChecked:bool=false', { header: 'FMX.Menus', text: 'Text' }),
	TTimer: entry('Components', 'component', [], 'OnTimer', 'Enabled:bool=true Interval:int=1000', { header: 'FMX.Types' }),
	TOpenDialog: entry('Components', 'component', [], '', 'FileName:str Filter:str Title:str', { header: 'FMX.Dialogs' }),
	TSaveDialog: entry('Components', 'component', [], '', 'FileName:str Filter:str Title:str', { header: 'FMX.Dialogs' }),
	TStyleBook: entry('Components', 'component', [], '', '', { header: 'FMX.Controls' }),
};
const form = { look: 'form', event: 'OnCreate', container: true, text: 'Caption', fields: fields('Caption:str BorderStyle:enum(None|Single|Sizeable|ToolWindow|SizeToolWin)=Sizeable Position:enum(Designed|Default|DefaultPosOnly|DefaultSizeOnly|ScreenCenter|DesktopCenter|MainFormCenter|OwnerFormCenter)=DefaultPosOnly Fill.Color:color') };

const S = 'TObject *Sender';
const mouse = `${S}, TMouseButton Button, TShiftState Shift, float X, float Y`;
const key = `${S}, WORD &Key, System::WideChar &KeyChar, TShiftState Shift`;
const controlEvents = { OnClick: S, OnDblClick: S, OnMouseDown: mouse, OnMouseUp: mouse, OnMouseMove: `${S}, TShiftState Shift, float X, float Y`, OnMouseEnter: S, OnMouseLeave: S, OnResize: S, OnEnter: S, OnExit: S, OnKeyDown: key, OnKeyUp: key };
const formEvents = { OnCreate: S, OnShow: S, OnActivate: S, OnDeactivate: S, OnResize: S, OnHide: S, OnClose: `${S}, TCloseAction &Action`, OnCloseQuery: `${S}, bool &CanClose`, OnDestroy: S, OnKeyDown: key, OnKeyUp: key, OnMouseDown: mouse, OnMouseUp: mouse };
const special = { OnSelectCell: `${S}, const int ACol, const int ARow, bool &CanSelect`, OnItemClick: `TObject * const Sender, TListViewItem * const AItem`, OnDidFinishLoad: 'TObject *ASender' };

function events(cls, isForm, visual) {
	if (isForm) return formEvents;
	const first = classes[cls]?.event;
	const primary = first ? { [first]: special[first] ?? controlEvents[first] ?? S } : {};
	return visual ? { ...primary, ...Object.fromEntries(Object.entries(controlEvents).filter(([name]) => !(name in primary))) } : primary;
}

const NAMED = { Black: '000000', White: 'FFFFFF', Red: 'FF0000', Lime: '00FF00', Green: '008000', Blue: '0000FF', Yellow: 'FFFF00', Gray: '808080', Silver: 'C0C0C0', Navy: '000080', Maroon: '800000', Purple: '800080', Teal: '008080', Olive: '808000', Aqua: '00FFFF', Fuchsia: 'FF00FF', Orange: 'FFA500', Whitesmoke: 'F5F5F5', Lightgray: 'D3D3D3', Darkgray: 'A9A9A9', Cornflowerblue: '6495ED', Dodgerblue: '1E90FF', Steelblue: '4682B4', Crimson: 'DC143C', Gainsboro: 'DCDCDC' };
const COLORS = Object.fromEntries(Object.entries(NAMED).map(([name, hex]) => [`cla${name}`, `#${hex.toLowerCase()}`]));

module.exports = { label: 'FireMonkey', base, classes, form, events, COLORS };
