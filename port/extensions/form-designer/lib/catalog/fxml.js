'use strict';
const { fields, entry } = require('./parse');
const base = fields('fx:id:str id:str styleClass:str style:str disable:bool=false visible:bool=true opacity:num=1 prefWidth:num prefHeight:num minWidth:num minHeight:num maxWidth:num maxHeight:num'.replace('fx:id:str', ''));
base['fx:id'] = { name: 'fx:id', type: 'str', hidden: true };
const POS = 'TOP_LEFT|TOP_CENTER|TOP_RIGHT|CENTER_LEFT|CENTER|CENTER_RIGHT|BOTTOM_LEFT|BOTTOM_CENTER|BOTTOM_RIGHT';
const text = `text:str font:font textFill:color alignment:enum(${POS}) wrapText:bool=false underline:bool=false`;
const input = 'text:str promptText:str editable:bool=true font:font';
const C = 'javafx.scene.control', L = 'javafx.scene.layout', S = 'javafx.scene.shape';
const c = (group, look, size, event, own, more) => entry(group, look, size, event, own, { pack: C, ...more });
const l = (size, own, layout, more) => entry('Layouts', 'panel', size, '', own, { pack: L, container: true, layout, ...more });
const s = (size, own) => entry('Shapes', 'shape', size, 'onMouseClicked', `fill:color stroke:color strokeWidth:num=1 ${own}`, { pack: S });
const TEXT = { text: 'text' };
const classes = {
	Button: c('Controls', 'button', [70, 25], 'onAction', `${text} defaultButton:bool=false cancelButton:bool=false mnemonicParsing:bool=true`, TEXT),
	ToggleButton: c('Controls', 'button', [90, 25], 'onAction', `${text} selected:bool=false`, TEXT),
	MenuButton: c('Controls', 'button', [100, 25], 'onAction', text, TEXT),
	Label: c('Controls', 'label', [40, 17], 'onMouseClicked', text, TEXT),
	Hyperlink: c('Controls', 'link', [62, 23], 'onAction', `${text} visited:bool=false`, TEXT),
	TextField: c('Controls', 'edit', [150, 25], 'onAction', input, TEXT),
	PasswordField: c('Controls', 'edit', [150, 25], 'onAction', input, TEXT),
	TextArea: c('Controls', 'memo', [200, 200], 'onKeyTyped', `${input} wrapText:bool=false prefRowCount:int`, TEXT),
	CheckBox: c('Controls', 'checkbox', [80, 17], 'onAction', `${text} selected:bool=false allowIndeterminate:bool=false`, TEXT),
	RadioButton: c('Controls', 'radio', [90, 17], 'onAction', `${text} selected:bool=false`, TEXT),
	ComboBox: c('Controls', 'combo', [150, 25], 'onAction', 'items:strings promptText:str editable:bool=false'),
	ChoiceBox: c('Controls', 'combo', [150, 25], 'onAction', 'items:strings'),
	DatePicker: c('Controls', 'date', [174, 25], 'onAction', 'promptText:str editable:bool=true'),
	ColorPicker: c('Controls', 'combo', [120, 25], 'onAction'),
	Spinner: c('Controls', 'spin', [149, 25], 'onMouseClicked', 'editable:bool=false'),
	Slider: c('Controls', 'slider', [140, 14], 'onMouseReleased', 'min:num=0 max:num=100 value:num=0 orientation:enum(HORIZONTAL|VERTICAL)=HORIZONTAL showTickLabels:bool=false showTickMarks:bool=false'),
	ProgressBar: c('Controls', 'progress', [200, 18], '', 'progress:num=-1'),
	ProgressIndicator: c('Controls', 'progress', [50, 50], '', 'progress:num=-1'),
	ScrollBar: c('Controls', 'scrollbar', [100, 14], '', 'min:num=0 max:num=100 value:num=0 orientation:enum(HORIZONTAL|VERTICAL)=HORIZONTAL'),
	Separator: c('Controls', 'line', [200, 3], '', 'orientation:enum(HORIZONTAL|VERTICAL)=HORIZONTAL'),
	ListView: c('Data', 'listbox', [200, 200], 'onMouseClicked', 'items:strings editable:bool=false'),
	TableView: c('Data', 'grid', [200, 200], 'onMouseClicked', 'editable:bool=false', { slot: 'columns' }),
	TableColumn: c('', 'component', [], '', 'text:str prefWidth:num', TEXT),
	TreeView: c('Data', 'tree', [200, 200], 'onMouseClicked', 'editable:bool=false showRoot:bool=true'),
	TreeTableView: c('Data', 'tree', [200, 200], 'onMouseClicked', 'editable:bool=false', { slot: 'columns' }),
	AnchorPane: l([200, 200], '', 'abs'), Pane: l([200, 200], '', 'abs'),
	VBox: l([100, 200], `spacing:num=0 alignment:enum(${POS})=TOP_LEFT fillWidth:bool=true`, 'v'),
	HBox: l([200, 100], `spacing:num=0 alignment:enum(${POS})=TOP_LEFT fillHeight:bool=true`, 'h'),
	GridPane: l([300, 90], `hgap:num=0 vgap:num=0 alignment:enum(${POS})=TOP_LEFT gridLinesVisible:bool=false`, 'grid'),
	BorderPane: l([200, 200], '', 'border'),
	StackPane: l([200, 150], `alignment:enum(${POS})=CENTER`, 'stack'),
	FlowPane: l([200, 200], `hgap:num=0 vgap:num=0 orientation:enum(HORIZONTAL|VERTICAL)=HORIZONTAL alignment:enum(${POS})=TOP_LEFT`, 'flow'),
	TilePane: l([200, 200], `hgap:num=0 vgap:num=0 prefColumns:int=5 alignment:enum(${POS})=TOP_LEFT`, 'flow'),
	Group: entry('', 'spacer', [100, 100], '', '', { pack: 'javafx.scene', container: true, layout: 'abs' }),
	ScrollPane: c('Containers', 'panel', [200, 200], '', 'fitToWidth:bool=false fitToHeight:bool=false', { container: true, layout: 'fill', slot: 'content' }),
	TitledPane: c('Containers', 'group', [200, 200], '', 'text:str collapsible:bool=true expanded:bool=true animated:bool=true', { ...TEXT, container: true, layout: 'fill', slot: 'content' }),
	TabPane: c('Containers', 'tabs', [200, 200], '', 'tabClosingPolicy:enum(SELECTED_TAB|ALL_TABS|UNAVAILABLE)=SELECTED_TAB side:enum(TOP|BOTTOM|LEFT|RIGHT)=TOP', { container: true, layout: 'tabs', slot: 'tabs', page: 'Tab' }),
	Tab: c('', 'panel', [], 'onSelectionChanged', 'text:str closable:bool=true disable:bool=false', { ...TEXT, container: true, layout: 'fill', slot: 'content', isPage: true }),
	SplitPane: c('Containers', 'spacer', [200, 160], '', 'orientation:enum(HORIZONTAL|VERTICAL)=HORIZONTAL dividerPositions:str', { container: true, layout: 'split', slot: 'items' }),
	Accordion: c('Containers', 'panel', [200, 200], '', '', { container: true, layout: 'v', slot: 'panes' }),
	ToolBar: c('Containers', 'toolbar', [200, 40], '', 'orientation:enum(HORIZONTAL|VERTICAL)=HORIZONTAL', { container: true, layout: 'h', slot: 'items' }),
	ButtonBar: c('Containers', 'spacer', [200, 40], '', '', { container: true, layout: 'h', slot: 'buttons' }),
	MenuBar: c('Containers', 'menubar', [200, 25], '', '', { slot: 'menus' }),
	Menu: c('', 'component', [], 'onAction', 'text:str', { ...TEXT, slot: 'items' }),
	MenuItem: c('', 'component', [], 'onAction', 'text:str', TEXT),
	ImageView: entry('Shapes', 'image', [200, 150], 'onMouseClicked', 'fitWidth:num fitHeight:num preserveRatio:bool=false smooth:bool=true', { pack: 'javafx.scene.image' }),
	Text: entry('Shapes', 'label', [30, 16], 'onMouseClicked', 'text:str font:font fill:color', { pack: 'javafx.scene.text', text: 'text' }),
	Rectangle: s([200, 200], 'width:num height:num arcWidth:num=0 arcHeight:num=0'), Circle: s([100, 100], 'radius:num'), Ellipse: s([200, 100], 'radiusX:num radiusY:num'), Line: s([100, 1], 'startX:num endX:num startY:num endY:num'),
	WebView: entry('Data', 'web', [300, 200], '', '', { pack: 'javafx.scene.web' }),
	LineChart: entry('Data', 'chart', [500, 400], '', 'title:str', { pack: 'javafx.scene.chart', palette: false }), BarChart: entry('', 'chart', [500, 400], '', 'title:str', { pack: 'javafx.scene.chart' }), PieChart: entry('Data', 'chart', [500, 400], '', 'title:str', { pack: 'javafx.scene.chart' }), AreaChart: entry('', 'chart', [500, 400], '', 'title:str', { pack: 'javafx.scene.chart' }),
};
delete classes.LineChart.palette;
classes.LineChart.group = '';
const form = { look: 'form', container: true, fields: {} };
const E = 'javafx.event.ActionEvent', M = 'javafx.scene.input.MouseEvent', K = 'javafx.scene.input.KeyEvent';
const PARAMS = { onAction: E, onMouseClicked: M, onMousePressed: M, onMouseReleased: M, onMouseEntered: M, onMouseExited: M, onMouseMoved: M, onMouseDragged: M, onKeyPressed: K, onKeyReleased: K, onKeyTyped: K, onScroll: 'javafx.scene.input.ScrollEvent', onDragOver: 'javafx.scene.input.DragEvent', onDragDropped: 'javafx.scene.input.DragEvent', onContextMenuRequested: 'javafx.scene.input.ContextMenuEvent', onSelectionChanged: 'javafx.event.Event' };
function events(cls, isForm, visual) {
	const primary = classes[cls]?.event;
	const names = [...new Set([primary, ...(visual && cls !== 'Tab' ? Object.keys(PARAMS).filter(name => name !== 'onAction' && name !== 'onSelectionChanged') : [])].filter(Boolean))];
	return Object.fromEntries(names.map(name => [name, PARAMS[name]]));
}
const COLORS = Object.fromEntries('BLACK:000000 WHITE:ffffff RED:ff0000 GREEN:008000 BLUE:0000ff YELLOW:ffff00 GRAY:808080 ORANGE:ffa500 DODGERBLUE:1e90ff LIGHTGRAY:d3d3d3 DARKGRAY:a9a9a9 CRIMSON:dc143c NAVY:000080'.split(' ').map(item => { const [name, hex] = item.split(':'); return [name, `#${hex}`]; }));
module.exports = { label: 'JavaFX', base, classes, form, events, COLORS };
