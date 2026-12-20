import UIKit

// The view hierarchy of the running app as JSON plus one PNG per view and layer (the layer alone, without its
// sublayers), written to a folder the editor owns. `RSInspectorEntry.dump(to:)` is plain Objective-C so that the
// debugger can call it with an expression while the app is paused at a breakpoint.
@MainActor final class Inspector {
    static let shared = Inspector()
    var channel: Channel?

    func handle(_ message: [String: Any]) {
        guard let directory = message["dir"] as? String else { return }
        let result = RSInspectorEntry.dump(to: directory)
        channel?.send(result.hasPrefix("error:") ? ["type": "hierarchy", "error": String(result.dropFirst(6))] : ["type": "hierarchy", "file": result])
    }
}

/// The debugger's way in: `(const char *)RSInspectorDump("/folder")` is an expression lldb can evaluate on a stopped
/// thread. The answer is the JSON file's path, or "error:" and a message; the string lives for the process (a few bytes).
@_cdecl("RSInspectorDump") public func inspectorDump(_ path: UnsafePointer<CChar>) -> UnsafePointer<CChar>? {
    UnsafePointer(strdup(RSInspectorEntry.dump(to: String(cString: path))))
}

/// For a running app: the debugger pauses it only long enough to call this, then lets it go; the dump runs on the main
/// run loop at a point where UIKit is consistent. The answer arrives as hierarchy.json in `path`.
@_cdecl("RSInspectorRequest") public func inspectorRequest(_ path: UnsafePointer<CChar>) -> Int32 {
    let folder = String(cString: path)
    DispatchQueue.main.async { _ = RSInspectorEntry.dump(to: folder) }
    return 1
}

enum RSInspectorEntry {
    /// Writes hierarchy.json and the images into `path`; returns the JSON file's path, or "error:..." text.
    static func dump(to path: String) -> String {
        if Thread.isMainThread {
            return MainActor.assumeIsolated { Snapshot(directory: path).write() }
        }
        return DispatchQueue.main.sync { MainActor.assumeIsolated { Snapshot(directory: path).write() } }
    }
}

@MainActor private final class Snapshot {
    let directory: String
    var nextID = 0
    var images = 0
    static let maxNodes = 4000
    static let maxImages = 1500

    init(directory: String) { self.directory = directory }

    func write() -> String {
        do {
            try FileManager.default.createDirectory(atPath: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            // SwiftUI builds its accessibility tree only when automation asks for it.
            enableAccessibilityTree()
            let screen = UIScreen.main
            let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
            let object: [String: Any] = [
                "version": 1,
                "app": Bundle.main.bundleIdentifier ?? "",
                "screen": ["width": screen.bounds.width, "height": screen.bounds.height, "scale": screen.scale],
                "windows": windows.map { window -> [String: Any] in
                    var node = describe(view: window, in: window)
                    node["windowLevel"] = window.windowLevel.rawValue
                    node["isKey"] = window.isKeyWindow
                    return node
                },
            ]
            let file = (directory as NSString).appendingPathComponent("hierarchy.json")
            try JSONSerialization.data(withJSONObject: object).write(to: URL(fileURLWithPath: file), options: .atomic)
            return file
        } catch {
            return "error:\(error.localizedDescription)"
        }
    }

    private func enableAccessibilityTree() {
        typealias Setter = @convention(c) (Bool) -> Void
        guard let handle = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW), let symbol = dlsym(handle, "_AXSSetAutomationEnabled") else { return }
        unsafeBitCast(symbol, to: Setter.self)(true)
    }

    private func color(_ color: UIColor?) -> String? {
        guard let color else { return nil }
        var (r, g, b, a) = (CGFloat(0), CGFloat(0), CGFloat(0), CGFloat(0))
        guard color.getRed(&r, green: &g, blue: &b, alpha: &a) else { return nil }
        return String(format: "#%02X%02X%02X%02X", Int(r * 255), Int(g * 255), Int(b * 255), Int(a * 255))
    }

    private func rect(_ rect: CGRect) -> [Double] { [rect.origin.x, rect.origin.y, rect.width, rect.height].map { $0.isFinite ? Double($0) : 0 } }

    private func address(_ object: AnyObject) -> String { String(format: "0x%lx", UInt(bitPattern: Unmanaged.passUnretained(object).toOpaque())) }

    private func describe(view: UIView, in window: UIWindow) -> [String: Any] {
        let id = nextID
        nextID += 1
        var node: [String: Any] = [
            "id": id, "kind": "view", "class": NSStringFromClass(type(of: view)), "address": address(view),
            "frame": rect(view.frame), "bounds": rect(view.bounds), "windowFrame": rect(view.convert(view.bounds, to: window)),
            "alpha": Double(view.alpha), "hidden": view.isHidden, "clips": view.clipsToBounds, "opaque": view.isOpaque,
            "interaction": view.isUserInteractionEnabled, "tag": view.tag,
        ]
        if let identifier = view.accessibilityIdentifier { node["accessibilityId"] = identifier }
        if let label = view.accessibilityLabel { node["accessibilityLabel"] = label }
        if let background = color(view.backgroundColor) { node["background"] = background }
        node["tint"] = color(view.tintColor)
        if let controller = view.next as? UIViewController, controller.view === view { node["controller"] = NSStringFromClass(type(of: controller)) }
        node["layer"] = layerProperties(view.layer)
        node["properties"] = properties(of: view)
        node["ambiguous"] = view.hasAmbiguousLayout
        node["constraints"] = view.constraints.prefix(100).map(constraint)
        node["layoutConstraints"] = view.constraintsAffectingLayout(for: .horizontal).prefix(40).map(constraint) + view.constraintsAffectingLayout(for: .vertical).prefix(40).map(constraint)
        node["image"] = image(of: view.layer, id: id)
        if nextID < Self.maxNodes {
            var children = view.subviews.map { describe(view: $0, in: window) }
            let viewLayers = Set(view.subviews.map { ObjectIdentifier($0.layer) })
            children += (view.layer.sublayers ?? []).filter { !viewLayers.contains(ObjectIdentifier($0)) }.map { describe(layer: $0, in: window, owner: view) }
            if String(describing: type(of: view)).contains("HostingView") {
                children += accessibilityElements(of: view, window: window)
            }
            node["children"] = children
        }
        return node
    }

    private func describe(layer: CALayer, in window: UIWindow, owner: UIView) -> [String: Any] {
        let id = nextID
        nextID += 1
        var node: [String: Any] = [
            "id": id, "kind": "layer", "class": NSStringFromClass(type(of: layer)), "address": address(layer),
            "frame": rect(layer.frame), "bounds": rect(layer.bounds), "windowFrame": rect(owner.layer.convert(layer.frame, to: window.layer)),
            "alpha": Double(layer.opacity), "hidden": layer.isHidden, "clips": layer.masksToBounds, "opaque": layer.isOpaque,
            "interaction": false, "tag": 0, "layer": layerProperties(layer), "properties": [[String: Any]](), "constraints": [[String: Any]](), "layoutConstraints": [[String: Any]](),
        ]
        node["image"] = image(of: layer, id: id)
        if nextID < Self.maxNodes {
            node["children"] = (layer.sublayers ?? []).map { describe(layer: $0, in: window, owner: owner) }
        }
        return node
    }

    private func layerProperties(_ layer: CALayer) -> [String: Any] {
        var properties: [String: Any] = ["class": NSStringFromClass(type(of: layer)), "cornerRadius": Double(layer.cornerRadius), "borderWidth": Double(layer.borderWidth), "opacity": Double(layer.opacity), "masksToBounds": layer.masksToBounds, "zPosition": Double(layer.zPosition)]
        if layer.shadowOpacity > 0 { properties["shadow"] = ["opacity": Double(layer.shadowOpacity), "radius": Double(layer.shadowRadius), "offset": [Double(layer.shadowOffset.width), Double(layer.shadowOffset.height)]] }
        if let border = layer.borderColor, layer.borderWidth > 0 { properties["borderColor"] = color(UIColor(cgColor: border)) }
        if layer.mask != nil { properties["hasMask"] = true }
        return properties
    }

    private func properties(of view: UIView) -> [[String: Any]] {
        var list: [[String: Any]] = []
        func add(_ name: String, _ value: Any?) { if let value { list.append(["name": name, "value": "\(value)"]) } }
        switch view {
        case let label as UILabel:
            add("text", label.text); add("font", "\(label.font.fontName) \(label.font.pointSize)"); add("textColor", color(label.textColor)); add("lines", label.numberOfLines)
        case let button as UIButton:
            add("title", button.currentTitle); add("selected", button.isSelected); add("enabled", button.isEnabled)
        case let control as UIControl:
            add("enabled", control.isEnabled); add("selected", control.isSelected)
        case let imageView as UIImageView:
            add("image", imageView.image.map { "\($0.size.width) x \($0.size.height) @\($0.scale)x" }); add("contentMode", imageView.contentMode.rawValue)
        case let scroll as UIScrollView:
            add("contentSize", NSCoder.string(for: scroll.contentSize)); add("contentOffset", NSCoder.string(for: scroll.contentOffset)); add("adjustedInset", NSCoder.string(for: scroll.adjustedContentInset))
        case let field as UITextField:
            add("text", field.text); add("placeholder", field.placeholder)
        case let text as UITextView:
            add("text", text.text)
        default: break
        }
        add("safeAreaInsets", NSCoder.string(for: view.safeAreaInsets))
        add("contentHuggingH", view.contentHuggingPriority(for: .horizontal).rawValue)
        add("contentHuggingV", view.contentHuggingPriority(for: .vertical).rawValue)
        add("compressionResistanceH", view.contentCompressionResistancePriority(for: .horizontal).rawValue)
        add("compressionResistanceV", view.contentCompressionResistancePriority(for: .vertical).rawValue)
        add("translatesAutoresizingMaskIntoConstraints", view.translatesAutoresizingMaskIntoConstraints)
        add("intrinsicContentSize", NSCoder.string(for: view.intrinsicContentSize))
        return list
    }

    private func constraint(_ constraint: NSLayoutConstraint) -> [String: Any] {
        func item(_ object: AnyObject?) -> String { object.map { "\(type(of: $0)) \(address($0))" } ?? "-" }
        var result: [String: Any] = [
            "first": item(constraint.firstItem), "firstAttribute": constraint.firstAttribute.rawValue, "relation": constraint.relation.rawValue,
            "second": item(constraint.secondItem), "secondAttribute": constraint.secondAttribute.rawValue, "constant": Double(constraint.constant),
            "multiplier": Double(constraint.multiplier), "priority": Double(constraint.priority.rawValue), "active": constraint.isActive, "description": constraint.description,
        ]
        if let identifier = constraint.identifier { result["identifier"] = identifier }
        return result
    }

    // The elements SwiftUI exposes to accessibility: what can be seen of its views beyond the hosting view's own layers.
    private func accessibilityElements(of view: UIView, window: UIWindow) -> [[String: Any]] {
        var result: [[String: Any]] = []
        var seen = Set<ObjectIdentifier>()
        func walk(_ element: Any, depth: Int) {
            guard depth < 12, result.count < 400, seen.count < 3000 else { return }
            guard let object = element as? NSObject, seen.insert(ObjectIdentifier(object)).inserted else { return }
            let frame = object.accessibilityFrame
            let local = window.convert(window.screen.coordinateSpace.convert(frame, to: window.coordinateSpace), to: window)
            let id = nextID
            nextID += 1
            result.append([
                "id": id, "kind": "accessibility", "class": NSStringFromClass(type(of: object)), "address": address(object), "frame": rect(local), "bounds": rect(CGRect(origin: .zero, size: local.size)), "windowFrame": rect(local),
                "alpha": 1.0, "hidden": false, "clips": false, "opaque": false, "interaction": false, "tag": 0,
                "accessibilityLabel": object.accessibilityLabel ?? "", "accessibilityId": (object as? UIAccessibilityIdentification)?.accessibilityIdentifier ?? "",
                "properties": [["name": "traits", "value": "\(object.accessibilityTraits.rawValue)"], ["name": "value", "value": object.accessibilityValue ?? ""]],
                "constraints": [[String: Any]](), "layoutConstraints": [[String: Any]](), "layer": [String: Any](),
            ])
            let count = object.accessibilityElementCount()
            if count != NSNotFound, count > 0 { for index in 0..<min(count, 100) { if let child = object.accessibilityElement(at: index) { walk(child, depth: depth + 1) } } }
        }
        let count = view.accessibilityElementCount()
        if count != NSNotFound, count > 0 { for index in 0..<min(count, 100) { if let child = view.accessibilityElement(at: index) { walk(child, depth: 0) } } }
        else { (view.accessibilityElements ?? []).prefix(100).forEach { walk($0, depth: 0) } }
        return result
    }

    // The layer alone: its sublayers are hidden for the render and put back at once, without a run loop turn.
    private func image(of layer: CALayer, id: Int) -> String? {
        let size = layer.bounds.size
        guard images < Self.maxImages, size.width >= 1, size.height >= 1, size.width * size.height < 4_000_000 else { return nil }
        let sublayers = layer.sublayers ?? []
        let hidden = sublayers.map(\.isHidden)
        sublayers.forEach { $0.isHidden = true }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let format = UIGraphicsImageRendererFormat.preferred()
        format.opaque = false
        let data = UIGraphicsImageRenderer(size: size, format: format).pngData { context in layer.render(in: context.cgContext) }
        for (sublayer, was) in zip(sublayers, hidden) { sublayer.isHidden = was }
        CATransaction.commit()
        let name = "\(id).png"
        guard (try? data.write(to: URL(fileURLWithPath: (directory as NSString).appendingPathComponent(name)))) != nil else { return nil }
        images += 1
        return name
    }
}
