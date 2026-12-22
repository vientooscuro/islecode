'use strict';
// The code beside a form. A language takes the files `[{ path, text }]` and returns edits `{ path, start, end, text }`:
//   candidates(path)                    the files that may hold the form's class, by name
//   add(files, form, node)              a declaration for a new component
//   remove(files, form, nodes)          takes the declarations away
//   rename(files, form, from, to)       the declaration and its uses in the class
//   handler(files, form, node, event)   declares and defines an empty handler
//   locate(files, form, handler)        { path, offset } of its body
//   bases(files)                        Map class -> base class, for components of others
const LANGUAGES = {
	vcl: () => require('./vcl'), fmx: () => require('./vcl'), qt: () => require('./qt'),
	fxml: () => require('./java').fxml, swing: () => require('./java').swing, winforms: () => require('./csharp').winforms, avalonia: () => require('./csharp').avalonia,
};

const stem = path => path.replace(/\.[^./\\]+$/, '');
module.exports = { languageOf: form => LANGUAGES[form.toolkit](), stem };
