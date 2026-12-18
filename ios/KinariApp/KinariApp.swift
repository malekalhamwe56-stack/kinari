import SwiftUI
import KinariKit

// UNVERIFIED: written without Xcode or a Swift toolchain. Never compiled or run. See docs/STATUS.md.

@main
struct KinariApp: App {
    @State private var model = AppModel()
    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .environment(\.locale, model.language.locale)
                .environment(\.layoutDirection, model.language.isRTL ? .rightToLeft : .leftToRight)   // full RTL mirroring for Arabic
                .task { await model.bootstrap() }
                .onOpenURL { url in model.handle(url) }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        Group {
            switch model.phase {
            case .launching: ProgressView().accessibilityLabel(model.loc.t(.commonLoading))
            case .configurationMissing: Text("KINARI_API_URL / KINARI_SUPABASE_URL / KINARI_SUPABASE_ANON_KEY missing in Info.plist").padding()   // developer-only message
            case .signedOut: WelcomeView()
            case .onboarding: OnboardingView()
            case .active: MainTabs()
            case .restricted: RestrictedView()
            }
        }
        .screenBackground()
    }
}

struct MainTabs: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        let loc = model.loc
        @Bindable var m = model
        TabView(selection: $m.selectedTab) {
            DiscoveryView().tabItem { Label(loc.t(.tabDiscover), systemImage: "sparkles") }.tag(0)
            LikesView().tabItem { Label(loc.t(.tabLikes), systemImage: "heart") }.tag(1)
            ChatListView().tabItem { Label(loc.t(.tabChats), systemImage: "bubble.left.and.bubble.right") }.tag(2)
            MyProfileView().tabItem { Label(loc.t(.tabProfile), systemImage: "person.crop.circle") }.tag(3)
        }
        .tint(Palette.primary)
    }
}

/// Suspended / banned / deleting accounts: no product access, but data export and appeals stay reachable (a legal and fairness requirement).
struct RestrictedView: View {
    @Environment(AppModel.self) private var model
    @State private var statement = ""; @State private var sent = false; @State private var errorKey: LKey?
    var body: some View {
        let loc = model.loc
        VStack(alignment: .leading, spacing: Spacing.m) {
            Text(loc.t(.errorRestricted)).font(Typo.title)
            ErrorBanner(loc: loc, key: errorKey)
            TextEditor(text: $statement).frame(minHeight: 120).padding(Spacing.s).background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control))
            PrimaryButton(title: loc.t(.commonContinue)) { Task { await appeal() } }.disabled(statement.count < 10 || sent)
            ExportButton()
            SecondaryButton(title: loc.t(.settingsSignOut)) { Task { await model.signOut() } }
        }.padding(Spacing.l)
    }
    private func appeal() async {
        struct B: Encodable { let statement: String }
        do { try await model.service?.api.postVoid("v1/appeals", body: B(statement: statement)); sent = true } catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}
