import Foundation

// MARK: - Profile cards (the server decides which fields a viewer may see; absent = not visible)

public struct ProfilePhoto: Codable, Equatable, Identifiable, Sendable {
    public let id: UUID
    public let url: URL            // short-lived signed URL; never cache beyond its lifetime
    public let caption: String?
    public let position: Int?
}

public struct ProfilePrompt: Codable, Equatable, Sendable { public let key: String; public let answer: String }

public struct VideoRef: Codable, Equatable, Identifiable, Sendable {
    public let id: UUID
    public let caption: String?
    public let durationMs: Int?
    public let state: String?
}

public struct ProfileCard: Codable, Equatable, Identifiable, Sendable {
    public let userId: UUID
    public var id: UUID { userId }
    public let firstName: String
    public let age: Int?
    public let bio: String?
    public let city: String?
    public let languages: [String]
    public let education: String?
    public let profession: String?
    public let lifestyle: [String: JSONValue]?
    public let verified: Bool
    public let isMatch: Bool
    public let interests: [String]
    public let prompts: [ProfilePrompt]
    public let photos: [ProfilePhoto]
    public let video: VideoRef?
    public let distanceKm: Double?
    public let online: Bool?

    public var primaryPhotoURL: URL? { photos.sorted { ($0.position ?? 0) < ($1.position ?? 0) }.first?.url }
}

public struct CompatSummary: Codable, Equatable, Sendable { public let score: Int; public let confidence: String; public let headline: String }

public struct DiscoveryCard: Codable, Equatable, Identifiable, Sendable {
    public let card: ProfileCard
    public let compat: CompatSummary?
    public let rank: Int
    public var id: UUID { card.userId }
}

public struct DiscoveryPage: Codable, Equatable, Sendable { public let cards: [DiscoveryCard]; public let mode: String }

public struct IncomingLikes: Codable, Equatable, Sendable {
    public struct Item: Codable, Equatable, Sendable { public let card: ProfileCard; public let at: Date? }
    public let locked: Bool
    public let count: Int
    public let likes: [Item]
}

// MARK: - Swipes & matches

public enum SwipeAction: String, Codable, Sendable { case like, pass, superLike = "super_like" }
public struct SwipeRequest: Codable, Sendable { public let targetId: UUID; public let action: SwipeAction }
public struct SwipeResult: Codable, Equatable, Sendable { public let matched: Bool; public let matchId: UUID?; public let conversationId: UUID? }

// MARK: - Messaging

public struct Message: Codable, Equatable, Identifiable, Sendable {
    public let id: UUID
    public let conversationId: UUID
    public let senderId: UUID
    public let kind: String
    public let body: String?
    public let replyToId: UUID?
    public let createdAt: Date
    public let editedAt: Date?
    public let deleted: Bool
}

public struct MessagePage: Codable, Equatable, Sendable { public let messages: [Message]; public let nextBefore: Date? }
public struct SendMessageRequest: Codable, Sendable { public let body: String; public let clientMsgId: UUID; public let replyToId: UUID?; public let language: String? }
public struct SendMessageResponse: Codable, Equatable, Sendable { public let message: Message; public let duplicate: Bool }

public struct ConversationSummary: Codable, Equatable, Identifiable, Sendable {
    public struct Counterpart: Codable, Equatable, Sendable { public let userId: UUID; public let firstName: String; public let verified: Bool }
    public let id: UUID
    public let lastMessageAt: Date?
    public let unread: Int
    public let muted: Bool
    public let with: Counterpart
}
public struct ConversationList: Codable, Equatable, Sendable { public let conversations: [ConversationSummary] }

// MARK: - Account, entitlements, verification

public enum Tier: String, Codable, Sendable { case free, premium, elite }

public struct Entitlements: Codable, Equatable, Sendable {
    public let tier: Tier
    public let renewsOrEndsAt: Date?
    public let superLikes: Int
    public let boosts: Int
}

public struct VerificationState: Codable, Equatable, Sendable {
    public let state: String               // none | pending | verified | failed | review_required | expired
    public let verifiedAt: Date?
    public let expiresAt: Date?
    public var isVerified: Bool { state == "verified" }
}

public struct AccountUser: Codable, Equatable, Sendable {
    public let id: UUID
    public let status: String
    public let statusReason: String?
    public let preferredLanguage: String
    public let countryCode: String?
    public let deletionRequestedAt: Date?
}
public struct ConsentState: Codable, Equatable, Sendable { public let aiProcessing: Bool; public let aiConversationAnalysis: Bool }
public struct MeResponse: Codable, Equatable, Sendable { public let user: AccountUser; public let entitlements: Entitlements; public let verification: VerificationState; public let consents: ConsentState? }

// MARK: - AI assistant (suggestions are ALWAYS shown as AI-generated and are never sent automatically)

public struct AISuggestion: Codable, Equatable, Identifiable, Sendable {
    public let id: UUID
    public let kind: String
    public let text: String
    public let factIds: [String]
    public let generic: Bool
    public let aiGenerated: Bool
    public let source: String              // "ai" | "rules"
}
public struct AISuggestionBatch: Codable, Equatable, Sendable { public let sessionId: UUID; public let suggestions: [AISuggestion]; public let degraded: Bool; public let notice: String? }

// MARK: - Compatibility

public struct CompatReason: Codable, Equatable, Sendable { public let code: String; public let params: [String: JSONValue]; public let text: String }
public struct CompatExplanation: Codable, Equatable, Sendable {
    public let headline: CompatReason
    public let reasons: [CompatReason]
    public let differences: [CompatReason]
    public let topics: [CompatReason]
    public struct Disclaimer: Codable, Equatable, Sendable { public let code: String; public let text: String }
    public let disclaimer: Disclaimer
}
public struct CompatibilityView: Codable, Equatable, Sendable {
    public let resultId: UUID
    public let score: Int
    public let confidence: String          // low | medium | high
    public let explanation: CompatExplanation
    public let computedAt: Date
}

// MARK: - Video & verification flows

public struct VideoUpload: Codable, Equatable, Sendable { public let videoId: UUID; public let uploadUrl: URL; public let expiresInSec: Int }
public struct VideoPlayback: Codable, Equatable, Sendable {
    public struct Source: Codable, Equatable, Sendable { public let quality: String; public let url: URL; public let preferred: Bool }
    public let state: String
    public let sources: [Source]
    public let posterUrl: URL?
    public let expiresInSec: Int
}
public struct VerificationSession: Codable, Equatable, Sendable { public let sessionId: UUID; public let clientToken: String; public let expiresAt: Date }
