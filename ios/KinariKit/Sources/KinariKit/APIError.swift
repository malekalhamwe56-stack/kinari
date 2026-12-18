import Foundation

/// Errors surfaced by `APIClient`. UI never shows server English text: it maps `code` to a localized string.
public enum APIError: Error, Equatable, Sendable {
    case unauthenticated
    case server(status: Int, code: String, message: String, retryAfter: TimeInterval?)
    case network(String)
    case decoding(String)
    case invalidURL

    public var code: String {
        switch self {
        case .unauthenticated: return "UNAUTHENTICATED"
        case .server(_, let code, _, _): return code
        case .network: return "NETWORK"
        case .decoding: return "DECODING"
        case .invalidURL: return "INVALID_URL"
        }
    }

    /// Safe to retry automatically (idempotent GETs) or manually with the same idempotency key.
    public var isRetryable: Bool {
        switch self {
        case .network: return true
        case .server(let status, _, _, _): return status == 429 || status == 502 || status == 503 || status == 504
        default: return false
        }
    }

    /// Localization key for the message the user should see.
    public var messageKey: LKey {
        switch code {
        case "NETWORK": return .errorNetwork
        case "RATE_LIMITED", "LIKE_LIMIT_REACHED", "AI_QUOTA_REACHED": return .errorRateLimited
        case "ACCOUNT_RESTRICTED": return .errorRestricted
        case "ENTITLEMENT_REQUIRED", "SUPER_LIKE_BALANCE", "BOOST_BALANCE": return .errorEntitlement
        case "AI_UNAVAILABLE", "VERIFICATION_PROVIDER_UNAVAILABLE": return .errorAi
        default: return .errorGeneric
        }
    }
}

struct ServerErrorEnvelope: Decodable {
    struct Body: Decodable { let code: String; let message: String?; let details: [String: JSONValue]? }
    let error: Body
}
