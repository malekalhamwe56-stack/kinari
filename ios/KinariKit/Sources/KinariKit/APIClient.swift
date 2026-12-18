import Foundation

/// Supplies bearer tokens and refreshes them when the server answers 401.
public protocol AccessTokenProvider: Sendable {
    func accessToken() async throws -> String?
    /// Returns true when a new token is available and the request should be retried once.
    func refreshAfterUnauthorized() async -> Bool
}

public struct APIClient: Sendable {
    public let baseURL: URL
    private let session: URLSession
    private let tokens: AccessTokenProvider?
    private let maxGetRetries: Int

    public init(baseURL: URL, tokens: AccessTokenProvider?, session: URLSession = .shared, maxGetRetries: Int = 2) {
        self.baseURL = baseURL; self.tokens = tokens; self.session = session; self.maxGetRetries = maxGetRetries
    }

    public static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase       // server mixes snake_case (DB rows) and camelCase (API DTOs); both decode
        d.dateDecodingStrategy = .custom { dec in
            let s = try dec.singleValueContainer().decode(String.self)
            let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            if let date = f.date(from: s) { return date }
            f.formatOptions = [.withInternetDateTime]
            if let date = f.date(from: s) { return date }
            throw DecodingError.dataCorrupted(.init(codingPath: dec.codingPath, debugDescription: "Bad date \(s)"))
        }
        return d
    }()

    public static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .iso8601
        return e                                            // property names are already camelCase: what the API expects for requests
    }()

    // MARK: convenience

    public func get<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        try await decode(try await send(method: "GET", path: path, query: query, body: nil))
    }
    public func post<T: Decodable, B: Encodable>(_ path: String, body: B) async throws -> T {
        try await decode(try await send(method: "POST", path: path, query: [:], body: try Self.encoder.encode(body)))
    }
    public func post<T: Decodable>(_ path: String) async throws -> T {
        try await decode(try await send(method: "POST", path: path, query: [:], body: Data("{}".utf8)))
    }
    public func postVoid<B: Encodable>(_ path: String, body: B) async throws {
        _ = try await send(method: "POST", path: path, query: [:], body: try Self.encoder.encode(body))
    }
    public func put<B: Encodable>(_ path: String, body: B) async throws {
        _ = try await send(method: "PUT", path: path, query: [:], body: try Self.encoder.encode(body))
    }
    public func delete(_ path: String) async throws { _ = try await send(method: "DELETE", path: path, query: [:], body: nil) }

    /// Uploads bytes to a short-lived signed URL (not our API host auth: the URL itself is the credential).
    public func upload(fileURL: URL, to signedURL: URL, contentType: String) async throws {
        var req = URLRequest(url: signedURL); req.httpMethod = "PUT"
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        do {
            let (data, resp) = try await session.upload(for: req, fromFile: fileURL)
            guard let http = resp as? HTTPURLResponse else { throw APIError.network("no response") }
            guard (200..<300).contains(http.statusCode) else { throw Self.serverError(status: http.statusCode, data: data, headers: http) }
        } catch let e as APIError { throw e } catch { throw APIError.network(error.localizedDescription) }
    }

    // MARK: core

    func decode<T: Decodable>(_ data: Data) throws -> T {
        do { return try Self.decoder.decode(T.self, from: data) }
        catch { throw APIError.decoding(String(describing: error)) }
    }

    func send(method: String, path: String, query: [String: String], body: Data?) async throws -> Data {
        var attempt = 0
        var refreshed = false
        while true {
            do {
                return try await sendOnce(method: method, path: path, query: query, body: body)
            } catch APIError.unauthenticated where !refreshed {
                refreshed = true
                guard let tokens, await tokens.refreshAfterUnauthorized() else { throw APIError.unauthenticated }
            } catch let e as APIError where method == "GET" && e.isRetryable && attempt < maxGetRetries {
                attempt += 1
                var delay = 0.4 * pow(2.0, Double(attempt - 1))
                if case .server(_, _, _, let ra?) = e { delay = min(ra, 5) }
                try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            }
        }
    }

    private func sendOnce(method: String, path: String, query: [String: String], body: Data?) async throws -> Data {
        guard var comps = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false) else { throw APIError.invalidURL }
        if !query.isEmpty { comps.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) } }
        guard let url = comps.url else { throw APIError.invalidURL }
        var req = URLRequest(url: url); req.httpMethod = method; req.timeoutInterval = 20
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body { req.httpBody = body; req.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let token = try await tokens?.accessToken() { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse else { throw APIError.network("no response") }
            if http.statusCode == 401 { throw APIError.unauthenticated }
            guard (200..<300).contains(http.statusCode) else { throw Self.serverError(status: http.statusCode, data: data, headers: http) }
            return data
        } catch let e as APIError { throw e }
        catch let e as URLError where e.code == .cancelled { throw CancellationError() }
        catch { throw APIError.network(error.localizedDescription) }
    }

    static func serverError(status: Int, data: Data, headers: HTTPURLResponse) -> APIError {
        let retryAfter = headers.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init)
        if let env = try? decoder.decode(ServerErrorEnvelope.self, from: data) {
            return .server(status: status, code: env.error.code, message: env.error.message ?? "", retryAfter: retryAfter)
        }
        return .server(status: status, code: "HTTP_\(status)", message: "", retryAfter: retryAfter)
    }
}
