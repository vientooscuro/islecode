import Foundation

/// Generated test images, RGBA8 rows top to bottom, opaque. The same name and size give the same bytes.
enum Patterns {
    static let names = ["gradient", "checkerboard", "bars", "face", "noise"]

    static func make(_ name: String, width: Int, height: Int) throws -> [UInt8] {
        var pixels = [UInt8](repeating: 255, count: width * height * 4)
        let fill: (Int, Int) -> (Float, Float, Float)
        let w = Float(max(width - 1, 1)), h = Float(max(height - 1, 1))
        switch name {
        case "gradient":
            fill = { x, y in
                let u = Float(x) / w, v = Float(y) / h
                return (u, v, 1 - (u + v) * 0.5)
            }
        case "checkerboard":
            let cell = max(8, min(width, height) / 8)
            fill = { x, y in
                let on = ((x / cell) + (y / cell)) % 2 == 0
                return on ? (0.9, 0.9, 0.9) : (0.1, 0.1, 0.1)
            }
        case "bars":
            let colors: [(Float, Float, Float)] = [(1, 1, 1), (1, 1, 0), (0, 1, 1), (0, 1, 0), (1, 0, 1), (1, 0, 0), (0, 0, 1), (0, 0, 0)]
            let split = height * 2 / 3
            fill = { x, y in
                if y < split { return colors[min(colors.count - 1, x * colors.count / max(width, 1))] }
                let g = Float(x) / w
                return (g, g, g)
            }
        case "face":
            fill = face(width: width, height: height)
        case "noise":
            fill = { x, y in
                var state = UInt32(truncatingIfNeeded: x &* 73_856_093 ^ y &* 19_349_663) &+ 0x9E37_79B9
                func next() -> Float {
                    state ^= state << 13
                    state ^= state >> 17
                    state ^= state << 5
                    return Float(state & 0xFFFF) / 65535
                }
                return (next(), next(), next())
            }
        default:
            throw SandboxError(stage: "input", message: "Unknown test pattern \(name).")
        }
        for y in 0..<height {
            for x in 0..<width {
                let (r, g, b) = fill(x, y)
                let index = (y * width + x) * 4
                pixels[index] = byte(r)
                pixels[index + 1] = byte(g)
                pixels[index + 2] = byte(b)
            }
        }
        return pixels
    }

    private static func byte(_ value: Float) -> UInt8 {
        UInt8(max(0, min(255, (value * 255).rounded())))
    }

    /// A face-like test card: an oval of skin on a cool background, with eyes, brows and lips, edges anti-aliased.
    private static func face(width: Int, height: Int) -> (Int, Int) -> (Float, Float, Float) {
        let size = Float(min(width, height))
        let cx = Float(width) / 2, cy = Float(height) / 2
        let edge = max(1.5, size / 400)
        // Signed distance, roughly in pixels, from the outline of an ellipse; negative inside.
        func ellipse(_ x: Float, _ y: Float, _ ex: Float, _ ey: Float, _ rx: Float, _ ry: Float) -> Float {
            let dx = (x - ex) / rx, dy = (y - ey) / ry
            return (sqrt(dx * dx + dy * dy) - 1) * min(rx, ry)
        }
        func cover(_ distance: Float) -> Float { max(0, min(1, 0.5 - distance / edge)) }
        func mix(_ a: (Float, Float, Float), _ b: (Float, Float, Float), _ t: Float) -> (Float, Float, Float) {
            (a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t, a.2 + (b.2 - a.2) * t)
        }
        let rx = size * 0.27, ry = size * 0.36
        return { px, py in
            let x = Float(px), y = Float(py)
            var color: (Float, Float, Float) = (0.32 + 0.1 * y / Float(height), 0.38, 0.46)
            let hair = cover(ellipse(x, y, cx, cy - ry * 0.12, rx * 1.12, ry * 1.08))
            color = mix(color, (0.16, 0.11, 0.08), hair)
            let skinShade = 1 - 0.18 * min(1, abs(x - cx) / rx)
            let skin = (0.88 * skinShade, 0.68 * skinShade, 0.56 * skinShade)
            color = mix(color, skin, cover(ellipse(x, y, cx, cy + ry * 0.08, rx, ry * 0.95)))
            for side: Float in [-1, 1] {
                let ex = cx + side * rx * 0.38, ey = cy - ry * 0.08
                color = mix(color, (0.3, 0.2, 0.15), cover(ellipse(x, y, ex, ey - ry * 0.16, rx * 0.22, ry * 0.035)))
                color = mix(color, (0.96, 0.96, 0.94), cover(ellipse(x, y, ex, ey, rx * 0.17, ry * 0.07)))
                color = mix(color, (0.25, 0.4, 0.55), cover(ellipse(x, y, ex, ey, rx * 0.07, rx * 0.07)))
                color = mix(color, (0.03, 0.03, 0.03), cover(ellipse(x, y, ex, ey, rx * 0.035, rx * 0.035)))
            }
            color = mix(color, (0.78, 0.55, 0.45), cover(ellipse(x, y, cx, cy + ry * 0.2, rx * 0.08, ry * 0.12)) * 0.5)
            color = mix(color, (0.72, 0.27, 0.3), cover(ellipse(x, y, cx, cy + ry * 0.47, rx * 0.34, ry * 0.075)))
            return color
        }
    }
}
