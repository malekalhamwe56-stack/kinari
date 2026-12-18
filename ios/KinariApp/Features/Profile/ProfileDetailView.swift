import SwiftUI
import KinariKit

struct ProfileDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let card: ProfileCard
    @State private var compat: CompatibilityView?; @State private var errorKey: LKey?
    @State private var showReport = false; @State private var confirmBlock = false

    var body: some View {
        let loc = model.loc
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Spacing.m) {
                    TabView { ForEach(card.photos) { ph in RemotePhoto(url: ph.url).clipped() } }
                        .tabViewStyle(.page).frame(height: 420).clipShape(RoundedRectangle(cornerRadius: Radius.card))
                    HStack { Text([card.firstName, card.age.map(String.init)].compactMap { $0 }.joined(separator: ", ")).font(Typo.display); if card.verified { VerifiedBadge(loc: loc) } }
                    if let city = card.city { Label(city, systemImage: "mappin.and.ellipse").foregroundStyle(Palette.muted) }
                    if let bio = card.bio { Text(bio) }
                    ForEach(card.prompts, id: \.key) { p in Text(p.answer).padding().frame(maxWidth: .infinity, alignment: .leading).background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control)) }
                    if !card.interests.isEmpty { WrapChips(options: card.interests, selected: [], label: { model.interestLabel($0) }, onTap: { _ in }) }
                    compatSection(loc)
                    ErrorBanner(loc: loc, key: errorKey)
                }.padding(Spacing.m)
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(loc.t(.commonClose)) { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu { Button(loc.t(.safetyReport), systemImage: "flag") { showReport = true }
                           Button(loc.t(.safetyBlock), systemImage: "hand.raised", role: .destructive) { confirmBlock = true }
                    } label: { Image(systemName: "ellipsis.circle") }.accessibilityLabel(loc.t(.safetyReport))
                }
            }
            .sheet(isPresented: $showReport) { ReportSheet(userId: card.userId, conversationId: nil, messageId: nil) }
            .confirmationDialog(loc.t(.safetyBlockConfirm), isPresented: $confirmBlock, titleVisibility: .visible) {
                Button(loc.t(.safetyBlock), role: .destructive) { Task { try? await model.service?.block(user: card.userId); dismiss() } }
                Button(loc.t(.commonCancel), role: .cancel) {}
            }
        }.task { await loadCompat() }
    }

    @ViewBuilder private func compatSection(_ loc: Localizer) -> some View {
        if let c = compat {
            VStack(alignment: .leading, spacing: Spacing.s) {
                Text(loc.t(.compatTitle)).font(Typo.title)
                Text(c.explanation.headline.text).font(Typo.headline)
                ForEach(Array(c.explanation.reasons.enumerated()), id: \.offset) { Label($0.element.text, systemImage: "checkmark.circle").foregroundStyle(Palette.success) }
                ForEach(Array(c.explanation.differences.enumerated()), id: \.offset) { Label($0.element.text, systemImage: "arrow.left.arrow.right") }
                // The server-supplied disclaimer is shown verbatim: the score is an estimate, never a promise or a fact about a person.
                Text(c.explanation.disclaimer.text).font(Typo.caption).foregroundStyle(Palette.muted)
                Text(loc.t(.compatDisclaimer)).font(Typo.caption).foregroundStyle(Palette.muted)
            }.padding().background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.card))
        }
    }
    private func loadCompat() async {
        do { compat = try await model.service?.compatibility(with: card.userId) }
        catch let e as APIError where e.code == "CONSENT_REQUIRED" || e.code == "NOT_FOUND" { compat = nil }                // no consent / no data: simply no section
        catch let e as APIError { errorKey = e.messageKey } catch {}
    }
}

struct ReportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let userId: UUID; let conversationId: UUID?; let messageId: UUID?
    @State private var category: ReportCategory = .harassment; @State private var details = ""
    @State private var sent = false; @State private var errorKey: LKey?; @State private var busy = false
    var body: some View {
        let loc = model.loc
        NavigationStack {
            Form {
                if sent { Section { Label(loc.t(.safetyReportSent), systemImage: "checkmark.circle.fill").foregroundStyle(Palette.success) } }
                else {
                    Section(loc.t(.reportTitle)) { Picker(loc.t(.reportTitle), selection: $category) { ForEach(ReportCategory.allCases) { Text(loc.t($0.key)).tag($0) } }.pickerStyle(.inline).labelsHidden() }
                    Section(loc.t(.reportDetails)) { TextEditor(text: $details).frame(minHeight: 90) }
                    ErrorBanner(loc: loc, key: errorKey)
                    PrimaryButton(title: loc.t(.safetyReport), isLoading: busy) { Task { await submit() } }
                }
            }
            .navigationTitle(loc.t(.safetyReport)).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(sent ? loc.t(.commonDone) : loc.t(.commonCancel)) { dismiss() } } }
        }
    }
    private func submit() async {
        busy = true; defer { busy = false }
        do { try await model.service?.report(user: userId, category: category.rawValue, details: details.isEmpty ? nil : details, conversation: conversationId, message: messageId); sent = true }
        catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}
