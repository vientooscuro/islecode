// Prints a compiled Core Data model (.mom) in the plain form lib/describe.js prints for the editor's model.
import CoreData

func yn(_ value: Bool) -> String { value ? "1" : "0" }

let types: [NSAttributeType: String] = [
    .undefinedAttributeType: "undefined", .integer16AttributeType: "integer16", .integer32AttributeType: "integer32",
    .integer64AttributeType: "integer64", .decimalAttributeType: "decimal", .doubleAttributeType: "double",
    .floatAttributeType: "float", .stringAttributeType: "string", .booleanAttributeType: "boolean",
    .dateAttributeType: "date", .binaryDataAttributeType: "binary", .UUIDAttributeType: "uuid", .URIAttributeType: "uri",
    .transformableAttributeType: "transformable", .objectIDAttributeType: "objectID", .compositeAttributeType: "composite",
]
let rules: [NSDeleteRule: String] = [.noActionDeleteRule: "noAction", .nullifyDeleteRule: "nullify", .cascadeDeleteRule: "cascade", .denyDeleteRule: "deny"]

func defaultText(_ attribute: NSAttributeDescription) -> String? {
    guard let value = attribute.defaultValue else { return nil }
    if let text = value as? String { return text }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

guard CommandLine.arguments.count == 2, let model = NSManagedObjectModel(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])) else {
    FileHandle.standardError.write(Data("cannot load the model\n".utf8))
    exit(1)
}
var out: [String] = []
for entity in model.entities.sorted(by: { $0.name! < $1.name! }) {
    out.append("entity \(entity.name!) class=\(entity.managedObjectClassName ?? "-") parent=\(entity.superentity?.name ?? "-") abstract=\(yn(entity.isAbstract)) rid=\(entity.renamingIdentifier ?? "-")")
    for line in entity.uniquenessConstraints.map({ "  unique \($0.map { "\($0)" }.sorted().joined(separator: ","))" }).sorted() {
        out.append(line)
    }
    for property in entity.properties.sorted(by: { $0.name < $1.name }) {
        if let attribute = property as? NSAttributeDescription {
            var line = "  attr \(attribute.name) type=\(types[attribute.attributeType] ?? "?") optional=\(yn(attribute.isOptional)) transient=\(yn(attribute.isTransient)) rid=\(attribute.renamingIdentifier ?? "-")"
            if let text = defaultText(attribute) { line += " default=\(text)" }
            if let composite = attribute as? NSCompositeAttributeDescription {
                line += " elements=" + composite.elements.map { "\($0.name):\(types[$0.attributeType] ?? "?")" }.joined(separator: ",")
            }
            out.append(line)
        } else if let relationship = property as? NSRelationshipDescription {
            out.append("  rel \(relationship.name) -> \(relationship.destinationEntity?.name ?? "?") inverse=\(relationship.inverseRelationship?.name ?? "-") toMany=\(yn(relationship.isToMany)) min=\(relationship.minCount) max=\(relationship.maxCount) ordered=\(yn(relationship.isOrdered)) delete=\(rules[relationship.deleteRule] ?? "?") optional=\(yn(relationship.isOptional)) rid=\(relationship.renamingIdentifier ?? "-")")
        } else if let fetched = property as? NSFetchedPropertyDescription {
            out.append("  fetched \(fetched.name) entity=\(fetched.fetchRequest?.entityName ?? "-")")
        }
    }
}
for name in model.fetchRequestTemplatesByName.keys.sorted() {
    let request = model.fetchRequestTemplatesByName[name]!
    out.append("fetchRequest \(name) entity=\(request.entityName ?? "-")")
}
for name in model.configurations.sorted() {
    out.append("configuration \(name): \((model.entities(forConfigurationName: name) ?? []).map { $0.name! }.sorted().joined(separator: ","))")
}
print(out.joined(separator: "\n"))
