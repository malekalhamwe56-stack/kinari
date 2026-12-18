import Foundation

/// Option codes the API accepts, each with a localized label key. No UI text is ever derived from a raw code.
public enum GenderChoice: String, CaseIterable, Identifiable, Sendable {
    case man, woman, nonBinary = "non_binary", other
    public var id: String { rawValue }
    public var key: LKey { switch self { case .man: return .genderMan; case .woman: return .genderWoman; case .nonBinary: return .genderNonBinary; case .other: return .genderOther } }
}
public enum IntentionChoice: String, CaseIterable, Identifiable, Sendable {
    case casual, dating, longTerm = "long_term", marriage, open
    public var id: String { rawValue }
    public var key: LKey { switch self { case .casual: return .intentionCasual; case .dating: return .intentionDating; case .longTerm: return .intentionLongTerm; case .marriage: return .intentionMarriage; case .open: return .intentionOpen } }
}

/// One entry of the server-localized interest catalogue (`GET /v1/catalog/interests`).
public struct InterestOption: Codable, Equatable, Identifiable, Sendable {
    public let slug: String; public let category: String; public let label: String
    public var id: String { slug }
}
public struct InterestCatalog: Codable, Equatable, Sendable { public let interests: [InterestOption] }
