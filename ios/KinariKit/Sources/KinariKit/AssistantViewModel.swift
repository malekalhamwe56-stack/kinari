import Foundation
import Observation

@MainActor @Observable
public final class AssistantViewModel {
    public enum Mode: Sendable { case icebreakers, replies }
    public private(set) var suggestions: [AISuggestion] = []
    public private(set) var isLoading = false
    public private(set) var degraded = false            // true → server used its rule-based fallback (AI unavailable)
    public private(set) var needsConsent = false
    public var errorKey: LKey?
    public var style = "friendly"

    private let service: AssistantServicing
    private let conversation: UUID
    private let language: String

    public init(conversation: UUID, language: String, service: AssistantServicing) {
        self.conversation = conversation; self.language = language; self.service = service
    }

    public func load(_ mode: Mode) async {
        isLoading = true; defer { isLoading = false }
        do {
            let batch = mode == .icebreakers
                ? try await service.icebreakers(conversation: conversation, style: style, language: language)
                : try await service.replies(conversation: conversation, style: style, language: language)
            suggestions = batch.suggestions; degraded = batch.degraded; needsConsent = false; errorKey = nil
        } catch let e as APIError {
            if e.code == "CONSENT_REQUIRED" { needsConsent = true } else { errorKey = e.messageKey }
            suggestions = []
        } catch { errorKey = .errorGeneric }
    }

    /// Explicit, separate opt-in for AI processing of conversation content.
    public func grantConsentAndReload(_ mode: Mode) async {
        do { try await service.grantConsent("ai_processing"); try await service.grantConsent("ai_conversation_analysis"); await load(mode) }
        catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}
