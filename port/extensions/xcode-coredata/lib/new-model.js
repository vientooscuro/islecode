'use strict';
// The files of a new Core Data model, in the layout Xcode writes them.
const { withCurrentVersion } = require('./versions');

const NAME = /^[A-Za-z_][A-Za-z0-9_ -]{0,63}$/;
const LANGUAGES = ['Swift', 'Objective-C'];
const isModelName = value => typeof value === 'string' && NAME.test(value) && !value.endsWith(' ') && !value.endsWith('-');

/** `contents` of an empty model. The tools and system versions are the installed Xcode's, "1" when unknown. */
function newModelText({ language = 'Swift', toolsVersion = '1', systemVersion = '1' } = {}) {
	if (!LANGUAGES.includes(language) || !/^[0-9A-Za-z.]{1,24}$/.test(toolsVersion) || !/^[0-9A-Za-z.]{1,24}$/.test(systemVersion)) {
		throw new Error('The model settings are not valid.');
	}
	return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="${toolsVersion}" systemVersion="${systemVersion}" minimumToolsVersion="Automatic" sourceLanguage="${language}" userDefinedModelVersionIdentifier="">\n    <elements/>\n</model>`;
}

/** Relative path to file text of the whole `.xcdatamodeld` folder. */
function newModelFiles(name, options) {
	if (!isModelName(name)) {
		throw new Error(`"${name}" is not a valid model name.`);
	}
	return {
		[`${name}.xcdatamodeld/${name}.xcdatamodel/contents`]: newModelText(options),
		[`${name}.xcdatamodeld/.xccurrentversion`]: withCurrentVersion('', `${name}.xcdatamodel`),
	};
}

module.exports = { newModelText, newModelFiles, isModelName };
