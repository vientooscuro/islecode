// swift-tools-version:6.0
import PackageDescription

let package = Package(
    name: "JourneyPackage",
    platforms: [.macOS(.v13)],
    products: [
        .library(name: "Greeter", targets: ["Greeter"]),
        .executable(name: "journey-exe", targets: ["journey-exe"]),
    ],
    targets: [
        .target(name: "ObjCShim"),
        .target(name: "Greeter", dependencies: ["ObjCShim"]),
        .executableTarget(name: "journey-exe", dependencies: ["Greeter", "ObjCShim"]),
        .testTarget(name: "GreeterTests", dependencies: ["Greeter"]),
        .testTarget(name: "GreeterSwiftTestingTests", dependencies: ["Greeter"]),
    ]
)
