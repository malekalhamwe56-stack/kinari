import XCTest
@testable import KinariKit

final class APIClientTests: XCTestCase {
    override func setUp() { StubURLProtocol.reset() }
    private func client(_ tokens: AccessTokenProvider? = FixedTokens(), retries: Int = 2) -> APIClient {
        APIClient(baseURL: URL(string: "https://api.example.test")!, tokens: tokens, session: stubSession(), maxGetRetries: retries)
    }

    func testSendsBearerTokenAndDecodesSnakeCaseCards() async throws {
        StubURLProtocol.handler = { _ in (200, [:], json("{\"cards\":[{\"card\":\(cardJSON(id: uid1)),\"compat\":null,\"rank\":0}],\"mode\":\"nearby\"}")) }
        let page: DiscoveryPage = try await client().get("v1/discovery", query: ["limit": "5"])
        XCTAssertEqual(page.cards.first?.card.firstName, "Mira")
        XCTAssertEqual(page.cards.first?.card.photos.first?.url.host, "media.example")
        XCTAssertEqual(page.cards.first?.card.distanceKm, 5)
        let req = try XCTUnwrap(StubURLProtocol.requests.first)
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer t1")
        XCTAssertEqual(req.url?.query, "limit=5")
    }

    func testServerErrorsBecomeTypedErrorsWithLocalizedKeys() async {
        StubURLProtocol.handler = { _ in (429, ["Retry-After": "7"], json("{\"error\":{\"code\":\"LIKE_LIMIT_REACHED\",\"message\":\"Daily like limit reached\"}}")) }
        do { let _: SwipeResult = try await client().post("v1/swipes", body: SwipeRequest(targetId: uid2, action: .like)); XCTFail("should throw") }
        catch let e as APIError {
            XCTAssertEqual(e.code, "LIKE_LIMIT_REACHED")
            XCTAssertEqual(e.messageKey, .errorRateLimited)
            XCTAssertTrue(e.isRetryable)
        } catch { XCTFail("wrong error \(error)") }
        XCTAssertEqual(StubURLProtocol.requests.count, 1, "POST must never be retried automatically")
    }

    func testRefreshesOnceOn401ThenRetries() async throws {
        let tokens = FixedTokens()
        var calls = 0
        StubURLProtocol.handler = { req in
            calls += 1
            if req.value(forHTTPHeaderField: "Authorization") == "Bearer t1" { return (401, [:], json("{}")) }
            return (200, [:], json("{\"conversations\":[]}"))
        }
        let list: ConversationList = try await client(tokens).get("v1/conversations")
        XCTAssertEqual(list.conversations.count, 0); XCTAssertEqual(tokens.refreshCalls, 1); XCTAssertEqual(calls, 2)
    }

    func testFailedRefreshSurfacesUnauthenticated() async {
        let tokens = FixedTokens(refreshResult: false)
        StubURLProtocol.handler = { _ in (401, [:], json("{}")) }
        do { let _: ConversationList = try await client(tokens).get("v1/conversations"); XCTFail() }
        catch let e as APIError { XCTAssertEqual(e, .unauthenticated) } catch { XCTFail("\(error)") }
        XCTAssertEqual(tokens.refreshCalls, 1)
    }

    func testIdempotentGetsRetryOnTransientFailuresButNotOnClientErrors() async throws {
        var n = 0
        StubURLProtocol.handler = { _ in n += 1; return n < 3 ? (503, ["Retry-After": "0"], json("{\"error\":{\"code\":\"X\"}}")) : (200, [:], json("{\"conversations\":[]}")) }
        let _: ConversationList = try await client().get("v1/conversations")
        XCTAssertEqual(n, 3)
        StubURLProtocol.reset(); n = 0
        StubURLProtocol.handler = { _ in n += 1; return (404, [:], json("{\"error\":{\"code\":\"NOT_FOUND\"}}")) }
        do { let _: ConversationList = try await client().get("v1/conversations"); XCTFail() } catch {}
        XCTAssertEqual(n, 1)
    }

    func testDecodesMessagesWithFractionalSecondDatesAndEntitlements() throws {
        let m = try APIClient.decoder.decode(MessagePage.self, from: json("""
        {"messages":[{"id":"\(uid1.uuidString)","conversationId":"\(uid2.uuidString)","senderId":"\(uid3.uuidString)","kind":"text","body":"hi","replyToId":null,
          "createdAt":"2026-01-02T03:04:05.678Z","editedAt":null,"deleted":false}],"nextBefore":null}
        """))
        XCTAssertEqual(m.messages.first?.body, "hi")
        let e = try APIClient.decoder.decode(Entitlements.self, from: json("{\"tier\":\"elite\",\"renews_or_ends_at\":\"2026-02-01T00:00:00.000Z\",\"super_likes\":3,\"boosts\":0}"))
        XCTAssertEqual(e.tier, .elite); XCTAssertEqual(e.superLikes, 3); XCTAssertNotNil(e.renewsOrEndsAt)
    }

    func testRequestBodiesUseTheKeysTheServerExpects() throws {
        let b = try APIClient.encoder.encode(SwipeRequest(targetId: uid2, action: .superLike))
        let obj = try JSONSerialization.jsonObject(with: b) as? [String: Any]
        XCTAssertEqual(obj?["action"] as? String, "super_like"); XCTAssertNotNil(obj?["targetId"])
        let s = try APIClient.encoder.encode(SendMessageRequest(body: "hi", clientMsgId: uid1, replyToId: nil, language: "nl"))
        XCTAssertNotNil((try JSONSerialization.jsonObject(with: s) as? [String: Any])?["clientMsgId"])
    }
}

final class MeDecodingTests: XCTestCase {
    func testMeDecodesConsentsAndToleratesOlderServers() throws {
        let base = "\"user\":{\"id\":\"\(uid1.uuidString)\",\"status\":\"active\",\"status_reason\":null,\"preferred_language\":\"nl\",\"country_code\":\"NL\",\"onboarding_state\":{},\"deletion_requested_at\":null},\"entitlements\":{\"tier\":\"free\",\"renews_or_ends_at\":null,\"super_likes\":0,\"boosts\":0},\"verification\":{\"state\":\"none\",\"verified_at\":null,\"expires_at\":null}"
        let withConsents = try APIClient.decoder.decode(MeResponse.self, from: json("{\(base),\"consents\":{\"aiProcessing\":true,\"aiConversationAnalysis\":false}}"))
        XCTAssertEqual(withConsents.consents, ConsentState(aiProcessing: true, aiConversationAnalysis: false))
        XCTAssertEqual(withConsents.user.preferredLanguage, "nl")
        let old = try APIClient.decoder.decode(MeResponse.self, from: json("{\(base)}"))
        XCTAssertNil(old.consents)
    }
}
