import SwiftUI
import KinariKit

/// The identity/selfie check runs inside a third-party provider's SDK. This build has NO provider SDK integrated, so
/// `NotConfiguredVerificationProvider` fails and the user sees the "temporarily unavailable" message: the app never shows a
/// verified badge on its own. The badge appears only after OUR SERVER confirms a signed provider result (see docs/SECURITY.md).
protocol VerificationProvider { func run(_ session: VerificationSession) async throws }
struct NotConfiguredVerificationProvider: VerificationProvider {
    func run(_ session: VerificationSession) async throws { throw APIError.server(status: 503, code: "VERIFICATION_PROVIDER_UNAVAILABLE", message: "", retryAfter: nil) }
}

struct VerificationView: View {
    @Environment(AppModel.self) private var model
    @State private var consent = false; @State private var busy = false; @State private var errorKey: LKey?
    var provider: VerificationProvider = NotConfiguredVerificationProvider()

    var body: some View {
        let loc = model.loc
        let state = model.me?.verification.state ?? "none"
        VStack(alignment: .leading, spacing: Spacing.m) {
            Text(loc.t(.verifyTitle)).font(Typo.display)
            switch state {
            case "verified": Label(loc.t(.verifyDone), systemImage: "checkmark.seal.fill").foregroundStyle(Palette.success)
            case "pending", "review_required": Label(loc.t(.verifyPending), systemImage: "hourglass")
            default:
                if state == "failed" { Text(loc.t(.verifyFailed)).foregroundStyle(Palette.danger) }
                Toggle(loc.t(.verifyConsent), isOn: $consent)                          // explicit, unticked biometric consent
                ErrorBanner(loc: loc, key: errorKey)
                PrimaryButton(title: loc.t(.verifyCta), isLoading: busy) { Task { await start() } }.disabled(!consent)
            }
            Spacer()
        }.padding(Spacing.l).screenBackground()
    }
    private func start() async {
        guard consent else { errorKey = .verifyConsentRequired; return }
        busy = true; defer { busy = false }
        do {
            guard let service = model.service else { return }
            let session = try await service.startVerification(consent: true)
            try await provider.run(session)
            await model.refresh()
        } catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}
