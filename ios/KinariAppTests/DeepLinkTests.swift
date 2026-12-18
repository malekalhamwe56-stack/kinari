import XCTest
@testable import KinariApp

final class DeepLinkTests: XCTestCase {
    private let id = "11111111-1111-1111-1111-111111111111"
    func testAcceptsOnlyOurSchemeAndHostAndTheChatShape() {
        XCTAssertEqual(AppModel.conversationID(from: URL(string: "kinari://chat/\(id)")!), UUID(uuidString: id))
        XCTAssertEqual(AppModel.conversationID(from: URL(string: "https://kinari.app/chat/\(id)")!), UUID(uuidString: id))
        XCTAssertNil(AppModel.conversationID(from: URL(string: "https://evil.example/chat/\(id)")!), "other hosts are ignored")
        XCTAssertNil(AppModel.conversationID(from: URL(string: "http://kinari.app/chat/\(id)")!), "plain http is ignored")
        XCTAssertNil(AppModel.conversationID(from: URL(string: "kinari://chat/not-a-uuid")!))
        XCTAssertNil(AppModel.conversationID(from: URL(string: "kinari://delete-account/\(id)")!), "links only ever open screens")
        XCTAssertNil(AppModel.conversationID(from: URL(string: "kinari://chat/\(id)/extra")!))
    }
    func testNonceIsRandomAndHashIsSHA256() {
        XCTAssertNotEqual(WelcomeView.randomNonce(), WelcomeView.randomNonce())
        XCTAssertEqual(WelcomeView.sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
    }
}
