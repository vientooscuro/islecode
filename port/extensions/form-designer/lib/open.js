'use strict';
/** The format of a file by its name. */
const FORMATS = [
	[/\.dfm$/i, text => new (require('./delphi').DelphiForm)(text)],
	[/\.fmx$/i, text => new (require('./delphi').DelphiForm)(text, { fmx: true })],
	[/\.ui$/i, text => new (require('./qt').QtForm)(text)],
	[/\.fxml$/i, text => new (require('./fxml').FxmlForm)(text)],
	[/\.form$/i, text => new (require('./swing').SwingForm)(text)],
	[/\.axaml$/i, text => new (require('./avalonia').AvaloniaForm)(text)],
	[/\.designer\.cs$/i, text => new (require('./winforms').WinForm)(text)],
];
function openForm(path, text) {
	const found = FORMATS.find(([pattern]) => pattern.test(path));
	if (!found) throw new Error('This file is no form.');
	return found[1](text);
}
module.exports = { openForm };
