import SwiftUI

struct ContentView: View {
    @State private var taps = 0
    private let tally = Tally(label: "taps")

    var body: some View {
        VStack(spacing: 16) {
            Text("Journey: \(taps)")
            Button("Tap") {
                taps = Int(tally.increment())
            }
        }
        .padding()
    }
}

#Preview("Journey") {
    ContentView()
}
