import Foundation
import Observation

public struct ChatItem: Identifiable, Equatable, Sendable {
    public enum State: Equatable, Sendable { case sending, sent, failed }
    public let id: UUID                    // server id once sent; client id while sending
    public let clientMsgId: UUID
    public var body: String?
    public let senderId: UUID
    public let createdAt: Date
    public var state: State
    public var deleted: Bool
}

@MainActor @Observable
public final class ChatViewModel {
    public private(set) var items: [ChatItem] = []
    public var draft = ""
    public var errorKey: LKey?
    public private(set) var isLoading = false
    public private(set) var hasMore = false

    /// An AI suggestion the user pulled into the draft. It is only a starting point: nothing is sent until the user taps Send.
    public private(set) var insertedSuggestion: AISuggestion?

    public let conversationId: UUID
    private let me: UUID
    private let service: ChatServicing
    private var nextBefore: Date?
    private var pollTask: Task<Void, Never>?
    private var eventTask: Task<Void, Never>?
    private let language: String?

    public init(conversationId: UUID, me: UUID, service: ChatServicing, language: String? = nil) {
        self.conversationId = conversationId; self.me = me; self.service = service; self.language = language
    }

    public func load() async {
        guard !isLoading else { return }
        isLoading = true; defer { isLoading = false }
        do {
            let page = try await service.messages(conversation: conversationId, before: nil)
            merge(page.messages); nextBefore = page.nextBefore; hasMore = page.nextBefore != nil; errorKey = nil
            try? await service.markRead(conversation: conversationId)
        } catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }

    public func loadOlder() async {
        guard let before = nextBefore, !isLoading else { return }
        isLoading = true; defer { isLoading = false }
        if let page = try? await service.messages(conversation: conversationId, before: before) {
            merge(page.messages); nextBefore = page.nextBefore; hasMore = page.nextBefore != nil
        }
    }

    /// Polling stands in for realtime until a websocket/Supabase Realtime channel is wired (see docs/ROADMAP.md).
    public func startPolling(every seconds: Double = 5) {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                await self?.poll()
            }
        }
    }
    public func stopPolling() { pollTask?.cancel(); pollTask = nil; eventTask?.cancel(); eventTask = nil }

    /// Realtime: refetch when the server says something changed in THIS conversation (or after a reconnect). Polling stays as a slow safety net.
    public func observe(_ events: AsyncStream<RealtimeEvent>) {
        eventTask?.cancel()
        eventTask = Task { [weak self] in
            for await event in events {
                guard let self else { return }
                await self.handle(event)
            }
        }
    }
    func handle(_ event: RealtimeEvent) async {
        switch event {
        case .message(let conversation, _, _): if conversation == conversationId { await poll() }
        case .reconnected: await poll()
        case .match: break
        }
    }
    func poll() async {
        if let page = try? await service.messages(conversation: conversationId, before: nil) { merge(page.messages) }
    }

    // MARK: sending (idempotent: a retry reuses the same clientMsgId so the server never stores a duplicate)

    public func sendDraft() async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        let suggestion = insertedSuggestion; insertedSuggestion = nil
        let item = ChatItem(id: UUID(), clientMsgId: UUID(), body: text, senderId: me, createdAt: Date(), state: .sending, deleted: false)
        items.append(item)
        await deliver(item, suggestion: suggestion)
    }

    public func retry(_ id: UUID) async {
        guard let idx = items.firstIndex(where: { $0.id == id && $0.state == .failed }) else { return }
        items[idx].state = .sending
        await deliver(items[idx], suggestion: nil)
    }

    private func deliver(_ item: ChatItem, suggestion: AISuggestion?) async {
        do {
            let res = try await service.send(conversation: conversationId, body: item.body ?? "", clientMsgId: item.clientMsgId, language: language)
            replace(item, with: res.message)
            if let s = suggestion {                                    // feedback loop for the assistant: was it edited before sending?
                try? await service.markSuggestionUsed(s.id, editedBeforeSend: (item.body ?? "") != s.text, sentMessageId: res.message.id)
            }
            errorKey = nil
        } catch let e as APIError {
            mark(item, .failed); errorKey = e.messageKey
        } catch { mark(item, .failed); errorKey = .errorGeneric }
    }

    // MARK: AI assistant: the ONLY thing a suggestion can do is fill the draft

    public func insertSuggestion(_ s: AISuggestion) { draft = s.text; insertedSuggestion = s }
    public func clearSuggestion() { insertedSuggestion = nil }

    // MARK: merge

    private func replace(_ local: ChatItem, with m: Message) {
        let confirmed = ChatItem(id: m.id, clientMsgId: local.clientMsgId, body: m.body, senderId: m.senderId, createdAt: m.createdAt, state: .sent, deleted: m.deleted)
        if let idx = items.firstIndex(where: { $0.clientMsgId == local.clientMsgId }) {
            if items.contains(where: { $0.id == m.id && $0.clientMsgId != local.clientMsgId }) { items.remove(at: idx) }   // poll already delivered it
            else { items[idx] = confirmed }
        } else if !items.contains(where: { $0.id == m.id }) { items.append(confirmed) }
        items.sort { $0.createdAt < $1.createdAt }
    }
    private func mark(_ item: ChatItem, _ state: ChatItem.State) { if let i = items.firstIndex(where: { $0.clientMsgId == item.clientMsgId }) { items[i].state = state } }

    private func merge(_ messages: [Message]) {
        for m in messages {
            if let i = items.firstIndex(where: { $0.id == m.id }) { items[i].body = m.body; items[i].deleted = m.deleted; items[i].state = .sent }
            else if m.senderId == me, let i = items.firstIndex(where: { $0.state != .sent && $0.body == m.body && abs($0.createdAt.timeIntervalSince(m.createdAt)) < 60 }) {
                items[i] = ChatItem(id: m.id, clientMsgId: items[i].clientMsgId, body: m.body, senderId: m.senderId, createdAt: m.createdAt, state: .sent, deleted: m.deleted)
            } else {
                items.append(ChatItem(id: m.id, clientMsgId: m.id, body: m.body, senderId: m.senderId, createdAt: m.createdAt, state: .sent, deleted: m.deleted))
            }
        }
        items.sort { $0.createdAt < $1.createdAt }
    }
}
