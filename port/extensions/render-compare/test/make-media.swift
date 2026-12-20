// Generates the media of the end-to-end test and the measurement: never committed, written to a scratch folder.
//   make-media image <out.png> <width> <height> <variant>
//   make-media video <out.mov> <width> <height> <frames> <fps> <h264|hevc|hevc-alpha|hevc-pq|hevc-hlg> <variant>
// Variant 0 is the reference; variant 1 changes a square of the picture (and, in a video, brightens every tenth frame
// from the fifth, a flicker).
import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import VideoToolbox

let args = CommandLine.arguments
func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

func makeImage(path: String, width: Int, height: Int, variant: Int) {
    let bytesPerRow = width * 4
    let data = UnsafeMutablePointer<UInt8>.allocate(capacity: bytesPerRow * height)
    defer { data.deallocate() }
    DispatchQueue.concurrentPerform(iterations: height) { y in
        let row = data + y * bytesPerRow
        for x in 0..<width {
            var hash = UInt32(truncatingIfNeeded: x &* 73856093 ^ y &* 19349663)
            hash = (hash ^ (hash >> 13)) &* 1274126177
            let noise = Int(hash >> 28)
            var r = (x * 255 / max(width - 1, 1) + noise) & 255, g = (y * 255 / max(height - 1, 1) + noise) & 255, b = ((x + y) / 7 + noise) & 255
            if variant == 1, x > width / 3, x < width / 2, y > height / 3, y < height / 2 {
                r = min(255, r + 6); g = max(0, g - 4); b = min(255, b + 2)
            }
            row[x * 4] = UInt8(r); row[x * 4 + 1] = UInt8(g); row[x * 4 + 2] = UInt8(b); row[x * 4 + 3] = 255
        }
    }
    let space = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let context = CGContext(data: data, width: width, height: height, bitsPerComponent: 8, bytesPerRow: bytesPerRow, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue),
          let image = context.makeImage(),
          let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: path) as CFURL, UTType.png.identifier as CFString, 1, nil) else { fail("cannot make \(path)") }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { fail("cannot write \(path)") }
}

func makeVideo(path: String, width: Int, height: Int, frames: Int, fps: Int32, codec: String, variant: Int) {
    try? FileManager.default.removeItem(atPath: path)
    guard let writer = try? AVAssetWriter(outputURL: URL(fileURLWithPath: path), fileType: .mov) else { fail("cannot write \(path)") }
    var settings: [String: Any] = [AVVideoWidthKey: width, AVVideoHeightKey: height]
    var format = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    switch codec {
    case "h264":
        settings[AVVideoCodecKey] = AVVideoCodecType.h264
    case "hevc":
        settings[AVVideoCodecKey] = AVVideoCodecType.hevc
    case "hevc-alpha":
        settings[AVVideoCodecKey] = AVVideoCodecType.hevcWithAlpha
        format = kCVPixelFormatType_32BGRA
    case "hevc-pq", "hevc-hlg":
        settings[AVVideoCodecKey] = AVVideoCodecType.hevc
        settings[AVVideoCompressionPropertiesKey] = [AVVideoProfileLevelKey: kVTProfileLevel_HEVC_Main10_AutoLevel as String]
        settings[AVVideoColorPropertiesKey] = [
            AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_2020,
            AVVideoTransferFunctionKey: codec == "hevc-pq" ? AVVideoTransferFunction_SMPTE_ST_2084_PQ : AVVideoTransferFunction_ITU_R_2100_HLG,
            AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_2020,
        ]
        format = kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
    default:
        fail("unknown codec \(codec)")
    }
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    input.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: format, kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height])
    writer.add(input)
    guard writer.startWriting() else { fail("cannot start \(path): \(writer.error?.localizedDescription ?? "")") }
    writer.startSession(atSourceTime: .zero)
    for frame in 0..<frames {
        while !input.isReadyForMoreMediaData { usleep(1000) }
        guard let pool = adaptor.pixelBufferPool else { fail("no pool: \(writer.error?.localizedDescription ?? "")") }
        var buffer: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer)
        guard let buffer else { fail("no buffer") }
        fill(buffer, frame: frame, format: format, variant: variant)
        guard adaptor.append(buffer, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: fps)) else { fail("cannot append: \(writer.error?.localizedDescription ?? "")") }
    }
    input.markAsFinished()
    let done = DispatchSemaphore(value: 0)
    writer.finishWriting { done.signal() }
    done.wait()
    if writer.status != .completed { fail("cannot finish \(path): \(writer.error?.localizedDescription ?? "")") }
}

func fill(_ buffer: CVPixelBuffer, frame: Int, format: OSType, variant: Int) {
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    let width = CVPixelBufferGetWidth(buffer), height = CVPixelBufferGetHeight(buffer)
    let flash = variant == 1 && frame % 10 == 5 ? 24 : 0
    let changed = { (x: Int, y: Int) in variant == 1 && x > width / 3 && x < width / 2 && y > height / 3 && y < height / 2 }
    // A smooth gradient that moves two pixels a frame.
    let level = { (x: Int, y: Int) -> Int in ((x + y + frame * 2) % 400) * 200 / 400 + 20 + (changed(x, y) ? 12 : 0) + flash }
    if format == kCVPixelFormatType_32BGRA {
        let base = CVPixelBufferGetBaseAddress(buffer)!, stride = CVPixelBufferGetBytesPerRow(buffer)
        for y in 0..<height {
            let row = (base + y * stride).assumingMemoryBound(to: UInt8.self)
            for x in 0..<width {
                let v = UInt8(min(255, level(x, y)))
                row[x * 4] = v; row[x * 4 + 1] = v / 2; row[x * 4 + 2] = 255 - v; row[x * 4 + 3] = UInt8(x * 255 / max(width - 1, 1))
            }
        }
        return
    }
    let ten = format == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
    for plane in 0..<2 {
        let base = CVPixelBufferGetBaseAddressOfPlane(buffer, plane)!, stride = CVPixelBufferGetBytesPerRowOfPlane(buffer, plane)
        let planeWidth = CVPixelBufferGetWidthOfPlane(buffer, plane) * (plane == 0 ? 1 : 2), planeHeight = CVPixelBufferGetHeightOfPlane(buffer, plane)
        for y in 0..<planeHeight {
            if ten {
                let row = (base + y * stride).assumingMemoryBound(to: UInt16.self)
                for x in 0..<planeWidth { row[x] = UInt16(plane == 0 ? min(940, 64 + level(x, y) * 3) << 6 : (x % 2 == 0 ? 480 : 540) << 6) }
            } else {
                let row = (base + y * stride).assumingMemoryBound(to: UInt8.self)
                for x in 0..<planeWidth { row[x] = UInt8(plane == 0 ? min(235, 16 + level(x, y)) : (x % 2 == 0 ? 120 : 136)) }
            }
        }
    }
}

guard args.count >= 2 else { fail("usage: make-media image|video ...") }
switch args[1] {
case "image" where args.count == 6:
    makeImage(path: args[2], width: Int(args[3])!, height: Int(args[4])!, variant: Int(args[5])!)
case "video" where args.count == 9:
    makeVideo(path: args[2], width: Int(args[3])!, height: Int(args[4])!, frames: Int(args[5])!, fps: Int32(args[6])!, codec: args[7], variant: Int(args[8])!)
default:
    fail("usage: make-media image|video ...")
}
