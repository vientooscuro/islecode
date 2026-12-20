// The Core ML Inspector's helper: one process per window, built on the user's Mac with the user's Xcode
// (lib/helper-build.js), spoken to over stdin and stdout in JSON lines (lib/helper.js):
//   request   {"id": 1, "method": "describe", "params": {...}}
//   response  {"id": 1, "result": {...}} or {"id": 1, "error": {"code": "...", "message": "..."}}
//   progress  {"id": 1, "progress": {...}}
//   cancel    {"method": "cancel", "params": {"id": 1}}
// Requests run one at a time on one queue, so a latency run is never measured next to other work. Cancel is read on
// the input thread and seen by the running request between iterations. End of input ends the process.
import CoreML
import Foundation

let helperVersion = 1

struct HelperError: Error {
    let code: String
    let message: String
}

final class Output {
    private let lock = NSLock()

    func send(_ object: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else {
            return
        }
        lock.lock()
        defer { lock.unlock() }
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
    }
}

final class Cancellation {
    private let lock = NSLock()
    private var ids = Set<Int>()

    func cancel(_ id: Int) {
        lock.lock()
        ids.insert(id)
        lock.unlock()
    }

    func isCancelled(_ id: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return ids.contains(id)
    }

    func finish(_ id: Int) {
        lock.lock()
        ids.remove(id)
        lock.unlock()
    }
}

let output = Output()
let cancellation = Cancellation()
let work = DispatchQueue(label: "coreml-inspector.work")

/// What a running request can report and check.
struct Context {
    let id: Int

    func progress(_ object: [String: Any]) {
        output.send(["id": id, "progress": object])
    }

    func checkCancelled() throws {
        if cancellation.isCancelled(id) {
            throw HelperError(code: "cancelled", message: "Cancelled.")
        }
    }
}

/// Runs async Core ML API from the work queue, which is not part of Swift's cooperative pool, so waiting cannot starve it.
func blocking<T>(_ body: @escaping () async throws -> T) throws -> T {
    let semaphore = DispatchSemaphore(value: 0)
    var result: Result<T, Error>!
    Task.detached {
        do {
            result = .success(try await body())
        } catch {
            result = .failure(error)
        }
        semaphore.signal()
    }
    semaphore.wait()
    return try result.get()
}

func computeUnits(_ name: String?) throws -> MLComputeUnits {
    switch name ?? "all" {
    case "all": return .all
    case "cpuOnly": return .cpuOnly
    case "cpuAndGPU": return .cpuAndGPU
    case "cpuAndNeuralEngine":
        if #available(macOS 13.0, *) {
            return .cpuAndNeuralEngine
        }
        throw HelperError(code: "unavailable", message: "CPU and Neural Engine needs macOS 13 or later.")
    default: throw HelperError(code: "bad-request", message: "Unknown compute units \(name ?? "").")
    }
}

func modelURL(_ params: [String: Any]) throws -> URL {
    guard let path = params["path"] as? String, !path.isEmpty else {
        throw HelperError(code: "bad-request", message: "No model path.")
    }
    return URL(fileURLWithPath: path)
}

/// Loads a compiled model, turning Core ML's error into the reason the page shows.
func loadModel(_ url: URL, units: MLComputeUnits) throws -> (MLModel, Double) {
    let configuration = MLModelConfiguration()
    configuration.computeUnits = units
    let start = DispatchTime.now().uptimeNanoseconds
    do {
        let model = try MLModel(contentsOf: url, configuration: configuration)
        return (model, Double(DispatchTime.now().uptimeNanoseconds - start) / 1e6)
    } catch {
        throw HelperError(code: "load-failed", message: describeError(error))
    }
}

func describeError(_ error: Error) -> String {
    if let error = error as? HelperError {
        return error.message
    }
    let ns = error as NSError
    var text = ns.localizedDescription
    if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError, !text.contains(underlying.localizedDescription) {
        text += " (\(underlying.localizedDescription))"
    }
    return text
}

func handle(method: String, params: [String: Any], context: Context) throws -> [String: Any] {
    switch method {
    case "ping":
        var plan = false
        if #available(macOS 14.4, *) {
            plan = true
        }
        let os = ProcessInfo.processInfo.operatingSystemVersion
        return [
            "version": helperVersion,
            "os": "\(os.majorVersion).\(os.minorVersion).\(os.patchVersion)",
            "computePlan": plan,
            "arch": machineArchitecture(),
        ]
    case "hash":
        return ["hash": try contentHash(try modelURL(params), context: context)]
    case "describe":
        let (model, loadMs) = try loadModel(try modelURL(params), units: try computeUnits(params["computeUnits"] as? String))
        return ["loadMs": loadMs, "description": describe(model.modelDescription)]
    case "computePlan":
        if #available(macOS 14.4, *) {
            return try computePlan(try modelURL(params), units: try computeUnits(params["computeUnits"] as? String), context: context)
        }
        throw HelperError(code: "unavailable", message: "The compute plan needs macOS 14.4 or later (MLComputePlan).")
    case "measure":
        return try measure(params, context: context)
    default:
        throw HelperError(code: "bad-request", message: "Unknown method \(method).")
    }
}

func machineArchitecture() -> String {
    #if arch(arm64)
    return "arm64"
    #else
    return "x86_64"
    #endif
}

func run(_ request: [String: Any]) {
    guard let id = request["id"] as? Int, let method = request["method"] as? String else {
        return
    }
    let context = Context(id: id)
    do {
        try context.checkCancelled()
        let result = try autoreleasepool { try handle(method: method, params: request["params"] as? [String: Any] ?? [:], context: context) }
        output.send(["id": id, "result": result])
    } catch let error as HelperError {
        output.send(["id": id, "error": ["code": error.code, "message": error.message]])
    } catch {
        output.send(["id": id, "error": ["code": "failed", "message": describeError(error)]])
    }
    cancellation.finish(id)
}

let reader = Thread {
    while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
              let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        else {
            continue
        }
        if request["method"] as? String == "cancel" {
            if let id = (request["params"] as? [String: Any])?["id"] as? Int {
                cancellation.cancel(id)
            }
            continue
        }
        work.async { run(request) }
    }
    // The extension host closed the pipe: finish nothing, leave.
    exit(0)
}
reader.start()
dispatchMain()
