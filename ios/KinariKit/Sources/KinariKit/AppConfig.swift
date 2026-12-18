import Foundation

/// Public configuration only. This struct must NEVER hold a service-role key, payment secret or AI key:
/// those exist only on the server. The anon/publishable key is public by design (Row Level Security protects data).
public struct AppConfig: Sendable, Equatable {
    public let apiBaseURL: URL
    public let supabaseURL: URL
    public let supabaseAnonKey: String
    public let appStoreBundleId: String
    public let universalLinkHost: String

    public init(apiBaseURL: URL, supabaseURL: URL, supabaseAnonKey: String, appStoreBundleId: String = "app.kinari.ios", universalLinkHost: String = "kinari.app") {
        self.apiBaseURL = apiBaseURL; self.supabaseURL = supabaseURL; self.supabaseAnonKey = supabaseAnonKey
        self.appStoreBundleId = appStoreBundleId; self.universalLinkHost = universalLinkHost
    }

    /// Reads values injected through xcconfig → Info.plist (KINARI_API_URL, KINARI_SUPABASE_URL, KINARI_SUPABASE_ANON_KEY).
    public static func fromBundle(_ bundle: Bundle = .main) -> AppConfig? {
        func v(_ k: String) -> String? { (bundle.object(forInfoDictionaryKey: k) as? String).flatMap { $0.isEmpty ? nil : $0 } }
        guard let api = v("KINARI_API_URL").flatMap(URL.init(string:)),
              let sb = v("KINARI_SUPABASE_URL").flatMap(URL.init(string:)),
              let key = v("KINARI_SUPABASE_ANON_KEY") else { return nil }
        return AppConfig(apiBaseURL: api, supabaseURL: sb, supabaseAnonKey: key)
    }
}
