import Foundation

struct HelperError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

struct Cancelled: Error {}

/// One request's cancellation flag, read by the loops of its work between bands and frames.
final class Job {
    let id: Int
    private let lock = NSLock()
    private var flag = false
    init(id: Int) { self.id = id }
    var cancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return flag
    }
    func cancel() {
        lock.lock()
        flag = true
        lock.unlock()
    }
    func check() throws {
        if cancelled { throw Cancelled() }
    }
}

/// JSON numbers cannot be infinite or NaN: those become null.
func number(_ value: Double?) -> Any {
    guard let value, value.isFinite else { return NSNull() }
    return value
}

final class Output {
    private let lock = NSLock()
    func send(_ object: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
        data.append(0x0A)
        lock.lock()
        data.withUnsafeBytes { bytes in
            _ = fwrite(bytes.baseAddress, 1, bytes.count, stdout)
        }
        fflush(stdout)
        lock.unlock()
    }
}

final class Server {
    let output = Output()
    let store = Store()
    /// Opening, previews, regions, probes and frames: what the viewer waits for.
    private let interactive = DispatchQueue(label: "render-compare.interactive", qos: .userInitiated)
    /// Metrics of a pair, a folder's pairs and a video: long work beside the viewer's. Not .utility: its
    /// concurrentPerform would run on the efficiency cores, 3 to 4 times slower, while the user waits for the numbers.
    private let batch = DispatchQueue(label: "render-compare.batch", qos: .userInitiated)
    private let lock = NSLock()
    private var jobs: [Int: Job] = [:]

    func run() -> Never {
        output.send(["ready": true, "protocol": 1])
        while let line = readLine(strippingNewline: true) {
            guard let data = line.data(using: .utf8),
                  let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let op = request["op"] as? String else { continue }
            if op == "cancel" {
                if let target = request["target"] as? Int {
                    lock.lock()
                    jobs[target]?.cancel()
                    lock.unlock()
                }
                continue
            }
            guard let id = request["id"] as? Int else { continue }
            let job = Job(id: id)
            lock.lock()
            jobs[id] = job
            lock.unlock()
            let queue = ["metrics", "compareFiles", "videoMetrics"].contains(op) ? batch : interactive
            queue.async { self.handle(op: op, request: request, job: job) }
        }
        exit(0)
    }

    private func handle(op: String, request: [String: Any], job: Job) {
        defer {
            lock.lock()
            jobs[job.id] = nil
            lock.unlock()
        }
        do {
            try job.check()
            let result = try autoreleasepool { try perform(op: op, request: request, job: job) }
            output.send(["id": job.id, "result": result])
        } catch is Cancelled {
            output.send(["id": job.id, "error": "Cancelled", "cancelled": true])
        } catch let error as HelperError {
            output.send(["id": job.id, "error": error.message])
        } catch {
            output.send(["id": job.id, "error": String(describing: error)])
        }
    }

    private func perform(op: String, request: [String: Any], job: Job) throws -> [String: Any] {
        let progress: ([String: Any]) -> Void = { [output] value in output.send(["id": job.id, "progress": value]) }
        switch op {
        case "openPair":
            return try store.openPair(a: string(request, "a"), b: string(request, "b"), imageIOOnly: request["decoder"] as? String == "imageio", job: job)
        case "metrics":
            let (a, b) = try (store.raster(int(request, "a")), store.raster(int(request, "b")))
            return try imageMetrics(a, b, threshold: float(request, "threshold"), job: job)
        case "compareFiles":
            return try store.compareFiles(a: string(request, "a"), b: string(request, "b"), threshold: float(request, "threshold"), job: job)
        case "preview":
            return try encodeScaled(store.raster(int(request, "doc")), scale: double(request, "scale"))
        case "region":
            return try encodeRegion(store.raster(int(request, "doc")), x: int(request, "x"), y: int(request, "y"), width: int(request, "w"), height: int(request, "h"), level: int(request, "level"))
        case "probe":
            let docs = (request["docs"] as? [Int]) ?? []
            let x = try int(request, "x"), y = try int(request, "y")
            return ["x": x, "y": y, "values": docs.map { doc -> Any in (try? store.raster(doc).probe(x: x, y: y)) ?? NSNull() }]
        case "close":
            for doc in (request["docs"] as? [Int]) ?? [] { store.close(doc) }
            return [:]
        case "videoInfo":
            return try store.videoInfo(path: string(request, "path")).json
        case "frame":
            return try store.frame(path: string(request, "path"), index: int(request, "index"), scale: double(request, "scale"))
        case "videoMetrics":
            let pairs = ((request["pairs"] as? [[Int]]) ?? []).filter { $0.count == 2 }
            return try videoMetrics(a: store.videoInfo(path: string(request, "a")), b: store.videoInfo(path: string(request, "b")), pairs: pairs, start: (request["start"] as? Int) ?? 0, threshold: float(request, "threshold"), job: job, progress: progress)
        default:
            throw HelperError("Unknown request \(op).")
        }
    }
}

private func string(_ request: [String: Any], _ key: String) throws -> String {
    guard let value = request[key] as? String, !value.isEmpty else { throw HelperError("Missing \(key).") }
    return value
}

private func int(_ request: [String: Any], _ key: String) throws -> Int {
    guard let value = request[key] as? NSNumber else { throw HelperError("Missing \(key).") }
    return value.intValue
}

private func double(_ request: [String: Any], _ key: String) throws -> Double {
    guard let value = request[key] as? NSNumber, value.doubleValue.isFinite else { throw HelperError("Missing \(key).") }
    return value.doubleValue
}

private func float(_ request: [String: Any], _ key: String) throws -> Float {
    Float(try double(request, key))
}
