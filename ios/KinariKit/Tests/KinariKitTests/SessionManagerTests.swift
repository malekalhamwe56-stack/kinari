import XCTest
@testable import KinariKit

final class SessionManagerTests: XCTestCase {
    override func setUp() { StubURLProtocol.reset() }
    private let config = AppConfig(apiBaseURL: URL(string: "https://api.example.test")!, supabaseURL: URL(string: "https://x.supabase.test")!, supabaseAnonKey: "anon")
    private func tokens(expiresIn: TimeInterval, now: Date) -> AuthTokens { AuthTokens(accessToken: "old", refreshToken: "r1", expiresAt: now.addingTimeInterval(expiresIn), userId: uid1) }
    private func manager(_ t: AuthTokens, now: Date) -> (SessionManager, InMemoryTokenStore) {
        let store = InMemoryTokenStore(t)
        return (SessionManager(auth: AuthService(config: config, session: stubSession()), store: store, now: { now }), store)
    }
    private func okRefresh() -> Data { json("{\"access_token\":\"new\",\"refresh_token\":\"r2\",\"expires_in\":3600,\"user\":{\"id\":\"\(uid1.uuidString)\"}}") }

    func testValidTokenIsReturnedWithoutNetwork() async throws {
        let now = Date(); let (m, _) = manager(tokens(expiresIn: 3600, now: now), now: now)
        let t = try await m.accessToken()
        XCTAssertEqual(t, "old"); XCTAssertTrue(StubURLProtocol.requests.isEmpty)
    }

    func testExpiringTokenRefreshesOnceEvenWithConcurrentCallers() async throws {
        let now = Date(); let (m, store) = manager(tokens(expiresIn: 10, now: now), now: now)
        StubURLProtocol.handler = { _ in (200, [:], self.okRefresh()) }
        async let a = m.accessToken(); async let b = m.accessToken(); async let c = m.accessToken()
        let results = [try await a, try await b, try await c]
        XCTAssertEqual(results, ["new", "new", "new"])
        XCTAssertEqual(StubURLProtocol.requests.count, 1, "refresh tokens are single-use: concurrent refreshes would log the user out")
        XCTAssertEqual(store.load()?.refreshToken, "r2")
    }

    func testRejectedRefreshSignsOutButOfflineDoesNot() async throws {
        let now = Date()
        var (m, store) = manager(tokens(expiresIn: -5, now: now), now: now)
        StubURLProtocol.handler = { _ in (400, [:], json("{\"error\":\"invalid_grant\"}")) }
        var t = try await m.accessToken()
        XCTAssertNil(t); XCTAssertNil(store.load(), "a refresh token the server rejected must clear the session")

        StubURLProtocol.reset()
        (m, store) = manager(tokens(expiresIn: -5, now: now), now: now)
        StubURLProtocol.handler = { _ in throw URLError(.notConnectedToInternet) }
        t = try await m.accessToken()
        XCTAssertNil(t); XCTAssertNotNil(store.load(), "being offline must not sign anyone out")
    }

    func testStillValidTokenIsUsedWhenRefreshIsTemporarilyUnavailable() async throws {
        let now = Date(); let (m, _) = manager(tokens(expiresIn: 30, now: now), now: now)    // inside the 60 s refresh window but not expired
        StubURLProtocol.handler = { _ in throw URLError(.timedOut) }
        let t = try await m.accessToken()
        XCTAssertEqual(t, "old")
    }
}
