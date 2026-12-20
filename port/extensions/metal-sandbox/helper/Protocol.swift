import Foundation

enum Output {
    private static let lock = NSLock()

    static func send(_ object: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
        data.append(0x0A)
        lock.lock()
        FileHandle.standardOutput.write(data)
        lock.unlock()
    }
}

final class Cancellation {
    static let shared = Cancellation()
    private let lock = NSLock()
    private var cancelled = Set<Int>()

    func cancel(_ id: Int) {
        lock.lock()
        cancelled.insert(id)
        lock.unlock()
    }

    func isCancelled(_ id: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelled.contains(id)
    }

    func finish(_ id: Int) {
        lock.lock()
        cancelled.remove(id)
        lock.unlock()
    }
}

struct SandboxError: Error {
    let stage: String
    let message: String
}

struct Cancelled: Error {}

func number(_ value: Any?) -> Double? {
    if let value = value as? NSNumber { return value.doubleValue }
    if let value = value as? Bool { return value ? 1 : 0 }
    return nil
}

/// A scalar, vector or matrix value as its components: a number, a boolean or an array of them.
func components(_ value: Any?) -> [Double] {
    if let array = value as? [Any] { return array.map { number($0) ?? 0 } }
    if let single = number(value) { return [single] }
    return []
}
