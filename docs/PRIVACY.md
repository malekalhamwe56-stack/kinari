# Privacy engineering notes

> This is an engineering description, **not legal advice and not a statement of legal compliance.** GDPR, UK GDPR,
> ePrivacy, Turkish KVKK, Brazilian LGPD, Apple App Store privacy rules, and biometric-data laws (e.g. Illinois BIPA,
> EU special-category rules for biometric and sexual-orientation data) need review by qualified counsel per launch market.

* **Data minimisation:** age + approximate location only; exact GPS never stored; raw IPs never stored (hashed /24 prefix).
* **Special-category data:** orientation / religion / relationship intent are optional, default **private**, and used in
  matching only when both sides allow it.
* **Consent:** granular, versioned, append-only (`user_consents`); withdrawal is honoured (AI consent withdrawal deletes
  derived compatibility data). Biometric selfie checks and ID-document processing each need their own consent, recorded
  *before* a verification session can be applied.
* **Identity documents:** never stored by us; the provider keeps them. We keep only outcome, country, document type,
  expiry, face-match score; deleted after `retention_delete_at` (30 days by default).
* **Access / portability:** `POST /v1/privacy/export` (machine-readable JSON, audited).
* **Erasure:** `POST /v1/privacy/delete-account`: profile hidden immediately, sessions revoked, hard-erased after a
  30-day grace period by the retention job; derived AI data deletable separately. Backups: define retention (open item).
* **Retention job:** `app.purge_expired_data()` (stories, identity records, video views, AI sessions, notifications, stale sessions).
* **Children:** minimum age enforced in a DB trigger (jurisdiction table, default 18). Reports of `underage` are priority-1 cases.
* **Third parties:** AI providers receive only fenced, minimised facts (never contact details, never other users' private
  fields) and only with `ai_processing` consent. A DPA with each processor is required before launch (open item).
* **Open items:** DPIA, RoPA, DPAs, cookie/consent text for the admin site, regional data-residency decision, user-facing
  privacy policy, data-breach notification procedure.
