// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "Helpers",
    platforms: [.iOS(.v17)],
    products: [.library(name: "Helpers", targets: ["Helpers"])],
    targets: [.target(name: "Helpers")]
)
