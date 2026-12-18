import Foundation

// Narrow protocols so view models can be tested with fakes (no network, no StoreKit).

public protocol DiscoveryServicing: Sendable {
    func discovery(limit: Int) async throws -> DiscoveryPage
    func swipe(target: UUID, action: SwipeAction) async throws -> SwipeResult
    func rewind() async throws -> UUID?
    func profile(_ id: UUID) async throws -> ProfileCard
}

public protocol ChatServicing: Sendable {
    func messages(conversation: UUID, before: Date?) async throws -> MessagePage
    func send(conversation: UUID, body: String, clientMsgId: UUID, language: String?) async throws -> SendMessageResponse
    func markRead(conversation: UUID) async throws
    func markSuggestionUsed(_ id: UUID, editedBeforeSend: Bool, sentMessageId: UUID?) async throws
}

public protocol AssistantServicing: Sendable {
    func icebreakers(conversation: UUID, style: String, language: String) async throws -> AISuggestionBatch
    func replies(conversation: UUID, style: String, language: String) async throws -> AISuggestionBatch
    func grantConsent(_ type: String) async throws
}

public struct ProfileUpdate: Encodable, Sendable {
    public var firstName: String?; public var birthday: String?; public var gender: String?; public var bio: String?; public var city: String?
    public var countryCode: String?; public var languages: [String]?; public var preferredLanguage: String?; public var interests: [String]?
    public var relationship: Relationship?; public var discovery: Discovery?; public var onboardingStep: Int?
    public struct Relationship: Encodable, Sendable { public var modes: [String]; public var intention: String?
        public init(modes: [String], intention: String?) { self.modes = modes; self.intention = intention } }
    public struct Discovery: Encodable, Sendable { public var interestedIn: [String]; public var minAge: Int; public var maxAge: Int; public var maxDistanceKm: Int
        public init(interestedIn: [String], minAge: Int, maxAge: Int, maxDistanceKm: Int) { self.interestedIn = interestedIn; self.minAge = minAge; self.maxAge = maxAge; self.maxDistanceKm = maxDistanceKm } }
    public init() {}
}
public struct PhotoUpload: Codable, Equatable, Sendable { public let photoId: UUID; public let uploadUrl: URL }
public struct PhotoResult: Codable, Equatable, Sendable { public let photoId: UUID; public let moderationState: String; public let duplicateSuspected: Bool }
public struct OnboardingResult: Codable, Equatable, Sendable { public let status: String }

/// The typed facade over the REST API used by the app.
public struct KinariService: DiscoveryServicing, ChatServicing, AssistantServicing {
    public let api: APIClient
    public init(api: APIClient) { self.api = api }

    // account
    public func me() async throws -> MeResponse { try await api.get("v1/me") }
    public func saveProfile(_ update: ProfileUpdate) async throws { try await api.put("v1/me/profile", body: update) }
    public func setLocation(lat: Double, lon: Double) async throws { struct B: Encodable { let lat: Double; let lon: Double }; try await api.put("v1/me/location", body: B(lat: lat, lon: lon)) }
    public func completeOnboarding() async throws -> OnboardingResult { try await api.post("v1/me/onboarding/complete") }
    public func grantConsent(_ type: String) async throws { try await setConsent(type, granted: true) }
    public func setConsent(_ type: String, granted: Bool, policyVersion: String = "v1") async throws {
        struct B: Encodable { let type: String; let granted: Bool; let policyVersion: String }
        try await api.postVoid("v1/consents", body: B(type: type, granted: granted, policyVersion: policyVersion))
    }
    public func registerDevice(deviceId: String, apnsToken: String?, appVersion: String?) async throws {
        struct B: Encodable { let deviceId: String; let apnsToken: String?; let appVersion: String? }
        try await api.put("v1/devices", body: B(deviceId: deviceId, apnsToken: apnsToken, appVersion: appVersion))
    }

    // photos (JPEG only: the app converts HEIC before upload)
    public func createPhoto(position: Int) async throws -> PhotoUpload { struct B: Encodable { let position: Int; let contentType: String }; return try await api.post("v1/photos", body: B(position: position, contentType: "image/jpeg")) }
    public func uploadPhoto(file: URL, to upload: PhotoUpload) async throws -> PhotoResult {
        try await api.upload(fileURL: file, to: upload.uploadUrl, contentType: "image/jpeg")
        return try await api.post("v1/photos/\(upload.photoId.uuidString.lowercased())/complete")
    }

    // catalogue (labels are localized by the server)
    public func interests(language: AppLanguage) async throws -> [InterestOption] { (try await api.get("v1/catalog/interests", query: ["lang": language.rawValue]) as InterestCatalog).interests }

    // discovery
    public func discovery(limit: Int = 20) async throws -> DiscoveryPage { try await api.get("v1/discovery", query: ["limit": String(limit)]) }
    public func incomingLikes() async throws -> IncomingLikes { try await api.get("v1/likes/incoming") }
    public func swipe(target: UUID, action: SwipeAction) async throws -> SwipeResult { try await api.post("v1/swipes", body: SwipeRequest(targetId: target, action: action)) }
    public func rewind() async throws -> UUID? { struct R: Decodable { let restoredId: UUID? }; return (try await api.post("v1/swipes/rewind") as R).restoredId }
    public func profile(_ id: UUID) async throws -> ProfileCard { try await api.get("v1/profiles/\(id.uuidString.lowercased())") }
    public func compatibility(with id: UUID) async throws -> CompatibilityView { try await api.get("v1/profiles/\(id.uuidString.lowercased())/compatibility") }

    // chat
    public func conversations() async throws -> [ConversationSummary] { (try await api.get("v1/conversations") as ConversationList).conversations }
    public func messages(conversation: UUID, before: Date?) async throws -> MessagePage {
        var q: [String: String] = [:]; if let before { q["before"] = ISO8601DateFormatter.fractional.string(from: before) }
        return try await api.get("v1/conversations/\(conversation.uuidString.lowercased())/messages", query: q)
    }
    public func send(conversation: UUID, body: String, clientMsgId: UUID, language: String?) async throws -> SendMessageResponse {
        try await api.post("v1/conversations/\(conversation.uuidString.lowercased())/messages", body: SendMessageRequest(body: body, clientMsgId: clientMsgId, replyToId: nil, language: language))
    }
    public func markRead(conversation: UUID) async throws { try await api.postVoid("v1/conversations/\(conversation.uuidString.lowercased())/read", body: [String: String]()) }

    // AI assistant: suggestions only; there is intentionally no call that sends one
    public func icebreakers(conversation: UUID, style: String, language: String) async throws -> AISuggestionBatch {
        struct B: Encodable { let style: String; let language: String }
        return try await api.post("v1/conversations/\(conversation.uuidString.lowercased())/assistant/icebreakers", body: B(style: style, language: language))
    }
    public func replies(conversation: UUID, style: String, language: String) async throws -> AISuggestionBatch {
        struct B: Encodable { let style: String; let language: String }
        return try await api.post("v1/conversations/\(conversation.uuidString.lowercased())/assistant/replies", body: B(style: style, language: language))
    }
    public func markSuggestionUsed(_ id: UUID, editedBeforeSend: Bool, sentMessageId: UUID?) async throws {
        struct B: Encodable { let editedBeforeSend: Bool; let sentMessageId: UUID? }
        try await api.postVoid("v1/assistant/suggestions/\(id.uuidString.lowercased())/used", body: B(editedBeforeSend: editedBeforeSend, sentMessageId: sentMessageId))
    }

    // safety & privacy
    public func report(user: UUID, category: String, details: String?, conversation: UUID?, message: UUID?) async throws {
        struct B: Encodable { let reportedId: UUID; let category: String; let details: String?; let conversationId: UUID?; let messageId: UUID? }
        try await api.postVoid("v1/reports", body: B(reportedId: user, category: category, details: details, conversationId: conversation, messageId: message))
    }
    public func block(user: UUID) async throws { struct B: Encodable { let userId: UUID }; try await api.postVoid("v1/blocks", body: B(userId: user)) }
    public func exportMyData() async throws -> Data { try await api.send(method: "POST", path: "v1/privacy/export", query: [:], body: Data("{}".utf8)) }
    public func deleteAccount() async throws { struct B: Encodable { let confirm = "DELETE" }; try await api.postVoid("v1/privacy/delete-account", body: B()) }

    // billing: the server verifies Apple's signed transaction; the client's word is never enough
    public func verifyTransaction(jws: String) async throws -> Entitlements {
        struct B: Encodable { let signedTransaction: String }
        struct R: Decodable { let tier: Tier }
        _ = try await api.post("v1/billing/transactions", body: B(signedTransaction: jws)) as R
        return try await api.get("v1/billing/entitlements")
    }
    public func entitlements() async throws -> Entitlements { try await api.get("v1/billing/entitlements") }


    // video introduction: record → upload to a signed URL → server transcodes + moderates → visible only after approval
    public func createVideo(contentType: String, caption: String?) async throws -> VideoUpload {
        struct B: Encodable { let contentType: String; let caption: String?; let visibility = "matches" }
        return try await api.post("v1/videos", body: B(contentType: contentType, caption: caption))
    }
    public func completeVideo(_ id: UUID) async throws { struct E: Encodable {}; try await api.postVoid("v1/videos/\(id.uuidString.lowercased())/complete", body: E()) }
    public func playback(video id: UUID) async throws -> VideoPlayback { try await api.get("v1/videos/\(id.uuidString.lowercased())/playback") }
    public func deleteVideo(_ id: UUID) async throws { _ = try await api.send(method: "DELETE", path: "v1/videos/\(id.uuidString.lowercased())", query: [:], body: nil) }

    // privacy
    public func deleteAIData() async throws { struct E: Encodable {}; try await api.postVoid("v1/privacy/ai-data/delete", body: E()) }
    public func unblock(user: UUID) async throws { _ = try await api.send(method: "DELETE", path: "v1/blocks/\(user.uuidString.lowercased())", query: [:], body: nil) }

    // verification
    public func startVerification(consent: Bool) async throws -> VerificationSession {
        struct B: Encodable { let kind = "selfie"; let consentGiven: Bool }
        return try await api.post("v1/verification/start", body: B(consentGiven: consent))
    }
}

extension ISO8601DateFormatter {
    static let fractional: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f }()
}
