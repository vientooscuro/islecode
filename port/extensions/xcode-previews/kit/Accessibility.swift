import UIKit

// SwiftUI draws its views and builds accessibility elements for them only when automation asks. Activating the
// element under a point is the tap that does not depend on UIKit's private touch path.
@MainActor enum Accessibility {
    private static let enableAutomation: Void = {
        typealias Setter = @convention(c) (Bool) -> Void
        guard let handle = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW), let symbol = dlsym(handle, "_AXSSetAutomationEnabled") else { return }
        unsafeBitCast(symbol, to: Setter.self)(true)
    }()

    static func enable() { _ = enableAutomation }

    static func activate(at point: CGPoint, in window: UIWindow) -> Bool {
        let screenPoint = window.convert(point, to: window.screen.coordinateSpace)
        var best: NSObject?
        // Accessibility trees share elements between parents; the set and the budget keep the walk finite.
        var seen = Set<ObjectIdentifier>()
        func walk(_ element: NSObject, depth: Int) {
            guard depth < 16, seen.count < 3000, seen.insert(ObjectIdentifier(element)).inserted else { return }
            if element.isAccessibilityElement, element.accessibilityFrame.contains(screenPoint) { best = element }
            let count = element.accessibilityElementCount()
            if count != NSNotFound, count > 0 {
                for index in 0..<min(count, 200) { if let child = element.accessibilityElement(at: index) as? NSObject { walk(child, depth: depth + 1) } }
            } else if let elements = element.accessibilityElements {
                elements.prefix(200).forEach { if let child = $0 as? NSObject { walk(child, depth: depth + 1) } }
            }
            if let view = element as? UIView { view.subviews.forEach { walk($0, depth: depth + 1) } }
        }
        walk(window, depth: 0)
        return best?.accessibilityActivate() ?? false
    }
}
