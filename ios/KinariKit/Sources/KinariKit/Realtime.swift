import Foundation

/// Events pushed by the server over Server-Sent Events. They carry IDS ONLY: the app then fetches content through the normal,
/// authorized endpoints, so an intercepted event reveals at most "something changed in conversation X".
public enum RealtimeEvent: Equatable, Sendable {
    case message(conversationId: UUID, messageId: UUID, senderId: UUID?)
    case match(matchId: UUID)
    /// The stream (re)connected. Events may have been missed meanwhile, so listeners should re-fetch.
    case reconnected
}

/// Incremental Server-Sent-Events line parser.
/// `URLSession.AsyncBytes.lines` DROPS empty lines, so event boundaries cannot rely on the blank-line terminator. The server always
/// sends `event:` immediately followed by a single-line JSON `data:`; we emit when the `data:` line arrives.
public struct SSEParser: Sendable {
    public struct Raw: Equatable, Sendable { public let event: String; public let data: String }
    private var pendingEvent = "message"
    public init() {}
    public mutating func feed(_ line: String) -> Raw? {
        if line.isEmpty || line.hasPrefix(":") { return nil }                        // blank line / keep-alive comment
        guard let colon = line.firstIndex(of: ":") else { return nil }
        let field = String(line[..<colon])
        var value = String(line[line.index(after: colon)...]); if value.hasPrefix(" ") { value.removeFirst() }
        switch field {
        case "event": pendingEvent = value; return nil
        case "data": defer { pendingEvent = "message" }; return Raw(event: pendingEvent, data: value)
        default: return nil                                                         // retry:, id: and unknown fields are ignored
        }
    }
}

extension RealtimeEvent {
    static func decode(_ raw: SSEParser.Raw) -> RealtimeEvent? {
        struct Msg: Decodable { let conversationId: UUID; let messageId: UUID; let senderId: UUID? }
        struct Mat: Decodable { let matchId: UUID }
        let d = Data(raw.data.utf8)
        switch raw.event {
        case "message": return (try? JSONDecoder().decode(Msg.self, from: d)).map { .message(conversationId: $0.conversationId, messageId: $0.messageId, senderId: $0.senderId) }
        case "match": return (try? JSONDecoder().decode(Mat.self, from: d)).map { .match(matchId: $0.matchId) }
        default: return nil                                                         // unknown event types are ignored (forward compatible)
        }
    }
}

/// One shared SSE connection with multi-listener fan-out and automatic reconnect (exponential backoff, token refresh on 401).
/// UNVERIFIED against a live server from an iOS device; the wire format is covered by backend tests and parser tests here.
public actor RealtimeClient {
    private let baseURL: URL
    private let tokens: AccessTokenProvider
    private let session: URLSession
    private var listeners: [UUID: AsyncStream<RealtimeEvent>.Continuation] = [:]
    private var task: Task<Void, Never>?

    public init(baseURL: URL, tokens: AccessTokenProvider, session: URLSession = .shared) { self.baseURL = baseURL; self.tokens = tokens; self.session = session }

    public func subscribe() -> AsyncStream<RealtimeEvent> {
        let id = UUID()
        return AsyncStream { continuation in
            listeners[id] = continuation
            continuation.onTermination = { [weak self] _ in Task { await self?.removeListener(id) } }
        }
    }
    private func removeListener(_ id: UUID) { listeners[id] = nil }
    private func broadcast(_ e: RealtimeEvent) { for c in listeners.values { c.yield(e) } }

    public func start() { guard task == nil else { return }; task = Task { [weak self] in await self?.run() } }
    public func stop() { task?.cancel(); task = nil; for c in listeners.values { c.finish() }; listeners.removeAll() }

    private func run() async {
        var failures = 0
        while !Task.isCancelled {
            do {
                guard let token = try await tokens.accessToken() else { try await Task.sleep(nanoseconds: 5_000_000_000); continue }
                var req = URLRequest(url: baseURL.appendingPathComponent("v1/events"))
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization"); req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                req.cachePolicy = .reloadIgnoringLocalCacheData; req.timeoutInterval = 60 * 20
                let (bytes, response) = try await session.bytes(for: req)
                guard let http = response as? HTTPURLResponse else { throw APIError.network("no response") }
                if http.statusCode == 401 { _ = await tokens.refreshAfterUnauthorized(); throw APIError.unauthenticated }
                guard http.statusCode == 200 else { throw APIError.server(status: http.statusCode, code: "STREAM", message: "", retryAfter: nil) }
                failures = 0; broadcast(.reconnected)
                var parser = SSEParser()
                for try await line in bytes.lines { if let raw = parser.feed(line), let e = RealtimeEvent.decode(raw) { broadcast(e) } }
            } catch is CancellationError { break }
            catch { /* fall through to backoff */ }
            failures += 1
            let delay = min(30.0, pow(2.0, Double(min(failures, 5))))                 // 2, 4, 8, 16, 30 s: the server also closes streams every 15 min by design
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
        }
    }
}
