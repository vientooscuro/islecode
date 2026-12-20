import SwiftUI
import UIKit

struct BadgeRepresentable: UIViewRepresentable {
    func makeUIView(context: Context) -> BadgeUIView { BadgeUIView() }
    func updateUIView(_ view: BadgeUIView, context: Context) {}
}

@main
struct PreviewsApp: App {
    var body: some Scene {
        WindowGroup {
            VStack(spacing: 24) {
                Text("Previews App root").font(.largeTitle)
                BadgeRepresentable().frame(width: 220, height: 90)
            }
            .task {
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    Heartbeat.tick()
                }
            }
        }
    }
}
