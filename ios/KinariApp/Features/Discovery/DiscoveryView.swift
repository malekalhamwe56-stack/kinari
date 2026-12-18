import SwiftUI
import KinariKit

struct DiscoveryView: View {
    @Environment(AppModel.self) private var model
    @State private var vm: DiscoveryViewModel?
    @State private var drag: CGSize = .zero
    @State private var detail: ProfileCard?

    var body: some View {
        let loc = model.loc
        NavigationStack {
            ZStack {
                if let vm {
                    if let card = vm.current {
                        ProfileCardView(card: card, loc: loc, onInfo: { detail = card.card })
                            .offset(x: drag.width, y: drag.height / 6).rotationEffect(.degrees(Double(drag.width) / 25))
                            .gesture(DragGesture()
                                .onChanged { drag = $0.translation }
                                .onEnded { g in
                                    let dx = g.translation.width
                                    withAnimation(.spring) { drag = .zero }
                                    if dx > 120 { Task { await act(.like) } } else if dx < -120 { Task { await act(.pass) } }
                                })
                            .id(card.id)
                            // VoiceOver / Switch Control cannot drag: expose the same actions.
                            .accessibilityElement(children: .combine)
                            .accessibilityAction(named: loc.t(.discoverLike)) { Task { await act(.like) } }
                            .accessibilityAction(named: loc.t(.discoverPass)) { Task { await act(.pass) } }
                            .accessibilityAction(named: loc.t(.discoverSuperLike)) { Task { await act(.superLike) } }
                    } else if vm.isLoading { ProgressView().accessibilityLabel(loc.t(.commonLoading)) }
                    else { emptyState(loc, vm) }
                }
            }
            .padding(Spacing.m)
            .safeAreaInset(edge: .bottom) { if let vm, vm.current != nil { actions(loc, vm) } }
            .navigationTitle(loc.t(.tabDiscover)).navigationBarTitleDisplayMode(.inline)
            .overlay(alignment: .top) { if let vm { ErrorBanner(loc: loc, key: vm.errorKey).padding(.horizontal) } }
            .sheet(item: $detail) { card in ProfileDetailView(card: card) }
            .sheet(isPresented: Binding(get: { vm?.showPaywall ?? false }, set: { vm?.showPaywall = $0 })) { PaywallView() }
            .fullScreenCover(isPresented: Binding(get: { vm?.lastMatch != nil }, set: { if !$0 { vm?.dismissMatch() } })) {
                if let vm, let matched = vm.matchedCard, let conv = vm.lastMatch?.conversationId { MatchView(card: matched, conversationId: conv) { vm.dismissMatch() } }
            }
        }
        .task {
            if vm == nil, let s = model.service { vm = DiscoveryViewModel(service: s) }
            await vm?.loadIfNeeded()
        }
    }

    private func act(_ a: SwipeAction) async {
        a == .pass ? Haptics.tap() : Haptics.success()
        await vm?.swipe(a)
        if vm?.lastMatch != nil { Haptics.match() }
    }

    private func actions(_ loc: Localizer, _ vm: DiscoveryViewModel) -> some View {
        HStack(spacing: Spacing.l) {
            roundButton("arrow.uturn.backward", loc.t(.discoverRewind), tint: Palette.muted) { Task { await vm.rewind() } }.disabled(!vm.canRewind)
            roundButton("xmark", loc.t(.discoverPass), tint: Palette.secondary, big: true) { Task { await act(.pass) } }
            roundButton("star.fill", loc.t(.discoverSuperLike), tint: Palette.warning) { Task { await act(.superLike) } }
            roundButton("heart.fill", loc.t(.discoverLike), tint: Palette.primary, big: true) { Task { await act(.like) } }
        }.padding(.bottom, Spacing.s)
    }
    private func roundButton(_ symbol: String, _ label: String, tint: Color, big: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: big ? 26 : 20, weight: .bold)).foregroundStyle(tint)
                .frame(width: big ? 64 : 52, height: big ? 64 : 52).background(Palette.surface, in: Circle()).shadow(color: .black.opacity(0.1), radius: 6, y: 2)
        }.accessibilityLabel(label)
    }
    private func emptyState(_ loc: Localizer, _ vm: DiscoveryViewModel) -> some View {
        VStack(spacing: Spacing.m) {
            Image(systemName: "sparkles").font(.system(size: 44)).foregroundStyle(Palette.accent).accessibilityHidden(true)
            Text(loc.t(.discoverEmpty)).font(Typo.title).multilineTextAlignment(.center)
            SecondaryButton(title: loc.t(.commonRetry)) { Task { await vm.refill() } }
        }.padding()
    }
}

struct ProfileCardView: View {
    let card: DiscoveryCard; let loc: Localizer; var onInfo: () -> Void
    var body: some View {
        let p = card.card
        ZStack(alignment: .bottomLeading) {
            RemotePhoto(url: p.primaryPhotoURL).frame(maxWidth: .infinity, maxHeight: .infinity).background(Palette.surface).clipped()
            LinearGradient(colors: [.clear, .black.opacity(0.75)], startPoint: .center, endPoint: .bottom)
            VStack(alignment: .leading, spacing: Spacing.xs) {
                HStack(spacing: 6) {
                    Text([p.firstName, p.age.map(String.init)].compactMap { $0 }.joined(separator: ", ")).font(Typo.title)
                    if p.verified { VerifiedBadge(loc: loc) }
                }
                if let city = p.city { Text(city + (p.distanceKm.map { " · \(Int($0)) km" } ?? "")).font(Typo.caption) }
                if let c = card.compat { Text(c.headline).font(Typo.caption).padding(.horizontal, 10).padding(.vertical, 6).background(.ultraThinMaterial, in: Capsule()) }
            }.foregroundStyle(.white).padding(Spacing.m)
            VStack { HStack { Spacer(); Button(action: onInfo) { Image(systemName: "info.circle.fill").font(.title2).foregroundStyle(.white).padding() }.accessibilityLabel(p.firstName) }; Spacer() }
        }
        .clipShape(RoundedRectangle(cornerRadius: Radius.card))
        .accessibilityLabel(accessibilityText(p))
    }
    private func accessibilityText(_ p: ProfileCard) -> String {
        [p.firstName, p.age.map(String.init), p.city, p.verified ? loc.t(.verifyBadgeA11y) : nil].compactMap { $0 }.joined(separator: ", ")
    }
}

struct MatchView: View {
    @Environment(AppModel.self) private var model
    let card: ProfileCard; let conversationId: UUID; var onClose: () -> Void
    var body: some View {
        let loc = model.loc
        VStack(spacing: Spacing.l) {
            Spacer()
            Text(loc.t(.matchTitle)).font(Typo.display).multilineTextAlignment(.center)
            RemotePhoto(url: card.primaryPhotoURL).frame(width: 180, height: 180).clipShape(Circle())
            Text(card.firstName).font(Typo.title)
            Spacer()
            PrimaryButton(title: loc.t(.matchSayHello)) { model.openConversation = .init(id: conversationId, name: card.firstName, peerId: card.userId); model.selectedTab = 2; onClose() }
            SecondaryButton(title: loc.t(.matchKeepGoing)) { onClose() }
        }.padding(Spacing.l).screenBackground()
    }
}

/// People who liked you. Free accounts get a COUNT only (the server withholds the profiles), never blurred real data.
struct LikesView: View {
    @Environment(AppModel.self) private var model
    @State private var likes: IncomingLikes?; @State private var errorKey: LKey?; @State private var paywall = false
    var body: some View {
        let loc = model.loc
        NavigationStack {
            ScrollView {
                VStack(spacing: Spacing.m) {
                    ErrorBanner(loc: loc, key: errorKey)
                    if let l = likes {
                        if l.locked {
                            Text("\(l.count)").font(Typo.display)
                            Text(loc.t(.premiumLikesYou)).multilineTextAlignment(.center)
                            PrimaryButton(title: loc.t(.premiumCta)) { paywall = true }
                        } else if l.likes.isEmpty { Text(loc.t(.likesEmpty)).foregroundStyle(Palette.muted) }
                        else {
                            LazyVGrid(columns: [GridItem(.adaptive(minimum: 150), spacing: Spacing.s)], spacing: Spacing.s) {
                                ForEach(l.likes, id: \.card.id) { item in
                                    NavigationLink { ProfileDetailView(card: item.card) } label: {
                                        ZStack(alignment: .bottomLeading) {
                                            RemotePhoto(url: item.card.primaryPhotoURL).frame(height: 200).clipped()
                                            Text(item.card.firstName).font(Typo.headline).foregroundStyle(.white).padding(8)
                                        }.clipShape(RoundedRectangle(cornerRadius: Radius.control))
                                    }.accessibilityLabel(item.card.firstName)
                                }
                            }
                        }
                    } else { ProgressView().accessibilityLabel(loc.t(.commonLoading)) }
                }.padding(Spacing.m)
            }
            .navigationTitle(loc.t(.tabLikes)).navigationBarTitleDisplayMode(.inline)
            .refreshable { await load() }
            .sheet(isPresented: $paywall) { PaywallView() }
        }.task { await load() }
    }
    private func load() async {
        do { likes = try await model.service?.incomingLikes(); errorKey = nil } catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}
