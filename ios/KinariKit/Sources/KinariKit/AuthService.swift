import Foundation

/// Talks to Supabase Auth (GoTrue) over its documented REST endpoints. UNVERIFIED against a live project.
public struct AuthService: Sendable {
    let config: AppConfig
    let session: URLSession
    public init(config: AppConfig, session: URLSession = .shared) { self.config = config; self.session = session }

    struct TokenResponse: Decodable {
        let accessToken: String; let refreshToken: String; let expiresIn: Double
        struct User: Decodable { let id: UUID }
        let user: User
    }

    private struct OTPBody: Encodable { let email: String; let createUser = true
        enum CodingKeys: String, CodingKey { case email; case createUser = "create_user" } }
    private struct VerifyBody: Encodable { let type = "email"; let email: String; let token: String }
    private struct AppleBody: Encodable { let provider = "apple"; let idToken: String; let nonce: String
        enum CodingKeys: String, CodingKey { case provider; case idToken = "id_token"; case nonce } }
    private struct RefreshBody: Encodable { let refreshToken: String
        enum CodingKeys: String, CodingKey { case refreshToken = "refresh_token" } }
    private struct Empty: Encodable {}

    public func requestEmailCode(email: String) async throws {
        _ = try await call("auth/v1/otp", body: OTPBody(email: email), bearer: nil)
    }
    public func verifyEmailCode(email: String, code: String, now: Date = Date()) async throws -> AuthTokens {
        try tokens(from: try await call("auth/v1/verify", body: VerifyBody(email: email, token: code), bearer: nil), now: now)
    }
    /// `idToken` + raw `nonce` come from ASAuthorizationAppleIDCredential (the SHA-256 of the nonce goes in the Apple request).
    public func signInWithApple(idToken: String, nonce: String, now: Date = Date()) async throws -> AuthTokens {
        try tokens(from: try await call("auth/v1/token", query: "grant_type=id_token", body: AppleBody(idToken: idToken, nonce: nonce), bearer: nil), now: now)
    }
    public func refresh(refreshToken: String, now: Date = Date()) async throws -> AuthTokens {
        try tokens(from: try await call("auth/v1/token", query: "grant_type=refresh_token", body: RefreshBody(refreshToken: refreshToken), bearer: nil), now: now)
    }
    public func signOut(accessToken: String) async { _ = try? await call("auth/v1/logout", body: Empty(), bearer: accessToken) }

    private func tokens(from data: Data, now: Date) throws -> AuthTokens {
        let d = JSONDecoder(); d.keyDecodingStrategy = .convertFromSnakeCase
        let r = try d.decode(TokenResponse.self, from: data)
        return AuthTokens(accessToken: r.accessToken, refreshToken: r.refreshToken, expiresAt: now.addingTimeInterval(r.expiresIn), userId: r.user.id)
    }

    private func call<B: Encodable>(_ path: String, query: String? = nil, body: B, bearer: String?) async throws -> Data {
        var s = config.supabaseURL.appendingPathComponent(path).absoluteString
        if let query { s += "?\(query)" }
        guard let url = URL(string: s) else { throw APIError.invalidURL }
        var req = URLRequest(url: url); req.httpMethod = "POST"; req.timeoutInterval = 20
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(config.supabaseAnonKey, forHTTPHeaderField: "apikey")
        if let bearer { req.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        req.httpBody = try JSONEncoder().encode(body)
        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse else { throw APIError.network("no response") }
            guard (200..<300).contains(http.statusCode) else { throw APIError.server(status: http.statusCode, code: http.statusCode == 429 ? "RATE_LIMITED" : "AUTH_FAILED", message: "", retryAfter: nil) }
            return data
        } catch let e as APIError { throw e } catch { throw APIError.network(error.localizedDescription) }
    }
}

enum RefreshOutcome: Sendable {
    case renewed(AuthTokens), rejected, transient
    var tokens: AuthTokens? { if case .renewed(let t) = self { return t }; return nil }
}

/// Holds the session, refreshes tokens shortly before expiry, and ensures only ONE refresh runs at a time.
public actor SessionManager: AccessTokenProvider {
    private let auth: AuthService
    private let store: TokenStore
    private var refreshTask: Task<RefreshOutcome, Never>?
    private let now: @Sendable () -> Date
    public private(set) var current: AuthTokens?

    public init(auth: AuthService, store: TokenStore, now: @escaping @Sendable () -> Date = { Date() }) {
        self.auth = auth; self.store = store; self.now = now; self.current = store.load()
    }

    public var isSignedIn: Bool { current != nil }
    public var userId: UUID? { current?.userId }

    public func adopt(_ tokens: AuthTokens) throws { try store.save(tokens); current = tokens }

    public func accessToken() async throws -> String? {
        guard let t = current else { return nil }
        if t.expiresAt.timeIntervalSince(now()) > 60 { return t.accessToken }
        if let fresh = await refreshIfNeeded(force: false) { return fresh.accessToken }
        if let c = current, c.expiresAt > now() { return c.accessToken }       // refresh failed transiently but the token still works
        return nil
    }

    public func refreshAfterUnauthorized() async -> Bool { await refreshIfNeeded(force: true) != nil }

    private func refreshIfNeeded(force: Bool) async -> AuthTokens? {
        if let task = refreshTask { return (await task.value).tokens }     // single-flight
        guard let t = current else { return nil }
        let auth = self.auth, nowDate = now()
        let task = Task<RefreshOutcome, Never> {
            do { return .renewed(try await auth.refresh(refreshToken: t.refreshToken, now: nowDate)) }
            catch let APIError.server(status, _, _, _) where (400..<500).contains(status) && status != 429 { return .rejected }
            catch { return .transient }
        }
        refreshTask = task
        let outcome = await task.value
        refreshTask = nil
        switch outcome {
        case .renewed(let fresh): try? store.save(fresh); current = fresh; return fresh
        case .rejected: signOutLocally(); return nil                        // the server refused the refresh token → sign-in screen
        case .transient: return nil                                         // offline / server down: keep the session, just fail this call
        }
    }

    public func signOut() async {
        if let t = current { await auth.signOut(accessToken: t.accessToken) }
        signOutLocally()
    }
    private func signOutLocally() { store.clear(); current = nil }
}
