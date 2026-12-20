import XCTest
@testable import JourneyApp

final class TallyTests: XCTestCase {
    func testIncrement() {
        let tally = Tally(label: "t")
        XCTAssertEqual(tally.increment(), 1)
        XCTAssertEqual(tally.increment(), 2)
    }
}
