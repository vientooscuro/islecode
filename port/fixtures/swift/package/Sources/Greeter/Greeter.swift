import ObjCShim

public struct Greeting: Equatable, Sendable {
    public var name: String
    public var times: Int

    public init(name: String, times: Int) {
        self.name = name
        self.times = times
    }

    public var text: String {
        "Hello, \(name)!"
    }
}

public func makeGreeting(name: String, times: Int = 1) -> Greeting {
    Greeting(name: name, times: times)
}

public func greet(_ greeting: Greeting, counter: Counter) -> String {
    var lines: [String] = []
    for _ in 0..<greeting.times {
        lines.append("\(counter.increment()): \(greeting.text)")
    }
    return lines.joined(separator: "\n")
}

public func square(_ value: Int) -> Int {
    value * value
}
