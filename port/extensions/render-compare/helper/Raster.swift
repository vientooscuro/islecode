import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// A decoded picture: premultiplied RGBA, 8 or 16 bits per channel, in one color space. Above `fileBackedBytes` the
/// pixels live in an unlinked temporary file mapped shared, so the system can write them out under memory pressure
/// instead of growing the helper's footprint by the whole picture.
final class Raster {
    static let fileBackedBytes = 64 << 20

    let width: Int
    let height: Int
    let bitsPerComponent: Int
    let bytesPerRow: Int
    let space: CGColorSpace
    let data: UnsafeMutableRawPointer
    private let length: Int

    init(width: Int, height: Int, bitsPerComponent: Int, space: CGColorSpace) throws {
        guard width > 0, height > 0, width <= 1 << 17, height <= 1 << 17 else { throw HelperError("The picture is \(width) × \(height): too large or empty.") }
        self.width = width
        self.height = height
        self.bitsPerComponent = bitsPerComponent
        self.space = space
        bytesPerRow = width * 4 * bitsPerComponent / 8
        length = max(bytesPerRow * height, 1)
        var pointer: UnsafeMutableRawPointer?
        if length > Raster.fileBackedBytes {
            let path = (NSTemporaryDirectory() as NSString).appendingPathComponent("render-compare-\(getpid())-\(UUID().uuidString)")
            let fd = open(path, O_RDWR | O_CREAT | O_EXCL, 0o600)
            guard fd >= 0 else { throw HelperError("No temporary file for the picture: \(String(cString: strerror(errno))).") }
            unlink(path)
            defer { close(fd) }
            guard ftruncate(fd, off_t(length)) == 0 else { throw HelperError("No room for the picture in the temporary folder.") }
            pointer = mmap(nil, length, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0)
        } else {
            pointer = mmap(nil, length, PROT_READ | PROT_WRITE, MAP_ANON | MAP_PRIVATE, -1, 0)
        }
        guard let pointer, pointer != MAP_FAILED else { throw HelperError("No memory for the picture.") }
        data = pointer
    }

    deinit {
        munmap(data, length)
    }

    var bitmapInfo: UInt32 {
        bitsPerComponent == 16
            ? CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder16Little.rawValue
            : CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
    }

    func context() -> CGContext? {
        CGContext(data: data, width: width, height: height, bitsPerComponent: bitsPerComponent, bytesPerRow: bytesPerRow, space: space, bitmapInfo: bitmapInfo)
    }

    /// A CGImage over the pixels without a copy; it keeps the raster alive.
    func image() -> CGImage? {
        let info = Unmanaged.passRetained(self).toOpaque()
        guard let provider = CGDataProvider(dataInfo: info, data: data, size: length, releaseData: { info, _, _ in
            if let info { Unmanaged<Raster>.fromOpaque(info).release() }
        }) else {
            Unmanaged<Raster>.fromOpaque(info).release()
            return nil
        }
        return CGImage(width: width, height: height, bitsPerComponent: bitsPerComponent, bitsPerPixel: bitsPerComponent * 4, bytesPerRow: bytesPerRow, space: space, bitmapInfo: CGBitmapInfo(rawValue: bitmapInfo), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    }

    /// Row `y` as 4 × `count` floats from column `x0`, in 8-bit levels (0...255) whatever the depth.
    @inline(__always)
    func row(_ y: Int, x0: Int = 0, count: Int, into out: UnsafeMutablePointer<Float>) {
        let base = data + y * bytesPerRow
        if bitsPerComponent == 16 {
            let words = base.assumingMemoryBound(to: UInt16.self) + x0 * 4
            let scale: Float = 255.0 / 65535.0
            for i in 0..<(count * 4) { out[i] = Float(UInt16(littleEndian: words[i])) * scale }
        } else {
            let bytes = base.assumingMemoryBound(to: UInt8.self) + x0 * 4
            for i in 0..<(count * 4) { out[i] = Float(bytes[i]) }
        }
    }

    /// The pixel at (x, y) in 8-bit levels, three decimals for a 16-bit picture.
    func probe(x: Int, y: Int) -> Any {
        guard x >= 0, y >= 0, x < width, y < height else { return NSNull() }
        var values = [Float](repeating: 0, count: 4)
        values.withUnsafeMutableBufferPointer { row(y, x0: x, count: 1, into: $0.baseAddress!) }
        return values.map { bitsPerComponent == 16 ? (Double($0) * 1000).rounded() / 1000 : Double($0) }
    }
}

/// What a file says about its picture, before decoding.
struct ImageSource {
    let image: CGImage
    var info: [String: Any]

    init(path: String) throws {
        let url = URL(fileURLWithPath: path)
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else {
            throw HelperError("\((path as NSString).lastPathComponent) cannot be read.")
        }
        guard CGImageSourceGetCount(source) > 0,
              let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCache: false, kCGImageSourceShouldCacheImmediately: false] as CFDictionary) else {
            throw HelperError("\((path as NSString).lastPathComponent) is not a picture ImageIO can decode.")
        }
        self.image = image
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] ?? [:]
        let type = CGImageSourceGetType(source).map { $0 as String } ?? ""
        info = [
            "width": image.width,
            "height": image.height,
            "bitsPerComponent": image.bitsPerComponent,
            "alpha": ![.none, .noneSkipFirst, .noneSkipLast].contains(image.alphaInfo),
            "colorSpace": image.colorSpace.flatMap { $0.name as String? } ?? (image.colorSpace?.copyICCData() != nil ? "ICC profile" : "Untagged"),
            "format": UTType(type)?.preferredFilenameExtension?.uppercased() ?? type,
            "orientation": (properties[kCGImagePropertyOrientation] as? Int) ?? 1,
            "frames": CGImageSourceGetCount(source),
        ]
    }
}

/// The two pictures of a pair decoded into one color space and depth, so that equal values mean equal pixels:
/// A's own RGB space (sRGB for a gray or CMYK picture), 16 bits when either side has more than 8.
func decodePair(a: String, b: String, imageIOOnly: Bool = false, job: Job? = nil) throws -> (Raster, Raster, [String: Any], [String: Any], [String]) {
    var sourceA = try ImageSource(path: a)
    var sourceB = try ImageSource(path: b)
    let space = sourceA.image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? CGColorSpace(name: CGColorSpace.sRGB)!
    let depth = max(sourceA.image.bitsPerComponent, sourceB.image.bitsPerComponent) > 8 ? 16 : 8
    var notes: [String] = []
    let spaceA = sourceA.info["colorSpace"] as? String, spaceB = sourceB.info["colorSpace"] as? String
    if spaceA != spaceB { notes.append("Color spaces differ (\(spaceA ?? "?") and \(spaceB ?? "?")): B is converted to A's for display and metrics.") }
    if sourceA.info["format"] as? String != sourceB.info["format"] as? String { notes.append("Formats differ (\(sourceA.info["format"] ?? "?") and \(sourceB.info["format"] ?? "?")).") }
    if sourceA.info["orientation"] as? Int != sourceB.info["orientation"] as? Int { notes.append("EXIF orientations differ; pixels are compared as stored.") }
    if sourceA.image.bitsPerComponent != sourceB.image.bitsPerComponent { notes.append("Bit depths differ (\(sourceA.image.bitsPerComponent) and \(sourceB.image.bitsPerComponent)).") }
    // The two sides decode at once: a PNG stream is one thread's work.
    var results: [Result<Raster, Error>?] = [nil, nil]
    var sources = [sourceA, sourceB]
    let paths = [a, b]
    let lock = NSLock()
    DispatchQueue.concurrentPerform(iterations: 2) { side in
        var source = sources[side]
        let result = Result { try decode(path: paths[side], source: &source, depth: depth, space: space, imageIOOnly: imageIOOnly, job: job) }
        lock.lock()
        results[side] = result
        sources[side] = source
        lock.unlock()
    }
    sourceA = sources[0]
    sourceB = sources[1]
    return (try results[0]!.get(), try results[1]!.get(), sourceA.info, sourceB.info, notes)
}

/// A non-interlaced PNG already in the pair's color space streams into the raster (PNGStream); anything else is drawn
/// by ImageIO and Core Graphics, converted into the pair's space.
private func decode(path: String, source: inout ImageSource, depth: Int, space: CGColorSpace, imageIOOnly: Bool, job: Job?) throws -> Raster {
    if !imageIOOnly, let png = PNGStream(path: path) {
        defer { png.release() }
        if !png.interlaced, png.width == source.image.width, png.height == source.image.height, let own = source.image.colorSpace, own == space || (own.name != nil && own.name == space.name) {
            let raster = try Raster(width: png.width, height: png.height, bitsPerComponent: depth, space: space)
            try png.decode(into: raster, job: job)
            source.info["decoder"] = "PNG stream"
            return raster
        }
    }
    source.info["decoder"] = "ImageIO"
    return try draw(source.image, depth: depth, space: space)
}

func draw(_ image: CGImage, depth: Int, space: CGColorSpace) throws -> Raster {
    var raster = try Raster(width: image.width, height: image.height, bitsPerComponent: depth, space: space)
    var context = raster.context()
    if context == nil {
        raster = try Raster(width: image.width, height: image.height, bitsPerComponent: 8, space: CGColorSpace(name: CGColorSpace.sRGB)!)
        context = raster.context()
    }
    guard let context else { throw HelperError("The picture cannot be drawn.") }
    context.interpolationQuality = .none
    context.setBlendMode(.copy)
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    return raster
}
