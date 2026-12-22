'use strict';
const { fields, entry } = require('./parse');
const base = fields('enabled:bool=true toolTipText:str font:font foreground:color background:color');
const J = 'javax.swing.';
const TEXT = { text: 'text' };
// `grow`: the size policies, anchor and fill IntelliJ gives a new component: vsize, hsize, anchor, fill.
const list = {
	JButton: entry('Controls', 'button', [78, 30], 'action', 'text:str defaultCapable:bool=true', { ...TEXT, grow: [0, 3, 0, 1] }),
	JLabel: entry('Controls', 'label', [40, 16], 'mouse', 'text:str horizontalAlignment:int', { ...TEXT, grow: [0, 0, 8, 0] }),
	JTextField: entry('Controls', 'edit', [150, 30], 'action', 'text:str editable:bool=true columns:int=0', { ...TEXT, grow: [0, 6, 8, 1] }),
	JPasswordField: entry('Controls', 'edit', [150, 30], 'action', 'text:str editable:bool=true columns:int=0', { ...TEXT, grow: [0, 6, 8, 1] }),
	JFormattedTextField: entry('Controls', 'edit', [150, 30], 'action', 'text:str editable:bool=true', { ...TEXT, grow: [0, 6, 8, 1] }),
	JTextArea: entry('Controls', 'memo', [150, 50], 'key', 'text:text editable:bool=true rows:int=0 columns:int=0 lineWrap:bool=false wrapStyleWord:bool=false', { ...TEXT, grow: [6, 6, 0, 3] }),
	JTextPane: entry('Controls', 'memo', [150, 50], 'key', 'text:text editable:bool=true', { ...TEXT, grow: [6, 6, 0, 3] }),
	JEditorPane: entry('Controls', 'memo', [150, 50], 'key', 'text:text editable:bool=true', { ...TEXT, grow: [6, 6, 0, 3] }),
	JCheckBox: entry('Controls', 'checkbox', [100, 20], 'action', 'text:str selected:bool=false', { ...TEXT, grow: [0, 3, 8, 0] }),
	JRadioButton: entry('Controls', 'radio', [100, 20], 'action', 'text:str selected:bool=false', { ...TEXT, grow: [0, 3, 8, 0] }),
	JComboBox: entry('Controls', 'combo', [120, 30], 'action', 'model:strings editable:bool=false', { grow: [0, 2, 8, 1] }),
	JSpinner: entry('Controls', 'spin', [80, 30], 'change', '', { grow: [0, 6, 8, 1] }),
	JSlider: entry('Controls', 'slider', [200, 22], 'change', 'value:int=50 minimum:int=0 maximum:int=100 orientation:int=0 paintTicks:bool=false', { grow: [0, 6, 8, 1] }),
	JProgressBar: entry('Controls', 'progress', [146, 12], '', 'value:int=0 minimum:int=0 maximum:int=100 stringPainted:bool=false indeterminate:bool=false', { grow: [0, 6, 0, 1] }),
	JScrollBar: entry('Controls', 'scrollbar', [120, 14], '', 'orientation:int=1', { grow: [6, 0, 0, 2] }),
	JSeparator: entry('Controls', 'line', [120, 2], '', 'orientation:int=0', { grow: [6, 6, 0, 3] }),
	JList: entry('Data', 'listbox', [150, 80], 'listSelection', 'model:strings selectionMode:int=2', { grow: [6, 2, 0, 3] }),
	JTable: entry('Data', 'grid', [200, 100], 'mouse', 'autoResizeMode:int=2 rowHeight:int', { grow: [6, 6, 0, 3] }),
	JTree: entry('Data', 'tree', [150, 80], 'treeSelection', 'rootVisible:bool=true', { grow: [6, 6, 0, 3] }),
	JPanel: entry('Containers', 'panel', [120, 60], '', '', { container: true, tag: 'grid', grow: [3, 3, 0, 3] }),
	JScrollPane: entry('Containers', 'panel', [150, 80], '', 'verticalScrollBarPolicy:int=20 horizontalScrollBarPolicy:int=30', { container: true, tag: 'scrollpane', grow: [7, 7, 0, 3] }),
	JTabbedPane: entry('Containers', 'tabs', [200, 150], 'change', 'tabPlacement:int=1', { container: true, tag: 'tabbedpane', page: 'javax.swing.JPanel', grow: [3, 3, 0, 3] }),
	JSplitPane: entry('Containers', 'spacer', [200, 100], '', 'dividerLocation:int dividerSize:int orientation:int=1 continuousLayout:bool=false', { container: true, tag: 'splitpane', grow: [3, 3, 0, 3] }),
	JToolBar: entry('Containers', 'toolbar', [150, 30], '', 'floatable:bool=true', { container: true, tag: 'toolbar', grow: [0, 6, 0, 1] }),
};
const classes = Object.fromEntries(Object.entries(list).map(([name, spec]) => [J + name, spec]));
classes['Horizontal Spacer'] = entry('Containers', 'spacer', [20, 10], '', '', { tag: 'hspacer', bare: true, grow: [1, 6, 0, 1] });
classes['Vertical Spacer'] = entry('Containers', 'spacer', [10, 20], '', '', { tag: 'vspacer', bare: true, grow: [6, 1, 0, 2] });
const form = { look: 'form', container: true, fields: {} };
const A = 'java.awt.event.', S = 'javax.swing.event.';
const EVENTS = { action: [`${A}ActionEvent`, 'addActionListener'], change: [`${S}ChangeEvent`, 'addChangeListener'], item: [`${A}ItemEvent`, 'addItemListener'], listSelection: [`${S}ListSelectionEvent`, 'addListSelectionListener'], treeSelection: [`${S}TreeSelectionEvent`, 'addTreeSelectionListener'] };
const more = { button: ['change'], checkbox: ['item', 'change'], radio: ['item', 'change'], combo: ['item'] };
function events(cls, isForm) {
	const spec = classes[cls];
	if (isForm || !spec) return {};
	return Object.fromEntries([...new Set([spec.event, ...(more[spec.look] ?? [])])].filter(name => EVENTS[name]).map(name => [name, EVENTS[name]]));
}
module.exports = { label: 'Swing', base, classes, form, events, COLORS: {} };
