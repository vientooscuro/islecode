import SwiftUI

struct LegacyLabel: View {
    var body: some View {
        Text("Legacy provider").font(.title).padding()
    }
}

struct LegacyLabel_Previews: PreviewProvider {
    static var previews: some View {
        LegacyLabel()
            .previewDisplayName("Plain")
        LegacyLabel()
            .previewLayout(.sizeThatFits)
            .previewDisplayName("Fits")
    }
}
