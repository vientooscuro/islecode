// The content hash that names a compiled copy in the cache: SHA-256 over each file's path relative to the model,
// its size and its bytes, files in path order. Read in 1 MB chunks, so a large model costs time here, not memory.
import CryptoKit
import Foundation

func contentHash(_ url: URL, context: Context) throws -> String {
    var hasher = SHA256()
    let manager = FileManager.default
    var isDirectory: ObjCBool = false
    guard manager.fileExists(atPath: url.path, isDirectory: &isDirectory) else {
        throw HelperError(code: "not-found", message: "\(url.path) does not exist.")
    }
    var files: [(String, URL)] = []
    if isDirectory.boolValue {
        let base = url.standardizedFileURL.path
        guard let walker = manager.enumerator(at: url, includingPropertiesForKeys: [.isRegularFileKey], options: []) else {
            throw HelperError(code: "not-found", message: "\(url.path) cannot be read.")
        }
        for case let file as URL in walker {
            guard (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
            let path = file.standardizedFileURL.path
            files.append((path.hasPrefix(base) ? String(path.dropFirst(base.count)) : path, file))
        }
        files.sort { $0.0 < $1.0 }
    } else {
        files = [(url.lastPathComponent, url)]
    }
    for (relative, file) in files {
        try context.checkCancelled()
        guard let handle = try? FileHandle(forReadingFrom: file) else { continue }
        defer { try? handle.close() }
        let size = (try? manager.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.uint64Value ?? 0
        hasher.update(data: Data(relative.utf8))
        hasher.update(data: Data([0]))
        withUnsafeBytes(of: size.littleEndian) { hasher.update(bufferPointer: $0) }
        while true {
            let chunk = try autoreleasepool { try handle.read(upToCount: 1 << 20) }
            guard let chunk, !chunk.isEmpty else { break }
            hasher.update(data: chunk)
        }
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
}
