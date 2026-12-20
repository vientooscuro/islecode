// Asks Core Data whether a lightweight migration works between two compiled models (.mom): it saves one object per
// concrete entity in a throwaway SQLite store of the source model, then opens that store with the destination model and
// automatic migration with an inferred mapping, as an app would. Prints "result: yes|no", "data: yes|no" and a message.
import CoreData
import Foundation

func fail(_ text: String) -> Never {
    print("result: error\nmessage: \(text)")
    exit(2)
}

guard CommandLine.arguments.count == 3,
      let source = NSManagedObjectModel(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])),
      let destination = NSManagedObjectModel(contentsOf: URL(fileURLWithPath: CommandLine.arguments[2])) else { fail("cannot load the models") }

let folder = FileManager.default.temporaryDirectory.appendingPathComponent("coredata-migrate-\(UUID().uuidString)")
try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: folder) }
let store = folder.appendingPathComponent("store.sqlite")

func sample(_ type: NSAttributeType) -> Any? {
    switch type {
    case .stringAttributeType: return "x"
    case .integer16AttributeType, .integer32AttributeType, .integer64AttributeType: return 1
    case .doubleAttributeType, .floatAttributeType: return 1.5
    case .decimalAttributeType: return NSDecimalNumber(value: 1)
    case .booleanAttributeType: return true
    case .dateAttributeType: return Date(timeIntervalSince1970: 0)
    case .binaryDataAttributeType: return Data([1, 2, 3])
    case .UUIDAttributeType: return UUID()
    case .URIAttributeType: return URL(string: "https://example.com")
    default: return nil
    }
}

var withData = false
do {
    let coordinator = NSPersistentStoreCoordinator(managedObjectModel: source)
    let persistent = try coordinator.addPersistentStore(ofType: NSSQLiteStoreType, configurationName: nil, at: store, options: nil)
    let context = NSManagedObjectContext(concurrencyType: .privateQueueConcurrencyType)
    context.persistentStoreCoordinator = coordinator
    var saved = false
    context.performAndWait {
        for entity in source.entities where !entity.isAbstract {
            let object = NSEntityDescription.insertNewObject(forEntityName: entity.name!, into: context)
            for (name, attribute) in entity.attributesByName where !attribute.isOptional && !attribute.isTransient && attribute.defaultValue == nil {
                if let value = sample(attribute.attributeType) { object.setValue(value, forKey: name) }
            }
        }
        do { try context.save(); saved = true } catch { context.reset() }
    }
    withData = saved
    try coordinator.remove(persistent)
} catch {
    fail("cannot create a store with the source model: \(error.localizedDescription)")
}

do {
    let coordinator = NSPersistentStoreCoordinator(managedObjectModel: destination)
    let options: [String: Any] = [NSMigratePersistentStoresAutomaticallyOption: true, NSInferMappingModelAutomaticallyOption: true]
    _ = try coordinator.addPersistentStore(ofType: NSSQLiteStoreType, configurationName: nil, at: store, options: options)
    print("result: yes\ndata: \(withData ? "yes" : "no")")
} catch {
    // The cause sits one level down: which entity and property, and why no mapping can be inferred.
    let info = (error as NSError).userInfo
    var message = info[NSLocalizedFailureReasonErrorKey] as? String ?? error.localizedDescription
    if let underlying = info[NSUnderlyingErrorKey] as? NSError {
        let parts = ["entity", "property", "reason"].compactMap { key in (underlying.userInfo[key] as? String).map { "\(key): \($0)" } }
        if !parts.isEmpty { message = parts.joined(separator: ", ") }
    }
    print("result: no\ndata: \(withData ? "yes" : "no")\nmessage: \(message.replacingOccurrences(of: "\n", with: " "))")
}
