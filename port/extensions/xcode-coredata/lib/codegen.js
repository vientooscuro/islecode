'use strict';
// NSManagedObject subclasses for the entities whose code is written by hand (Manual/None, Category/Extension). The
// text means what `momc --action generate` writes for a Class Definition entity (test/codegen.test.ts compares the two
// after dropping comments and build-only aliases): the class, the fetchRequest, one property per attribute and
// relationship, and the accessors of to-many relationships.

const { classOf } = require('./codegen-names');

const yes = value => value === 'YES';
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const cap = name => name[0].toUpperCase() + name.slice(1);

const SWIFT_SCALARS = { 'Integer 16': 'Int16', 'Integer 32': 'Int32', 'Integer 64': 'Int64', 'Double': 'Double', 'Float': 'Float', 'Boolean': 'Bool' };
const SWIFT_OBJECTS = { 'Integer 16': 'NSNumber', 'Integer 32': 'NSNumber', 'Integer 64': 'NSNumber', 'Double': 'NSNumber', 'Float': 'NSNumber', 'Boolean': 'NSNumber', 'Decimal': 'NSDecimalNumber', 'String': 'String', 'Date': 'Date', 'Binary': 'Data', 'UUID': 'UUID', 'URI': 'URL', 'Object ID': 'NSManagedObjectID', 'Composite': '[String: Any]', 'Undefined': 'NSObject' };
const OBJC_SCALARS = { 'Integer 16': 'int16_t', 'Integer 32': 'int32_t', 'Integer 64': 'int64_t', 'Double': 'double', 'Float': 'float', 'Boolean': 'BOOL' };
const OBJC_OBJECTS = { 'Integer 16': 'NSNumber', 'Integer 32': 'NSNumber', 'Integer 64': 'NSNumber', 'Double': 'NSNumber', 'Float': 'NSNumber', 'Boolean': 'NSNumber', 'Decimal': 'NSDecimalNumber', 'String': 'NSString', 'Date': 'NSDate', 'Binary': 'NSData', 'UUID': 'NSUUID', 'URI': 'NSURL', 'Object ID': 'NSManagedObjectID', 'Undefined': 'NSObject' };
const OBJC_RETAIN = new Set(['Binary', 'Object ID', 'Undefined']);

const isScalar = a => Object.hasOwn(SWIFT_SCALARS, a.attributeType) && (a.usesScalarValueType ?? 'YES') === 'YES';

function swiftAttributeType(a) {
	if (isScalar(a)) {
		return SWIFT_SCALARS[a.attributeType];
	}
	if (a.attributeType === 'Transformable') {
		return `${a.customClassName && SAFE_TYPE.test(a.customClassName) ? a.customClassName : 'NSObject'}?`;
	}
	return `${SWIFT_OBJECTS[a.attributeType] ?? 'NSObject'}?`;
}

const destinationClass = (model, name) => {
	const entity = model.entities.find(item => item.name === name);
	const represented = entity?.attrs.representedClassName;
	return represented ? classOf(represented) : 'NSManagedObject';
};

// A model file is untrusted: a name that is not an identifier would end the comment or the declaration it is written into.
const SAFE_LABEL = /^[A-Za-z0-9_ .-]{1,80}$/;
const SAFE_TYPE = /^[A-Za-z_\[][A-Za-z0-9_.<>,:?\[\] ]{0,100}$/;
const header = (file, model) => `//\n//  ${file}\n//\n//  Generated from the Core Data model${model && SAFE_LABEL.test(model) ? ` ${model}` : ''}.\n//\n`;

function checkNames(entity, model) {
	const names = [entity.name, classOf(entity.attrs.representedClassName ?? ''), ...entity.attributes.map(item => item.name), ...entity.relationships.map(item => item.name)];
	for (const relationship of entity.relationships) {
		names.push(classOf(model.entities.find(item => item.name === relationship.attrs.destinationEntity)?.attrs.representedClassName ?? 'NSManagedObject'));
	}
	if (entity.attrs.parentEntity) {
		names.push(classOf(model.entities.find(item => item.name === entity.attrs.parentEntity)?.attrs.representedClassName ?? 'NSManagedObject'));
	}
	const bad = names.find(name => !IDENTIFIER.test(name));
	if (bad !== undefined) {
		throw new Error(`"${bad.slice(0, 40)}" is not a name Swift or Objective-C can declare; fix it in the model first.`);
	}
}

function swiftProperties(model, entity, modelName) {
	const className = classOf(entity.attrs.representedClassName);
	const lines = [header(`${className}+CoreDataProperties.swift`, modelName), 'import Foundation', 'import CoreData', '', '', `extension ${className} {`, '', '    @nonobjc public class func fetchRequest() -> NSFetchRequest<' + className + '> {', `        return NSFetchRequest<${className}>(entityName: "${entity.name}")`, '    }', ''];
	for (const attribute of entity.attributes) {
		lines.push(`    @NSManaged public var ${attribute.name}: ${swiftAttributeType(attribute.attrs)}`);
	}
	for (const relationship of entity.relationships) {
		const target = destinationClass(model, relationship.attrs.destinationEntity);
		const collection = yes(relationship.attrs.toMany) ? (yes(relationship.attrs.ordered) ? 'NSOrderedSet' : 'NSSet') : target;
		lines.push(`    @NSManaged public var ${relationship.name}: ${collection}?`);
	}
	lines.push('', '}');
	for (const relationship of entity.relationships.filter(item => yes(item.attrs.toMany))) {
		const name = relationship.name;
		const Name = cap(name);
		const target = destinationClass(model, relationship.attrs.destinationEntity);
		lines.push('', `// MARK: Generated accessors for ${name}`, `extension ${className} {`, '');
		if (yes(relationship.attrs.ordered)) {
			lines.push(
				`    @objc(insertObject:in${Name}AtIndex:)`, `    @NSManaged public func insertInto${Name}(_ value: ${target}, at idx: Int)`, '',
				`    @objc(removeObjectFrom${Name}AtIndex:)`, `    @NSManaged public func removeFrom${Name}(at idx: Int)`, '',
				`    @objc(insert${Name}:atIndexes:)`, `    @NSManaged public func insertInto${Name}(_ values: [${target}], at indexes: NSIndexSet)`, '',
				`    @objc(remove${Name}AtIndexes:)`, `    @NSManaged public func removeFrom${Name}(at indexes: NSIndexSet)`, '',
				`    @objc(replaceObjectIn${Name}AtIndex:withObject:)`, `    @NSManaged public func replace${Name}(at idx: Int, with value: ${target})`, '',
				`    @objc(replace${Name}AtIndexes:with${Name}:)`, `    @NSManaged public func replace${Name}(at indexes: NSIndexSet, with values: [${target}])`, '',
			);
		}
		const set = yes(relationship.attrs.ordered) ? 'NSOrderedSet' : 'NSSet';
		lines.push(
			`    @objc(add${Name}Object:)`, `    @NSManaged public func addTo${Name}(_ value: ${target})`, '',
			`    @objc(remove${Name}Object:)`, `    @NSManaged public func removeFrom${Name}(_ value: ${target})`, '',
			`    @objc(add${Name}:)`, `    @NSManaged public func addTo${Name}(_ values: ${set})`, '',
			`    @objc(remove${Name}:)`, `    @NSManaged public func removeFrom${Name}(_ values: ${set})`, '', '}',
		);
	}
	return `${lines.join('\n')}\n`;
}

function swiftClass(entity, modelName) {
	const className = classOf(entity.attrs.representedClassName);
	const parent = entity.attrs.parentEntity;
	return `${[header(`${className}+CoreDataClass.swift`, modelName), 'import Foundation', 'import CoreData', '', `@objc(${className})`, `public class ${className}: ${parent ? '<PARENT>' : 'NSManagedObject'} {`, '', '}'].join('\n')}\n`;
}

function objcAttribute(a, name) {
	if (isScalar(a)) {
		return `@property (nonatomic) ${OBJC_SCALARS[a.attributeType]} ${name};`;
	}
	const readonly = yes(a.derived) ? 'readonly, ' : '';
	if (a.attributeType === 'Transformable') {
		const custom = a.customClassName && IDENTIFIER.test(a.customClassName) ? a.customClassName : undefined;
		return custom ? `@property (nullable, ${readonly}nonatomic, retain) ${custom} *${name};` : `@property (nullable, ${readonly}nonatomic, retain) id ${name};`;
	}
	if (a.attributeType === 'Composite') {
		return `@property (nullable, ${readonly}nonatomic, copy) NSDictionary <NSString *, id> *${name};`;
	}
	const kind = OBJC_RETAIN.has(a.attributeType) ? 'retain' : 'copy';
	return `@property (nullable, ${readonly}nonatomic, ${kind}) ${OBJC_OBJECTS[a.attributeType] ?? 'NSObject'} *${name};`;
}

function objcClass(model, entity, modelName) {
	const className = classOf(entity.attrs.representedClassName);
	const parentName = entity.attrs.parentEntity;
	const parent = parentName ? destinationClass(model, parentName) : undefined;
	const forward = [];
	const add = name => {
		if (name !== className && name !== parent && !forward.includes(name) && IDENTIFIER.test(name)) {
			forward.push(name);
		}
	};
	for (const relationship of entity.relationships) {
		add(destinationClass(model, relationship.attrs.destinationEntity));
	}
	for (const attribute of entity.attributes) {
		if (attribute.attrs.attributeType === 'Transformable' && attribute.attrs.customClassName && IDENTIFIER.test(attribute.attrs.customClassName) && !/^NS/.test(attribute.attrs.customClassName)) {
			add(attribute.attrs.customClassName);
		}
	}
	const header_ = [header(`${className}+CoreDataClass.h`, modelName), '#import <Foundation/Foundation.h>', ...(parent ? [`#import "${parent}+CoreDataClass.h"`] : ['#import <CoreData/CoreData.h>']), ''];
	if (forward.length > 0) {
		header_.push(`@class ${forward.join(', ')};`, '');
	}
	header_.push('NS_ASSUME_NONNULL_BEGIN', '', `@interface ${className} : ${parent ?? 'NSManagedObject'}`, '', '@end', '', 'NS_ASSUME_NONNULL_END', '', `#import "${className}+CoreDataProperties.h"`);
	const source = [header(`${className}+CoreDataClass.m`, modelName), `#import "${className}+CoreDataClass.h"`, '', `@implementation ${className}`, '', '@end'];
	return { header: `${header_.join('\n')}\n`, source: `${source.join('\n')}\n` };
}

function objcProperties(model, entity, modelName) {
	const className = classOf(entity.attrs.representedClassName);
	const h = [header(`${className}+CoreDataProperties.h`, modelName), `#import "${className}+CoreDataClass.h"`, '', '', 'NS_ASSUME_NONNULL_BEGIN', '', `@interface ${className} (CoreDataProperties)`, '', `+ (NSFetchRequest<${className} *> *)fetchRequest${model.entities.some(item => item.attrs.parentEntity === entity.name) ? ';' : ' NS_SWIFT_NAME(fetchRequest());'}`, ''];
	for (const attribute of entity.attributes) {
		h.push(objcAttribute(attribute.attrs, attribute.name));
	}
	for (const relationship of entity.relationships) {
		const target = destinationClass(model, relationship.attrs.destinationEntity);
		if (yes(relationship.attrs.toMany)) {
			h.push(`@property (nullable, nonatomic, retain) ${yes(relationship.attrs.ordered) ? 'NSOrderedSet' : 'NSSet'}<${target} *> *${relationship.name};`);
		} else {
			h.push(`@property (nullable, nonatomic, retain) ${target} *${relationship.name};`);
		}
	}
	h.push('', '@end');
	const many = entity.relationships.filter(item => yes(item.attrs.toMany));
	if (many.length > 0) {
		h.push('', `@interface ${className} (CoreDataGeneratedAccessors)`, '');
		many.forEach((relationship, position) => {
			const Name = cap(relationship.name);
			const target = destinationClass(model, relationship.attrs.destinationEntity);
			const ordered = yes(relationship.attrs.ordered);
			const set = `${ordered ? 'NSOrderedSet' : 'NSSet'}<${target} *>`;
			if (position > 0) {
				h.push('');
			}
			if (ordered) {
				h.push(
					`- (void)insertObject:(${target} *)value in${Name}AtIndex:(NSUInteger)idx;`, `- (void)removeObjectFrom${Name}AtIndex:(NSUInteger)idx;`,
					`- (void)insert${Name}:(NSArray<${target} *> *)value atIndexes:(NSIndexSet *)indexes;`, `- (void)remove${Name}AtIndexes:(NSIndexSet *)indexes;`,
					`- (void)replaceObjectIn${Name}AtIndex:(NSUInteger)idx withObject:(${target} *)value;`, `- (void)replace${Name}AtIndexes:(NSIndexSet *)indexes with${Name}:(NSArray<${target} *> *)values;`,
				);
			}
			h.push(`- (void)add${Name}Object:(${target} *)value;`, `- (void)remove${Name}Object:(${target} *)value;`, `- (void)add${Name}:(${set} *)values;`, `- (void)remove${Name}:(${set} *)values;`);
		});
		h.push('', '@end');
	}
	h.push('', 'NS_ASSUME_NONNULL_END');
	const m = [header(`${className}+CoreDataProperties.m`, modelName), `#import "${className}+CoreDataProperties.h"`, '', `@implementation ${className} (CoreDataProperties)`, '', `+ (NSFetchRequest<${className} *> *)fetchRequest {`, `\treturn [NSFetchRequest fetchRequestWithEntityName:@"${entity.name}"];`, '}', ''];
	for (const attribute of entity.attributes) {
		m.push(`@dynamic ${attribute.name};`);
	}
	for (const relationship of entity.relationships) {
		m.push(`@dynamic ${relationship.name};`);
	}
	m.push('', '@end');
	return { header: `${h.join('\n')}\n`, source: `${m.join('\n')}\n` };
}

const KIND = { class: 'Class Definition', category: 'Category/Extension', none: 'Manual/None' };

/** The entities `Create NSManagedObject Subclass` offers: those with a class name whose code is not built from the model. */
const generatable = model => model.entities.filter(entity => entity.attrs.representedClassName && classOf(entity.attrs.representedClassName) !== '' && IDENTIFIER.test(classOf(entity.attrs.representedClassName)));

/**
 * Files of one entity: Manual/None gets the class and its properties, Category/Extension only the properties (the class
 * is the person's own). `modelName` goes into the header comment.
 */
function generateEntity(model, name, { language, modelName, parts }) {
	const entity = model.entities.find(item => item.name === name);
	if (!entity || !entity.attrs.representedClassName) {
		throw new Error(`"${name}" has no class name.`);
	}
	const className = classOf(entity.attrs.representedClassName);
	if (!IDENTIFIER.test(className)) {
		throw new Error(`"${className}" is not a class name.`);
	}
	checkNames(entity, model);
	const kind = entity.attrs.codeGenerationType ?? 'none';
	const withClass = parts ? parts === 'both' : kind !== 'category';
	if (language === 'Objective-C') {
		const files = [];
		if (withClass) {
			const klass = objcClass(model, entity, modelName);
			files.push({ name: `${className}+CoreDataClass.h`, text: klass.header }, { name: `${className}+CoreDataClass.m`, text: klass.source });
		}
		const properties = objcProperties(model, entity, modelName);
		files.push({ name: `${className}+CoreDataProperties.h`, text: properties.header }, { name: `${className}+CoreDataProperties.m`, text: properties.source });
		return files;
	}
	const files = [];
	if (withClass) {
		const parentName = entity.attrs.parentEntity;
		files.push({ name: `${className}+CoreDataClass.swift`, text: swiftClass(entity, modelName).replace('<PARENT>', parentName ? destinationClass(model, parentName) : 'NSManagedObject') });
	}
	files.push({ name: `${className}+CoreDataProperties.swift`, text: swiftProperties(model, entity, modelName) });
	return files;
}

module.exports = { generateEntity, generatable, KIND };
