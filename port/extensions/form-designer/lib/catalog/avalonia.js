'use strict';
const { fields, entry } = require('./parse');
const base = fields('Width:num Height:num MinWidth:num MinHeight:num MaxWidth:num MaxHeight:num Margin:str HorizontalAlignment:enum(Stretch|Left|Center|Right) VerticalAlignment:enum(Stretch|Top|Center|Bottom) IsEnabled:bool=true IsVisible:bool=true Opacity:num=1 Classes:str ToolTip.Tip:str');
const font = 'FontSize:num FontFamily:str FontWeight:enum(Thin|Light|Normal|Medium|SemiBold|Bold|Black) FontStyle:enum(Normal|Italic|Oblique) Foreground:color';
const boxed = 'Background:color BorderBrush:color BorderThickness:str CornerRadius:str Padding:str';
const command = 'Command:str CommandParameter:str';
const content = { text: 'Content', layout: 'fill', container: true };
const c = (group, look, size, event, own, more) => entry(group, look, size, event, own, more);
const pane = (size, layout, own = '') => entry('Layouts', 'panel', size, '', `Background:color ${own}`, { container: true, layout });
const shape = own => entry('Shapes', 'shape', [100, 100], '', `Fill:color Stroke:color StrokeThickness:num ${own ?? ''}`);
const LEFT = { across: 'Left' };
const classes = {
	Button: c('Controls', 'button', [80, 32], 'Click', `Content:str ${command} IsDefault:bool=false IsCancel:bool=false HotKey:str ${font} ${boxed}`, { ...content, ...LEFT }),
	RepeatButton: c('Controls', 'button', [80, 32], 'Click', `Content:str Interval:int Delay:int ${font} ${boxed}`, { ...content, ...LEFT }),
	ToggleButton: c('Controls', 'button', [80, 32], 'IsCheckedChanged', `Content:str IsChecked:bool=false ${command} ${font} ${boxed}`, { ...content, ...LEFT }),
	SplitButton: c('Controls', 'button', [100, 32], 'Click', `Content:str ${command} ${font}`, { ...content, ...LEFT }),
	DropDownButton: c('Controls', 'button', [100, 32], 'Click', `Content:str ${font}`, { ...content, ...LEFT }),
	HyperlinkButton: c('Controls', 'link', [100, 32], 'Click', `Content:str NavigateUri:str ${font}`, { ...content, ...LEFT }),
	TextBlock: c('Controls', 'label', [70, 18], '', `Text:str TextAlignment:enum(Left|Center|Right|Justify)=Left TextWrapping:enum(NoWrap|Wrap|WrapWithOverflow)=NoWrap TextTrimming:str ${font} Background:color`, { text: 'Text' }),
	SelectableTextBlock: c('Controls', 'label', [70, 18], '', `Text:str TextWrapping:enum(NoWrap|Wrap)=NoWrap ${font}`, { text: 'Text' }),
	Label: c('Controls', 'label', [50, 20], '', `Content:str Target:str ${font} Padding:str`, content),
	TextBox: c('Controls', 'edit', [120, 32], 'TextChanged', `Text:str PlaceholderText:str Watermark:str PasswordChar:str AcceptsReturn:bool=false IsReadOnly:bool=false MaxLength:int=0 TextWrapping:enum(NoWrap|Wrap)=NoWrap ${font} ${boxed}`, { text: 'Text' }),
	MaskedTextBox: c('Controls', 'edit', [120, 32], 'TextChanged', 'Text:str Mask:str', { text: 'Text' }),
	AutoCompleteBox: c('Controls', 'edit', [120, 32], 'SelectionChanged', 'Text:str PlaceholderText:str ItemsSource:str', { text: 'Text' }),
	CheckBox: c('Controls', 'checkbox', [100, 32], 'IsCheckedChanged', `Content:str IsChecked:bool=false IsThreeState:bool=false ${font}`, { ...content, ...LEFT }),
	RadioButton: c('Controls', 'radio', [100, 32], 'IsCheckedChanged', `Content:str IsChecked:bool=false GroupName:str ${font}`, { ...content, ...LEFT }),
	ToggleSwitch: c('Controls', 'switch', [120, 40], 'IsCheckedChanged', 'Content:str IsChecked:bool=false OnContent:str OffContent:str', { ...content, ...LEFT }),
	ComboBox: c('Controls', 'combo', [120, 32], 'SelectionChanged', `Items:strings PlaceholderText:str SelectedIndex:int=-1 ItemsSource:str SelectedItem:str`, { items: 'Items', item: 'ComboBoxItem', ...LEFT }),
	NumericUpDown: c('Controls', 'spin', [120, 32], 'ValueChanged', 'Value:num Minimum:num Maximum:num Increment:num=1 FormatString:str PlaceholderText:str', { text: 'Value' }),
	DatePicker: c('Controls', 'date', [296, 32], 'SelectedDateChanged', 'SelectedDate:str DayVisible:bool=true MonthVisible:bool=true YearVisible:bool=true', LEFT),
	TimePicker: c('Controls', 'date', [242, 32], 'SelectedTimeChanged', 'SelectedTime:str ClockIdentifier:enum(12HourClock|24HourClock) MinuteIncrement:int=1', LEFT),
	CalendarDatePicker: c('Controls', 'date', [120, 32], 'SelectedDateChanged', 'SelectedDate:str PlaceholderText:str', LEFT),
	Calendar: c('Controls', 'calendar', [294, 330], 'SelectedDatesChanged', 'SelectionMode:enum(SingleDate|SingleRange|MultipleRange|None)=SingleDate', LEFT),
	ColorPicker: c('Controls', 'combo', [64, 32], 'ColorChanged', 'Color:str', LEFT),
	Slider: c('Controls', 'slider', [150, 40], 'ValueChanged', 'Value:num=0 Minimum:num=0 Maximum:num=100 TickFrequency:num=0 IsSnapToTickEnabled:bool=false Orientation:enum(Horizontal|Vertical)=Horizontal'),
	ProgressBar: c('Controls', 'progress', [200, 6], '', 'Value:num=0 Minimum:num=0 Maximum:num=100 IsIndeterminate:bool=false ShowProgressText:bool=false Orientation:enum(Horizontal|Vertical)=Horizontal'),
	Separator: c('Controls', 'line', [100, 9], '', 'Background:color'),
	ListBox: c('Data', 'listbox', [160, 100], 'SelectionChanged', 'Items:strings ItemsSource:str SelectedItem:str SelectionMode:enum(Single|Multiple|Toggle|AlwaysSelected)=Single', { items: 'Items', item: 'ListBoxItem' }),
	ItemsControl: c('Data', 'listbox', [160, 100], '', 'ItemsSource:str'),
	TreeView: c('Data', 'tree', [160, 100], 'SelectionChanged', 'ItemsSource:str SelectedItem:str'),
	DataGrid: c('Data', 'grid', [240, 140], 'SelectionChanged', 'ItemsSource:str AutoGenerateColumns:bool=true IsReadOnly:bool=false CanUserSortColumns:bool=true CanUserResizeColumns:bool GridLinesVisibility:enum(None|Horizontal|Vertical|All)', { pack: 'Avalonia.Controls.DataGrid' }),
	Image: c('Shapes', 'image', [120, 90], '', 'Source:str Stretch:enum(None|Fill|Uniform|UniformToFill)=Uniform'),
	PathIcon: c('Shapes', 'image', [20, 20], '', 'Data:str Foreground:color', LEFT),
	Rectangle: shape('RadiusX:num RadiusY:num'), Ellipse: shape(), Line: shape('StartPoint:str EndPoint:str'), Path: shape('Data:str'),
	Grid: pane([200, 120], 'grid', 'RowDefinitions:str ColumnDefinitions:str RowSpacing:num=0 ColumnSpacing:num=0 ShowGridLines:bool=false'),
	StackPanel: pane([160, 100], 'v', 'Orientation:enum(Vertical|Horizontal)=Vertical Spacing:num=0'),
	DockPanel: pane([200, 120], 'dock', 'LastChildFill:bool=true HorizontalSpacing:num=0 VerticalSpacing:num=0'),
	WrapPanel: pane([200, 100], 'flow', 'Orientation:enum(Horizontal|Vertical)=Horizontal ItemWidth:num ItemHeight:num ItemSpacing:num=0 LineSpacing:num=0'),
	UniformGrid: pane([200, 100], 'uniform', 'Rows:int=0 Columns:int=0'),
	Canvas: pane([200, 150], 'abs'),
	Panel: pane([160, 100], 'stack'),
	Border: entry('Containers', 'panel', [160, 80], '', `${boxed} BoxShadow:str`, { container: true, layout: 'fill' }),
	ScrollViewer: entry('Containers', 'panel', [160, 100], 'ScrollChanged', 'HorizontalScrollBarVisibility:enum(Disabled|Auto|Hidden|Visible)=Disabled VerticalScrollBarVisibility:enum(Disabled|Auto|Hidden|Visible)=Auto', { container: true, layout: 'fill' }),
	Expander: entry('Containers', 'group', [200, 100], 'Expanded', 'Header:str IsExpanded:bool=false ExpandDirection:enum(Down|Up|Left|Right)=Down', { container: true, layout: 'fill', text: 'Header' }),
	TabControl: entry('Containers', 'tabs', [240, 150], 'SelectionChanged', 'SelectedIndex:int TabStripPlacement:enum(Top|Bottom|Left|Right)=Top', { container: true, layout: 'tabs', page: 'TabItem' }),
	TabItem: entry('', 'panel', [], '', 'Header:str IsSelected:bool=false IsEnabled:bool=true', { container: true, layout: 'fill', isPage: true, text: 'Header' }),
	SplitView: entry('Containers', 'panel', [240, 150], '', 'IsPaneOpen:bool=false DisplayMode:enum(Inline|CompactInline|Overlay|CompactOverlay)=Overlay OpenPaneLength:num=320', { container: true, layout: 'fill' }),
	Viewbox: entry('Containers', 'panel', [160, 100], '', 'Stretch:enum(None|Fill|Uniform|UniformToFill)=Uniform', { container: true, layout: 'fill' }),
	GridSplitter: entry('Containers', 'splitter', [5, 40], '', 'ResizeDirection:enum(Auto|Columns|Rows)=Auto Background:color'),
	ContentControl: entry('Containers', 'spacer', [120, 60], '', 'Content:str', { container: true, layout: 'fill', text: 'Content' }),
	Menu: entry('Containers', 'menubar', [200, 30], '', '', { menu: true }),
	MenuItem: entry('', 'component', [], 'Click', `Header:str ${command} InputGesture:str IsEnabled:bool=true`, { text: 'Header' }),
};
const form = { look: 'form', container: true, layout: 'fill', text: 'Title', fields: fields('Title:str Width:num Height:num MinWidth:num MinHeight:num d:DesignWidth:num d:DesignHeight:num Background:color Padding:str Icon:str CanResize:bool=true WindowStartupLocation:enum(Manual|CenterScreen|CenterOwner)=Manual SizeToContent:enum(Manual|Width|Height|WidthAndHeight)=Manual Topmost:bool=false x:DataType:str FontSize:num FontFamily:str') };

const R = 'Avalonia.Interactivity.RoutedEventArgs', I = 'Avalonia.Input.', C = 'Avalonia.Controls.';
const PARAMS = {
	Click: R, IsCheckedChanged: R, Loaded: R, Unloaded: R, Expanded: R, TextChanged: `${C}TextChangedEventArgs`, SelectionChanged: `${C}SelectionChangedEventArgs`, ValueChanged: `${C}Primitives.RangeBaseValueChangedEventArgs`, SelectedDateChanged: `${C}DatePickerSelectedValueChangedEventArgs`, SelectedTimeChanged: `${C}TimePickerSelectedValueChangedEventArgs`, SelectedDatesChanged: `${C}SelectionChangedEventArgs`, ColorChanged: `${C}ColorChangedEventArgs`, ScrollChanged: `${C}ScrollChangedEventArgs`,
	Tapped: `${I}TappedEventArgs`, DoubleTapped: `${I}TappedEventArgs`, PointerPressed: `${I}PointerPressedEventArgs`, PointerReleased: `${I}PointerReleasedEventArgs`, PointerMoved: `${I}PointerEventArgs`, PointerEntered: `${I}PointerEventArgs`, PointerExited: `${I}PointerEventArgs`, KeyDown: `${I}KeyEventArgs`, KeyUp: `${I}KeyEventArgs`, TextInput: `${I}TextInputEventArgs`, GotFocus: `${I}GotFocusEventArgs`, LostFocus: R, SizeChanged: `${C}SizeChangedEventArgs`,
	Opened: 'System.EventArgs', Closing: `${C}WindowClosingEventArgs`, Closed: 'System.EventArgs', Activated: 'System.EventArgs', Deactivated: 'System.EventArgs',
};
const OWN = { NumericUpDown: { ValueChanged: `${C}NumericUpDownValueChangedEventArgs` }, CalendarDatePicker: { SelectedDateChanged: `${C}SelectionChangedEventArgs` } };
const COMMON = ['Tapped', 'DoubleTapped', 'PointerPressed', 'PointerReleased', 'PointerMoved', 'PointerEntered', 'PointerExited', 'KeyDown', 'KeyUp', 'TextInput', 'GotFocus', 'LostFocus', 'SizeChanged', 'Loaded', 'Unloaded'];
function events(cls, isForm) {
	if (cls === 'MenuItem') return { Click: R };
	const first = isForm ? cls === 'Window' ? ['Opened', 'Closing', 'Closed', 'Activated', 'Deactivated'] : [] : [classes[cls]?.event].filter(Boolean);
	return Object.fromEntries([...first, ...COMMON].map(name => [name, OWN[cls]?.[name] ?? PARAMS[name]]));
}
const COLORS = Object.fromEntries('Transparent:ffffff Black:000000 White:ffffff Red:ff0000 Green:008000 Blue:0000ff Yellow:ffff00 Orange:ffa500 Gray:808080 LightGray:d3d3d3 DarkGray:a9a9a9 Silver:c0c0c0 WhiteSmoke:f5f5f5 Gainsboro:dcdcdc Navy:000080 Teal:008080 Purple:800080 Maroon:800000 Crimson:dc143c DodgerBlue:1e90ff SteelBlue:4682b4 LightBlue:add8e6 LightGreen:90ee90 LimeGreen:32cd32 Gold:ffd700 Pink:ffc0cb'.split(' ').map(item => { const [name, hex] = item.split(':'); return [name, `#${hex}`]; }));
module.exports = { label: 'Avalonia', base, classes, form, events, COLORS };
