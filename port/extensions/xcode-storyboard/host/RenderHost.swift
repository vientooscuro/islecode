// A tiny host app that instantiates the scenes of a compiled storyboard or the requested root of a compiled nib, takes a PNG
// of each and reports the frame of every object whose restorationIdentifier starts with "rsc_". The interface is a document in
// and a PNG and frames per object id out:
//   RenderHost <request.json>   with  { out, dark, scale, bundleDir, items: [{ id, kind, name, identifier?, width, height, freeform? }] }
//   writes <out>/<id>.png and <out>/result.json  { scenes: { <id>: { image, size, frames: { <objectId>: { f, a } }, error? } } }
// f is the frame in the superview, a the frame in the window; both in points.
import UIKit

struct Item: Decodable {
	var id: String
	var kind: String
	var name: String
	var identifier: String?
	var freeform: Bool?
	var width: Double
	var height: Double
}

struct Request: Decodable {
	var out: String
	var dark: Bool
	var scale: Double
	var bundleDir: String
	var items: [Item]
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
	func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
		let configuration = UISceneConfiguration(name: "Render", sessionRole: connectingSceneSession.role)
		configuration.delegateClass = SceneDelegate.self
		return configuration
	}
}

@objc(RSCSceneDelegate)
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
	var window: UIWindow?
	private var windows: [UIWindow] = []
	private var nibObjects: [String: [Any]] = [:]

	func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
		guard let windowScene = scene as? UIWindowScene else { return }
		// A blank window first, so the scene is attached and has its safe area before anything is instantiated.
		let first = UIWindow(windowScene: windowScene)
		first.rootViewController = UIViewController()
		first.makeKeyAndVisible()
		window = first
		DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { self.run(windowScene) }
	}

	private func run(_ scene: UIWindowScene) {
		let arguments = ProcessInfo.processInfo.arguments
		guard arguments.count > 1, let data = FileManager.default.contents(atPath: arguments[1]), let request = try? JSONDecoder().decode(Request.self, from: data) else {
			exit(2)
		}
		let bundle = Bundle(path: request.bundleDir)
		var result: [String: Any] = [:]
		for item in request.items {
			result[item.id] = render(item, request, bundle, scene)
		}
		let json = try? JSONSerialization.data(withJSONObject: ["scenes": result, "screen": [scene.screen.bounds.width, scene.screen.bounds.height], "scale": scene.screen.scale], options: [.sortedKeys])
		FileManager.default.createFile(atPath: request.out + "/result.json", contents: json)
		exit(0)
	}

	private func render(_ item: Item, _ request: Request, _ bundle: Bundle?, _ scene: UIWindowScene) -> [String: Any] {
		guard let bundle else { return ["error": "The compiled bundle is missing."] }
		let size = CGSize(width: item.width, height: item.height)
		let scale = request.scale
		guard scale > 0, scale <= 3, size.width >= 1, size.height >= 1,
		      max(size.width, size.height) * scale <= 8192, size.width * size.height * scale * scale <= 16_777_216 else {
			return ["error": "This canvas is too large or too small to render at the selected scale."]
		}
		let root: UIViewController
		var nibWindow: UIWindow?
		if item.kind == "storyboard" {
			guard let identifier = item.identifier else { return ["error": "No scene identifier."] }
			let storyboard = UIStoryboard(name: item.name, bundle: bundle)
			root = storyboard.instantiateViewController(withIdentifier: identifier)
		} else {
			if nibObjects[item.name] == nil {
				let nib = UINib(nibName: item.name, bundle: bundle)
				nibObjects[item.name] = nib.instantiate(withOwner: UIViewController(), options: nil)
			}
			let objects = nibObjects[item.name] ?? []
			let object = objects.first { candidate in
				guard let identifier = item.identifier else { return candidate is UIView }
				if let controller = candidate as? UIViewController { return controller.restorationIdentifier == identifier }
				return (candidate as? UIView)?.restorationIdentifier == identifier
			}
			if let controller = object as? UIViewController {
				root = controller
			} else if let window = object as? UIWindow {
				window.windowScene = scene
				nibWindow = window
				root = window.rootViewController ?? UIViewController()
			} else if let view = object as? UIView {
				let container = UIViewController()
				container.view = UIView(frame: CGRect(origin: .zero, size: size))
				view.frame = container.view.bounds
				container.view.addSubview(view)
				root = container
			} else {
				return ["error": "The compiled nib has no matching view or view controller."]
			}
		}
		let window = nibWindow ?? UIWindow(windowScene: scene)
		windows.append(window)
		let full = item.kind == "storyboard" && item.freeform != true
		// An emulated device and a rotated preview can have different bounds from the simulator's screen.
		window.frame = CGRect(origin: .zero, size: size)
		window.overrideUserInterfaceStyle = request.dark ? .dark : .light
		window.rootViewController = root
		window.isHidden = false
		window.makeKeyAndVisible()
		if !full {
			let insets = window.safeAreaInsets
			root.additionalSafeAreaInsets = UIEdgeInsets(top: -insets.top, left: -insets.left, bottom: -insets.bottom, right: -insets.right)
		}
		for _ in 0..<4 {
			root.view.setNeedsLayout()
			window.layoutIfNeeded()
			RunLoop.main.run(until: Date().addingTimeInterval(0.06))
		}
		let format = UIGraphicsImageRendererFormat()
		format.scale = request.scale
		let image = UIGraphicsImageRenderer(size: window.bounds.size, format: format).image { _ in
			window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
		}
		FileManager.default.createFile(atPath: "\(request.out)/\(item.id).png", contents: image.pngData())
		var frames: [String: Any] = [:]
		collect(nibWindow ?? root.view, window, &frames)
		return ["image": "\(item.id).png", "size": [window.bounds.width, window.bounds.height], "frames": frames, "class": String(describing: type(of: root))]
	}

	private func collect(_ view: UIView, _ window: UIWindow, _ frames: inout [String: Any]) {
		var stack = [view]
		while let current = stack.popLast() {
			if let id = current.restorationIdentifier, id.hasPrefix("rsc_") {
				let f = current.frame
				let a = current.convert(current.bounds, to: window)
				frames[String(id.dropFirst(4))] = ["f": [f.minX, f.minY, f.width, f.height], "a": [a.minX, a.minY, a.width, a.height], "class": String(describing: type(of: current)), "p": properties(current)]
			}
			stack.append(contentsOf: current.subviews)
		}
	}

	private func rgba(_ color: UIColor?, _ view: UIView) -> [Double]? {
		guard let color else { return nil }
		var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
		color.resolvedColor(with: view.traitCollection).getRed(&r, green: &g, blue: &b, alpha: &a)
		return [Double(r), Double(g), Double(b), Double(a)]
	}

	// The properties an edit can change, as the running object has them.
	private func properties(_ view: UIView) -> [String: Any] {
		var p: [String: Any] = ["alpha": view.alpha, "hidden": view.isHidden, "tag": view.tag, "ambiguous": view.hasAmbiguousLayout, "cornerRadius": view.layer.cornerRadius, "userInteraction": view.isUserInteractionEnabled]
		if let bg = rgba(view.backgroundColor, view) { p["bg"] = bg }
		if let label = view.accessibilityLabel { p["accLabel"] = label }
		if let identifier = view.accessibilityIdentifier { p["accId"] = identifier }
		if let l = view as? UILabel { p["text"] = l.text ?? ""; p["lines"] = l.numberOfLines; p["align"] = l.textAlignment.rawValue; p["fontSize"] = l.font.pointSize; p["fontName"] = l.font.fontName; if let c = rgba(l.textColor, view) { p["textColor"] = c } }
		if let b = view as? UIButton { p["title"] = b.configuration?.title ?? b.title(for: .normal) ?? ""; p["enabled"] = b.isEnabled }
		if let s = view as? UIStackView { p["axis"] = s.axis.rawValue; p["spacing"] = s.spacing; p["distribution"] = s.distribution.rawValue; p["alignment"] = s.alignment.rawValue }
		if let s = view as? UISwitch { p["on"] = s.isOn }
		if let t = view as? UITextField { p["text"] = t.text ?? ""; p["placeholder"] = t.placeholder ?? ""; p["border"] = t.borderStyle.rawValue }
		if let t = view as? UITableView { p["style"] = t.style.rawValue; p["separator"] = t.separatorStyle.rawValue }
		return p
	}
}
