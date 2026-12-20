import AVFoundation
import CoreMedia
import Foundation

/// A video's first video track: its frames' presentation times in order, and what the format description says.
final class VideoInfo {
    let path: String
    let width: Int
    let height: Int
    let times: [CMTime]
    let seconds: [Double]
    let json: [String: Any]

    init(path: String) throws {
        self.path = path
        let asset = AVURLAsset(url: URL(fileURLWithPath: path))
        guard let track = asset.tracks(withMediaType: .video).first else { throw HelperError("\((path as NSString).lastPathComponent) has no video track.") }
        let reader: AVAssetReader
        do { reader = try AVAssetReader(asset: asset) } catch { throw HelperError("\((path as NSString).lastPathComponent) cannot be read: \(error.localizedDescription)") }
        // Compressed samples, no decoding: only their presentation times.
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
        output.alwaysCopiesSampleData = false
        reader.add(output)
        guard reader.startReading() else { throw HelperError("\((path as NSString).lastPathComponent) cannot be read: \(reader.error?.localizedDescription ?? "unknown error")") }
        var times: [CMTime] = []
        while let sample = output.copyNextSampleBuffer() {
            let count = CMSampleBufferGetNumSamples(sample)
            guard count > 0 else { continue }
            if count == 1 {
                let time = CMSampleBufferGetPresentationTimeStamp(sample)
                if time.isValid { times.append(time) }
            } else {
                var timings = [CMSampleTimingInfo](repeating: CMSampleTimingInfo(), count: count)
                CMSampleBufferGetSampleTimingInfoArray(sample, entryCount: count, arrayToFill: &timings, entriesNeededOut: nil)
                times += timings.map(\.presentationTimeStamp).filter(\.isValid)
            }
        }
        if reader.status == .failed { throw HelperError("\((path as NSString).lastPathComponent) cannot be read: \(reader.error?.localizedDescription ?? "unknown error")") }
        times.sort { CMTimeCompare($0, $1) < 0 }
        self.times = times
        seconds = times.map(\.seconds)
        let size = track.naturalSize
        width = Int(size.width.rounded())
        height = Int(size.height.rounded())
        var codec = "", transfer = "SDR", primaries = "", bitDepth: Any = NSNull()
        if let description = track.formatDescriptions.first.map({ $0 as! CMFormatDescription }) {
            let type = CMFormatDescriptionGetMediaSubType(description)
            codec = String(bytes: [24, 16, 8, 0].map { UInt8((type >> $0) & 0xff) }, encoding: .macOSRoman)?.trimmingCharacters(in: .whitespaces) ?? ""
            let extensions = CMFormatDescriptionGetExtensions(description) as? [String: Any] ?? [:]
            let function = extensions[kCMFormatDescriptionExtension_TransferFunction as String] as? String
            if function == kCMFormatDescriptionTransferFunction_SMPTE_ST_2084_PQ as String { transfer = "PQ" }
            if function == kCMFormatDescriptionTransferFunction_ITU_R_2100_HLG as String { transfer = "HLG" }
            primaries = extensions[kCMFormatDescriptionExtension_ColorPrimaries as String] as? String ?? ""
            if let depth = extensions[kCMFormatDescriptionExtension_BitsPerComponent as String] as? Int { bitDepth = depth }
        }
        json = [
            "width": width,
            "height": height,
            "frames": times.count,
            "times": seconds,
            "duration": number(asset.duration.seconds),
            "nominalFrameRate": Double(track.nominalFrameRate),
            "codec": codec,
            "transfer": transfer,
            "primaries": primaries,
            "bitDepth": bitDepth,
            "alpha": track.hasMediaCharacteristic(.containsAlphaChannel),
        ]
    }

    /// The index of the frame whose presentation time is nearest to `time`.
    func index(of time: CMTime) -> Int {
        let value = time.seconds
        var low = 0, high = seconds.count - 1
        while low < high {
            let mid = (low + high) / 2
            if seconds[mid] < value { low = mid + 1 } else { high = mid }
        }
        if low > 0, abs(seconds[low - 1] - value) <= abs(seconds[low] - value) { return low - 1 }
        return low
    }
}

/// Decodes a video's frames in presentation order and keeps the luma plane of the last one, as 16-bit words with the
/// value in the top bits: 10-bit video range decoding (x420), so 8-bit and 10-bit sources read alike.
final class LumaReader {
    private let info: VideoInfo
    private let reader: AVAssetReader
    private let output: AVAssetReaderTrackOutput
    private(set) var index = -1
    private(set) var plane: [UInt16] = []
    private(set) var width = 0
    private(set) var height = 0

    init(info: VideoInfo, from start: Int) throws {
        self.info = info
        let asset = AVURLAsset(url: URL(fileURLWithPath: info.path))
        guard let track = asset.tracks(withMediaType: .video).first else { throw HelperError("No video track.") }
        reader = try AVAssetReader(asset: asset)
        output = AVAssetReaderTrackOutput(track: track, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange])
        output.alwaysCopiesSampleData = false
        if start > 0, start < info.times.count {
            reader.timeRange = CMTimeRange(start: info.times[start], duration: .positiveInfinity)
        }
        reader.add(output)
        guard reader.startReading() else { throw HelperError("\((info.path as NSString).lastPathComponent) cannot be decoded: \(reader.error?.localizedDescription ?? "unknown error")") }
    }

    deinit {
        reader.cancelReading()
    }

    /// The luma plane of frame `target`, or of the last frame decoded before the video ended.
    func plane(at target: Int) throws -> [UInt16] {
        while index < target {
            guard let sample = output.copyNextSampleBuffer() else {
                if reader.status == .failed { throw HelperError("\((info.path as NSString).lastPathComponent) cannot be decoded: \(reader.error?.localizedDescription ?? "unknown error")") }
                if plane.isEmpty { throw HelperError("\((info.path as NSString).lastPathComponent) has no frame to decode.") }
                break
            }
            guard let buffer = CMSampleBufferGetImageBuffer(sample) else { continue }
            index = info.index(of: CMSampleBufferGetPresentationTimeStamp(sample))
            copyLuma(buffer)
        }
        return plane
    }

    private func copyLuma(_ buffer: CVPixelBuffer) {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        let planar = CVPixelBufferIsPlanar(buffer)
        width = planar ? CVPixelBufferGetWidthOfPlane(buffer, 0) : CVPixelBufferGetWidth(buffer)
        height = planar ? CVPixelBufferGetHeightOfPlane(buffer, 0) : CVPixelBufferGetHeight(buffer)
        guard let base = planar ? CVPixelBufferGetBaseAddressOfPlane(buffer, 0) : CVPixelBufferGetBaseAddress(buffer) else { return }
        let bytesPerRow = planar ? CVPixelBufferGetBytesPerRowOfPlane(buffer, 0) : CVPixelBufferGetBytesPerRow(buffer)
        var copy = [UInt16](repeating: 0, count: width * height)
        let w = width
        copy.withUnsafeMutableBufferPointer { out in
            for y in 0..<height {
                let row = (base + y * bytesPerRow).assumingMemoryBound(to: UInt16.self)
                (out.baseAddress! + y * w).update(from: row, count: w)
            }
        }
        plane = copy
    }
}

/// Per-frame metrics of the aligned frame pairs from `start`, each sent as progress, and their summary. The frame
/// before `start` is decoded too, for the flicker of the first one.
func videoMetrics(a: VideoInfo, b: VideoInfo, pairs: [[Int]], start: Int, threshold: Float, job: Job, progress: ([String: Any]) -> Void) throws -> [String: Any] {
    let started = Date()
    guard !pairs.isEmpty, start < pairs.count else { return ["frames": 0] }
    let first = max(0, start - 1)
    let readerA = try LumaReader(info: a, from: pairs[first][0])
    let readerB = try LumaReader(info: b, from: pairs[first][1])
    var previous: ([UInt16], [UInt16])?
    var count = 0
    for k in first..<pairs.count {
        try job.check()
        let planeA = try readerA.plane(at: pairs[k][0])
        let planeB = try readerB.plane(at: pairs[k][1])
        if readerA.width != readerB.width || readerA.height != readerB.height {
            return ["sizeMismatch": true, "a": [readerA.width, readerA.height], "b": [readerB.width, readerB.height]]
        }
        if k >= start {
            let width = readerA.width, height = readerA.height
            var metrics: [String: Any] = try planeA.withUnsafeBufferPointer { pa in
                try planeB.withUnsafeBufferPointer { pb in
                    if let (lastA, lastB) = previous {
                        return try lastA.withUnsafeBufferPointer { qa in
                            try lastB.withUnsafeBufferPointer { qb in
                                try planeMetrics(pa.baseAddress!, pb.baseAddress!, previous: (qa.baseAddress!, qb.baseAddress!), width: width, height: height, threshold: threshold, job: job)
                            }
                        }
                    }
                    return try planeMetrics(pa.baseAddress!, pb.baseAddress!, previous: nil, width: width, height: height, threshold: threshold, job: job)
                }
            }
            metrics["frame"] = k
            progress(metrics)
            count += 1
        }
        previous = (planeA, planeB)
    }
    return ["frames": count, "seconds": Date().timeIntervalSince(started)]
}

/// A video frame for display: AVAssetImageGenerator at the frame's exact time, without the track's transform, so that
/// a pixel is where the metrics read it. HDR is tone-mapped to SDR by the generator (its ForceSDR policy).
func decodeFrame(_ generator: AVAssetImageGenerator, info: VideoInfo, index: Int) throws -> Raster {
    guard index >= 0, index < info.times.count else { throw HelperError("No frame \(index).") }
    let image: CGImage
    do { image = try generator.copyCGImage(at: info.times[index], actualTime: nil) } catch { throw HelperError("Frame \(index) cannot be decoded: \(error.localizedDescription)") }
    let space = image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? CGColorSpace(name: CGColorSpace.sRGB)!
    return try draw(image, depth: 8, space: space)
}

func makeGenerator(path: String) -> AVAssetImageGenerator {
    let generator = AVAssetImageGenerator(asset: AVURLAsset(url: URL(fileURLWithPath: path)))
    generator.requestedTimeToleranceBefore = .zero
    generator.requestedTimeToleranceAfter = .zero
    generator.appliesPreferredTrackTransform = false
    if #available(macOS 15.0, *) {
        generator.dynamicRangePolicy = .forceSDR
    }
    return generator
}
