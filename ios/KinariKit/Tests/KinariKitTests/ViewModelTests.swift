import XCTest
@testable import KinariKit

// MARK: fakes

final class FakeDiscovery: DiscoveryServicing, @unchecked Sendable {
    var pages: [[DiscoveryCard]] = []
    var swipeError: APIError?
    var swipeResult = SwipeResult(matched: false, matchId: nil, conversationId: nil)
    var rewindTarget: UUID?
    private(set) var swipes: [(UUID, SwipeAction)] = []
    func discovery(limit: Int) async throws -> DiscoveryPage { DiscoveryPage(cards: pages.isEmpty ? [] : pages.removeFirst(), mode: "nearby") }
    func swipe(target: UUID, action: SwipeAction) async throws -> SwipeResult { swipes.append((target, action)); if let e = swipeError { throw e }; return swipeResult }
    func rewind() async throws -> UUID? { rewindTarget }
    func profile(_ id: UUID) async throws -> ProfileCard { makeCard(id) }
}

final class FakeChat: ChatServicing, @unchecked Sendable {
    var sendFailures = 0
    private(set) var sent: [(body: String, clientMsgId: UUID)] = []
    private(set) var used: [(UUID, Bool)] = []
    var stored: [Message] = []
    let conversation = UUID(); let me: UUID
    init(me: UUID) { self.me = me }
    func messages(conversation: UUID, before: Date?) async throws -> MessagePage { MessagePage(messages: stored, nextBefore: nil) }
    func send(conversation: UUID, body: String, clientMsgId: UUID, language: String?) async throws -> SendMessageResponse {
        sent.append((body, clientMsgId))
        if sendFailures > 0 { sendFailures -= 1; throw APIError.network("offline") }
        if let existing = stored.first(where: { $0.id == clientMsgId }) { return SendMessageResponse(message: existing, duplicate: true) }   // server-side idempotency
        let m = Message(id: clientMsgId, conversationId: conversation, senderId: me, kind: "text", body: body, replyToId: nil, createdAt: Date(), editedAt: nil, deleted: false)
        stored.append(m); return SendMessageResponse(message: m, duplicate: false)
    }
    func markRead(conversation: UUID) async throws {}
    func markSuggestionUsed(_ id: UUID, editedBeforeSend: Bool, sentMessageId: UUID?) async throws { used.append((id, editedBeforeSend)) }
}

final class FakeAssistant: AssistantServicing, @unchecked Sendable {
    var error: APIError?; var degraded = false; private(set) var consentCalls: [String] = []
    func batch() -> AISuggestionBatch {
        AISuggestionBatch(sessionId: UUID(), suggestions: [AISuggestion(id: UUID(), kind: "icebreaker", text: "Fan of hiking too?", factIds: ["interest:hiking"], generic: false, aiGenerated: true, source: degraded ? "rules" : "ai")], degraded: degraded, notice: nil)
    }
    func icebreakers(conversation: UUID, style: String, language: String) async throws -> AISuggestionBatch { if let error { throw error }; return batch() }
    func replies(conversation: UUID, style: String, language: String) async throws -> AISuggestionBatch { if let error { throw error }; return batch() }
    func grantConsent(_ type: String) async throws { consentCalls.append(type); error = nil }
}

// MARK: tests

@MainActor
final class DiscoveryViewModelTests: XCTestCase {
    func testSwipeRemovesCardOptimisticallyAndReportsMatches() async {
        let s = FakeDiscovery(); s.pages = [[makeDiscovery(uid1), makeDiscovery(uid2, rank: 1)], []]
        s.swipeResult = SwipeResult(matched: true, matchId: uid3, conversationId: uid3)
        let vm = DiscoveryViewModel(service: s); await vm.loadIfNeeded()
        XCTAssertEqual(vm.deck.count, 2)
        await vm.swipe(.like)
        XCTAssertEqual(vm.deck.first?.id, uid2); XCTAssertEqual(s.swipes.first?.0, uid1)
        XCTAssertEqual(vm.lastMatch?.matched, true); XCTAssertEqual(vm.matchedCard?.userId, uid1)
    }

    func testRefusedSwipeRestoresTheCardAndPaywallsPremiumFeatures() async {
        let s = FakeDiscovery(); s.pages = [[makeDiscovery(uid1)]]
        s.swipeError = .server(status: 402, code: "SUPER_LIKE_BALANCE", message: "", retryAfter: nil)
        let vm = DiscoveryViewModel(service: s); await vm.loadIfNeeded()
        await vm.swipe(.superLike)
        XCTAssertEqual(vm.deck.first?.id, uid1, "the person must not silently disappear when the server said no")
        XCTAssertTrue(vm.showPaywall)

        s.swipeError = .server(status: 429, code: "LIKE_LIMIT_REACHED", message: "", retryAfter: nil)
        await vm.swipe(.like)
        XCTAssertEqual(vm.errorKey, .errorRateLimited); XCTAssertEqual(vm.deck.first?.id, uid1)
    }

    func testNeverShowsTheSamePersonTwiceAndRewindRestoresThePassedCard() async {
        let s = FakeDiscovery(); s.pages = [[makeDiscovery(uid1), makeDiscovery(uid2)], [makeDiscovery(uid1)]]
        let vm = DiscoveryViewModel(service: s); await vm.loadIfNeeded()
        await vm.swipe(.pass)
        XCTAssertTrue(vm.canRewind)
        s.rewindTarget = uid1; await vm.rewind()
        XCTAssertEqual(vm.deck.map(\.id), [uid1, uid2]); XCTAssertFalse(vm.canRewind)
        await vm.refill()                                                   // a second page that repeats uid1 adds nothing
        XCTAssertEqual(vm.deck.count, 2)
    }
}

@MainActor
final class ChatViewModelTests: XCTestCase {
    func testSendIsOptimisticThenConfirmed() async {
        let chat = FakeChat(me: uid1); let vm = ChatViewModel(conversationId: chat.conversation, me: uid1, service: chat)
        vm.draft = "  Hello  "; await vm.sendDraft()
        XCTAssertEqual(vm.items.count, 1); XCTAssertEqual(vm.items[0].state, .sent); XCTAssertEqual(vm.items[0].body, "Hello"); XCTAssertEqual(vm.draft, "")
    }

    func testFailedSendCanBeRetriedWithTheSameIdempotencyKey() async {
        let chat = FakeChat(me: uid1); chat.sendFailures = 1
        let vm = ChatViewModel(conversationId: chat.conversation, me: uid1, service: chat)
        vm.draft = "Hi"; await vm.sendDraft()
        XCTAssertEqual(vm.items[0].state, .failed); XCTAssertEqual(vm.errorKey, .errorNetwork)
        await vm.retry(vm.items[0].id)
        XCTAssertEqual(vm.items.count, 1); XCTAssertEqual(vm.items[0].state, .sent)
        XCTAssertEqual(chat.sent.count, 2); XCTAssertEqual(chat.sent[0].clientMsgId, chat.sent[1].clientMsgId, "a retry must not create a second message")
    }

    func testPollingDoesNotDuplicateOwnMessages() async {
        let chat = FakeChat(me: uid1); let vm = ChatViewModel(conversationId: chat.conversation, me: uid1, service: chat)
        vm.draft = "One"; await vm.sendDraft()
        await vm.load()                                                      // the server list now contains the same message
        XCTAssertEqual(vm.items.count, 1)
    }

    func testAISuggestionOnlyFillsTheDraftAndIsNeverSentAutomatically() async {
        let chat = FakeChat(me: uid1); let vm = ChatViewModel(conversationId: chat.conversation, me: uid1, service: chat)
        let s = FakeAssistant().batch().suggestions[0]
        vm.insertSuggestion(s)
        XCTAssertEqual(vm.draft, s.text); XCTAssertTrue(chat.sent.isEmpty, "inserting a suggestion must not send anything")
        vm.draft += " 🙂"                                                    // the user edits it
        await vm.sendDraft()
        XCTAssertEqual(chat.sent.count, 1); XCTAssertEqual(chat.used.first?.0, s.id); XCTAssertEqual(chat.used.first?.1, true, "edited-before-send is reported")
    }

    func testSendingASuggestionUnchangedIsReportedAsUnedited() async {
        let chat = FakeChat(me: uid1); let vm = ChatViewModel(conversationId: chat.conversation, me: uid1, service: chat)
        let s = FakeAssistant().batch().suggestions[0]
        vm.insertSuggestion(s); await vm.sendDraft()
        XCTAssertEqual(chat.used.first?.1, false)
    }
}

@MainActor
final class AssistantViewModelTests: XCTestCase {
    func testConsentGateAndDegradedFallback() async {
        let svc = FakeAssistant(); svc.error = .server(status: 403, code: "CONSENT_REQUIRED", message: "", retryAfter: nil)
        let vm = AssistantViewModel(conversation: UUID(), language: "nl", service: svc)
        await vm.load(.icebreakers)
        XCTAssertTrue(vm.needsConsent); XCTAssertTrue(vm.suggestions.isEmpty)
        svc.degraded = true
        await vm.grantConsentAndReload(.icebreakers)
        XCTAssertEqual(svc.consentCalls, ["ai_processing", "ai_conversation_analysis"])
        XCTAssertFalse(vm.needsConsent); XCTAssertTrue(vm.degraded); XCTAssertEqual(vm.suggestions.first?.source, "rules")
    }

    func testOutageShowsALocalizedErrorNotACrash() async {
        let svc = FakeAssistant(); svc.error = .server(status: 503, code: "AI_UNAVAILABLE", message: "", retryAfter: 30)
        let vm = AssistantViewModel(conversation: UUID(), language: "en", service: svc)
        await vm.load(.replies)
        XCTAssertEqual(vm.errorKey, .errorAi)
    }
}
