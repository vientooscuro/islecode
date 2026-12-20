import XCTest
@testable import GroupsApp

final class ItemTests: XCTestCase {
    func testItem() {
        XCTAssertEqual(Item(name: "a").name, "a")
    }
}
