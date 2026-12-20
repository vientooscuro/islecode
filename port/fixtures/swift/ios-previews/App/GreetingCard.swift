import Badges
import SwiftUI

struct GreetingCard: View {
    let name: String

    var body: some View {
        VStack(spacing: 8) {
            Image(systemName: "hand.wave.fill").font(.largeTitle).foregroundStyle(.orange)
            Text("Hello, \(name)").font(.title2.bold())
            Text("Rendered by the preview library").font(.footnote).foregroundStyle(.secondary)
        }
        .padding(24)
        .background(.background, in: RoundedRectangle(cornerRadius: 16))
    }
}

#Preview("Light card") {
    GreetingCard(name: "Ada")
        .padding()
}

#Preview("Dark card, fits", traits: .sizeThatFitsLayout) {
    GreetingCard(name: "Grace")
        .padding()
        .preferredColorScheme(.dark)
}

#Preview("Landscape card", traits: .landscapeLeft) {
    GreetingCard(name: "Linus")
}
