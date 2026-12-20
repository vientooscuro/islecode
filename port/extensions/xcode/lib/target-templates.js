'use strict';
// The templates of New Target: what each kind of target is (product type, settings, files, how its host embeds it).
// They are the port's own; the file contents are small and written here, not taken from Xcode's templates.

const moduleName = name => {
	const text = name.replace(/[^A-Za-z0-9_]/g, '_');
	return /^[0-9]/.test(text) ? `_${text}` : text;
};

const plist = (entries, indent = '') => {
	const write = (value, depth) => {
		const pad = '\t'.repeat(depth);
		if (Array.isArray(value)) {
			return value.length === 0 ? `${pad}<array/>\n` : `${pad}<array>\n${value.map(item => write(item, depth + 1)).join('')}${pad}</array>\n`;
		}
		if (value === true || value === false) {
			return `${pad}<${value}/>\n`;
		}
		if (value && typeof value === 'object') {
			return `${pad}<dict>\n${Object.keys(value).map(key => `${pad}\t<key>${key}</key>\n${write(value[key], depth + 1)}`).join('')}${pad}</dict>\n`;
		}
		if (typeof value === 'number') {
			return `${pad}<integer>${value}</integer>\n`;
		}
		return `${pad}<string>${String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</string>\n`;
	};
	return `${indent}<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n${write(entries, 0)}</plist>\n`;
};

const extensionInfo = (point, attributes, principal) => plist({ NSExtension: { ...(attributes ? { NSExtensionAttributes: attributes } : {}), NSExtensionPointIdentifier: point, ...(principal ? { NSExtensionPrincipalClass: `$(PRODUCT_MODULE_NAME).${principal}` } : {}) } });

const SWIFT_UI_HOST = (cls, title) => `import SwiftUI
import UIKit

final class ${cls}: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        let close: () -> Void = { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        }
        let host = UIHostingController(rootView: ContentView(close: close))
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
    }
}

struct ContentView: View {
    let close: () -> Void

    var body: some View {
        VStack(spacing: 16) {
            Text("${title}")
            Button("Done", action: close)
        }
    }
}
`;

const WIDGET_VIEW = `struct SimpleEntry: TimelineEntry {
    let date: Date
}

struct EntryView: View {
    var entry: SimpleEntry

    var body: some View {
        Text(entry.date, style: .time)
    }
}
`;

const widgetPlain = ({ module }) => `import SwiftUI
import WidgetKit

struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> SimpleEntry {
        SimpleEntry(date: Date())
    }

    func getSnapshot(in context: Context, completion: @escaping (SimpleEntry) -> Void) {
        completion(SimpleEntry(date: Date()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<SimpleEntry>) -> Void) {
        completion(Timeline(entries: [SimpleEntry(date: Date())], policy: .atEnd))
    }
}

${WIDGET_VIEW}
struct ${module}Widget: Widget {
    let kind = "${module}Widget"

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: Provider()) { entry in
            EntryView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("${module}")
        .description("Shows the time.")
    }
}
`;

const widgetIntent = ({ module }) => `import AppIntents
import SwiftUI
import WidgetKit

struct ConfigurationIntent: WidgetConfigurationIntent {
    static let title: LocalizedStringResource = "Configuration"
    static let description = IntentDescription("Choose what the widget shows.")

    @Parameter(title: "Label", default: "Now")
    var label: String
}

struct Provider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> SimpleEntry {
        SimpleEntry(date: Date(), label: "Now")
    }

    func snapshot(for configuration: ConfigurationIntent, in context: Context) async -> SimpleEntry {
        SimpleEntry(date: Date(), label: configuration.label)
    }

    func timeline(for configuration: ConfigurationIntent, in context: Context) async -> Timeline<SimpleEntry> {
        Timeline(entries: [SimpleEntry(date: Date(), label: configuration.label)], policy: .atEnd)
    }
}

struct SimpleEntry: TimelineEntry {
    let date: Date
    let label: String
}

struct EntryView: View {
    var entry: SimpleEntry

    var body: some View {
        VStack {
            Text(entry.label)
            Text(entry.date, style: .time)
        }
    }
}

struct ${module}Widget: Widget {
    let kind = "${module}Widget"

    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: kind, intent: ConfigurationIntent.self, provider: Provider()) { entry in
            EntryView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
        }
        .configurationDisplayName("${module}")
        .description("Shows a label and the time.")
    }
}
`;

const widgetLive = ({ module }) => `import ActivityKit
import SwiftUI
import WidgetKit

struct ${module}Attributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var progress: Double
    }

    var title: String
}

struct ${module}LiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ${module}Attributes.self) { context in
            VStack {
                Text(context.attributes.title)
                ProgressView(value: context.state.progress)
            }
            .padding()
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.center) {
                    Text(context.attributes.title)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    ProgressView(value: context.state.progress)
                }
            } compactLeading: {
                Text("\\(Int(context.state.progress * 100))%")
            } compactTrailing: {
                Image(systemName: "bolt.fill")
            } minimal: {
                Image(systemName: "bolt.fill")
            }
        }
    }
}
`;

const widgetBundle = ({ module }, live) => `import SwiftUI
import WidgetKit

@main
struct ${module}Bundle: WidgetBundle {
    var body: some Widget {
        ${module}Widget()${live ? `\n        ${module}LiveActivity()` : ''}
    }
}
`;

// `hosts`: what the target may belong to. `embed`: how the host carries the product. `info`: a file next to the sources.
const TEMPLATES = [
	{
		id: 'iosAppSwiftUI', label: 'iOS App (SwiftUI)', productType: 'application', kind: 'app', hosts: [], platforms: ['iOS'],
		files: ({ module }) => [
			{ rel: `${module}App.swift`, text: `import SwiftUI\n\n@main\nstruct ${module}App: App {\n    var body: some Scene {\n        WindowGroup {\n            ContentView()\n        }\n    }\n}\n` },
			{ rel: 'ContentView.swift', text: 'import SwiftUI\n\nstruct ContentView: View {\n    var body: some View {\n        VStack {\n            Image(systemName: "globe")\n                .imageScale(.large)\n            Text("Hello, world!")\n        }\n        .padding()\n    }\n}\n\n#Preview {\n    ContentView()\n}\n' },
		],
	},
	{
		id: 'iosAppUIKit', label: 'iOS App (UIKit)', productType: 'application', kind: 'app', hosts: [], platforms: ['iOS'],
		files: () => [
			{ rel: 'AppDelegate.swift', text: `import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession, options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = SceneDelegate.self
        return configuration
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = ViewController()
        self.window = window
        window.makeKeyAndVisible()
    }
}
` },
			{ rel: 'ViewController.swift', text: `import UIKit\n\nfinal class ViewController: UIViewController {\n    override func viewDidLoad() {\n        super.viewDidLoad()\n        view.backgroundColor = .systemBackground\n        let label = UILabel()\n        label.text = "Hello, world!"\n        label.translatesAutoresizingMaskIntoConstraints = false\n        view.addSubview(label)\n        NSLayoutConstraint.activate([\n            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),\n            label.centerYAnchor.constraint(equalTo: view.centerYAnchor),\n        ])\n    }\n}\n` },
		],
	},
	{
		id: 'macApp', label: 'macOS App (SwiftUI)', productType: 'application', kind: 'app', hosts: [], platforms: ['macOS'],
		files: ({ module }) => [
			{ rel: `${module}App.swift`, text: `import SwiftUI\n\n@main\nstruct ${module}App: App {\n    var body: some Scene {\n        WindowGroup {\n            ContentView()\n        }\n    }\n}\n` },
			{ rel: 'ContentView.swift', text: 'import SwiftUI\n\nstruct ContentView: View {\n    var body: some View {\n        Text("Hello, world!")\n            .padding()\n    }\n}\n' },
		],
	},
	{
		id: 'unitTestXCTest', label: 'Unit Testing Bundle (XCTest)', productType: 'bundle.unit-test', kind: 'test', hosts: ['application', 'framework'],
		files: ({ module, host }) => [{ rel: `${module}.swift`, text: `import XCTest\n${host ? `@testable import ${moduleName(host.productName ?? host.name)}\n` : ''}\nfinal class ${module}: XCTestCase {\n    func testExample() throws {\n        XCTAssertEqual(1 + 1, 2)\n    }\n}\n` }],
	},
	{
		id: 'unitTestSwiftTesting', label: 'Unit Testing Bundle (Swift Testing)', productType: 'bundle.unit-test', kind: 'test', hosts: ['application', 'framework'],
		files: ({ module, host }) => [{ rel: `${module}.swift`, text: `import Testing\n${host ? `@testable import ${moduleName(host.productName ?? host.name)}\n` : ''}\nstruct ${module} {\n    @Test func example() {\n        #expect(1 + 1 == 2)\n    }\n}\n` }],
	},
	{
		id: 'uiTest', label: 'UI Testing Bundle', productType: 'bundle.ui-testing', kind: 'test', hosts: ['application'], needsHost: true,
		files: ({ module }) => [{ rel: `${module}.swift`, text: `import XCTest\n\nfinal class ${module}: XCTestCase {\n    override func setUpWithError() throws {\n        continueAfterFailure = false\n    }\n\n    @MainActor\n    func testLaunch() throws {\n        let app = XCUIApplication()\n        app.launch()\n        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))\n    }\n}\n` }],
	},
	{
		id: 'framework', label: 'Framework', productType: 'framework', kind: 'framework', hosts: ['application'], embed: 'framework',
		files: ({ module }) => [{ rel: `${module}.swift`, text: `public struct ${module}Info {\n    public static let name = "${module}"\n\n    public init() {}\n}\n` }],
	},
	{
		id: 'staticLibrary', label: 'Static Library', productType: 'library.static', kind: 'staticLibrary', hosts: ['application'], embed: 'link',
		files: ({ module }) => [{ rel: `${module}.swift`, text: `public struct ${module}Info {\n    public static let name = "${module}"\n\n    public init() {}\n}\n` }],
	},
	{
		id: 'widget', label: 'Widget Extension', productType: 'app-extension', kind: 'extension', hosts: ['application'], embed: 'plugins', platforms: ['iOS', 'macOS'],
		info: () => extensionInfo('com.apple.widgetkit-extension'),
		files: ctx => [{ rel: `${ctx.module}.swift`, text: widgetPlain(ctx) }, { rel: `${ctx.module}Bundle.swift`, text: widgetBundle(ctx, false) }],
	},
	{
		id: 'widgetIntent', label: 'Widget Extension with Configuration Intent', productType: 'app-extension', kind: 'extension', hosts: ['application'], embed: 'plugins', platforms: ['iOS', 'macOS'],
		info: () => extensionInfo('com.apple.widgetkit-extension'),
		files: ctx => [{ rel: `${ctx.module}.swift`, text: widgetIntent(ctx) }, { rel: `${ctx.module}Bundle.swift`, text: widgetBundle(ctx, false) }],
	},
	{
		id: 'widgetLive', label: 'Widget Extension with Live Activity', productType: 'app-extension', kind: 'extension', hosts: ['application'], embed: 'plugins', platforms: ['iOS'],
		info: () => extensionInfo('com.apple.widgetkit-extension'),
		notice: 'Set NSSupportsLiveActivities to YES in the Info of the app target so that it can start a Live Activity.',
		files: ctx => [{ rel: `${ctx.module}.swift`, text: widgetPlain(ctx) }, { rel: `${ctx.module}LiveActivity.swift`, text: widgetLive(ctx) }, { rel: `${ctx.module}Bundle.swift`, text: widgetBundle(ctx, true) }],
	},
	{
		id: 'notificationService', label: 'Notification Service Extension', productType: 'app-extension', kind: 'extension', hosts: ['application'], embed: 'plugins', platforms: ['iOS'],
		info: () => extensionInfo('com.apple.usernotifications.service', undefined, 'NotificationService'),
		files: () => [{ rel: 'NotificationService.swift', text: `import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var bestAttempt: UNMutableNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        self.contentHandler = contentHandler
        bestAttempt = request.content.mutableCopy() as? UNMutableNotificationContent
        if let bestAttempt {
            contentHandler(bestAttempt)
        }
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let bestAttempt {
            contentHandler(bestAttempt)
        }
    }
}
` }],
	},
	{
		id: 'notificationContent', label: 'Notification Content Extension', productType: 'app-extension', kind: 'extension', hosts: ['application'], embed: 'plugins', platforms: ['iOS'],
		info: () => extensionInfo('com.apple.usernotifications.content-extension', { UNNotificationExtensionCategory: 'default', UNNotificationExtensionInitialContentSizeRatio: 1 }, 'NotificationViewController'),
		files: () => [{ rel: 'NotificationViewController.swift', text: `import UIKit
import UserNotifications
import UserNotificationsUI

final class NotificationViewController: UIViewController, UNNotificationContentExtension {
    private let label = UILabel()

    override func viewDidLoad() {
        super.viewDidLoad()
        label.numberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: view.layoutMarginsGuide.leadingAnchor),
            label.trailingAnchor.constraint(equalTo: view.layoutMarginsGuide.trailingAnchor),
            label.topAnchor.constraint(equalTo: view.layoutMarginsGuide.topAnchor),
            label.bottomAnchor.constraint(equalTo: view.layoutMarginsGuide.bottomAnchor),
        ])
    }

    func didReceive(_ notification: UNNotification) {
        label.text = notification.request.content.body
    }
}
` }],
	},
	{
		id: 'share', label: 'Share Extension', productType: 'app-extension', kind: 'extension', hosts: ['application'], embed: 'plugins', platforms: ['iOS'],
		info: () => extensionInfo('com.apple.share-services', { NSExtensionActivationRule: { NSExtensionActivationSupportsText: true, NSExtensionActivationSupportsWebURLWithMaxCount: 1 } }, 'ShareViewController'),
		files: () => [{ rel: 'ShareViewController.swift', text: SWIFT_UI_HOST('ShareViewController', 'Share') }],
	},
	{
		id: 'action', label: 'Action Extension', productType: 'app-extension', kind: 'extension', hosts: ['application'], embed: 'plugins', platforms: ['iOS'],
		info: () => extensionInfo('com.apple.ui-services', { NSExtensionActivationRule: { NSExtensionActivationSupportsText: true } }, 'ActionViewController'),
		files: () => [{ rel: 'ActionViewController.swift', text: SWIFT_UI_HOST('ActionViewController', 'Action') }],
	},
	{
		id: 'intents', label: 'Intents Extension', productType: 'app-extension', kind: 'extension', hosts: ['application'], embed: 'plugins', platforms: ['iOS'],
		info: () => extensionInfo('com.apple.intents-service', { IntentsRestrictedWhileLocked: [], IntentsSupported: ['INSendMessageIntent'] }, 'IntentHandler'),
		files: () => [{ rel: 'IntentHandler.swift', text: `import Intents

final class IntentHandler: INExtension, INSendMessageIntentHandling {
    override func handler(for intent: INIntent) -> Any {
        self
    }

    func handle(intent: INSendMessageIntent, completion: @escaping (INSendMessageIntentResponse) -> Void) {
        completion(INSendMessageIntentResponse(code: .failureRequiringAppLaunch, userActivity: nil))
    }
}
` }],
	},
	{
		id: 'appIntents', label: 'App Intents Extension', productType: 'extensionkit-extension', kind: 'extension', hosts: ['application'], embed: 'extensionkit', platforms: ['iOS', 'macOS'],
		info: () => plist({ EXAppExtensionAttributes: { EXExtensionPointIdentifier: 'com.apple.appintents-extension' } }),
		files: ({ module }) => [{ rel: `${module}.swift`, text: `import AppIntents
import ExtensionFoundation

@main
struct ${module}: AppIntentsExtension {}

struct HelloIntent: AppIntent {
    static let title: LocalizedStringResource = "Say Hello"

    func perform() async throws -> some IntentResult {
        .result()
    }
}
` }],
	},
	{
		id: 'appClip', label: 'App Clip', productType: 'application.on-demand-install-capable', kind: 'appClip', needsHost: true, hosts: ['application'], embed: 'appclips', platforms: ['iOS'],
		entitlements: ({ host }) => ({ 'com.apple.developer.on-demand-install-capable': true, 'com.apple.developer.parent-application-identifiers': [`$(AppIdentifierPrefix)${host.bundleId}`] }),
		files: ({ module }) => [{ rel: `${module}App.swift`, text: `import SwiftUI\n\n@main\nstruct ${module}App: App {\n    var body: some Scene {\n        WindowGroup {\n            Text("${module}")\n        }\n    }\n}\n` }],
	},
	{
		id: 'watchApp', label: 'watchOS App', productType: 'application', kind: 'watchApp', needsHost: true, hosts: ['application'], embed: 'watch', platforms: ['iOS'],
		files: ({ module }) => [{ rel: `${module}App.swift`, text: `import SwiftUI\n\n@main\nstruct ${module}App: App {\n    var body: some Scene {\n        WindowGroup {\n            Text("${module}")\n        }\n    }\n}\n` }],
	},
	{
		id: 'commandLineTool', label: 'Command Line Tool (macOS)', productType: 'tool', kind: 'tool', hosts: [],
		files: () => [{ rel: 'main.swift', text: 'print("Hello, World!")\n' }],
	},
];

const byId = id => TEMPLATES.find(template => template.id === id);

module.exports = { TEMPLATES, byId, moduleName, plist };
