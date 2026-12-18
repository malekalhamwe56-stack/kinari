import SwiftUI
import KinariKit

struct PrimaryButton: View {
    let title: String; var isLoading = false; let action: () -> Void
    @Environment(\.isEnabled) private var enabled
    var body: some View {
        Button(action: { Haptics.tap(); action() }) {
            HStack { if isLoading { ProgressView().tint(Palette.onPrimary) }; Text(title).font(Typo.headline) }
                .frame(maxWidth: .infinity, minHeight: 52)                       // ≥ 44 pt touch target
                .foregroundStyle(Palette.onPrimary)
                .background(Palette.primary.opacity(enabled ? 1 : 0.4), in: RoundedRectangle(cornerRadius: Radius.control))
        }
        .disabled(isLoading)
        .accessibilityAddTraits(.isButton)
    }
}

struct SecondaryButton: View {
    let title: String; let action: () -> Void
    var body: some View {
        Button(action: { Haptics.tap(); action() }) {
            Text(title).font(Typo.headline).frame(maxWidth: .infinity, minHeight: 48).foregroundStyle(Palette.primary)
                .overlay(RoundedRectangle(cornerRadius: Radius.control).stroke(Palette.primary, lineWidth: 1.5))
        }
    }
}

struct ErrorBanner: View {
    let loc: Localizer; let key: LKey?
    var body: some View {
        if let key {
            Label(loc.t(key), systemImage: "exclamationmark.triangle.fill")                // icon + text: never colour alone
                .font(Typo.caption).foregroundStyle(Palette.danger).padding(Spacing.s)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Palette.danger.opacity(0.1), in: RoundedRectangle(cornerRadius: Radius.control))
                .accessibilityElement(children: .combine)
        }
    }
}

struct VerifiedBadge: View {
    let loc: Localizer
    var body: some View {
        Image(systemName: "checkmark.seal.fill").foregroundStyle(Palette.secondary)
            .accessibilityLabel(loc.t(.verifyBadgeA11y))
    }
}

struct Chip: View {
    let text: String; var selected = false
    var body: some View {
        Text(text).font(Typo.caption).padding(.horizontal, 12).padding(.vertical, 8)
            .foregroundStyle(selected ? Palette.onPrimary : Palette.text)
            .background(selected ? Palette.primary : Palette.surface, in: Capsule())
            .overlay(Capsule().stroke(Palette.muted.opacity(0.3)))
    }
}

/// Remote image from a short-lived signed URL. Nothing is written to disk by us; URLCache honours the server's `no-store`.
struct RemotePhoto: View {
    let url: URL?
    var body: some View {
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let img): img.resizable().scaledToFill()
            case .failure: Image(systemName: "person.crop.rectangle").font(.largeTitle).foregroundStyle(Palette.muted)
            default: ProgressView()
            }
        }
        .accessibilityHidden(true)                                                          // decorative; the card carries the accessible label
    }
}

extension View {
    func screenBackground() -> some View { background(Palette.background.ignoresSafeArea()) }
}
