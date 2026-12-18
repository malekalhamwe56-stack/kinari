import Foundation
import Observation

/// The 14 onboarding steps. Order matters: it is persisted as `onboarding_step` on the server.
public enum OnboardingStep: Int, CaseIterable, Sendable {
    case language = 1, name, birthday, gender, interestedIn, mode, intention, photos, bio, interests, location, lifestyle, privacy, notifications

    public var title: LKey {
        switch self {
        case .language: return .onbLanguage; case .name: return .onbName; case .birthday: return .onbBirthday; case .gender: return .onbGender
        case .interestedIn: return .onbInterestedIn; case .mode: return .onbMode; case .intention: return .onbIntention; case .photos: return .onbPhotos
        case .bio: return .onbBio; case .interests: return .onbInterests; case .location: return .onbLocation; case .lifestyle: return .onbLifestyle
        case .privacy: return .onbPrivacy; case .notifications: return .onbNotifications
        }
    }
    public var hint: LKey? {
        switch self {
        case .birthday: return .onbBirthdayHint; case .photos: return .onbPhotosHint; case .location: return .onbLocationHint
        case .lifestyle: return .onbLifestyleHint; case .privacy: return .onbPrivacyHint; default: return nil
        }
    }
    /// Steps a person may skip. Everything else is required to create a safe, usable profile.
    public var isOptional: Bool { [.intention, .bio, .interests, .lifestyle, .notifications].contains(self) }
}

public struct OnboardingDraft: Codable, Equatable, Sendable {
    public var language: AppLanguage = AppLanguage.resolve()
    public var firstName = ""
    public var birthday: Date?
    public var gender: String?
    public var interestedIn: Set<String> = []
    public var modes: Set<String> = []
    public var intention: String?
    public var bio = ""
    public var interests: Set<String> = []
    public var photoCount = 0
    public var locationShared = false
    public var acceptedTerms = false
    public var acceptedPrivacy = false
    public var aiConsent = false                // optional, separate, off by default
    public var minAge = 25, maxAge = 45, maxDistanceKm = 50
    public init() {}
}

public enum OnboardingValidation {
    public static let minimumAge = 18
    public static let minimumPhotos = 2

    public static func age(of birthday: Date, on now: Date = Date(), calendar: Calendar = Calendar(identifier: .gregorian)) -> Int {
        calendar.dateComponents([.year], from: birthday, to: now).year ?? 0
    }

    /// Returns the localization key of the problem, or nil when the step is valid.
    public static func error(for step: OnboardingStep, draft d: OnboardingDraft, now: Date = Date(), calendar: Calendar = Calendar(identifier: .gregorian)) -> LKey? {
        switch step {
        case .name: return d.firstName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || d.firstName.count > 50 ? .onbName : nil
        case .birthday:
            guard let b = d.birthday else { return .onbBirthday }
            return age(of: b, on: now, calendar: calendar) < minimumAge ? .onbAgeError : nil
        case .gender: return d.gender == nil ? .onbGender : nil
        case .interestedIn: return d.interestedIn.isEmpty ? .onbInterestedIn : nil
        case .mode: return d.modes.isEmpty ? .onbMode : nil
        case .photos: return d.photoCount < minimumPhotos ? .onbPhotosHint : nil
        case .location: return d.locationShared ? nil : .onbLocationHint
        case .privacy: return d.acceptedTerms && d.acceptedPrivacy ? nil : .onbPrivacyHint      // AI consent is NOT required
        default: return nil
        }
    }
}

public protocol OnboardingDraftStore: Sendable { func load() -> OnboardingDraft?; func save(_ d: OnboardingDraft); func clear() }
public struct UserDefaultsDraftStore: OnboardingDraftStore {
    private let key = "onboarding.draft.v1"
    public init() {}
    public func load() -> OnboardingDraft? { UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode(OnboardingDraft.self, from: $0) } }
    public func save(_ d: OnboardingDraft) { if let data = try? JSONEncoder().encode(d) { UserDefaults.standard.set(data, forKey: key) } }
    public func clear() { UserDefaults.standard.removeObject(forKey: key) }
}

@MainActor @Observable
public final class OnboardingViewModel {
    public var draft: OnboardingDraft { didSet { store.save(draft) } }       // resume where you left off
    public private(set) var step: OnboardingStep
    public var errorKey: LKey?
    public private(set) var isSubmitting = false
    private let store: OnboardingDraftStore
    private let now: () -> Date

    public init(store: OnboardingDraftStore = UserDefaultsDraftStore(), now: @escaping () -> Date = { Date() }) {
        self.store = store; self.now = now
        self.draft = store.load() ?? OnboardingDraft()
        self.step = .language
    }

    public var progress: Double { Double(step.rawValue) / Double(OnboardingStep.allCases.count) }
    public var canContinue: Bool { OnboardingValidation.error(for: step, draft: draft, now: now()) == nil }

    public func next() {
        if let e = OnboardingValidation.error(for: step, draft: draft, now: now()), !step.isOptional { errorKey = e; return }
        errorKey = nil
        if let n = OnboardingStep(rawValue: step.rawValue + 1) { step = n }
    }
    public func back() { if let p = OnboardingStep(rawValue: step.rawValue - 1) { step = p; errorKey = nil } }
    public func skip() { guard step.isOptional else { return }; errorKey = nil; if let n = OnboardingStep(rawValue: step.rawValue + 1) { step = n } }
    public var isLast: Bool { step == OnboardingStep.allCases.last }

    public func profileUpdate() -> ProfileUpdate {
        var u = ProfileUpdate()
        u.firstName = draft.firstName.trimmingCharacters(in: .whitespacesAndNewlines)
        if let b = draft.birthday { u.birthday = Self.dayString(b) }
        u.gender = draft.gender; u.bio = draft.bio.isEmpty ? nil : draft.bio
        u.languages = [draft.language.rawValue]; u.preferredLanguage = draft.language.rawValue
        u.interests = Array(draft.interests).sorted()
        u.relationship = .init(modes: Array(draft.modes).sorted(), intention: draft.intention)
        u.discovery = .init(interestedIn: Array(draft.interestedIn).sorted(), minAge: draft.minAge, maxAge: draft.maxAge, maxDistanceKm: draft.maxDistanceKm)
        u.onboardingStep = step.rawValue
        return u
    }

    /// A birthday is a calendar date picked in the user's own time zone, so format it in that zone (UTC could shift the day).
    static func dayString(_ date: Date, timeZone: TimeZone = .current) -> String {
        let f = DateFormatter(); f.calendar = Calendar(identifier: .gregorian); f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = timeZone; f.dateFormat = "yyyy-MM-dd"; return f.string(from: date)
    }
}
