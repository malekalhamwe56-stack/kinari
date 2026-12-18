import Foundation

/// Report categories accepted by the API (`REPORT_CATEGORIES` in backend/src/safety/service.ts). A test pins the list.
public enum ReportCategory: String, CaseIterable, Sendable, Identifiable {
    case fakeProfile = "fake_profile", impersonation, harassment, explicitContent = "explicit_content", scam, romanceScam = "romance_scam"
    case sextortion, underage, stalking, spam, hate, violence, other
    public var id: String { rawValue }
    public var key: LKey {
        switch self {
        case .fakeProfile: return .reportFakeProfile; case .impersonation: return .reportImpersonation; case .harassment: return .reportHarassment
        case .explicitContent: return .reportExplicitContent; case .scam: return .reportScam; case .romanceScam: return .reportRomanceScam
        case .sextortion: return .reportSextortion; case .underage: return .reportUnderage; case .stalking: return .reportStalking
        case .spam: return .reportSpam; case .hate: return .reportHate; case .violence: return .reportViolence; case .other: return .reportOther
        }
    }
}
