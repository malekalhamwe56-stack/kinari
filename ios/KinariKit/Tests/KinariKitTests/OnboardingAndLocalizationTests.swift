import XCTest
@testable import KinariKit

@MainActor
final class OnboardingTests: XCTestCase {
    private let cal = Calendar(identifier: .gregorian)
    private func date(_ y: Int, _ m: Int, _ d: Int) -> Date { cal.date(from: DateComponents(year: y, month: m, day: d))! }

    func testThereAreExactlyFourteenSteps() { XCTAssertEqual(OnboardingStep.allCases.count, 14) }

    func testAgeGateIsExactAroundTheEighteenthBirthday() {
        let today = date(2026, 6, 15)
        var d = OnboardingDraft()
        d.birthday = date(2008, 6, 16)                                       // turns 18 tomorrow
        XCTAssertEqual(OnboardingValidation.error(for: .birthday, draft: d, now: today, calendar: cal), .onbAgeError)
        d.birthday = date(2008, 6, 15)                                       // turns 18 today
        XCTAssertNil(OnboardingValidation.error(for: .birthday, draft: d, now: today, calendar: cal))
        d.birthday = date(2008, 2, 29)                                       // leap-day birthday, already 18
        XCTAssertNil(OnboardingValidation.error(for: .birthday, draft: d, now: today, calendar: cal))
        d.birthday = nil
        XCTAssertEqual(OnboardingValidation.error(for: .birthday, draft: d, now: today, calendar: cal), .onbBirthday)
    }

    func testRequiredStepsBlockAndOptionalStepsCanBeSkipped() {
        let vm = OnboardingViewModel(store: MemoryDraftStore(), now: { Date() })
        XCTAssertEqual(vm.step, .language)
        vm.next(); XCTAssertEqual(vm.step, .name)
        vm.next(); XCTAssertEqual(vm.step, .name, "a blank name cannot continue"); XCTAssertEqual(vm.errorKey, .onbName)
        vm.draft.firstName = "Mira"; vm.next(); XCTAssertEqual(vm.step, .birthday)
        vm.skip(); XCTAssertEqual(vm.step, .birthday, "birthday is required: skip does nothing")
    }

    func testAIConsentIsNeverRequiredToFinishOnboarding() {
        var d = OnboardingDraft(); d.acceptedTerms = true; d.acceptedPrivacy = true; d.aiConsent = false
        XCTAssertNil(OnboardingValidation.error(for: .privacy, draft: d))
        d.acceptedPrivacy = false
        XCTAssertNotNil(OnboardingValidation.error(for: .privacy, draft: d))
        XCTAssertFalse(OnboardingDraft().aiConsent, "optional features default to OFF")
    }

    func testDraftSurvivesRestartsAndMapsToTheServerPayload() throws {
        let store = MemoryDraftStore()
        let vm = OnboardingViewModel(store: store)
        vm.draft.firstName = " Mira "; vm.draft.gender = "woman"; vm.draft.interestedIn = ["man", "woman"]; vm.draft.modes = ["serious"]
        vm.draft.birthday = date(1994, 5, 17)
        XCTAssertEqual(OnboardingViewModel(store: store).draft.firstName, " Mira ", "progress is saved after every change")
        let u = vm.profileUpdate()
        XCTAssertEqual(u.firstName, "Mira"); XCTAssertEqual(u.birthday, OnboardingViewModel.dayString(date(1994, 5, 17)))
        let obj = try JSONSerialization.jsonObject(with: JSONEncoder().encode(u)) as? [String: Any]
        XCTAssertNotNil(obj?["relationship"]); XCTAssertNil(obj?["bio"], "unset fields are omitted, not sent as null")
    }
}

final class MemoryDraftStore: OnboardingDraftStore, @unchecked Sendable {
    private var d: OnboardingDraft?
    func load() -> OnboardingDraft? { d }; func save(_ d: OnboardingDraft) { self.d = d }; func clear() { d = nil }
}

final class LocalizationTests: XCTestCase {
    private func catalog() throws -> [String: [String: String]] {
        // Read the source catalog directly (compiled bundles are not guaranteed to keep the .xcstrings file).
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/KinariKit/Resources/Localizable.xcstrings")
        let root = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as! [String: Any]
        let strings = root["strings"] as! [String: [String: Any]]
        return strings.mapValues { entry in
            (entry["localizations"] as! [String: [String: Any]]).mapValues { ($0["stringUnit"] as! [String: Any])["value"] as! String }
        }
    }

    func testEveryKeyIsTranslatedIntoAllNineLaunchLanguages() throws {
        let c = try catalog()
        XCTAssertEqual(Set(c.keys), Set(LKey.allCases.map(\.rawValue)), "LKey and the catalog must list exactly the same keys")
        for key in LKey.allCases {
            for lang in AppLanguage.allCases {
                let v = c[key.rawValue]?[lang.rawValue]
                XCTAssertFalse((v ?? "").trimmingCharacters(in: .whitespaces).isEmpty, "\(key.rawValue) missing in \(lang.rawValue)")
            }
        }
    }

    func testTranslationsActuallyDifferFromEnglishWhereTheyShould() throws {
        let c = try catalog()
        for lang in AppLanguage.allCases where lang != .en {
            let same = LKey.allCases.filter { c[$0.rawValue]?[lang.rawValue] == c[$0.rawValue]?["en"] }.count
            XCTAssertLessThan(same, 25, "\(lang.rawValue) looks mostly untranslated")
        }
        XCTAssertTrue(c["welcome.title"]!["ar"]!.unicodeScalars.contains { (0x0600...0x06FF).contains($0.value) }, "Arabic text must be in Arabic script")
    }

    func testRTLIsOnlyArabicAndResolutionFallsBackToEnglish() {
        XCTAssertEqual(AppLanguage.allCases.filter(\.isRTL), [.ar])
        XCTAssertEqual(AppLanguage.resolve(preferred: ["tr-TR", "en"]), .tr)
        XCTAssertEqual(AppLanguage.resolve(preferred: ["pt-BR"]), .pt)
        XCTAssertEqual(AppLanguage.resolve(preferred: ["ja-JP", "zh-Hans"]), .en)
        XCTAssertEqual(AppLanguage.allCases.count, 9)
    }

    func testPlaceholdersAreConsistentAcrossLanguages() throws {
        let c = try catalog()
        for key in LKey.allCases {
            let counts = Set(AppLanguage.allCases.map { c[key.rawValue]![$0.rawValue]!.components(separatedBy: "%").count })
            XCTAssertEqual(counts.count, 1, "\(key.rawValue) has differing format placeholders between languages")
        }
    }

    func testLocalizerReturnsTheRightLanguageWhenTheCompiledBundleIsAvailable() throws {
        let l = Localizer(language: .nl)
        let v = l.t(.commonCancel)
        if v == LKey.commonCancel.rawValue { throw XCTSkip("String catalog not compiled into the test bundle on this platform") }
        XCTAssertEqual(v, "Annuleren")
        XCTAssertEqual(Localizer(language: .ar).t(.commonCancel), "إلغاء")
    }
}

final class ReportCategoryTests: XCTestCase {
    func testCategoriesMatchTheServerList() {
        // Keep in sync with REPORT_CATEGORIES in backend/src/safety/service.ts (the CI "contract" step also greps the backend file).
        let server = ["fake_profile", "impersonation", "harassment", "explicit_content", "scam", "romance_scam", "sextortion", "underage", "stalking", "spam", "hate", "violence", "other"]
        XCTAssertEqual(ReportCategory.allCases.map(\.rawValue), server)
        XCTAssertEqual(Set(ReportCategory.allCases.map(\.key)).count, server.count, "each category has its own label")
    }
}

final class ChoicesTests: XCTestCase {
    func testOptionCodesMatchTheServerEnumsAndEachHasItsOwnLabel() {
        // backend: gender enum in profile routes; intention enum `casual|dating|long_term|marriage|open`
        XCTAssertEqual(GenderChoice.allCases.map(\.rawValue), ["man", "woman", "non_binary", "other"])
        XCTAssertEqual(IntentionChoice.allCases.map(\.rawValue), ["casual", "dating", "long_term", "marriage", "open"])
        XCTAssertEqual(Set(GenderChoice.allCases.map(\.key)).count, 4); XCTAssertEqual(Set(IntentionChoice.allCases.map(\.key)).count, 5)
    }
    func testInterestCatalogueDecodes() throws {
        let c = try APIClient.decoder.decode(InterestCatalog.self, from: json("{\"interests\":[{\"slug\":\"hiking\",\"category\":\"activity\",\"label\":\"Wandelen\"}]}"))
        XCTAssertEqual(c.interests.first, InterestOption(slug: "hiking", category: "activity", label: "Wandelen"))
    }
}
