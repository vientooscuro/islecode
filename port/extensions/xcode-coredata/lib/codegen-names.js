'use strict';
// representedClassName is "Class" (global namespace), ".Class" (the product's module) or "Module.Class".

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

const moduleOf = represented => {
	const dot = represented.indexOf('.');
	return dot === -1 ? '' : dot === 0 ? '.' : represented.slice(0, dot);
};
const classOf = represented => represented.slice(represented.indexOf('.') + 1);
const join = (module, className) => (module === '' ? className : `${module === '.' ? '' : module}.${className}`);
const validClass = value => value === '' || IDENTIFIER.test(value);
const validModule = value => value === '' || value === '.' || IDENTIFIER.test(value);

module.exports = { moduleOf, classOf, join, validClass, validModule };
