// The subclasses we write mean what momc writes for a Class Definition entity: the same files, classes, properties and
// accessors, compared after dropping the comment header and the aliases momc adds for its own build.
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { generatable, generateEntity } from '../lib/codegen.js';
import { open, plain } from '../lib/model.js';
import { haveXcode, momcGenerate, writeModel } from './support/momc';

const fixtures = join(import.meta.dir, 'fixtures');
const read = (folder: string, version: string) => readFileSync(join(fixtures, `${folder}.xcdatamodeld`, `${version}.xcdatamodel`, 'contents'), 'utf8');

const normalize = (text: string) =>
	text
		.replace(/^(\/\/.*\n)+/, '')
		.replace(/^public import /gm, 'import ')
		.replace(/ nonisolated /g, ' ')
		.replace(/^public typealias .*\n/gm, '')
		.replace(/\n{3,}/g, '\n\n')
		.trim();

const asClass = (text: string) => text.replace(/ codeGenerationType="(?:category|none)"/g, '').replace(/(<entity [^>]*?)(\/?>)/g, (whole, head, end) => (head.includes('codeGenerationType') ? whole : `${head} codeGenerationType="class"${end}`));

const cases: [string, string, string][] = [['simple', 'Simple', 'Swift'], ['all', 'All', 'Swift'], ['inherit', 'Inherit', 'Objective-C'], ['inherit', 'Inherit', 'Swift'], ['all', 'All', 'Objective-C']];

test.skipIf(!haveXcode)('the generated classes equal momc output for a Class Definition entity', () => {
	const dir = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-gen-'));
	try {
		for (const [fixture, version, language] of cases) {
			let text = asClass(read(fixture, version)).replace(/sourceLanguage="[^"]*"/, `sourceLanguage="${language}"`);
			// momc writes a Swift type name into Objective-C as it is, which does not compile; ours falls back to id.
			if (language === 'Objective-C') text = text.replace('customClassName="[String]"', 'customClassName="Tag"');
			const folder = writeModel(dir, `${fixture}-${language.replace(/\W/g, '')}`, { [`${version}.xcdatamodel/contents`]: text });
			const expected = momcGenerate(folder);
			const model = plain(open(text));
			const ours: Record<string, string> = {};
			for (const entity of generatable(model)) {
				for (const file of generateEntity(model, entity.name, { language, modelName: version, parts: 'both' })) ours[file.name] = file.text;
			}
			const wanted = Object.keys(expected).filter(name => !/\+CoreDataModel\./.test(name)).sort();
			expect(Object.keys(ours).sort(), `${fixture} ${language}`).toEqual(wanted);
			for (const name of wanted) expect(normalize(ours[name]), `${fixture} ${language} ${name}`).toBe(normalize(expected[name]));
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 120000);

test('Category/Extension writes only the properties, Manual/None both', () => {
	const model = plain(open(read('inherit', 'Inherit')));
	expect(generateEntity(model, 'Cat', { language: 'Swift', modelName: 'Inherit' }).map(file => file.name)).toEqual(['Cat+CoreDataProperties.swift']);
	const manual = plain(open(read('inherit', 'Inherit').replace('codeGenerationType="category"', '')));
	expect(generateEntity(manual, 'Cat', { language: 'Swift', modelName: 'Inherit' }).map(file => file.name)).toEqual(['Cat+CoreDataClass.swift', 'Cat+CoreDataProperties.swift']);
	expect(() => generateEntity(model, 'Nope', { language: 'Swift' })).toThrow();
});
