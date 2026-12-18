import SwiftUI
import KinariKit

struct ChatListView: View {
    @Environment(AppModel.self) private var model
    @State private var conversations: [ConversationSummary] = []
    @State private var loaded = false; @State private var errorKey: LKey?

    var body: some View {
        @Bindable var m = model
        let loc = model.loc
        NavigationStack {
            List {
                ErrorBanner(loc: loc, key: errorKey).listRowBackground(Color.clear)
                ForEach(conversations) { c in
                    NavigationLink(value: AppModel.ConversationTarget(id: c.id, name: c.with.firstName, peerId: c.with.userId)) {
                        HStack {
                            Text(c.with.firstName).font(Typo.headline)
                            if c.with.verified { VerifiedBadge(loc: loc) }
                            Spacer()
                            if let at = c.lastMessageAt { Text(loc.relativeTime(at)).font(Typo.caption).foregroundStyle(Palette.muted) }
                            if c.unread > 0 { Text("\(c.unread)").font(Typo.caption).padding(6).background(Palette.primary, in: Circle()).foregroundStyle(Palette.onPrimary) }
                        }
                    }
                }
                if loaded && conversations.isEmpty { Text(loc.t(.chatEmpty)).foregroundStyle(Palette.muted).listRowBackground(Color.clear) }
            }
            .listStyle(.plain).scrollContentBackground(.hidden)
            .navigationTitle(loc.t(.tabChats)).navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: AppModel.ConversationTarget.self) { t in ChatView(target: resolve(t)) }
            .navigationDestination(item: $m.openConversation) { t in ChatView(target: resolve(t)) }
            .refreshable { await load() }
        }.task {
            await load()
            guard let rt = model.realtime else { return }
            for await event in await rt.subscribe() {                      // unread counts and new conversations update live
                switch event { case .message, .match, .reconnected: await load() }
            }
        }
    }

    /// Deep links only know the conversation id: fill in the name/peer from the loaded list when possible.
    private func resolve(_ t: AppModel.ConversationTarget) -> AppModel.ConversationTarget {
        guard t.name.isEmpty, let c = conversations.first(where: { $0.id == t.id }) else { return t }
        return .init(id: t.id, name: c.with.firstName, peerId: c.with.userId)
    }
    private func load() async {
        do { conversations = try await model.service?.conversations() ?? []; loaded = true; errorKey = nil }
        catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}

struct ChatView: View {
    @Environment(AppModel.self) private var model
    let target: AppModel.ConversationTarget
    @State private var vm: ChatViewModel?
    @State private var showAssistant = false
    @State private var reportMessage: ChatItem?

    var body: some View {
        let loc = model.loc
        VStack(spacing: 0) {
            if let vm {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(spacing: Spacing.s) {
                            if vm.hasMore { Button(loc.t(.commonRetry)) { Task { await vm.loadOlder() } } }
                            ForEach(vm.items) { item in bubble(item, vm, loc).id(item.id) }
                        }.padding(Spacing.m)
                    }
                    .onChange(of: vm.items.last?.id) { _, id in if let id { withAnimation { proxy.scrollTo(id, anchor: .bottom) } } }
                }
                ErrorBanner(loc: loc, key: vm.errorKey).padding(.horizontal)
                composer(vm, loc)
            } else { ProgressView().accessibilityLabel(loc.t(.commonLoading)) }
        }
        .navigationTitle(target.name).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button { showAssistant = true } label: { Image(systemName: "sparkles") }.accessibilityLabel(loc.t(.chatAiTitle))
            }
        }
        .sheet(isPresented: $showAssistant) { if let vm { AssistantSheet(chat: vm, conversationId: target.id) } }
        .sheet(item: $reportMessage) { item in if let peer = target.peerId { ReportSheet(userId: peer, conversationId: target.id, messageId: item.id) } }
        .task {
            guard vm == nil, let s = model.service, let me = model.me?.user.id else { return }
            let v = ChatViewModel(conversationId: target.id, me: me, service: s, language: model.language.rawValue)
            vm = v; await v.load()
            if let rt = model.realtime { v.observe(await rt.subscribe()) }
            v.startPolling(every: model.realtime == nil ? 5 : 30)            // realtime when available; polling stays as a safety net
        }
        .onDisappear { vm?.stopPolling() }
    }

    private func bubble(_ item: ChatItem, _ vm: ChatViewModel, _ loc: Localizer) -> some View {
        let mine = item.senderId == model.me?.user.id
        return HStack {
            if mine { Spacer(minLength: 40) }
            VStack(alignment: mine ? .trailing : .leading, spacing: 2) {
                Text(item.deleted ? "…" : (item.body ?? "")).padding(10)
                    .background(mine ? Palette.primary : Palette.surface, in: RoundedRectangle(cornerRadius: 16))
                    .foregroundStyle(mine ? Palette.onPrimary : Palette.text)
                if item.state == .failed {
                    Button { Task { await vm.retry(item.id) } } label: { Label(loc.t(.chatFailedRetry), systemImage: "exclamationmark.circle") }.font(Typo.caption).foregroundStyle(Palette.danger)
                }
            }
            .contextMenu { if !mine { Button(loc.t(.chatReport), systemImage: "flag") { reportMessage = item } } }
            if !mine { Spacer(minLength: 40) }
        }
    }

    private func composer(_ vm: ChatViewModel, _ loc: Localizer) -> some View {
        @Bindable var b = vm
        return VStack(spacing: Spacing.xs) {
            if vm.insertedSuggestion != nil { Label(loc.t(.chatAiLabel), systemImage: "sparkles").font(Typo.caption).foregroundStyle(Palette.secondary).frame(maxWidth: .infinity, alignment: .leading) }
            HStack(alignment: .bottom) {
                TextField(loc.t(.chatPlaceholder), text: $b.draft, axis: .vertical).lineLimit(1...5).padding(10).background(Palette.surface, in: RoundedRectangle(cornerRadius: 18))
                Button { Task { await vm.sendDraft() } } label: { Image(systemName: "arrow.up.circle.fill").font(.system(size: 34)).foregroundStyle(Palette.primary) }
                    .disabled(vm.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityLabel(loc.t(.chatSend))
            }
        }.padding(Spacing.s).background(Palette.background)
    }
}

/// AI assistant. Everything here is labelled as AI, needs separate consent, and can ONLY copy text into the draft: it never sends.
struct AssistantSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let chat: ChatViewModel; let conversationId: UUID
    @State private var vm: AssistantViewModel?
    @State private var mode: AssistantViewModel.Mode = .icebreakers

    var body: some View {
        let loc = model.loc
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Spacing.m) {
                    Text(loc.t(.chatAiDisclaimer)).font(Typo.caption).foregroundStyle(Palette.muted)
                    Picker("", selection: $mode) { Text(loc.t(.chatAiIcebreakers)).tag(AssistantViewModel.Mode.icebreakers); Text(loc.t(.chatAiReplies)).tag(AssistantViewModel.Mode.replies) }
                        .pickerStyle(.segmented).onChange(of: mode) { _, m in Task { await vm?.load(m) } }
                    if let vm {
                        ErrorBanner(loc: loc, key: vm.errorKey)
                        if vm.needsConsent {
                            Text(loc.t(.chatAiConsent))
                            PrimaryButton(title: loc.t(.chatAiGrant)) { Task { await vm.grantConsentAndReload(mode) } }
                        }
                        if vm.degraded { Label(loc.t(.chatAiDegraded), systemImage: "info.circle").font(Typo.caption) }
                        if vm.isLoading { ProgressView().accessibilityLabel(loc.t(.commonLoading)) }
                        ForEach(vm.suggestions) { s in
                            VStack(alignment: .leading, spacing: Spacing.s) {
                                Label(loc.t(.chatAiLabel), systemImage: "sparkles").font(Typo.caption).foregroundStyle(Palette.secondary)
                                Text(s.text)
                                SecondaryButton(title: loc.t(.chatAiUse)) { chat.insertSuggestion(s); dismiss() }
                            }.padding().background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control))
                        }
                    }
                }.padding(Spacing.m)
            }
            .navigationTitle(loc.t(.chatAiTitle)).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button(loc.t(.commonClose)) { dismiss() } } }
        }
        .task {
            guard vm == nil, let s = model.service else { return }
            let v = AssistantViewModel(conversation: conversationId, language: model.language.rawValue, service: s); vm = v; await v.load(mode)
        }
    }
}
