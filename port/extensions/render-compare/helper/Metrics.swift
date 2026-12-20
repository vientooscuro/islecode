import Accelerate
import Foundation

// All values are in 8-bit levels (0...255), whatever the depth of the source, so that every metric reads the same for
// an 8-bit PNG, a 16-bit one and a 10-bit video.
let peak: Double = 255

/// Gaussian weights of the SSIM window: 11 taps, sigma 1.5, summing to 1 (Wang et al. 2004, the window of
/// ssim_index.m and of scikit-image's structural_similarity with gaussian_weights=True).
let ssimRadius = 5
let ssimWeights: [Float] = {
    let raw = (-ssimRadius...ssimRadius).map { exp(-Double($0 * $0) / (2 * 1.5 * 1.5)) }
    let sum = raw.reduce(0, +)
    return raw.map { Float($0 / sum) }
}()
private let c1 = Float((0.01 * peak) * (0.01 * peak))
private let c2 = Float((0.03 * peak) * (0.03 * peak))

/// The rows of a run of work: `count` rows split into bands that run on all cores.
private func bands(_ count: Int, size: Int) -> Int { (count + size - 1) / size }

/// Mean SSIM of two planes of `width` × `height`, over the window positions that fit inside the picture (MATLAB's
/// 'valid', as scikit-image crops its border), with sigma² and the covariance as population moments
/// (use_sample_covariance=False). `fill(y, a, b)` writes row y of both planes. nil when the picture is smaller than
/// the window. Memory: per worker, the rows of one band and its 10-row halo, never the whole plane.
func meanSSIM(width: Int, height: Int, job: Job, fill: (Int, UnsafeMutablePointer<Float>, UnsafeMutablePointer<Float>) -> Void) throws -> Double? {
    let taps = 2 * ssimRadius + 1
    guard width >= taps, height >= taps else { return nil }
    let outWidth = width - 2 * ssimRadius, outHeight = height - 2 * ssimRadius
    let bandRows = 32
    let bandCount = bands(outHeight, size: bandRows)
    var sums = [Double](repeating: 0, count: bandCount)
    var stopped = false
    let lock = NSLock()
    let weights = ssimWeights
    sums.withUnsafeMutableBufferPointer { sums in
        let sums = sums.baseAddress!
        DispatchQueue.concurrentPerform(iterations: bandCount) { band in
            if job.cancelled {
                lock.lock(); stopped = true; lock.unlock()
                return
            }
            let o0 = band * bandRows, o1 = min(o0 + bandRows, outHeight)
            let rows = o1 - o0 + 2 * ssimRadius
            // Per worker: the band's rows of x, y, x², y² and xy filtered along the row (h), then down the columns
            // for one output row (v); vDSP does each tap as one multiply-add over the row.
            let plane = rows * outWidth
            let rowBuffers = UnsafeMutablePointer<Float>.allocate(capacity: width * 5)
            let h = UnsafeMutablePointer<Float>.allocate(capacity: plane * 5)
            let v = UnsafeMutablePointer<Float>.allocate(capacity: outWidth * 6)
            defer { rowBuffers.deallocate(); h.deallocate(); v.deallocate() }
            let la = rowBuffers, lb = rowBuffers + width, aa = rowBuffers + 2 * width, bb = rowBuffers + 3 * width, ab = rowBuffers + 4 * width
            let n = vDSP_Length(outWidth), full = vDSP_Length(width)
            func filter(_ source: (Int) -> UnsafePointer<Float>, into target: UnsafeMutablePointer<Float>) {
                var weight = weights[0]
                vDSP_vsmul(source(0), 1, &weight, target, 1, n)
                for k in 1..<taps {
                    weight = weights[k]
                    vDSP_vsma(source(k), 1, &weight, target, 1, target, 1, n)
                }
            }
            for r in 0..<rows {
                fill(o0 + r, la, lb)
                vDSP_vsq(la, 1, aa, 1, full)
                vDSP_vsq(lb, 1, bb, 1, full)
                vDSP_vmul(la, 1, lb, 1, ab, 1, full)
                for (i, line) in [la, lb, aa, bb, ab].enumerated() {
                    filter({ UnsafePointer(line + $0) }, into: h + i * plane + r * outWidth)
                }
            }
            let mx = v, my = v + outWidth, exx = v + 2 * outWidth, eyy = v + 3 * outWidth, exy = v + 4 * outWidth, map = v + 5 * outWidth
            var total: Double = 0
            for o in 0..<(o1 - o0) {
                for i in 0..<5 {
                    let column = h + i * plane
                    filter({ UnsafePointer(column + (o + $0) * outWidth) }, into: v + i * outWidth)
                }
                for x in 0..<outWidth {
                    let vx = exx[x] - mx[x] * mx[x], vy = eyy[x] - my[x] * my[x], cov = exy[x] - mx[x] * my[x]
                    map[x] = ((2 * mx[x] * my[x] + c1) * (2 * cov + c2)) / ((mx[x] * mx[x] + my[x] * my[x] + c1) * (vx + vy + c2))
                }
                var rowSum: Float = 0
                vDSP_sve(map, 1, &rowSum, n)
                total += Double(rowSum)
            }
            sums[band] = total
        }
    }
    if stopped { throw Cancelled() }
    return sums.reduce(0, +) / Double(outWidth * outHeight)
}

/// Differences of the channels of two pictures, accumulated per band.
struct Differences {
    var maxAbs: Float = 0
    var maxAt: (Int, Int) = (0, 0)
    var sumAbs: Double = 0
    var sumSquares: Double = 0
    var over: Int = 0
    var values: Int = 0
    var squaredValues: Int = 0

    mutating func merge(_ other: Differences) {
        // The first pixel in reading order wins a tie, whatever band finished first.
        if other.maxAbs > maxAbs || (other.maxAbs == maxAbs && (other.maxAt.1, other.maxAt.0) < (maxAt.1, maxAt.0)) { maxAbs = other.maxAbs; maxAt = other.maxAt }
        sumAbs += other.sumAbs
        sumSquares += other.sumSquares
        over += other.over
        values += other.values
        squaredValues += other.squaredValues
    }

    func json(pixels: Int) -> [String: Any] {
        let mse = squaredValues > 0 ? sumSquares / Double(squaredValues) : 0
        return [
            "maxAbs": Double(maxAbs),
            "maxAt": [maxAt.0, maxAt.1],
            "meanAbs": values > 0 ? sumAbs / Double(values) : 0,
            "mse": mse,
            "psnr": number(mse > 0 ? 10 * log10(peak * peak / mse) : nil),
            "identical": maxAbs == 0,
            "overCount": over,
            "overShare": pixels > 0 ? Double(over) / Double(pixels) : 0,
        ]
    }
}

/// Max and mean absolute difference over R, G, B and A, PSNR over R, G and B, the share of pixels with a channel
/// more than `threshold` apart, and SSIM of the luma Y' = 0.2126 R' + 0.7152 G' + 0.0722 B' (BT.709 weights on the
/// stored values). Pictures of different sizes are reported, not compared.
func imageMetrics(_ a: Raster, _ b: Raster, threshold: Float, job: Job) throws -> [String: Any] {
    guard a.width == b.width, a.height == b.height else {
        return ["sizeMismatch": true, "a": [a.width, a.height], "b": [b.width, b.height]]
    }
    let started = Date()
    let width = a.width, height = a.height
    let bandRows = 64
    let bandCount = bands(height, size: bandRows)
    var total = Differences()
    var stopped = false
    let lock = NSLock()
    DispatchQueue.concurrentPerform(iterations: bandCount) { band in
        if job.cancelled {
            lock.lock(); stopped = true; lock.unlock()
            return
        }
        let ra = UnsafeMutablePointer<Float>.allocate(capacity: width * 4), rb = UnsafeMutablePointer<Float>.allocate(capacity: width * 4)
        defer { ra.deallocate(); rb.deallocate() }
        var local = Differences()
        for y in (band * bandRows)..<min(height, (band + 1) * bandRows) {
            a.row(y, count: width, into: ra)
            b.row(y, count: width, into: rb)
            var rowSquares: Float = 0, rowAbs: Float = 0
            for x in 0..<width {
                let i = x * 4
                let dr = abs(ra[i] - rb[i]), dg = abs(ra[i + 1] - rb[i + 1]), db = abs(ra[i + 2] - rb[i + 2]), da = abs(ra[i + 3] - rb[i + 3])
                let m = max(max(dr, dg), max(db, da))
                if m > local.maxAbs { local.maxAbs = m; local.maxAt = (x, y) }
                if m > threshold { local.over += 1 }
                rowAbs += dr + dg + db + da
                rowSquares += dr * dr + dg * dg + db * db
            }
            local.sumAbs += Double(rowAbs)
            local.sumSquares += Double(rowSquares)
        }
        local.values = (min(height, (band + 1) * bandRows) - band * bandRows) * width * 4
        local.squaredValues = local.values / 4 * 3
        lock.lock(); total.merge(local); lock.unlock()
    }
    if stopped { throw Cancelled() }
    let ssim = try meanSSIM(width: width, height: height, job: job) { y, la, lb in
        let ra = UnsafeMutablePointer<Float>.allocate(capacity: width * 4)
        defer { ra.deallocate() }
        a.row(y, count: width, into: ra)
        for x in 0..<width { la[x] = 0.2126 * ra[x * 4] + 0.7152 * ra[x * 4 + 1] + 0.0722 * ra[x * 4 + 2] }
        b.row(y, count: width, into: ra)
        for x in 0..<width { lb[x] = 0.2126 * ra[x * 4] + 0.7152 * ra[x * 4 + 1] + 0.0722 * ra[x * 4 + 2] }
    }
    var result = total.json(pixels: width * height)
    result["ssim"] = number(ssim)
    result["width"] = width
    result["height"] = height
    result["seconds"] = Date().timeIntervalSince(started)
    return result
}

/// The same metrics on one plane of 16-bit words whose top bits hold the value (a 10-bit video luma plane), in 8-bit
/// levels (word / 256), and the flicker: the mean absolute difference between A's change from its previous frame and
/// B's change from its own.
func planeMetrics(_ a: UnsafePointer<UInt16>, _ b: UnsafePointer<UInt16>, previous: (UnsafePointer<UInt16>, UnsafePointer<UInt16>)?, width: Int, height: Int, threshold: Float, job: Job) throws -> [String: Any] {
    let bandRows = 64
    let bandCount = bands(height, size: bandRows)
    var total = Differences()
    var flicker: Double = 0
    let lock = NSLock()
    let scale: Float = 1.0 / 256
    DispatchQueue.concurrentPerform(iterations: bandCount) { band in
        var local = Differences()
        var localFlicker: Float = 0
        for y in (band * bandRows)..<min(height, (band + 1) * bandRows) {
            var rowAbs: Float = 0, rowSquares: Float = 0, rowFlicker: Float = 0
            for x in 0..<width {
                let i = y * width + x
                let va = Float(a[i]) * scale, vb = Float(b[i]) * scale
                let d = abs(va - vb)
                if d > local.maxAbs { local.maxAbs = d; local.maxAt = (x, y) }
                if d > threshold { local.over += 1 }
                rowAbs += d
                rowSquares += d * d
                if let (pa, pb) = previous {
                    rowFlicker += abs((va - Float(pa[i]) * scale) - (vb - Float(pb[i]) * scale))
                }
            }
            local.sumAbs += Double(rowAbs)
            local.sumSquares += Double(rowSquares)
            localFlicker += rowFlicker
        }
        local.values = (min(height, (band + 1) * bandRows) - band * bandRows) * width
        local.squaredValues = local.values
        lock.lock(); total.merge(local); flicker += Double(localFlicker); lock.unlock()
    }
    let ssim = try meanSSIM(width: width, height: height, job: job) { y, la, lb in
        for x in 0..<width {
            la[x] = Float(a[y * width + x]) * scale
            lb[x] = Float(b[y * width + x]) * scale
        }
    }
    var result = total.json(pixels: width * height)
    result["ssim"] = number(ssim)
    result["flicker"] = previous == nil ? NSNull() : flicker / Double(width * height)
    return result
}
