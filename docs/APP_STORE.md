# App Store release checklist

This is a work list, not a claim of approval or compliance. Apple's guidelines change; re-read the current App Review Guidelines
before submitting. The iOS code builds for the simulator on CI and its unit tests pass, but **it has never been launched**, so step 1 still gates everything else.

## 1. Make it build (blocking)
- [ ] macOS with Xcode 15.3+; `brew install xcodegen`; `cd ios && swift test --package-path KinariKit && xcodegen generate`.
- [x] Simulator build and unit tests pass on a GitHub macOS runner. Archive/signing for a device has not run yet.
- [ ] Run `KinariAppTests` and an on-device smoke test: sign-in, onboarding, discovery, match, chat, paywall (sandbox), delete account.
- [ ] Fill the public values in `ios/Config/*.xcconfig` (API URL, Supabase URL, anon key). Release values are intentionally empty.
- [ ] Bundle id `app.kinari.ios` and the name "Kinari" are **working values**. Clear the trademark/name, domain (`kinari.app`
      is assumed in the entitlements and deep links but is **not verified to be available or owned**) and App Store name before registering anything.

## 2. Accounts, identifiers, capabilities
- [ ] Apple Developer Program membership; App ID with Sign in with Apple, Push Notifications, In-App Purchase, Associated Domains.
- [ ] Host `https://<your domain>/.well-known/apple-app-site-association` for universal links (`applinks:` in `KinariApp.entitlements`; today `kinari.app`).
- [ ] APNs auth key (`.p8`) → backend `APNS_*`. Production vs sandbox push is `APNS_PRODUCTION`.
- [ ] Replace the **placeholder app icon** in `Assets.xcassets` with final artwork (1024×1024, no alpha, no rounded corners).

## 3. In-app purchases (guideline 3.1.1: no external payment for digital features)
Configure in App Store Connect with exactly these product ids (the server maps them in `backend/src/billing/apple.ts`):

| Type | Ids |
|---|---|
| Auto-renewable (one subscription group) | `app.kinari.premium.monthly`, `app.kinari.premium.annual`, `app.kinari.elite.monthly`, `app.kinari.elite.annual` |
| Consumable | `app.kinari.superlikes.5`, `app.kinari.superlikes.25`, `app.kinari.boost.1`, `app.kinari.boost.5` |

- [ ] Server notifications V2 URL (sandbox and production): `https://<api>/v1/webhooks/apple`.
- [ ] Set `APPLE_ROOT_CA_PEM` (pinned Apple root), `APPLE_BUNDLE_ID`, `APPLE_APP_STORE_ENV` (`Sandbox` while testing, `Production` for release).
- [ ] The paywall must show price, billing period, auto-renewal terms, how to cancel, Restore Purchases, and links to Terms and Privacy
      (the app has the structure; the **URLs and legal text are yours to supply**).
- [ ] Sandbox test in TestFlight: buy, renew, cancel, refund, restore, upgrade/downgrade. Only a synthetic signed chain has ever been tested.

## 4. Guidelines that matter most for a dating app
| Guideline | What the product does | To verify before submission |
|---|---|---|
| 1.2 User-generated content | Report (13 categories) on profiles and chats, block, human-reviewed moderation queue, appeals, published contact method | A support/contact URL and a stated response time; review notes explaining the moderation process; demo of report + block |
| 1.1.4 / 5.x Safety and content | 18+ only: a database trigger rejects birth dates under the minimum age (tested). The birth date is **self-declared; there is no age verification** | Decide whether your markets need stronger age assurance; photo/video review staffing (video moderation is human-only) |
| 3.1.1 In-app purchase | StoreKit 2 only; server validates Apple-signed data | Section 3 |
| 4.8 Sign in with Apple | Offered alongside email OTP | Test the real flow |
| 5.1.1(v) Account deletion | In-app deletion (Settings), data export | Verify deletion end-to-end on staging; the retention story must match the privacy policy |
| 5.1.2 / ATT | No tracking, no ATT prompt, `NSPrivacyTracking = false` | Keep it true: adding any ad/analytics SDK changes this |
| 2.1 App completeness | Demo account for review | Provide credentials and a seeded profile; **video intros and verification need working back ends** |
| Verification claims | `NotConfiguredVerificationProvider` shows "unavailable" and never a badge | Do not advertise "verified profiles" until a real provider adapter exists and is tested |

## 5. Privacy
- [ ] Publish a privacy policy and terms (**no legal text has been written or reviewed**; docs/PRIVACY.md describes behaviour, not policy wording).
- [ ] App Store Connect "App Privacy" answers must match reality and `PrivacyInfo.xcprivacy`. The manifest in the repo lists email, name,
      photos/videos, coarse location, other user content, purchases and user id, **and is probably incomplete**. Review at least:
      gender and "interested in" (this is **Sensitive Info** for a dating app), push token (Device ID), messages, and any crash/analytics SDK you add.
- [ ] Re-check required-reason API declarations against the real build (the manifest declares UserDefaults and file timestamps; confirm with Xcode's privacy report).
- [ ] Permission strings (`InfoPlist.strings`, 9 languages): camera, microphone, photo library, location when-in-use. Machine-written; native review needed.
      There is **no background location and no precise location** request: the app asks once, reduced accuracy.
- [ ] Biometric/identity verification (when a provider is added): explicit consent screen, retention limits, DPA, regional law review (e.g. BIPA, GDPR Art. 9).

## 6. Metadata
- [ ] Age rating: expect **17+** (user-generated content, dating, unfiltered chat). Answer the questionnaire honestly.
- [ ] Export compliance: `ITSAppUsesNonExemptEncryption = false` is set because the app uses only standard HTTPS. **Confirm with counsel**; some regions need filings.
- [ ] Localized store listings for the 9 launch languages (en, ar, nl, fr, es, de, it, pt, tr). Arabic is RTL; check screenshots in RTL.
- [ ] Screenshots for required device sizes; do not show real people without model releases; do not use competitor names or assets.
- [ ] Support URL, marketing URL, privacy URL, copyright line.
- [ ] Review notes: demo account, how to reach moderation features, explanation that AI suggestions are drafts the user must send themselves.

## 7. Quality gates before pressing Submit
- [ ] Accessibility pass with VoiceOver, largest Dynamic Type, Reduce Motion, dark mode, RTL (the code uses semantic fonts/labels; never exercised on a device).
- [ ] Localization review by native speakers (all 137 keys × 9 languages are machine-written).
- [ ] Performance and memory pass on an older supported iPhone (iOS 17 minimum).
- [ ] TestFlight with external testers for at least one full week; crash reports reviewed.
- [ ] Staff trained on the admin dashboard; moderation and appeals SLAs written down; an on-call contact for safety escalations.
- [ ] Load test and penetration test completed (neither has been done).
