import Foundation
import MachO

// Reads the protocol conformance records of the loaded images (the Swift ABI: include/swift/ABI/Metadata.h) and
// returns the types that conform to PreviewRegistry (#Preview) or PreviewProvider. The idea is EmergeTools'
// SnapshotPreviews (ConformanceLookup.swift); the layout is the ABI's.
struct ConformanceRecord {
    let protocolDescriptor: Int32
    let nominalTypeDescriptor: Int32
    let witnessTable: Int32
    let flags: UInt32
}

struct ContextDescriptor {
    let flags: UInt32
    let parent: Int32
    let name: Int32
    let accessFunction: Int32
}

struct ProtocolDescriptor {
    let flags: UInt32
    let parent: Int32
    let name: Int32
}

struct FoundType {
    let name: String
    let image: String
    let proto: String
    let metadata: Any.Type
}

private func relative(_ base: UnsafeRawPointer, _ offset: Int32) -> UnsafeRawPointer { base + Int(offset) }

private func typeName(_ descriptor: UnsafePointer<ContextDescriptor>, depth: Int = 0) -> String? {
    guard depth < 32 else { return nil }
    let raw = UnsafeRawPointer(descriptor)
    var parentName: String?
    if descriptor.pointee.parent != 0 {
        // The low bit marks an indirect reference: not a plain context.
        guard descriptor.pointee.parent & 1 == 0 else { return nil }
        let parent = relative(raw + MemoryLayout<ContextDescriptor>.offset(of: \.parent)!, descriptor.pointee.parent)
        parentName = typeName(parent.assumingMemoryBound(to: ContextDescriptor.self), depth: depth + 1)
    }
    switch descriptor.pointee.flags & 0x1F {
    case 0, 16, 17, 18:
        let name = String(cString: relative(raw + MemoryLayout<ContextDescriptor>.offset(of: \.name)!, descriptor.pointee.name).assumingMemoryBound(to: CChar.self))
        return parentName.map { "\($0).\(name)" } ?? name
    default:
        return parentName
    }
}

// SwiftUI's PreviewProvider is public API and DeveloperToolsSupport's PreviewRegistry is what #Preview expands to.
private let protocols: Set<String> = ["PreviewProvider", "PreviewRegistry"]

func findPreviewTypes() -> [FoundType] {
    var found: [FoundType] = []
    for index in 0..<_dyld_image_count() {
        guard let header = _dyld_get_image_header(index) else { continue }
        let header64 = UnsafeRawPointer(header).assumingMemoryBound(to: mach_header_64.self)
        // System images in the dyld cache hold no previews of the project.
        guard header64.pointee.flags & UInt32(MH_DYLIB_IN_CACHE) == 0 else { continue }
        let image = String(cString: _dyld_get_image_name(index))
        guard !image.contains(".simruntime"), !image.contains(".platform"), !image.hasPrefix("/usr/lib/"), !image.hasPrefix("/System/Library/") else { continue }
        var size: UInt = 0
        guard let data = getsectiondata(header64, "__TEXT", "__swift5_proto", &size) else { continue }
        var entry = UnsafeRawPointer(data).assumingMemoryBound(to: Int32.self)
        for _ in 0..<Int(size) / MemoryLayout<Int32>.size {
            defer { entry = entry.successor() }
            let record = (UnsafeRawPointer(entry) + Int(entry.pointee)).assumingMemoryBound(to: ConformanceRecord.self)
            // Direct type descriptor only (kind 0 in bits 3...5).
            guard (record.pointee.flags >> 3) & 0x7 == 0, record.pointee.protocolDescriptor & 1 == 1 else { continue }
            let slot = relative(UnsafeRawPointer(record), record.pointee.protocolDescriptor & ~1)
            let address = slot.load(as: UInt.self)
            // Zero when the protocol does not exist on this OS.
            guard address != 0, let protocolPointer = UnsafeRawPointer(bitPattern: address) else { continue }
            let protocolDescriptor = protocolPointer.load(as: ProtocolDescriptor.self)
            let protocolName = String(cString: relative(protocolPointer + MemoryLayout<ProtocolDescriptor>.offset(of: \.name)!, protocolDescriptor.name).assumingMemoryBound(to: CChar.self))
            guard protocols.contains(protocolName) else { continue }
            let typePointer = relative(UnsafeRawPointer(record) + MemoryLayout<ConformanceRecord>.offset(of: \.nominalTypeDescriptor)!, record.pointee.nominalTypeDescriptor)
            let descriptor = typePointer.assumingMemoryBound(to: ContextDescriptor.self)
            guard [16, 17, 18].contains(descriptor.pointee.flags & 0x1F), let name = typeName(descriptor) else { continue }
            guard descriptor.pointee.accessFunction != 0, descriptor.pointee.flags & 0x80 == 0 else { continue }
            let access = relative(typePointer + MemoryLayout<ContextDescriptor>.offset(of: \.accessFunction)!, descriptor.pointee.accessFunction)
            let function = unsafeBitCast(access, to: (@convention(c) (UInt) -> UnsafeRawPointer).self)
            // The access function returns a metadata response; the first word is the metadata pointer.
            let metadata = unsafeBitCast(function(0), to: Any.Type.self)
            found.append(FoundType(name: name, image: image, proto: protocolName, metadata: metadata))
        }
    }
    return found
}
