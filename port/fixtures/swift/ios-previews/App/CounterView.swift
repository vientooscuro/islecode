import SwiftUI

struct CounterView: View {
    @State private var count = 0

    var body: some View {
        VStack(spacing: 16) {
            Text("Count: \(count)").font(.largeTitle).accessibilityIdentifier("count")
            Button("Increment") { count += 1 }
                .buttonStyle(.borderedProminent)
        }
    }
}

#Preview("Counter") {
    CounterView()
}
