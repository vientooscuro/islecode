import SwiftUI

public struct StarBadge: View {
    public init() {}

    public var body: some View {
        Label("Package badge", systemImage: "star.fill")
            .padding()
            .background(.yellow.opacity(0.4), in: Capsule())
    }
}

#Preview("Package star") {
    StarBadge()
}
