import DeveloperToolsSupport
import SwiftUI
import UIKit

enum PreviewKind: String {
    case swiftUI, uiView, viewController
}

enum Layout {
    case device
    case sizeThatFits
    case fixed(CGFloat, CGFloat)
}

/// One preview a file declares. `make` builds a fresh instance on every call, so a reload starts from the initial state.
struct PreviewItem {
    let id: String
    let name: String
    let fileID: String
    let typeName: String
    let line: Int
    let kind: PreviewKind
    let layout: Layout
    let orientation: String
    let make: @MainActor () -> UIViewController
}

// The payload of `DefaultPreviewSource.Structure.singlePreview` is `(makeBody: @MainActor () -> Body)`: SwiftUI hides
// these types (SPI), so the thick closure is read out of the reflected value. ViewPreviewBody is one `any View` (checked
// at runtime below); UIView and UIViewController previews return one reference.
private func closureWords(_ value: Any) -> (UnsafeRawPointer, UnsafeRawPointer?)? {
    var copy = value
    return withUnsafeBytes(of: &copy) { bytes in
        guard bytes.count >= 16, let function = bytes.load(as: UnsafeRawPointer?.self) else { return nil }
        return (function, bytes.load(fromByteOffset: 8, as: UnsafeRawPointer?.self))
    }
}

private func valueSize(_ type: Any.Type) -> Int {
    let metadata = unsafeBitCast(type, to: UnsafeRawPointer.self)
    return metadata.load(fromByteOffset: -8, as: UnsafeRawPointer.self).load(fromByteOffset: 64, as: Int.self)
}

private struct Source {
    let kind: PreviewKind
    let body: @MainActor () -> UIViewController
}

@MainActor private func source(of preview: Preview) -> Source? {
    guard let source = Mirror(reflecting: preview).descendant("dataSource", "preview") else { return nil }
    let name = String(describing: type(of: source))
    guard let structure = Mirror(reflecting: source).descendant("structure"),
          let payload = Mirror(reflecting: structure).children.first,
          payload.label == "singlePreview",
          let closure = Mirror(reflecting: payload.value).children.first?.value,
          let words = closureWords(closure) else { return nil }
    typealias Raw = (UnsafeRawPointer, UnsafeRawPointer?)
    if name.contains("<UIViewController>") {
        let make = unsafeBitCast(words as Raw, to: (@MainActor () -> UIViewController).self)
        return Source(kind: .viewController, body: make)
    }
    if name.contains("<UIView>") {
        let make = unsafeBitCast(words as Raw, to: (@MainActor () -> UIView).self)
        return Source(kind: .uiView, body: { wrap(view: make()) })
    }
    // The generic argument of DefaultPreviewSource sits after the kind and descriptor words of its metadata.
    let arguments = unsafeBitCast(type(of: source), to: UnsafePointer<UnsafeRawPointer?>.self)
    guard name.contains("<ViewPreviewBody>"), let argument = arguments[2], valueSize(unsafeBitCast(argument, to: Any.Type.self)) == MemoryLayout<ViewBody>.size else { return nil }
    let make = unsafeBitCast(words as Raw, to: (@MainActor () -> ViewBody).self)
    return Source(kind: .swiftUI, body: { UIHostingController(rootView: AnyView(make().body)) })
}

// SwiftUI's ViewPreviewBody: one `any View`.
private struct ViewBody { var body: any View }

@MainActor private func wrap(view: UIView) -> UIViewController {
    let controller = UIViewController()
    controller.view = view
    return controller
}

private func orientationName(_ value: Any) -> String {
    let text = String(describing: value)
    return ["portraitUpsideDown", "landscapeLeft", "landscapeRight"].first { text.hasSuffix($0) } ?? "portrait"
}

private func layout(_ value: PreviewLayout) -> Layout {
    switch value {
    case .device: .device
    case .sizeThatFits: .sizeThatFits
    case .fixed(let width, let height): .fixed(width, height)
    default: .device
    }
}

@MainActor func loadCatalog() -> [PreviewItem] {
    var items: [PreviewItem] = []
    for found in findPreviewTypes() {
        if found.proto == "PreviewRegistry" {
            func collect<R: PreviewRegistry>(_: R.Type) {
                guard let preview = try? R.makePreview() else { return }
                items.append(registryItem(R.self, preview))
            }
            if let registry = found.metadata as? any PreviewRegistry.Type { collect(registry) }
        } else {
            func collect<P: PreviewProvider>(_: P.Type) {
                for preview in P._allPreviews {
                    let index = preview.id
                    items.append(PreviewItem(
                        id: "\(found.name)#\(index)", name: preview.displayName ?? "\(found.name.split(separator: ".").last ?? "")",
                        fileID: "", typeName: found.name, line: 0, kind: .swiftUI, layout: layout(preview.layout), orientation: orientationName(preview.interfaceOrientation),
                        make: { UIHostingController(rootView: AnyView(ProviderView<P>(index: index))) }))
                }
            }
            if let provider = found.metadata as? any PreviewProvider.Type { collect(provider) }
        }
    }
    return items
}

@MainActor private func registryItem<R: PreviewRegistry>(_: R.Type, _ preview: Preview) -> PreviewItem {
    let mirror = Mirror(reflecting: preview)
    var chosen = Layout.device
    var orientation = "portrait"
    for trait in (mirror.descendant("traits") as? [Any]) ?? [] {
        guard let value = Mirror(reflecting: trait).descendant("value") else { continue }
        if let value = value as? PreviewLayout {
            chosen = layout(value)
        } else {
            orientation = orientationName(value)
        }
    }
    let name = (mirror.descendant("displayName") as? String).flatMap { $0 } ?? ((R.fileID as NSString).lastPathComponent as NSString).deletingPathExtension
    let kind = source(of: preview)?.kind ?? .swiftUI
    return PreviewItem(
        id: "\(R.fileID):\(R.line)", name: name, fileID: R.fileID, typeName: "", line: R.line, kind: kind, layout: chosen, orientation: orientation,
        make: {
            guard let preview = try? R.makePreview(), let source = source(of: preview) else {
                return UIHostingController(rootView: AnyView(Text("This preview cannot be created.")))
            }
            return source.body()
        })
}

// A PreviewProvider's `previews` is a group of views; the same selector SnapshotPreviews uses picks one child.
private struct ProviderView<P: PreviewProvider>: View {
    let index: Int

    var body: some View {
        _VariadicView.Tree(Selector(position: index)) { P.previews }
    }
}

private struct Selector: _VariadicView_MultiViewRoot {
    let position: Int

    func body(children: _VariadicView.Children) -> some View {
        children[position]
    }
}
