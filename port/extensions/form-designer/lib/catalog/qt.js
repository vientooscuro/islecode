'use strict';
const { fields, entry } = require('./parse');
const base = fields('enabled:bool=true toolTip:str statusTip:str styleSheet:text font:font focusPolicy:enum(Qt::NoFocus|Qt::TabFocus|Qt::ClickFocus|Qt::StrongFocus|Qt::WheelFocus)');
const button = 'text:str checkable:bool=false checked:bool=false flat:bool=false shortcut:str';
const align = 'alignment:set(Qt::AlignLeft|Qt::AlignRight|Qt::AlignHCenter|Qt::AlignJustify|Qt::AlignTop|Qt::AlignBottom|Qt::AlignVCenter)';
const orient = 'orientation:enum(Qt::Horizontal|Qt::Vertical)';
const box = { container: true, layout: true };
const TEXT = { text: 'text' };
const classes = {
	QPushButton: entry('Buttons', 'button', [80, 24], 'clicked', `${button} default:bool=false autoDefault:bool`, TEXT),
	QToolButton: entry('Buttons', 'button', [26, 22], 'clicked', `${button} autoRaise:bool=false`, TEXT),
	QRadioButton: entry('Buttons', 'radio', [89, 20], 'clicked', 'text:str checked:bool=false', TEXT),
	QCheckBox: entry('Buttons', 'checkbox', [77, 20], 'stateChanged', 'text:str checked:bool=false tristate:bool=false', TEXT),
	QCommandLinkButton: entry('Buttons', 'link', [185, 41], 'clicked', 'text:str description:str', TEXT),
	QDialogButtonBox: entry('Buttons', 'button', [166, 24], 'accepted', `${orient} standardButtons:set(QDialogButtonBox::Ok|QDialogButtonBox::Cancel|QDialogButtonBox::Save|QDialogButtonBox::Close|QDialogButtonBox::Apply|QDialogButtonBox::Yes|QDialogButtonBox::No)`),
	QLabel: entry('Display', 'label', [54, 16], 'linkActivated', `text:str ${align} wordWrap:bool=false openExternalLinks:bool=false buddy:str`, TEXT),
	QLineEdit: entry('Input', 'edit', [113, 24], 'textChanged', `text:str placeholderText:str maxLength:int=32767 echoMode:enum(QLineEdit::Normal|QLineEdit::NoEcho|QLineEdit::Password|QLineEdit::PasswordEchoOnEdit) readOnly:bool=false clearButtonEnabled:bool=false ${align}`, TEXT),
	QTextEdit: entry('Input', 'memo', [104, 71], 'textChanged', 'readOnly:bool=false placeholderText:str', { text: 'plainText' }),
	QPlainTextEdit: entry('Input', 'memo', [104, 71], 'textChanged', 'plainText:text readOnly:bool=false placeholderText:str', { text: 'plainText' }),
	QComboBox: entry('Input', 'combo', [68, 24], 'currentIndexChanged', 'items:strings editable:bool=false currentIndex:int'),
	QFontComboBox: entry('Input', 'combo', [220, 24], 'currentFontChanged'),
	QSpinBox: entry('Input', 'spin', [42, 24], 'valueChanged', 'value:int=0 minimum:int=0 maximum:int=99 singleStep:int=1 prefix:str suffix:str', { text: 'value' }),
	QDoubleSpinBox: entry('Input', 'spin', [62, 24], 'valueChanged', 'value:num=0 minimum:num=0 maximum:num=99.99 singleStep:num=1 decimals:int=2 prefix:str suffix:str', { text: 'value' }),
	QDateEdit: entry('Input', 'date', [110, 24], 'dateChanged', 'displayFormat:str calendarPopup:bool=false'),
	QTimeEdit: entry('Input', 'date', [118, 24], 'timeChanged', 'displayFormat:str'),
	QDateTimeEdit: entry('Input', 'date', [194, 24], 'dateTimeChanged', 'displayFormat:str calendarPopup:bool=false'),
	QSlider: entry('Input', 'slider', [160, 22], 'valueChanged', `value:int=0 minimum:int=0 maximum:int=99 ${orient}`),
	QDial: entry('Input', 'slider', [50, 64], 'valueChanged', 'value:int=0 minimum:int=0 maximum:int=99'),
	QScrollBar: entry('Input', 'scrollbar', [160, 16], 'valueChanged', `value:int=0 minimum:int=0 maximum:int=99 ${orient}`),
	QProgressBar: entry('Display', 'progress', [118, 23], '', `value:int minimum:int=0 maximum:int=100 textVisible:bool=true ${orient}`),
	QLCDNumber: entry('Display', 'label', [64, 23], '', 'digitCount:int=5 value:num=0', { text: 'value' }),
	QCalendarWidget: entry('Display', 'calendar', [264, 183], 'clicked', 'gridVisible:bool=false'),
	QGraphicsView: entry('Display', 'image', [256, 192]),
	Line: entry('Display', 'line', [118, 3], '', orient),
	QListWidget: entry('Item Views', 'listbox', [256, 192], 'currentRowChanged', 'items:strings sortingEnabled:bool=false'),
	QTreeWidget: entry('Item Views', 'tree', [256, 192], 'itemSelectionChanged', 'sortingEnabled:bool=false'),
	QTableWidget: entry('Item Views', 'grid', [256, 192], 'cellClicked', 'rowCount:int columnCount:int sortingEnabled:bool=false'),
	QListView: entry('Item Views', 'listbox', [256, 192], 'clicked'),
	QTreeView: entry('Item Views', 'tree', [256, 192], 'clicked'),
	QTableView: entry('Item Views', 'grid', [256, 192], 'clicked'),
	QVBoxLayout: entry('Layouts', 'spacer', [160, 80], '', 'spacing:int leftMargin:int topMargin:int rightMargin:int bottomMargin:int', box),
	QHBoxLayout: entry('Layouts', 'spacer', [160, 80], '', 'spacing:int leftMargin:int topMargin:int rightMargin:int bottomMargin:int', box),
	QGridLayout: entry('Layouts', 'spacer', [160, 80], '', 'horizontalSpacing:int verticalSpacing:int leftMargin:int topMargin:int rightMargin:int bottomMargin:int', box),
	QFormLayout: entry('Layouts', 'spacer', [160, 80], '', 'horizontalSpacing:int verticalSpacing:int leftMargin:int topMargin:int rightMargin:int bottomMargin:int', box),
	Spacer: entry('Layouts', 'spacer', [40, 20], '', orient, { spacer: true }),
	QGroupBox: entry('Containers', 'group', [120, 80], 'toggled', 'title:str checkable:bool=false checked:bool=true flat:bool=false', { container: true, text: 'title' }),
	QFrame: entry('Containers', 'panel', [120, 80], '', 'frameShape:enum(QFrame::NoFrame|QFrame::Box|QFrame::Panel|QFrame::StyledPanel|QFrame::HLine|QFrame::VLine) frameShadow:enum(QFrame::Plain|QFrame::Raised|QFrame::Sunken) lineWidth:int=1', { container: true }),
	QWidget: entry('Containers', 'spacer', [120, 80], '', '', { container: true }),
	QTabWidget: entry('Containers', 'tabs', [127, 80], 'currentChanged', 'currentIndex:int tabPosition:enum(QTabWidget::North|QTabWidget::South|QTabWidget::West|QTabWidget::East) tabsClosable:bool=false', { container: true, page: 'QWidget' }),
	QStackedWidget: entry('Containers', 'tabs', [120, 80], 'currentChanged', 'currentIndex:int', { container: true, page: 'QWidget' }),
	QScrollArea: entry('Containers', 'panel', [120, 80], '', 'widgetResizable:bool=true', { container: true }),
	QSplitter: entry('Containers', 'spacer', [160, 80], 'splitterMoved', orient, { container: true }),
	QDockWidget: entry('', 'group', [200, 160], '', 'windowTitle:str', { container: true, text: 'windowTitle' }),
	QMenuBar: entry('', 'menubar', [400, 22]),
	QToolBar: entry('', 'toolbar', [400, 28]),
	QStatusBar: entry('', 'statusbar', [400, 22]),
	QMenu: entry('', 'component', [], '', 'title:str', { text: 'title' }),
	QOpenGLWidget: entry('', 'image', [300, 200]),
	QWebEngineView: entry('', 'web', [300, 200]),
};
const form = { look: 'form', container: true, text: 'windowTitle', fields: fields('windowTitle:str styleSheet:text font:font windowOpacity:num=1 modal:bool=false') };

const signals = {
	clicked: '', pressed: '', released: '', toggled: 'bool checked', stateChanged: 'int arg1', textChanged: 'const QString &arg1', textEdited: 'const QString &arg1', returnPressed: '', editingFinished: '',
	currentIndexChanged: 'int index', currentTextChanged: 'const QString &arg1', activated: 'int index', valueChanged: 'int value', sliderMoved: 'int position', sliderReleased: '', dateChanged: 'const QDate &date', timeChanged: 'const QTime &time', dateTimeChanged: 'const QDateTime &dateTime',
	currentRowChanged: 'int currentRow', itemSelectionChanged: '', cellClicked: 'int row, int column', currentChanged: 'int index', linkActivated: 'const QString &link', accepted: '', rejected: '', splitterMoved: 'int pos, int index', currentFontChanged: 'const QFont &f', customContextMenuRequested: 'const QPoint &pos',
};
const more = {
	button: ['clicked', 'pressed', 'released', 'toggled'], checkbox: ['stateChanged', 'clicked', 'toggled'], radio: ['clicked', 'toggled'], edit: ['textChanged', 'textEdited', 'returnPressed', 'editingFinished'], memo: ['textChanged'],
	combo: ['currentIndexChanged', 'currentTextChanged', 'activated'], spin: ['valueChanged', 'editingFinished'], slider: ['valueChanged', 'sliderMoved', 'sliderReleased'], listbox: ['itemSelectionChanged'], tree: ['itemSelectionChanged'],
};
const OWN = { clicked: { QListView: 'const QModelIndex &index', QTreeView: 'const QModelIndex &index', QTableView: 'const QModelIndex &index', QCalendarWidget: 'const QDate &date', QCheckBox: 'bool checked', QRadioButton: 'bool checked' }, textChanged: { QTextEdit: '', QPlainTextEdit: '' }, valueChanged: { QSpinBox: 'int arg1', QDoubleSpinBox: 'double arg1' } };
function events(cls, isForm, visual) {
	const spec = classes[cls];
	if (isForm || !visual || spec?.layout || spec?.spacer || ['QMenuBar', 'QToolBar', 'QStatusBar'].includes(cls)) return {};
	const views = /View$|Calendar/.test(cls);
	const names = [...new Set([spec?.event, ...(views ? [] : more[spec?.look] ?? []), 'customContextMenuRequested'].filter(Boolean))];
	return Object.fromEntries(names.map(name => [name, OWN[name]?.[cls] ?? signals[name] ?? '']));
}
module.exports = { label: 'Qt', base, classes, form, events, COLORS: {} };
