let package = Package(
	name: "Sample",
	dependencies: [
		.package(url: "https://github.com/Alamofire/Alamofire.git", from: "5.9.0"),
		// .package(url: "https://example.test/commented", from: "1.0.0"),
		.package(
			url: "https://github.com/acme/moving",
			branch: "main"
		),
		.package(url: "https://github.com/apple/swift-log", exact: "1.5.4"),
		.package(path: "../Local"),
	]
)
