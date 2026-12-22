'use strict';
// The components of the VCL and of FireMonkey the palette offers, with the unit that declares them, their published
// properties of daily use, the defaults a form file leaves out, and the C++ parameters of their events.
const { fields, entry } = require('./parse');

const ANCHORS = 'Anchors:set(akLeft|akTop|akRight|akBottom)=akLeft|akTop';
const CURSOR = 'Cursor:enum(crDefault|crArrow|crCross|crIBeam|crHandPoint|crHourGlass|crNo|crSizeAll|crSizeNS|crSizeWE)=crDefault';
const base = fields(`Align:enum(alNone|alTop|alBottom|alLeft|alRight|alClient|alCustom)=alNone ${ANCHORS} Enabled:bool=true Visible:bool=true ShowHint:bool=false Hint:str ${CURSOR} Tag:int=0`);
const look = 'Font:font Color:color ParentColor:bool ParentFont:bool=true';
const tab = 'TabOrder:int TabStop:bool';
const caption = 'Caption:str';
const std = { header: 'Vcl.StdCtrls' }, ext = { header: 'Vcl.ExtCtrls' }, com = { header: 'Vcl.ComCtrls' }, dlg = { header: 'Vcl.Dialogs' };
const BORDER = 'BorderStyle:enum(bsNone|bsSingle)=bsSingle';
const SCROLL = 'ScrollBars:enum(ssNone|ssHorizontal|ssVertical|ssBoth)=ssNone';

const classes = {
	TButton: entry('Standard', 'button', [75, 25], 'OnClick', `${caption} ${look} Default:bool=false Cancel:bool=false ModalResult:enum(mrNone|mrOk|mrCancel|mrYes|mrNo|mrClose|mrRetry|mrAbort)=mrNone WordWrap:bool=false ${tab}`, std),
	TBitBtn: entry('Standard', 'button', [75, 25], 'OnClick', `${caption} ${look} Kind:enum(bkCustom|bkOK|bkCancel|bkHelp|bkYes|bkNo|bkClose|bkAbort|bkRetry|bkIgnore|bkAll)=bkCustom ${tab}`, { header: 'Vcl.Buttons' }),
	TSpeedButton: entry('Standard', 'button', [23, 22], 'OnClick', `${caption} ${look} Flat:bool=false GroupIndex:int=0 Down:bool=false`, { header: 'Vcl.Buttons' }),
	TLabel: entry('Standard', 'label', [34, 15], 'OnClick', `${caption} ${look} Alignment:enum(taLeftJustify|taCenter|taRightJustify)=taLeftJustify AutoSize:bool=true Transparent:bool=true WordWrap:bool=false Layout:enum(tlTop|tlCenter|tlBottom)=tlTop`, std),
	TStaticText: entry('Standard', 'label', [59, 19], 'OnClick', `${caption} ${look} Alignment:enum(taLeftJustify|taCenter|taRightJustify)=taLeftJustify AutoSize:bool=true`, std),
	TLinkLabel: entry('Standard', 'link', [53, 19], 'OnLinkClick', `${caption} ${look}`, ext),
	TEdit: entry('Standard', 'edit', [121, 23], 'OnChange', `Text:str TextHint:str ${look} ReadOnly:bool=false MaxLength:int=0 PasswordChar:str CharCase:enum(ecNormal|ecUpperCase|ecLowerCase)=ecNormal NumbersOnly:bool=false ${tab}`, { ...std, text: 'Text' }),
	TLabeledEdit: entry('Standard', 'edit', [121, 23], 'OnChange', `Text:str EditLabel.Caption:str ${look} ReadOnly:bool=false ${tab}`, { ...ext, text: 'Text' }),
	TMaskEdit: entry('Standard', 'edit', [121, 23], 'OnChange', `Text:str EditMask:str ${look} ReadOnly:bool=false ${tab}`, { header: 'Vcl.Mask', text: 'Text' }),
	TMemo: entry('Standard', 'memo', [185, 89], 'OnChange', `Lines:strings ${look} ReadOnly:bool=false ${SCROLL} WordWrap:bool=true ${tab}`, { ...std, items: 'Lines' }),
	TRichEdit: entry('Standard', 'memo', [185, 89], 'OnChange', `Lines:strings ${look} ReadOnly:bool=false ${SCROLL} WordWrap:bool=true ${tab}`, { ...com, items: 'Lines' }),
	TCheckBox: entry('Standard', 'checkbox', [97, 17], 'OnClick', `${caption} ${look} Checked:bool=false State:enum(cbUnchecked|cbChecked|cbGrayed)=cbUnchecked AllowGrayed:bool=false ${tab}`, std),
	TRadioButton: entry('Standard', 'radio', [113, 17], 'OnClick', `${caption} ${look} Checked:bool=false ${tab}`, std),
	TComboBox: entry('Standard', 'combo', [145, 23], 'OnChange', `Items:strings Style:enum(csDropDown|csSimple|csDropDownList|csOwnerDrawFixed|csOwnerDrawVariable)=csDropDown Text:str ItemIndex:int=-1 ${look} Sorted:bool=false ${tab}`, { ...std, text: 'Text' }),
	TListBox: entry('Standard', 'listbox', [121, 97], 'OnClick', `Items:strings ${look} MultiSelect:bool=false Sorted:bool=false ItemHeight:int ${tab}`, std),
	TCheckListBox: entry('Standard', 'listbox', [121, 97], 'OnClickCheck', `Items:strings ${look} Sorted:bool=false ItemHeight:int ${tab}`, { header: 'Vcl.CheckLst' }),
	TRadioGroup: entry('Standard', 'group', [185, 105], 'OnClick', `${caption} Items:strings ItemIndex:int=-1 Columns:int=1 ${look} ${tab}`, ext),
	TGroupBox: entry('Containers', 'group', [185, 105], 'OnClick', `${caption} ${look} ${tab}`, { ...std, container: true }),
	TPanel: entry('Containers', 'panel', [185, 41], 'OnClick', `${caption} ShowCaption:bool=true ${look} Alignment:enum(taLeftJustify|taCenter|taRightJustify)=taCenter BevelOuter:enum(bvNone|bvLowered|bvRaised|bvSpace)=bvRaised BevelInner:enum(bvNone|bvLowered|bvRaised|bvSpace)=bvNone BorderStyle:enum(bsNone|bsSingle)=bsNone ${tab}`, { ...ext, container: true }),
	TScrollBox: entry('Containers', 'panel', [185, 41], 'OnClick', `${look} ${BORDER} ${tab}`, { header: 'Vcl.Forms', container: true }),
	TPageControl: entry('Containers', 'tabs', [289, 193], 'OnChange', `ActivePage:str TabPosition:enum(tpTop|tpBottom|tpLeft|tpRight)=tpTop MultiLine:bool=false ${look} ${tab}`, { ...com, container: true, page: 'TTabSheet' }),
	TTabSheet: entry('', 'panel', [], 'OnShow', `${caption} ImageIndex:int TabVisible:bool=true`, { ...com, container: true, isPage: true }),
	TCardPanel: entry('Containers', 'panel', [300, 200], 'OnCardChange', 'ActiveCard:str Color:color', { header: 'Vcl.WinXPanels', container: true, page: 'TCard' }),
	TCard: entry('', 'panel', [], 'OnEnter', 'Caption:str Color:color', { header: 'Vcl.WinXPanels', container: true, isPage: true, text: 'Caption' }),
	TFlowPanel: entry('Containers', 'panel', [185, 41], 'OnClick', `${caption} ShowCaption:bool=true ${look} FlowStyle:enum(fsLeftRightTopBottom|fsRightLeftTopBottom|fsTopBottomLeftRight)=fsLeftRightTopBottom ${tab}`, { ...ext, container: true }),
	TSplitter: entry('Containers', 'splitter', [3, 100], 'OnMoved', 'Color:color MinSize:int=30 ResizeStyle:enum(rsNone|rsLine|rsUpdate|rsPattern)=rsPattern', ext),
	TImage: entry('Display', 'image', [105, 105], 'OnClick', 'Stretch:bool=false Proportional:bool=false Center:bool=false AutoSize:bool=false Transparent:bool=false', ext),
	TBevel: entry('Display', 'line', [50, 50], 'OnClick', 'Shape:enum(bsBox|bsFrame|bsTopLine|bsBottomLine|bsLeftLine|bsRightLine|bsSpacer)=bsBox Style:enum(bsLowered|bsRaised)=bsLowered', ext),
	TShape: entry('Display', 'shape', [65, 65], 'OnMouseDown', 'Shape:enum(stRectangle|stSquare|stRoundRect|stRoundSquare|stEllipse|stCircle)=stRectangle Brush.Color:color Pen.Color:color Pen.Width:int=1', ext),
	TPaintBox: entry('Display', 'image', [105, 105], 'OnPaint', 'Color:color', ext),
	TProgressBar: entry('Display', 'progress', [150, 17], '', 'Position:int=0 Min:int=0 Max:int=100 Style:enum(pbstNormal|pbstMarquee)=pbstNormal Orientation:enum(pbHorizontal|pbVertical)=pbHorizontal', com),
	TStatusBar: entry('Display', 'statusbar', [600, 19], 'OnClick', 'SimpleText:str SimplePanel:bool=false', { ...com, dock: 'alBottom', text: 'SimpleText' }),
	TStringGrid: entry('Data', 'grid', [320, 120], 'OnSelectCell', `ColCount:int=5 RowCount:int=5 FixedCols:int=1 FixedRows:int=1 DefaultColWidth:int=64 DefaultRowHeight:int=24 ${look} ${tab}`, { header: 'Vcl.Grids' }),
	TDrawGrid: entry('Data', 'grid', [320, 120], 'OnDrawCell', `ColCount:int=5 RowCount:int=5 FixedCols:int=1 FixedRows:int=1 ${look} ${tab}`, { header: 'Vcl.Grids' }),
	TDBGrid: entry('Data', 'grid', [320, 120], 'OnCellClick', `DataSource:str ReadOnly:bool=false ${look} ${tab}`, { header: 'Vcl.DBGrids' }),
	TDBEdit: entry('Data', 'edit', [121, 23], 'OnChange', `DataField:str DataSource:str ReadOnly:bool=false ${look} ${tab}`, { header: 'Vcl.DBCtrls', text: 'DataField' }),
	TDBText: entry('Data', 'label', [65, 17], 'OnClick', `DataField:str DataSource:str ${look}`, { header: 'Vcl.DBCtrls', text: 'DataField' }),
	TDBNavigator: entry('Data', 'toolbar', [240, 25], 'OnClick', 'DataSource:str', { header: 'Vcl.DBCtrls' }),
	TListView: entry('Data', 'listbox', [250, 150], 'OnSelectItem', `ViewStyle:enum(vsIcon|vsSmallIcon|vsList|vsReport)=vsIcon ReadOnly:bool=false RowSelect:bool=false MultiSelect:bool=false ${look} ${tab}`, com),
	TTreeView: entry('Data', 'tree', [121, 97], 'OnChange', `ReadOnly:bool=false Indent:int ${look} ${tab}`, com),
	TDateTimePicker: entry('Input', 'date', [186, 23], 'OnChange', `Kind:enum(dtkDate|dtkTime)=dtkDate ${look} ${tab}`, com),
	TMonthCalendar: entry('Input', 'calendar', [225, 160], 'OnClick', `${tab}`, com),
	TTrackBar: entry('Input', 'slider', [150, 45], 'OnChange', `Position:int=0 Min:int=0 Max:int=10 Frequency:int=1 Orientation:enum(trHorizontal|trVertical)=trHorizontal ${tab}`, com),
	TScrollBar: entry('Input', 'scrollbar', [121, 17], 'OnChange', `Position:int=0 Min:int=0 Max:int=100 Kind:enum(sbHorizontal|sbVertical)=sbHorizontal ${tab}`, std),
	TUpDown: entry('Input', 'spin', [17, 25], 'OnClick', 'Associate:str Position:int=0 Min:int=0 Max:int=100 Increment:int=1', com),
	TSpinEdit: entry('Input', 'spin', [121, 24], 'OnChange', `Value:int=0 MinValue:int=0 MaxValue:int=0 Increment:int=1 ${look} ${tab}`, { header: 'Vcl.Samples.Spin', text: 'Value' }),
	TToggleSwitch: entry('Input', 'switch', [73, 20], 'OnClick', `State:enum(tssOff|tssOn)=tssOff ShowStateCaption:bool=true ${tab}`, { header: 'Vcl.WinXCtrls' }),
	TToolBar: entry('Display', 'toolbar', [600, 29], 'OnClick', 'ShowCaptions:bool=false ButtonWidth:int ButtonHeight:int', { ...com, dock: 'alTop', container: true }),
	TToolButton: entry('', 'button', [23, 22], 'OnClick', `${caption} ImageIndex:int Style:enum(tbsButton|tbsCheck|tbsDropDown|tbsSeparator|tbsDivider)=tbsButton`, com),
	TWebBrowser: entry('Display', 'web', [300, 150], '', '', { header: 'SHDocVw' }),
	TMainMenu: entry('Components', 'component', [], '', '', { header: 'Vcl.Menus' }),
	TPopupMenu: entry('Components', 'component', [], 'OnPopup', '', { header: 'Vcl.Menus' }),
	TMenuItem: entry('', 'component', [], 'OnClick', `${caption} ShortCut:int Checked:bool=false`, { header: 'Vcl.Menus' }),
	TTimer: entry('Components', 'component', [], 'OnTimer', 'Enabled:bool=true Interval:int=1000', ext),
	TImageList: entry('Components', 'component', [], '', 'Width:int=16 Height:int=16', { header: 'Vcl.ImgList' }),
	TActionList: entry('Components', 'component', [], '', '', { header: 'Vcl.ActnList' }),
	TOpenDialog: entry('Components', 'component', [], '', 'FileName:str Filter:str Title:str DefaultExt:str', dlg),
	TSaveDialog: entry('Components', 'component', [], '', 'FileName:str Filter:str Title:str DefaultExt:str', dlg),
	TColorDialog: entry('Components', 'component', [], '', 'Color:color', dlg),
	TFontDialog: entry('Components', 'component', [], '', '', dlg),
	TDataSource: entry('Components', 'component', [], 'OnDataChange', 'DataSet:str AutoEdit:bool=true Enabled:bool=true', { header: 'Data.DB' }),
};

const form = { look: 'form', event: 'OnCreate', container: true, fields: fields(`${caption} Font:font Color:color BorderStyle:enum(bsNone|bsSingle|bsSizeable|bsDialog|bsToolWindow|bsSizeToolWin)=bsSizeable Position:enum(poDesigned|poDefault|poDefaultPosOnly|poDefaultSizeOnly|poScreenCenter|poDesktopCenter|poMainFormCenter|poOwnerFormCenter)=poDesigned WindowState:enum(wsNormal|wsMinimized|wsMaximized)=wsNormal AlphaBlend:bool=false KeyPreview:bool=false ShowHint:bool=false`) };

const S = 'TObject *Sender';
const controlEvents = {
	OnClick: S, OnDblClick: S,
	OnMouseDown: `${S}, TMouseButton Button, TShiftState Shift, int X, int Y`, OnMouseUp: `${S}, TMouseButton Button, TShiftState Shift, int X, int Y`,
	OnMouseMove: `${S}, TShiftState Shift, int X, int Y`, OnMouseEnter: S, OnMouseLeave: S,
};
const focusEvents = { OnEnter: S, OnExit: S, OnKeyDown: `${S}, WORD &Key, TShiftState Shift`, OnKeyUp: `${S}, WORD &Key, TShiftState Shift`, OnKeyPress: `${S}, System::WideChar &Key` };
const formEvents = { OnCreate: S, OnShow: S, OnActivate: S, OnDeactivate: S, OnResize: S, OnPaint: S, OnHide: S, OnClose: `${S}, TCloseAction &Action`, OnCloseQuery: `${S}, bool &CanClose`, OnDestroy: S, ...controlEvents, ...focusEvents };
const special = {
	OnSelectCell: `${S}, int ACol, int ARow, bool &CanSelect`, OnDrawCell: `${S}, int ACol, int ARow, TRect &Rect, TGridDrawState State`, OnCellClick: 'TColumn *Column',
	OnSelectItem: `${S}, TListItem *Item, bool Selected`, OnDataChange: `${S}, TField *Field`, OnLinkClick: `${S}, const UnicodeString Link, TSysLinkType LinkType`,
};
const own = { TTreeView: { OnChange: `${S}, TTreeNode *Node` }, TUpDown: { OnClick: `${S}, TUDBtnType Button` }, TDBNavigator: { OnClick: `${S}, TNavigateBtn Button` } };

function events(cls, isForm, visual) {
	if (isForm) return formEvents;
	const first = classes[cls]?.event;
	const primary = first ? { [first]: own[cls]?.[first] ?? special[first] ?? controlEvents[first] ?? S } : {};
	return visual ? { ...primary, ...Object.fromEntries(Object.entries({ ...controlEvents, ...focusEvents }).filter(([name]) => !(name in primary))) } : primary;
}

const COLORS = { clBlack: '#000000', clMaroon: '#800000', clGreen: '#008000', clOlive: '#808000', clNavy: '#000080', clPurple: '#800080', clTeal: '#008080', clGray: '#808080', clSilver: '#c0c0c0', clRed: '#ff0000', clLime: '#00ff00', clYellow: '#ffff00', clBlue: '#0000ff', clFuchsia: '#ff00ff', clAqua: '#00ffff', clWhite: '#ffffff', clMoneyGreen: '#c0dcc0', clSkyBlue: '#a6caf0', clCream: '#fffbf0', clMedGray: '#a0a0a4', clBtnFace: '#f0f0f0', clWindow: '#ffffff', clWindowText: '#000000', clBtnText: '#000000', clHighlight: '#0078d7', clHighlightText: '#ffffff', clGrayText: '#6d6d6d', clBtnShadow: '#a0a0a0', clInfoBk: '#ffffe1', clHotLight: '#0066cc', clActiveCaption: '#99b4d1', clAppWorkSpace: '#ababab' };

module.exports = { label: 'VCL', base, classes, form, events, COLORS };
