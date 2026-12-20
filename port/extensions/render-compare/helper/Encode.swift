import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The largest picture the helper sends in one answer, in pixels: a 4096 × 4096 region at most.
let maxSentPixels = 4096 * 4096

/// PNG in base64, 8 bits per channel in the raster's own color space. The page draws it into its canvas, so a tagged
/// space shows its colors; the exact values are the probe's.
func png(_ image: CGImage) throws -> String {
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { throw HelperError("PNG encoding is unavailable.") }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw HelperError("The picture could not be encoded.") }
    return data.base64EncodedString()
}

/// `image` scaled into a new 8-bit picture of `width` × `height`: exact copy at scale 1, Core Graphics' high
/// quality filter below.
func resample(_ image: CGImage, width: Int, height: Int, space: CGColorSpace, exact: Bool) throws -> CGImage {
    let space = space.model == .rgb ? space : CGColorSpace(name: CGColorSpace.sRGB)!
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue) else {
        throw HelperError("No memory for a \(width) × \(height) picture.")
    }
    context.interpolationQuality = exact ? .none : .high
    context.setBlendMode(.copy)
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    guard let result = context.makeImage() else { throw HelperError("The picture could not be scaled.") }
    return result
}

func encodeScaled(_ raster: Raster, scale: Double) throws -> [String: Any] {
    let scale = min(1, max(scale, 1.0 / 4096))
    let width = max(1, Int((Double(raster.width) * scale).rounded()))
    let height = max(1, Int((Double(raster.height) * scale).rounded()))
    guard width * height <= maxSentPixels else { throw HelperError("A preview of \(width) × \(height) is too large.") }
    guard let image = raster.image() else { throw HelperError("The picture cannot be read.") }
    let scaled = try resample(image, width: width, height: height, space: raster.space, exact: width == raster.width && height == raster.height)
    return ["width": width, "height": height, "png": try png(scaled)]
}

/// The rectangle (x, y, w, h) of the raster, clamped to it, reduced by `level` (1 for full resolution).
func encodeRegion(_ raster: Raster, x: Int, y: Int, width: Int, height: Int, level: Int) throws -> [String: Any] {
    let level = max(1, min(level, 4096))
    let x0 = max(0, min(x, raster.width)), y0 = max(0, min(y, raster.height))
    let x1 = max(x0, min(x + width, raster.width)), y1 = max(y0, min(y + height, raster.height))
    guard x1 > x0, y1 > y0 else { return ["x": x0, "y": y0, "w": 0, "h": 0, "level": level] }
    let outWidth = (x1 - x0 + level - 1) / level, outHeight = (y1 - y0 + level - 1) / level
    guard outWidth * outHeight <= maxSentPixels else { throw HelperError("A region of \(outWidth) × \(outHeight) is too large.") }
    guard let image = raster.image()?.cropping(to: CGRect(x: x0, y: y0, width: x1 - x0, height: y1 - y0)) else { throw HelperError("The region cannot be read.") }
    let scaled = try resample(image, width: outWidth, height: outHeight, space: raster.space, exact: level == 1)
    return ["x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0, "level": level, "width": outWidth, "height": outHeight, "png": try png(scaled)]
}
