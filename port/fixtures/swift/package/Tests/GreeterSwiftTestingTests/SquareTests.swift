import Testing
import Greeter

@Test("square of a number", arguments: [(0, 0), (2, 4), (-3, 9)])
func squares(input: Int, expected: Int) {
    #expect(square(input) == expected)
}

@Test func greetingEquality() {
    #expect(makeGreeting(name: "C") == Greeting(name: "C", times: 1))
}
