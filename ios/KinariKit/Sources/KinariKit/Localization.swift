import Foundation

public enum AppLanguage: String, CaseIterable, Identifiable, Sendable, Codable {
    case en, ar, nl, fr, es, de, it, pt, tr
    public var id: String { rawValue }
    public var isRTL: Bool { self == .ar }
    public var locale: Locale { Locale(identifier: rawValue) }
    /// Each language is shown in its own script/name so people can always find theirs.
    public var nativeName: String {
        switch self {
        case .en: return "English"; case .ar: return "العربية"; case .nl: return "Nederlands"; case .fr: return "Français"
        case .es: return "Español"; case .de: return "Deutsch"; case .it: return "Italiano"; case .pt: return "Português"; case .tr: return "Türkçe"
        }
    }
    public static func resolve(preferred: [String] = Locale.preferredLanguages) -> AppLanguage {
        for p in preferred {
            let code = String(p.split(separator: "-").first ?? "").lowercased()
            if let l = AppLanguage(rawValue: code) { return l }
        }
        return .en
    }
}

/// Looks up UI text for the chosen language. Views call `loc.t(.key)`: there are no literal UI strings in views.
/// The user can override the system language in Settings without restarting the app.
public struct Localizer: @unchecked Sendable {
    public let language: AppLanguage
    private let bundle: Bundle

    /// Production entry point. (A default argument of `.module` is not allowed: `Bundle.module` is internal to the package.)
    public init(language: AppLanguage) { self.init(language: language, bundle: .module) }

    public init(language: AppLanguage, bundle: Bundle) {
        self.language = language
        if let path = bundle.path(forResource: language.rawValue, ofType: "lproj"), let b = Bundle(path: path) { self.bundle = b }
        else { self.bundle = bundle }
    }

    public func t(_ key: LKey) -> String { bundle.localizedString(forKey: key.rawValue, value: nil, table: nil) }

    public func date(_ date: Date, style: DateFormatter.Style = .medium) -> String {
        let f = DateFormatter(); f.locale = language.locale; f.dateStyle = style; f.timeStyle = .none; return f.string(from: date)
    }
    public func relativeTime(_ date: Date, relativeTo now: Date = Date()) -> String {
        let f = RelativeDateTimeFormatter(); f.locale = language.locale; f.unitsStyle = .short; return f.localizedString(for: date, relativeTo: now)
    }
}

/// Persists the in-app language override (a non-sensitive preference, so UserDefaults is fine).
public struct LanguagePreference: Sendable {
    private static let key = "app.language.override"
    public init() {}
    public func current() -> AppLanguage {
        if let raw = UserDefaults.standard.string(forKey: Self.key), let l = AppLanguage(rawValue: raw) { return l }
        return AppLanguage.resolve()
    }
    public func set(_ language: AppLanguage?) {
        if let language { UserDefaults.standard.set(language.rawValue, forKey: Self.key) } else { UserDefaults.standard.removeObject(forKey: Self.key) }
    }
}
