import XCTest
import Greeter
import ObjCShim

final class GreeterTests: XCTestCase {
    func testGreetingText() {
        XCTAssertEqual(makeGreeting(name: "A").text, "Hello, A!")
    }

    func testGreetCountsThroughObjectiveC() {
        let counter = Counter(label: "t")
        XCTAssertEqual(greet(makeGreeting(name: "B", times: 2), counter: counter), "1: Hello, B!\n2: Hello, B!")
    }

    // Off by default: JOURNEY_FAIL=1 enables the one deliberately failing test.
    func testDeliberateFailure() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["JOURNEY_FAIL"] == "1", "set JOURNEY_FAIL=1")
        XCTFail("deliberate failure")
    }
}
