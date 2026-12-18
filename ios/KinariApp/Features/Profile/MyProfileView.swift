import SwiftUI
import KinariKit

struct MyProfileView: View {
    @Environment(AppModel.self) private var model
    @State private var exportURL: URL?; @State private var errorKey: LKey?
    @State private var confirmDelete = false; @State private var confirmAIDelete = false
    @State private var aiConsentOverride: Bool?; @State private var paywall = false
    private var aiConsent: Bool { aiConsentOverride ?? model.me?.consents?.aiProcessing ?? false }

    var body: some View {
        let loc = model.loc
        NavigationStack {
            List {
                if let e = model.me?.entitlements {
                    Section { Button { paywall = true } label: { Label(e.tier == .free ? loc.t(.premiumCta) : e.tier.rawValue.capitalized, systemImage: "crown") } }
                }
                Section { NavigationLink { VerificationView() } label: { Label(loc.t(.verifyTitle), systemImage: "checkmark.seal") }
                          NavigationLink { VideoIntroView() } label: { Label(loc.t(.videoTitle), systemImage: "video") } }
                Section(loc.t(.settingsLanguage)) {
                    Picker(loc.t(.settingsLanguage), selection: Binding(get: { model.language }, set: { model.language = $0 })) { ForEach(AppLanguage.allCases) { Text($0.nativeName).tag($0) } }
                }
                Section(loc.t(.settingsPrivacy)) {
                    Toggle(loc.t(.settingsAiConsent), isOn: Binding(get: { aiConsent }, set: { v in aiConsentOverride = v; Task { await setAIConsent(v) } }))
                    Button(loc.t(.settingsAiDelete)) { confirmAIDelete = true }
                    ExportButton()
                    Button(loc.t(.settingsDelete), role: .destructive) { confirmDelete = true }
                }
                Section { ErrorBanner(loc: loc, key: errorKey).listRowBackground(Color.clear); Button(loc.t(.settingsSignOut)) { Task { await model.signOut() } } }
            }
            .navigationTitle(loc.t(.tabProfile)).navigationBarTitleDisplayMode(.inline)
            .sheet(isPresented: $paywall) { PaywallView() }
            .confirmationDialog(loc.t(.settingsDeleteConfirm), isPresented: $confirmDelete, titleVisibility: .visible) {
                Button(loc.t(.settingsDelete), role: .destructive) { Task { await deleteAccount() } }
                Button(loc.t(.commonCancel), role: .cancel) {}
            }
            .confirmationDialog(loc.t(.settingsAiDelete), isPresented: $confirmAIDelete, titleVisibility: .visible) {
                Button(loc.t(.commonDelete), role: .destructive) { Task { try? await model.service?.deleteAIData() } }
                Button(loc.t(.commonCancel), role: .cancel) {}
            }
        }
    }
    /// Withdrawing AI consent also withdraws conversation analysis; the server records both as append-only decisions.
    private func setAIConsent(_ on: Bool) async {
        do {
            try await model.service?.setConsent("ai_processing", granted: on)
            if !on { try await model.service?.setConsent("ai_conversation_analysis", granted: false) }
            await model.refresh(); aiConsentOverride = nil; errorKey = nil
        } catch let e as APIError { aiConsentOverride = nil; errorKey = e.messageKey } catch { aiConsentOverride = nil; errorKey = .errorGeneric }
    }
    private func deleteAccount() async {
        do { try await model.service?.deleteAccount(); await model.signOut() }
        catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}

/// GDPR export: fetches the JSON bundle, writes it to a temporary file and offers the system share sheet. The file is not kept by the app.
struct ExportButton: View {
    @Environment(AppModel.self) private var model
    @State private var url: URL?; @State private var busy = false; @State private var errorKey: LKey?
    var body: some View {
        let loc = model.loc
        VStack(alignment: .leading) {
            if let url { ShareLink(item: url) { Label(loc.t(.settingsExport), systemImage: "square.and.arrow.up") } }
            else { Button(loc.t(.settingsExport)) { Task { await export() } }.disabled(busy) }
            ErrorBanner(loc: loc, key: errorKey)
        }
    }
    private func export() async {
        busy = true; defer { busy = false }
        do {
            guard let data = try await model.service?.exportMyData() else { return }
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("kinari-data-export.json")
            try data.write(to: file, options: [.atomic, .completeFileProtection]); url = file
        } catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}
