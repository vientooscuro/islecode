import UIKit

// Listen to updates UIKit already produces. Moving frames are JPEGs, followed by one settled PNG.
@MainActor final class FrameCapture {
    var target: (() -> UIView?)?
    var send: ((Data) -> Void)?
    var paused = false {
        didSet {
            if paused {
                trailing?.invalidate()
                trailing = nil
            }
            if #available(iOS 18, *) { (link as? UIUpdateLink)?.isEnabled = !paused }
        }
    }

    private var link: AnyObject?
    private var observer: CFRunLoopObserver?
    private var trailing: Timer?
    private var lastHash: UInt64 = 0
    private var lastTime: CFTimeInterval = 0
    private static let interval: CFTimeInterval = 1.0 / 30
    private var settledSent = false
    private var sequence: UInt32 = 0
    private var quietUntil: CFTimeInterval = 0

    private func observeUpdates() {
        guard link == nil, observer == nil, let window = target?()?.window else { return }
        if #available(iOS 18, *) {
            let updates = UIUpdateLink(view: window)
            updates.addAction(to: .afterCATransactionCommit) { [weak self] _, _ in self?.wake() }
            updates.isEnabled = !paused
            link = updates
            return
        }
        let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, 2_000_001) { [weak self] _, _ in
            MainActor.assumeIsolated { self?.wake() }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        self.observer = observer
    }

    /// A new preview or a resume: the next wake-up sends a frame whatever the last one was.
    func reset() {
        observeUpdates()
        trailing?.invalidate()
        trailing = nil
        lastHash = 0
        lastTime = 0
        quietUntil = CACurrentMediaTime() + 0.12
        settledSent = false
        arm(after: 0.02)
    }

    /// Input arrived: the answer takes a few run loop turns.
    func activity() {
        quietUntil = CACurrentMediaTime() + 0.25
        settledSent = false
        arm(after: Self.interval)
    }

    private func arm(after delay: TimeInterval) {
        guard trailing == nil, !paused else { return }
        trailing = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.trailing = nil
                self?.wake()
            }
        }
    }

    private func wake() {
        guard !paused, target?()?.window != nil else { return }
        let now = CACurrentMediaTime()
        if now - lastTime < Self.interval {
            if !settledSent { arm(after: Self.interval - (now - lastTime)) }
            return
        }
        lastTime = now
        guard let image = snapshot() else { return }
        let hash = Self.hash(image)
        if hash == lastHash {
            // An answer to input can take a few turns: do not call the frame settled before the quiet period ends.
            if now < quietUntil {
                arm(after: min(quietUntil - now, 0.1))
                return
            }
            if !settledSent {
                trailing?.invalidate()
                trailing = nil
                settledSent = true
                if let still = snapshot(still: true) { emit(still, png: true) }
            }
            return
        }
        lastHash = hash
        settledSent = false
        emit(image, png: false)
        arm(after: 0.15)
    }

    private func snapshot(still: Bool = false) -> UIImage? {
        guard let container = target?() else { return nil }
        let size = container.bounds.size
        guard size.width >= 1, size.height >= 1, size.width <= 4096, size.height <= 4096, size.width * size.height <= 8_388_608 else { return nil }
        let format = UIGraphicsImageRendererFormat.preferred()
        format.scale = still ? min(format.scale, 2, sqrt(16_777_216 / (size.width * size.height))) : 1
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
