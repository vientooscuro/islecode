import Compression
import Foundation

/// A PNG decoded row by row straight into a raster, so that a 200 MP picture never exists twice in memory: the file
/// is mapped read-only (clean pages the system can drop), IDAT is inflated in pieces by the Compression framework and
/// each row is unfiltered and written into the raster as soon as it is complete. ImageIO decodes a whole PNG into its
/// own buffer and a second copy while drawing (2 × 192 MB of footprint for 48 MP, measured), so this path is taken for
/// every non-interlaced PNG whose color space is the pair's; the others go through ImageIO.
struct PNGStream {
    let width: Int
    let height: Int
    let bitDepth: Int
    let colorType: Int
    let interlaced: Bool
    private let palette: [UInt8]
    private let transparency: [UInt8]
    private let idat: [Range<Int>]
    private let file: UnsafeRawBufferPointer
    private let mapping: UnsafeMutableRawPointer
    private let length: Int

    /// Reads the chunks of `path`; nil when it is not a PNG this decoder takes.
    init?(path: String) {
        let fd = open(path, O_RDONLY)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_size > 33 else { return nil }
        let count = Int(info.st_size)
        guard let pointer = mmap(nil, count, PROT_READ, MAP_PRIVATE, fd, 0), pointer != MAP_FAILED else { return nil }
        let bytes = UnsafeRawBufferPointer(start: pointer, count: count)
        let signature: [UInt8] = [137, 80, 78, 71, 13, 10, 26, 10]
        func u32(_ at: Int) -> Int { Int(bytes[at]) << 24 | Int(bytes[at + 1]) << 16 | Int(bytes[at + 2]) << 8 | Int(bytes[at + 3]) }
        var offset = 8
        var header: (Int, Int, Int, Int, Int)?
        var palette: [UInt8] = [], transparency: [UInt8] = [], idat: [Range<Int>] = []
        let isPNG = Array(bytes[0..<8]) == signature
        while isPNG, offset + 12 <= count {
            let size = u32(offset)
            let type = String(bytes: bytes[(offset + 4)..<(offset + 8)], encoding: .ascii) ?? ""
            let start = offset + 8
            guard start + size + 4 <= count else { break }
            switch type {
            case "IHDR" where size >= 13:
                header = (u32(start), u32(start + 4), Int(bytes[start + 8]), Int(bytes[start + 9]), Int(bytes[start + 12]))
            case "PLTE": palette = Array(bytes[start..<(start + size)])
            case "tRNS": transparency = Array(bytes[start..<(start + size)])
            case "IDAT": idat.append(start..<(start + size))
            default: break
            }
            if type == "IEND" { break }
            offset = start + size + 4
        }
        guard let (width, height, bitDepth, colorType, interlace) = header, width > 0, height > 0, !idat.isEmpty,
              [0, 2, 3, 4, 6].contains(colorType), [1, 2, 4, 8, 16].contains(bitDepth),
              colorType == 3 || colorType == 0 || bitDepth >= 8, colorType != 3 || bitDepth <= 8 else {
            munmap(pointer, count)
            return nil
        }
        mapping = pointer
        length = count
        file = bytes
        self.width = width
        self.height = height
        self.bitDepth = bitDepth
        self.colorType = colorType
        interlaced = interlace != 0
        self.palette = palette
        self.transparency = transparency
        self.idat = idat
    }

    func release() {
        munmap(mapping, length)
    }

    private var channels: Int { colorType == 2 ? 3 : colorType == 4 ? 2 : colorType == 6 ? 4 : 1 }

    /// Decodes into `raster` (same size, 8 or 16 bits), premultiplied as Core Graphics stores it.
    func decode(into raster: Raster, job: Job?) throws {
        guard raster.width == width, raster.height == height, !interlaced else { throw HelperError("The PNG does not fit the raster.") }
        let bitsPerPixel = channels * bitDepth
        let stride = (width * bitsPerPixel + 7) / 8
        let unit = max(1, bitsPerPixel / 8)
        var previous = [UInt8](repeating: 0, count: stride), current = [UInt8](repeating: 0, count: stride + 1)
        var filled = 0, y = 0

        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else { throw HelperError("The PNG cannot be inflated.") }
        defer { compression_stream_destroy(stream) }
        let outSize = 1 << 18
        let out = UnsafeMutablePointer<UInt8>.allocate(capacity: outSize)
        defer { out.deallocate() }

        // The zlib header (2 bytes) precedes the deflate data that COMPRESSION_ZLIB reads.
        var skip = 2
        for (index, range) in idat.enumerated() {
            var start = range.lowerBound
            if skip > 0 {
                let taken = min(skip, range.count)
                start += taken
                skip -= taken
            }
            guard start < range.upperBound || index == idat.count - 1 else { continue }
            stream.pointee.src_ptr = file.baseAddress!.assumingMemoryBound(to: UInt8.self) + start
            stream.pointee.src_size = range.upperBound - start
            let last = index == idat.count - 1
            while true {
                stream.pointee.dst_ptr = out
                stream.pointee.dst_size = outSize
                let status = compression_stream_process(stream, last ? Int32(COMPRESSION_STREAM_FINALIZE.rawValue) : 0)
                guard status != COMPRESSION_STATUS_ERROR else { throw HelperError("The PNG's image data is damaged.") }
                let produced = outSize - stream.pointee.dst_size
                var consumed = 0
                while consumed < produced, y < height {
                    let take = min(stride + 1 - filled, produced - consumed)
                    current.withUnsafeMutableBufferPointer { target in (target.baseAddress! + filled).update(from: out + consumed, count: take) }
                    filled += take
                    consumed += take
                    if filled == stride + 1 {
                        try unfilter(&current, previous: previous, stride: stride, unit: unit)
                        write(row: current, y: y, into: raster)
                        previous.withUnsafeMutableBufferPointer { target in current.withUnsafeBufferPointer { target.baseAddress!.update(from: $0.baseAddress! + 1, count: stride) } }
                        filled = 0
                        y += 1
                        if y % 256 == 0 { try job?.check() }
                    }
                }
                if status == COMPRESSION_STATUS_END || y == height { break }
                // More input is needed (or, at the end, there is none and nothing came out).
                if stream.pointee.src_size == 0 && produced < outSize { break }
            }
            if y == height { break }
        }
        guard y == height else { throw HelperError("The PNG ends after \(y) of \(height) rows.") }
    }

    private func unfilter(_ row: inout [UInt8], previous: [UInt8], stride: Int, unit: Int) throws {
        let filter = row[0]
        row.withUnsafeMutableBufferPointer { buffer in
            previous.withUnsafeBufferPointer { up in
                let r = buffer.baseAddress! + 1, p = up.baseAddress!
                switch filter {
                case 1: for i in unit..<max(unit, stride) { r[i] = r[i] &+ r[i - unit] }
                case 2: for i in 0..<stride { r[i] = r[i] &+ p[i] }
                case 3:
                    for i in 0..<stride {
                        let left = i >= unit ? Int(r[i - unit]) : 0
                        r[i] = r[i] &+ UInt8((left + Int(p[i])) / 2)
                    }
                case 4:
                    for i in 0..<stride {
                        let a = i >= unit ? Int(r[i - unit]) : 0, b = Int(p[i]), c = i >= unit ? Int(p[i - unit]) : 0
                        let estimate = a + b - c
                        let pa = abs(estimate - a), pb = abs(estimate - b), pc = abs(estimate - c)
                        r[i] = r[i] &+ UInt8(pa <= pb && pa <= pc ? a : pb <= pc ? b : c)
                    }
                default: break
                }
            }
        }
        if filter > 4 { throw HelperError("The PNG has an unknown row filter.") }
    }

    /// One unfiltered row (after its filter byte) as premultiplied RGBA in the raster's depth.
    private func write(row: [UInt8], y: Int, into raster: Raster) {
        let base = raster.data + y * raster.bytesPerRow
        let sixteen = raster.bitsPerComponent == 16
        // The common renders, 8-bit RGB and RGBA without a transparent color key, without a per-sample switch.
        if bitDepth == 8, !sixteen, colorType == 2 || colorType == 6, colorType == 6 || transparency.isEmpty {
            row.withUnsafeBufferPointer { buffer in
                let source = buffer.baseAddress! + 1
                let out = base.assumingMemoryBound(to: UInt8.self)
                if colorType == 2 {
                    for x in 0..<width {
                        out[x * 4] = source[x * 3]; out[x * 4 + 1] = source[x * 3 + 1]; out[x * 4 + 2] = source[x * 3 + 2]; out[x * 4 + 3] = 255
                    }
                } else {
                    for x in 0..<width {
                        let a = Int(source[x * 4 + 3])
                        if a == 255 {
                            out[x * 4] = source[x * 4]; out[x * 4 + 1] = source[x * 4 + 1]; out[x * 4 + 2] = source[x * 4 + 2]
                        } else {
                            out[x * 4] = UInt8((Int(source[x * 4]) * a + 127) / 255)
                            out[x * 4 + 1] = UInt8((Int(source[x * 4 + 1]) * a + 127) / 255)
                            out[x * 4 + 2] = UInt8((Int(source[x * 4 + 2]) * a + 127) / 255)
                        }
                        out[x * 4 + 3] = UInt8(a)
                    }
                }
            }
            return
        }
        let maxSample = (1 << bitDepth) - 1
        // A sample at this PNG's depth, scaled to 0...65535.
        @inline(__always) func sample(_ x: Int, _ channel: Int) -> Int {
            if bitDepth == 16 {
                let i = 1 + (x * channels + channel) * 2
                return Int(row[i]) << 8 | Int(row[i + 1])
            }
            if bitDepth == 8 { return Int(row[1 + x * channels + channel]) * 257 }
            let bit = x * bitDepth
            let value = (Int(row[1 + bit / 8]) >> (8 - bitDepth - bit % 8)) & maxSample
            return colorType == 3 ? value : value * 65535 / maxSample
        }
        let key: [Int]? = {
            guard !transparency.isEmpty, colorType == 0 || colorType == 2 else { return nil }
            let words = stride(from: 0, to: transparency.count - 1, by: 2).map { Int(transparency[$0]) << 8 | Int(transparency[$0 + 1]) }
            return words.map { bitDepth == 16 ? $0 : bitDepth == 8 ? $0 * 257 : $0 * 65535 / maxSample }
        }()
        for x in 0..<width {
            var r: Int, g: Int, b: Int, a = 65535
            switch colorType {
            case 0:
                r = sample(x, 0); g = r; b = r
                if let key, key.first == r { a = 0 }
            case 2:
                r = sample(x, 0); g = sample(x, 1); b = sample(x, 2)
                if let key, key.count == 3, key == [r, g, b] { a = 0 }
            case 3:
                let index = sample(x, 0)
                r = index * 3 + 2 < palette.count ? Int(palette[index * 3]) * 257 : 0
                g = index * 3 + 2 < palette.count ? Int(palette[index * 3 + 1]) * 257 : 0
                b = index * 3 + 2 < palette.count ? Int(palette[index * 3 + 2]) * 257 : 0
                a = index < transparency.count ? Int(transparency[index]) * 257 : 65535
            case 4:
                r = sample(x, 0); g = r; b = r; a = sample(x, 1)
            default:
                r = sample(x, 0); g = sample(x, 1); b = sample(x, 2); a = sample(x, 3)
            }
            if sixteen {
                let out = (base + x * 8).assumingMemoryBound(to: UInt16.self)
                if a != 65535 {
                    r = (r * a + 32767) / 65535; g = (g * a + 32767) / 65535; b = (b * a + 32767) / 65535
                }
                out[0] = UInt16(r).littleEndian; out[1] = UInt16(g).littleEndian; out[2] = UInt16(b).littleEndian; out[3] = UInt16(a).littleEndian
            } else {
                let out = (base + x * 4).assumingMemoryBound(to: UInt8.self)
                var r8 = r / 257, g8 = g / 257, b8 = b / 257
                let a8 = a / 257
                if a8 != 255 {
                    r8 = (r8 * a8 + 127) / 255; g8 = (g8 * a8 + 127) / 255; b8 = (b8 * a8 + 127) / 255
                }
                out[0] = UInt8(r8); out[1] = UInt8(g8); out[2] = UInt8(b8); out[3] = UInt8(a8)
            }
        }
    }
}
