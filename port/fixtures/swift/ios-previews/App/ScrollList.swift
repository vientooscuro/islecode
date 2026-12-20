import SwiftUI

struct ScrollList: View {
    var body: some View {
        List(1...60, id: \.self) { index in
            Text("Row \(index)")
        }
    }
}

#Preview("Scrolling list") {
    ScrollList()
}
