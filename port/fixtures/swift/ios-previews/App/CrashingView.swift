import SwiftUI

struct CrashingView: View {
    var items: [Int] = []

    var body: some View {
        Text("Value \(items[3])")
    }
}

#Preview("Crash") {
    CrashingView()
}
