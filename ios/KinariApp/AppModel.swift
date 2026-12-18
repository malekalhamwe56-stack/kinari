import SwiftUI
import Observation
import KinariKit

enum AppPhase: Equatable { case launching, signedOut, onboarding, active, restricted, configurationMissing }

/// Root state: owns the session, API client and services. Holds ONLY public configuration; no secrets.
@MainActor @Observable
final class AppModel {
    private(set) var phase: AppPhase = .launching
    private(set) var me: MeResponse?
    var language: AppLanguage { didSet { LanguagePreference().set(language); Task { await loadInterests() } } }
    var loc: Localizer { Localizer(language: language) }
    private(set) var service: KinariService?
    private(set) var session: SessionManager?
    private(set) var auth: AuthService?
    private(set) var store: StoreManager?
    private(set) var realtime: RealtimeClient?
    private(set) var interests: [InterestOption] = []
    let config: AppConfig?
    // Navigation requests from deep links / match screen. Screens re-check authorization on the server; a link never performs an action.
    var selectedTab = 0
    var openConversation: ConversationTarget?
    struct ConversationTarget: Hashable { let id: UUID; let name: String; let peerId: UUID? }

    init() {
        language = LanguagePreference().current()
        config = AppConfig.fromBundle()
    }

    func bootstrap() async {
        guard let config else { phase = .configurationMissing; return }
        let auth = AuthService(config: config)
        let session = SessionManager(auth: auth, store: KeychainTokenStore())
        self.auth = auth; self.session = session
        self.service = KinariService(api: APIClient(baseURL: config.apiBaseURL, tokens: session))
        await refresh()
    }

    func refresh() async {
        guard let session, let service else { return }
        guard await session.isSignedIn else { phase = .signedOut; return }
        do {
            let me = try await service.me()
            self.me = me
            if me.user.preferredLanguage != language.rawValue, let l = AppLanguage(rawValue: me.user.preferredLanguage), LanguagePreference().current() == AppLanguage.resolve() { language = l }
            switch me.user.status {
            case "active": phase = .active; startStore(me.user.id, service); await startRealtime(); await loadInterests()
            case "pending": phase = .onboarding; await loadInterests()
            default: phase = .restricted
            }
        } catch let e as APIError where e == .unauthenticated { phase = .signedOut }
        catch let e as APIError where e.code == "ACCOUNT_RESTRICTED" { phase = .restricted }
        catch { if phase == .launching { phase = .signedOut } }                              // offline at launch: show sign-in rather than a blank screen
    }

    func loadInterests() async {
        guard let service else { return }
        if let list = try? await service.interests(language: language) { interests = list }
    }
    func interestLabel(_ slug: String) -> String { interests.first { $0.slug == slug }?.label ?? slug }

    private func startRealtime() async {
        guard realtime == nil, let config, let session else { return }
        let client = RealtimeClient(baseURL: config.apiBaseURL, tokens: session)
        realtime = client; await client.start()
    }

    private func startStore(_ id: UUID, _ service: KinariService) {
        guard store == nil else { return }
        let s = StoreManager(service: service); s.start(accountId: id); store = s
    }

    func adopt(_ tokens: AuthTokens) async {
        try? await session?.adopt(tokens); await refresh()
    }

    /// kinari://chat/<conversationId> or https://kinari.app/chat/<conversationId>. Anything else is ignored.
    nonisolated static func conversationID(from url: URL) -> UUID? {
        var parts = url.pathComponents.filter { $0 != "/" }
        if url.scheme == "kinari", let host = url.host { parts.insert(host, at: 0) }          // kinari://chat/<id> puts "chat" in the host
        guard url.scheme == "kinari" || (url.scheme == "https" && url.host == "kinari.app"),
              parts.first == "chat", parts.count == 2 else { return nil }
        return UUID(uuidString: parts[1])
    }
    func handle(_ url: URL) {
        guard phase == .active, let id = Self.conversationID(from: url) else { return }
        selectedTab = 2; openConversation = ConversationTarget(id: id, name: "", peerId: nil)
    }

    func signOut() async {
        store?.stop(); store = nil
        await realtime?.stop(); realtime = nil
        await session?.signOut(); me = nil; phase = .signedOut
    }
}
