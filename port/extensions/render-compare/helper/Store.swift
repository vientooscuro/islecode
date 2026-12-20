import AVFoundation
import Foundation

/// The pictures the viewer has open, by number, and what the helper knows of the videos it has read.
final class Store {
    private let lock = NSLock()
    private var rasters: [Int: Raster] = [:]
    private var next = 1
    private var videos: [String: (Date, VideoInfo)] = [:]
    private var generators: [String: AVAssetImageGenerator] = [:]

    private func add(_ raster: Raster) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let doc = next
        next += 1
        rasters[doc] = raster
        return doc
    }

    func raster(_ doc: Int) throws -> Raster {
        lock.lock()
        defer { lock.unlock() }
        guard let raster = rasters[doc] else { throw HelperError("The picture is closed.") }
        return raster
    }

    func close(_ doc: Int) {
        lock.lock()
        rasters[doc] = nil
        lock.unlock()
    }

    func openPair(a: String, b: String, imageIOOnly: Bool, job: Job) throws -> [String: Any] {
        let (rasterA, rasterB, infoA, infoB, notes) = try decodePair(a: a, b: b, imageIOOnly: imageIOOnly, job: job)
        var sideA = infoA, sideB = infoB
        sideA["doc"] = add(rasterA)
        sideB["doc"] = add(rasterB)
        return ["a": sideA, "b": sideB, "notes": notes]
    }

    /// A folder's pair: decoded, measured and released in one request.
    func compareFiles(a: String, b: String, threshold: Float, job: Job) throws -> [String: Any] {
        let (rasterA, rasterB, infoA, infoB, notes) = try decodePair(a: a, b: b, job: job)
        try job.check()
        var result = try imageMetrics(rasterA, rasterB, threshold: threshold, job: job)
        result["infoA"] = infoA
        result["infoB"] = infoB
        result["notes"] = notes
        return result
    }

    func videoInfo(path: String) throws -> VideoInfo {
        let modified = (try? FileManager.default.attributesOfItem(atPath: path)[.modificationDate] as? Date) ?? .distantPast
        lock.lock()
        if let (date, info) = videos[path], date == modified {
            lock.unlock()
            return info
        }
        lock.unlock()
        let info = try VideoInfo(path: path)
        lock.lock()
        videos[path] = (modified, info)
        generators[path] = nil
        lock.unlock()
        return info
    }

    func frame(path: String, index: Int, scale: Double) throws -> [String: Any] {
        let info = try videoInfo(path: path)
        lock.lock()
        let generator = generators[path] ?? makeGenerator(path: path)
        generators[path] = generator
        lock.unlock()
        let raster = try decodeFrame(generator, info: info, index: index)
        var result = try encodeScaled(raster, scale: scale)
        result["doc"] = add(raster)
        result["index"] = index
        result["time"] = info.seconds[index]
        result["fullWidth"] = raster.width
        result["fullHeight"] = raster.height
        return result
    }
}
