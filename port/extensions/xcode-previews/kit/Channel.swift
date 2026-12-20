import Foundation

// The link to the editor: a unix socket in a folder only this user can open, authenticated by a random token the
// editor passes in the environment. Frames are [u32 big-endian length][u8 kind][payload]: kind 1 is a JSON object,
// kind 2 an image frame. The kit connects out; nothing listens inside the app.
final class Channel: @unchecked Sendable {
    static let maxPayload = 32 << 20

    private var descriptor: Int32 = -1
    private let writer = DispatchQueue(label: "rscode.preview.writer")
    var onMessage: (([String: Any]) -> Void)?
    var onClose: (() -> Void)?

    init?(path: String, token: String) {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else { Darwin.close(fd); return nil }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard connected == 0 else { Darwin.close(fd); return nil }
        var noSigPipe: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
        descriptor = fd
        send(["type": "hello", "token": token, "pid": Int(getpid())])
    }

    func start() {
        let fd = descriptor
        Thread.detachNewThread { [weak self] in
            while let message = Channel.read(fd) {
                if message.kind == 1, let object = (try? JSONSerialization.jsonObject(with: message.payload)) as? [String: Any] {
                    self?.onMessage?(object)
                }
            }
            self?.onClose?()
        }
    }

    func send(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        write(kind: 1, data)
    }

    func send(frame: Data) { write(kind: 2, frame) }

    private func write(kind: UInt8, _ payload: Data) {
        let fd = descriptor
        writer.async {
            var header = Data()
            header.append(contentsOf: withUnsafeBytes(of: UInt32(payload.count + 1).bigEndian) { Array($0) })
            header.append(kind)
            Channel.writeAll(fd, header + payload)
        }
    }

    func close() {
        shutdown(descriptor, SHUT_RDWR)
    }

    private static func writeAll(_ fd: Int32, _ data: Data) {
        data.withUnsafeBytes { raw in
            var offset = 0
            while offset < raw.count {
                let written = Darwin.write(fd, raw.baseAddress! + offset, raw.count - offset)
                if written <= 0 { return }
                offset += written
            }
        }
    }

    private static func readExactly(_ fd: Int32, _ count: Int) -> Data? {
        var data = Data(count: count)
        var offset = 0
        let ok = data.withUnsafeMutableBytes { raw -> Bool in
            while offset < count {
                let n = Darwin.read(fd, raw.baseAddress! + offset, count - offset)
                if n <= 0 { return false }
                offset += n
            }
            return true
        }
        return ok ? data : nil
    }

    private static func read(_ fd: Int32) -> (kind: UInt8, payload: Data)? {
        guard let header = readExactly(fd, 4) else { return nil }
        let length = Int(header.reduce(UInt32(0)) { $0 << 8 | UInt32($1) })
        guard length >= 1, length <= maxPayload + 1, let body = readExactly(fd, length) else { return nil }
        return (body[body.startIndex], body.dropFirst())
    }
}
