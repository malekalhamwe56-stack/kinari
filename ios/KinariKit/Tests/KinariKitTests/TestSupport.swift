import Foundation
@testable import KinariKit

/// URLProtocol stub: tests register a handler and inspect what the client really sent.
final class StubURLProtocol: URLProtocol {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (Int, [String: String], Data))?
    nonisolated(unsafe) static var requests: [URLRequest] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.requests.append(request)
        do {
            guard let h = Self.handler else { throw URLError(.badServerResponse) }
            let (status, headers, body) = try h(request)
            let resp = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: headers)!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
    static func reset() { handler = nil; requests = [] }
}

func stubSession() -> URLSession {
    let c = URLSessionConfiguration.ephemeral; c.protocolClasses = [StubURLProtocol.self]; return URLSession(configuration: c)
}

final class FixedTokens: AccessTokenProvider, @unchecked Sendable {
    var token: String?; var refreshResult: Bool; private(set) var refreshCalls = 0
    init(token: String? = "t1", refreshResult: Bool = true) { self.token = token; self.refreshResult = refreshResult }
    func accessToken() async throws -> String? { token }
    func refreshAfterUnauthorized() async -> Bool { refreshCalls += 1; if refreshResult { token = "t2" }; return refreshResult }
}

func json(_ s: String) -> Data { Data(s.utf8) }
let uid1 = UUID(uuidString: "11111111-1111-1111-1111-111111111111")!
let uid2 = UUID(uuidString: "22222222-2222-2222-2222-222222222222")!
let uid3 = UUID(uuidString: "33333333-3333-3333-3333-333333333333")!

func cardJSON(id: UUID, name: String = "Mira") -> String {
    """
    {"user_id":"\(id.uuidString.lowercased())","first_name":"\(name)","age":29,"bio":null,"city":"Amsterdam","languages":["en","nl"],"education":null,"profession":null,
     "lifestyle":{"smoking":"never"},"verified":true,"is_match":false,"interests":["hiking"],"prompts":[{"key":"ideal_sunday","answer":"Market"}],
     "photos":[{"id":"aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa","caption":null,"position":0,"url":"https://media.example/photos/x.jpg?exp=1&sig=2"}],
     "video":null,"distance_km":5,"online":true}
    """
}
func makeCard(_ id: UUID, name: String = "Mira") -> ProfileCard {
    try! APIClient.decoder.decode(ProfileCard.self, from: json(cardJSON(id: id, name: name)))
}
func makeDiscovery(_ id: UUID, rank: Int = 0) -> DiscoveryCard { DiscoveryCard(card: makeCard(id), compat: nil, rank: rank) }
