import Accelerate
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// RGBA8 pixels, rows top to bottom.
struct Pixels {
    let width: Int
    let height: Int
    let bytes: [UInt8]
}

enum Images {
    static let maxSide = 8192
    private static let space = CGColorSpace(name: CGColorSpace.sRGB)!

    /// A PNG, JPEG, HEIC or any other image ImageIO reads, turned upright by its EXIF orientation, at most `maxSide`.
    static func load(_ path: String) throws -> Pixels {
        guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else {
            throw SandboxError(stage: "input", message: "\(path) could not be opened.")
        }
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let largest = max(properties?[kCGImagePropertyPixelWidth] as? Int ?? maxSide, properties?[kCGImagePropertyPixelHeight] as? Int ?? maxSide)
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: min(largest, maxSide),
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            throw SandboxError(stage: "input", message: "\(path) is not an image this Mac can read.")
        }
        return draw(image, width: image.width, height: image.height)
    }

    static func draw(_ image: CGImage, width: Int, height: Int) -> Pixels {
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        bytes.withUnsafeMutableBytes { buffer in
            let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            context.interpolationQuality = .high
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        }
        return Pixels(width: width, height: height, bytes: bytes)
    }

    static func cgImage(_ pixels: Pixels) -> CGImage {
        let data = Data(pixels.bytes) as CFData
        return CGImage(width: pixels.width, height: pixels.height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: pixels.width * 4, space: space, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.last.rawValue), provider: CGDataProvider(data: data)!, decode: nil, shouldInterpolate: true, intent: .defaultIntent)!
    }

    /// A PNG of the image scaled down to fit `maxSide`, base64: what the page shows. Exact values come from a probe.
    static func preview(_ pixels: Pixels, maxSide: Int) -> [String: Any] {
        let scale = min(1, Double(maxSide) / Double(max(pixels.width, pixels.height)))
        let width = max(1, Int((Double(pixels.width) * scale).rounded())), height = max(1, Int((Double(pixels.height) * scale).rounded()))
        let image = scale < 1 ? cgImage(draw(cgImage(pixels), width: width, height: height)) : cgImage(pixels)
        let data = NSMutableData()
        let destination = CGImageDestinationCreateWithData(data as CFMutableData, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(destination, image, nil)
        CGImageDestinationFinalize(destination)
        return ["png": (data as Data).base64EncodedString(), "previewWidth": width, "previewHeight": height]
    }

    /// RGBA half floats to RGBA8, clamped to 0...1.
    static func bytes(fromHalf halves: [UInt16], width: Int, height: Int) -> Pixels {
        var source = halves
        var out = [UInt8](repeating: 0, count: halves.count)
        source.withUnsafeMutableBytes { src in
            out.withUnsafeMutableBytes { dst in
                var s = vImage_Buffer(data: src.baseAddress, height: 1, width: vImagePixelCount(halves.count), rowBytes: halves.count * 2)
                var d = vImage_Buffer(data: dst.baseAddress, height: 1, width: vImagePixelCount(halves.count), rowBytes: halves.count)
                vImageConvert_Planar16FtoPlanar8(&s, &d, vImage_Flags(kvImageNoFlags))
            }
        }
        return Pixels(width: width, height: height, bytes: out)
    }

    static func floats(fromHalf halves: [UInt16]) -> [Float] {
        var source = halves
        var out = [Float](repeating: 0, count: halves.count)
        source.withUnsafeMutableBytes { src in
            out.withUnsafeMutableBytes { dst in
                var s = vImage_Buffer(data: src.baseAddress, height: 1, width: vImagePixelCount(halves.count), rowBytes: halves.count * 2)
                var d = vImage_Buffer(data: dst.baseAddress, height: 1, width: vImagePixelCount(halves.count), rowBytes: halves.count * 4)
                vImageConvert_Planar16FtoPlanarF(&s, &d, vImage_Flags(kvImageNoFlags))
            }
        }
        return out
    }

    static func halfBits(_ value: Float) -> UInt16 {
        var source = value
        var out: UInt16 = 0
        withUnsafeMutableBytes(of: &source) { src in
            withUnsafeMutableBytes(of: &out) { dst in
                var s = vImage_Buffer(data: src.baseAddress, height: 1, width: 1, rowBytes: 4)
                var d = vImage_Buffer(data: dst.baseAddress, height: 1, width: 1, rowBytes: 2)
                vImageConvert_PlanarFtoPlanar16F(&s, &d, vImage_Flags(kvImageNoFlags))
            }
        }
        return out
    }
}
