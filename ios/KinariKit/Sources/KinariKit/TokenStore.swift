import Foundation
#if canImport(Security)
import Security
#endif

public struct AuthTokens: Codable, Equatable, Sendable {
    public var accessToken: String
    public var refreshToken: String
    public var expiresAt: Date
    public var userId: UUID
    public init(accessToken: String, refreshToken: String, expiresAt: Date, userId: UUID) {
        self.accessToken = accessToken; self.refreshToken = refreshToken; self.expiresAt = expiresAt; self.userId = userId
    }
}

public protocol TokenStore: Sendable {
    func load() -> AuthTokens?
    func save(_ tokens: AuthTokens) throws
    func clear()
}

public final class InMemoryTokenStore: TokenStore, @unchecked Sendable {
    private var value: AuthTokens?
    private let lock = NSLock()
    public init(_ initial: AuthTokens? = nil) { value = initial }
    public func load() -> AuthTokens? { lock.lock(); defer { lock.unlock() }; return value }
    public func save(_ tokens: AuthTokens) throws { lock.lock(); value = tokens; lock.unlock() }
    public func clear() { lock.lock(); value = nil; lock.unlock() }
}

#if canImport(Security)
/// Keychain storage: this device only, available after first unlock (so background refresh / push handling works),
/// never synced to iCloud, never written to UserDefaults or logs.
public final class KeychainTokenStore: TokenStore, @unchecked Sendable {
    private let service: String
    private let account = "auth.tokens"
    public init(service: String = "app.kinari.ios") { self.service = service }

    private var baseQuery: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
    }

    public func load() -> AuthTokens? {
        var q = baseQuery; q[kSecReturnData as String] = true; q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(AuthTokens.self, from: data)
    }

    public func save(_ tokens: AuthTokens) throws {
        let data = try JSONEncoder().encode(tokens)
        SecItemDelete(baseQuery as CFDictionary)
        var q = baseQuery
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        q[kSecAttrSynchronizable as String] = false
        let status = SecItemAdd(q as CFDictionary, nil)
        guard status == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    public func clear() { SecItemDelete(baseQuery as CFDictionary) }
}
#endif
