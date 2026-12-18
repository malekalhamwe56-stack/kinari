import XCTest
@testable import KinariKit

final class SSEParserTests: XCTestCase {
    func testEmitsOnDataLineEvenWhenBlankLinesAreDropped() {
        var p = SSEParser()
        XCTAssertNil(p.feed("retry: 3000")); XCTAssertNil(p.feed(": connected")); XCTAssertNil(p.feed(": ka"))
        XCTAssertNil(p.feed("event: match"))
        XCTAssertEqual(p.feed("data: {\"matchId\":\"x\"}"), SSEParser.Raw(event: "match", data: "{\"matchId\":\"x\"}"))
        // the event name does not leak into the next record
        XCTAssertEqual(p.feed("data: {}"), SSEParser.Raw(event: "message", data: "{}"))
        XCTAssertNil(p.feed("garbage without colon")); XCTAssertNil(p.feed("id: 7"))
    }
    func testDecodesKnownEventsAndIgnoresUnknownOrMalformedOnes() {
        let m = SSEParser.Raw(event: "message", data: "{\"conversationId\":\"\(uid1.uuidString)\",\"messageId\":\"\(uid2.uuidString)\",\"senderId\":\"\(uid3.uuidString)\"}")
        XCTAssertEqual(RealtimeEvent.decode(m), .message(conversationId: uid1, messageId: uid2, senderId: uid3))
        XCTAssertEqual(RealtimeEvent.decode(.init(event: "match", data: "{\"matchId\":\"\(uid1.uuidString)\"}")), .match(matchId: uid1))
        XCTAssertNil(RealtimeEvent.decode(.init(event: "future_thing", data: "{}")))
        XCTAssertNil(RealtimeEvent.decode(.init(event: "message", data: "not json")))
    }
}

final class RealtimeClientTests: XCTestCase {
    override func setUp() { StubURLProtocol.reset() }
    func testConnectsWithBearerTokenAndFansEventsOutToEveryListener() async throws {
        let body = ": connected\n\nevent: message\ndata: {\"conversationId\":\"\(uid1.uuidString)\",\"messageId\":\"\(uid2.uuidString)\",\"senderId\":null}\n\n"
        StubURLProtocol.handler = { req in (200, ["Content-Type": "text/event-stream"], json(body)) }
        let client = RealtimeClient(baseURL: URL(string: "https://api.example.test")!, tokens: FixedTokens(), session: stubSession())
        let a = await client.subscribe(); let b = await client.subscribe()
        await client.start()
        func firstTwo(_ s: AsyncStream<RealtimeEvent>) async -> [RealtimeEvent] { var out: [RealtimeEvent] = []; for await e in s { out.append(e); if out.count == 2 { break } }; return out }
        let (ra, rb) = await (firstTwo(a), firstTwo(b))
        await client.stop()
        let expected: [RealtimeEvent] = [.reconnected, .message(conversationId: uid1, messageId: uid2, senderId: nil)]
        XCTAssertEqual(ra, expected); XCTAssertEqual(rb, expected)
        let req = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(req.url?.path, "/v1/events"); XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer t1")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Accept"), "text/event-stream")
    }
}

@MainActor
final class ChatRealtimeTests: XCTestCase {
    func testOnlyEventsForThisConversationTriggerAFetchAndNewMessagesAppear() async throws {
        let chat = FakeChat(me: uid1); let vm = ChatViewModel(conversationId: chat.conversation, me: uid1, service: chat)
        let (stream, cont) = AsyncStream<RealtimeEvent>.makeStream()
        vm.observe(stream)
        chat.stored = [Message(id: uid3, conversationId: chat.conversation, senderId: uid2, kind: "text", body: "hi from them", replyToId: nil, createdAt: Date(), editedAt: nil, deleted: false)]
        cont.yield(.message(conversationId: UUID(), messageId: uid3, senderId: uid2))          // another conversation: ignored
        try await Task.sleep(nanoseconds: 150_000_000); XCTAssertTrue(vm.items.isEmpty)
        cont.yield(.message(conversationId: chat.conversation, messageId: uid3, senderId: uid2))
        for _ in 0..<50 where vm.items.isEmpty { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(vm.items.map(\.body), ["hi from them"])
        // after a reconnect the view model re-fetches (events may have been missed)
        chat.stored.append(Message(id: uid1, conversationId: chat.conversation, senderId: uid2, kind: "text", body: "missed one", replyToId: nil, createdAt: Date().addingTimeInterval(1), editedAt: nil, deleted: false))
        cont.yield(.reconnected)
        for _ in 0..<50 where vm.items.count < 2 { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(vm.items.count, 2)
        vm.stopPolling(); cont.finish()
    }
}
