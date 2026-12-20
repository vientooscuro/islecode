import UIKit

// Frames are taken from inside the app, only after the main run loop did work. Nothing runs while the app is idle:
// a frame identical to the last one ends the chain and backs the interval off. A moving frame is a JPEG; the frame
// that settles is a PNG.
@MainActor final class FrameCapture {
    var target: (() -> UIView?)?
    var send: ((Data) -> Void)?
    var paused = false

    private var observer: CFRunLoopObserver?
    private var trailing: Timer?
    private var lastHash: UInt64 = 0
    private var lastTime: CFTimeInterval = 0
    private var interval: CFTimeInterval = 0.05
    private var settledSent = false
    private var sequence: UInt32 = 0
    private var quietUntil: CFTimeInterval = 0

    init() {
        let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 2_000_001) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.wake() }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        self.observer = observer
    }

    /// A new preview or a resume: the next wake-up sends a frame whatever the last one was.
    func reset() {
        lastHash = 0
        interval = 0.05
        settledSent = false
        arm(after: 0.02)
    }

    /// Input arrived: the answer takes a few run loop turns.
    func activity() {
        quietUntil = CACurrentMediaTime() + 0.4
        interval = 0.05
        settledSent = false
        arm(after: 0.05)
    }

    private func arm(after delay: TimeInterval) {
        guard trailing == nil, !paused else { return }
        trailing = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.trailing = nil }
        }
    }

    private func wake() {
        guard !paused, target?()?.window != nil else { return }
        let now = CACurrentMediaTime()
        if now - lastTime < interval {
            arm(after: interval - (now - lastTime))
            return
        }
        lastTime = now
        guard let image = snapshot() else { return }
        let hash = Self.hash(image)
        if hash == lastHash {
            // An answer to input can take a few turns: do not call the frame settled before the quiet period ends.
            if now < quietUntil {
                arm(after: 0.1)
                return
            }
            interval = min(interval * 2, 1)
            if !settledSent {
                settledSent = true
                emit(image, png: true)
            }
            return
        }
        lastHash = hash
        interval = 0.05
        settledSent = false
        emit(image, png: false)
        arm(after: 0.15)
    }

    func snapshot() -> UIImage? {
        guard let container = target?(), container.bounds.width > 0 else { return nil }
        let format = UIGraphicsImageRendererFormat.preferred()
        format.opaque = false
        return UIGraphicsImageRenderer(size: container.bounds.size, format: format).image { _ in
            container.drawHierarchy(in: container.bounds, afterScreenUpdates: false)
        }
    }

    private func emit(_ image: UIImage, png: Bool) {
        guard let data = png ? image.pngData() : image.jpegData(compressionQuality: 0.7) else { return }
        sequence &+= 1
        var frame = Data([png ? 1 : 0])
        frame.append(contentsOf: withUnsafeBytes(of: sequence.bigEndian) { Array($0) })
        frame.append(contentsOf: withUnsafeBytes(of: UInt16(min(image.size.width, 65535)).bigEndian) { Array($0) })
        frame.append(contentsOf: withUnsafeBytes(of: UInt16(min(image.size.height, 65535)).bigEndian) { Array($0) })
        frame.append(data)
        send?(frame)
    }

    private static func hash(_ image: UIImage) -> UInt64 {
        guard let data = image.cgImage?.dataProvider?.data, let bytes = CFDataGetBytePtr(data) else { return 0 }
        var hash: UInt64 = 0xcbf29ce484222325
        let words = CFDataGetLength(data) / 8
        bytes.withMemoryRebound(to: UInt64.self, capacity: words) { pointer in
            for index in 0..<words {
                hash = (hash ^ pointer[index]) &* 0x100000001b3
            }
        }
        return hash
    }
}
