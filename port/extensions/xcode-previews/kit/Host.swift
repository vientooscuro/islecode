import SwiftUI
import UIKit

// Mode 1 (host): the app's UIApplicationMain is replaced (Interpose.m) so a delegate of ours runs instead of the
// app's root UI, and the preview the editor chose is the only content. Mode 2 (inspect): the app runs as it is and
// the kit only answers requests (Inspector.swift).
@_cdecl("RSPreviewKitMainMode") func previewKitMainMode() -> Int32 {
    ProcessInfo.processInfo.environment["RSPREVIEW_MODE"] == "host" ? 1 : 0
}

@_cdecl("RSPreviewKitStart") func previewKitStart() {
    switch ProcessInfo.processInfo.environment["RSPREVIEW_MODE"] {
    case "host":
        installCrashHandler()
    case "inspect":
        // A launch screen can become key before the application window has its content.
        for notification in [UIScene.didActivateNotification, UIApplication.didBecomeActiveNotification, UIWindow.didBecomeKeyNotification] {
            NotificationCenter.default.addObserver(forName: notification, object: nil, queue: .main) { _ in
                DispatchQueue.main.async {
                    let ready = UIApplication.shared.connectedScenes.contains { scene in
                        guard let scene = scene as? UIWindowScene, scene.activationState == .foregroundActive else { return false }
                        return scene.windows.contains { $0.isKeyWindow && $0.rootViewController?.viewIfLoaded?.window != nil }
                    }
                    if ready { Host.shared.connect() }
                }
            }
        }
    default:
        break
    }
}

@objc(RSPreviewHostDelegate) final class HostDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: "RSPreview", sessionRole: connectingSceneSession.role)
        configuration.delegateClass = HostScene.self
        return configuration
    }
}

@objc(RSPreviewHostScene) final class HostScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        self.window = window
        Host.shared.window = window
        Host.shared.connect()
    }
}

private let categories: [String: UIContentSizeCategory] = [
    "xSmall": .extraSmall, "small": .small, "medium": .medium, "large": .large, "xLarge": .extraLarge, "xxLarge": .extraExtraLarge, "xxxLarge": .extraExtraExtraLarge,
    "accessibility1": .accessibilityMedium, "accessibility2": .accessibilityLarge, "accessibility3": .accessibilityExtraLarge,
    "accessibility4": .accessibilityExtraExtraLarge, "accessibility5": .accessibilityExtraExtraExtraLarge,
]

@MainActor final class Host {
    static let shared = Host()

    var window: UIWindow?
    private var channel: Channel?
    private var catalog: [PreviewItem] = []
    private lazy var capture = FrameCapture()
    private var showing: String?

    func connect() {
        guard channel == nil else { return }
        let environment = ProcessInfo.processInfo.environment
        guard let path = environment["RSPREVIEW_SOCKET"], let token = environment["RSPREVIEW_TOKEN"], let channel = Channel(path: path, token: token) else { return }
        self.channel = channel
        channel.onMessage = { message in DispatchQueue.main.async { MainActor.assumeIsolated { Host.shared.handle(message) } } }
        if environment["RSPREVIEW_MODE"] == "host" { channel.onClose = { exit(0) } }
        channel.start()
        if environment["RSPREVIEW_MODE"] == "host" {
            capture.send = { [weak channel] data in channel?.send(frame: data) }
            capture.target = { Presenter.stage }
            catalog = loadCatalog()
            sendCatalog()
        }
        Inspector.shared.channel = channel
    }

    private func sendCatalog() {
        let screen = UIScreen.main
        let previews = catalog.map { item -> [String: Any] in
            let layout: [String: Any] = switch item.layout {
            case .device: ["kind": "device"]
            case .sizeThatFits: ["kind": "sizeThatFits"]
            case .fixed(let width, let height): ["kind": "fixed", "width": Double(width), "height": Double(height)]
            }
            return ["id": item.id, "name": item.name, "fileID": item.fileID, "typeName": item.typeName, "line": item.line, "kind": item.kind.rawValue, "layout": layout, "orientation": item.orientation]
        }
        channel?.send(["type": "catalog", "previews": previews, "screen": ["width": Double(screen.bounds.width), "height": Double(screen.bounds.height), "scale": Double(screen.scale)], "os": UIDevice.current.systemVersion])
    }

    func handle(_ message: [String: Any]) {
        switch message["type"] as? String {
        case "show":
            guard let id = message["id"] as? String, let item = catalog.first(where: { $0.id == id }) else { return fail("No preview \(message["id"] ?? "")") }
            press = nil
            showing = id
            let scheme = message["scheme"] as? String ?? "system"
            let orientation = (message["orientation"] as? String).flatMap { $0 == "auto" ? nil : $0 } ?? item.orientation
            guard let window else { return fail("The window is not ready") }
            Presenter.show(item: item, in: window, scheme: scheme, landscape: orientation.hasPrefix("landscape"), category: (message["category"] as? String).flatMap { categories[$0] })
            capture.reset()
            channel?.send(["type": "shown", "id": id, "width": Double(Presenter.stage?.bounds.width ?? 0), "height": Double(Presenter.stage?.bounds.height ?? 0)])
        case "touch":
            guard let phase = message["phase"] as? String, let x = message["x"] as? Double, let y = message["y"] as? Double else { return }
            sendTouch(phase: ["down": 0, "move": 1, "up": 2][phase], x: x, y: y)
        case "scroll":
            guard let x = message["x"] as? Double, let y = message["y"] as? Double, let dx = message["dx"] as? Double, let dy = message["dy"] as? Double else { return }
            scroll(x: x, y: y, dx: dx, dy: dy)
        case "pause": capture.paused = true
        case "resume":
            capture.paused = false
            capture.reset()
        case "reload":
            catalog = loadCatalog()
            sendCatalog()
        case "hierarchy":
            Inspector.shared.handle(message)
        default: break
        }
    }

    private func fail(_ text: String) {
        channel?.send(["type": "error", "message": text])
    }

    // SwiftUI does not act on the synthesized touches of a plain tap (its gestures need what only the system's
    // digitizer delivers), but it answers accessibility activation: a short press on a SwiftUI view also activates the
    // element under the finger. UIKit controls and scroll views get the touches only.
    private var press: (start: CGPoint, time: TimeInterval, travel: CGFloat, swiftUI: Bool)?

    private func sendTouch(phase: Int?, x: Double, y: Double) {
        guard let phase, let window, x.isFinite, y.isFinite else { return }
        let point = Presenter.windowPoint(CGPoint(x: x, y: y), in: window)
        let now = ProcessInfo.processInfo.systemUptime
        switch phase {
        case 0:
            let hit = window.hitTest(point, with: nil)
            let swiftUI = hit.map { String(describing: type(of: $0)).contains("HostingView") } ?? false
            if swiftUI { Accessibility.enable() }
            press = (point, now, 0, swiftUI)
        case 1:
            if var current = press {
                current.travel = max(current.travel, hypot(point.x - current.start.x, point.y - current.start.y))
                press = current
            }
        default: break
        }
        if !RSSendTouch(window, point, Int32(phase), now) {
            channel?.send(["type": "warning", "message": "UIKit did not accept a synthesized touch."])
        }
        if phase == 2, let tapped = press, tapped.swiftUI, tapped.travel < 12, hypot(point.x - tapped.start.x, point.y - tapped.start.y) < 12, now - tapped.time < 0.7 {
            _ = Accessibility.activate(at: point, in: window)
        }
        if phase == 2 { press = nil }
        capture.activity()
    }

    // Wheel deltas are already in canvas points. Starting a nested run loop for each event reorders gestures.
    private func scroll(x: Double, y: Double, dx: Double, dy: Double) {
        guard let window, x.isFinite, y.isFinite, dx.isFinite, dy.isFinite else { return }
        let point = Presenter.windowPoint(CGPoint(x: x, y: y), in: window)
        var hit = window.hitTest(point, with: nil)
        while let view = hit {
            hit = view.superview
            guard let scroll = view as? UIScrollView, scroll.isScrollEnabled else { continue }
            let insets = scroll.adjustedContentInset
            let offset = scroll.contentOffset
            let limitX = scroll.contentSize.width + insets.right - scroll.bounds.width
            let limitY = scroll.contentSize.height + insets.bottom - scroll.bounds.height
            let next = CGPoint(
                x: max(-insets.left, min(offset.x + dx, limitX)),
                y: max(-insets.top, min(offset.y + dy, limitY))
            )
            guard next != offset else { continue }
            scroll.setContentOffset(next, animated: false)
            capture.activity()
            return
        }
    }
}

/// Puts a preview's controller at the root of the window and sizes the window to the preview. The root is the
/// controller itself when the preview fits the screen (SwiftUI's preferredColorScheme only works there); a bigger
/// canvas, a landscape device, sits in a scaled container.
@MainActor enum Presenter {
    /// The view whose bounds are the preview's canvas: what a frame shows and what points are relative to.
    private(set) static var stage: UIView?

    static func show(item: PreviewItem, in window: UIWindow, scheme: String, landscape: Bool, category: UIContentSizeCategory?) {
        let screen = UIScreen.main.bounds.size
        let (short, long) = (min(screen.width, screen.height), max(screen.width, screen.height))
        let device = landscape ? CGSize(width: long, height: short) : CGSize(width: short, height: long)
        let controller = item.make()
        window.frame = CGRect(origin: CGPoint.zero, size: CGSize(width: short, height: long))
        window.rootViewController = UIViewController()
        window.rootViewController = controller
        window.backgroundColor = .systemBackground
        window.overrideUserInterfaceStyle = scheme == "dark" ? .dark : scheme == "light" ? .light : .unspecified
        window.traitOverrides.preferredContentSizeCategory = category ?? UIScreen.main.traitCollection.preferredContentSizeCategory
        if landscape, UIDevice.current.userInterfaceIdiom == .phone {
            window.traitOverrides.verticalSizeClass = .compact
        } else {
            window.traitOverrides.remove(UITraitVerticalSizeClass.self)
        }
        controller.view.layoutIfNeeded()
        var size = device
        var flat = false
        switch item.layout {
        case .device:
            if item.kind == .uiView {
                size = fitting(controller, in: device)
                flat = true
            }
        case .sizeThatFits:
            size = fitting(controller, in: device)
            flat = true
        case .fixed(let width, let height):
            if width.isFinite, height.isFinite, width >= 1, height >= 1, width <= 4096, height <= 4096, width * height <= 8_388_608 {
                size = CGSize(width: width, height: height)
            }
            flat = true
        }
        if size.width <= short + 0.5, size.height <= long + 0.5, !landscape || flat {
            window.frame = CGRect(origin: .zero, size: size)
            controller.additionalSafeAreaInsets = .zero
            window.layoutIfNeeded()
            let insets = controller.view.safeAreaInsets
            if flat {
                controller.additionalSafeAreaInsets = UIEdgeInsets(top: -insets.top, left: -insets.left, bottom: -insets.bottom, right: -insets.right)
            }
            window.layoutIfNeeded()
            stage = controller.view
            return
        }
        let wrapper = UIViewController()
        window.rootViewController = wrapper
        let canvas = UIView(frame: CGRect(origin: .zero, size: size))
        canvas.backgroundColor = .systemBackground
        canvas.clipsToBounds = true
        wrapper.view.addSubview(canvas)
        wrapper.addChild(controller)
        controller.view.frame = canvas.bounds
        canvas.addSubview(controller.view)
        controller.didMove(toParent: wrapper)
        let scale = min(short / size.width, long / size.height, 1)
        canvas.layer.anchorPoint = .zero
        canvas.layer.position = .zero
        canvas.transform = CGAffineTransform(scaleX: scale, y: scale)
        window.frame = CGRect(origin: .zero, size: CGSize(width: size.width * scale, height: size.height * scale))
        // The insets of a landscape phone: the sensor housing at one side, the home indicator below.
        let side = UIScreen.main.bounds.height > 800 ? 62.0 : 47.0
        controller.additionalSafeAreaInsets = .zero
        canvas.layoutIfNeeded()
        let current = controller.view.safeAreaInsets
        controller.additionalSafeAreaInsets = landscape ? UIEdgeInsets(top: -current.top, left: side - current.left, bottom: 21 - current.bottom, right: side - current.right) : .zero
        canvas.layoutIfNeeded()
        stage = canvas
    }

    /// A point of the canvas in window coordinates, which is where touches are delivered.
    static func windowPoint(_ point: CGPoint, in window: UIWindow) -> CGPoint {
        stage.map { $0.convert(point, to: window) } ?? point
    }

    private static func fitting(_ controller: UIViewController, in limit: CGSize) -> CGSize {
        var size = (controller as? UIHostingController<AnyView>)?.sizeThatFits(in: limit) ?? .zero
        if size.width <= 0 || size.height <= 0 {
            size = controller.view.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize, withHorizontalFittingPriority: .fittingSizeLevel, verticalFittingPriority: .fittingSizeLevel)
        }
        if size.width <= 0 || size.height <= 0 {
            size = controller.view.sizeThatFits(limit)
        }
        return CGSize(width: size.width > 0 ? min(size.width.rounded(.up), limit.width) : limit.width, height: size.height > 0 ? min(size.height.rounded(.up), limit.height) : limit.height)
    }
}
