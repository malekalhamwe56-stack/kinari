import SwiftUI
import AuthenticationServices
import CryptoKit
import KinariKit

struct WelcomeView: View {
    @Environment(AppModel.self) private var model
    @State private var nonce = ""
    @State private var email = ""; @State private var code = ""
    @State private var stage: Stage = .choose
    @State private var errorKey: LKey?
    @State private var busy = false
    enum Stage { case choose, email, code }

    var body: some View {
        let loc = model.loc
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.l) {
                Image(systemName: "heart.circle.fill").font(.system(size: 56)).foregroundStyle(Palette.accent).accessibilityHidden(true)
                Text(loc.t(.welcomeTitle)).font(Typo.display)
                Text(loc.t(.welcomeSubtitle)).font(Typo.body).foregroundStyle(Palette.muted)
                ErrorBanner(loc: loc, key: errorKey)
                switch stage {
                case .choose:
                    SignInWithAppleButton(.continue) { request in
                        nonce = Self.randomNonce()
                        request.requestedScopes = [.email]
                        request.nonce = Self.sha256(nonce)                                   // Apple gets the hash; our auth server verifies the raw nonce
                    } onCompletion: { result in Task { await appleDone(result) } }
                    .signInWithAppleButtonStyle(.black).frame(height: 52)
                    SecondaryButton(title: loc.t(.welcomeEmail)) { stage = .email }
                case .email:
                    Text(loc.t(.authEmailTitle)).font(Typo.title)
                    TextField(loc.t(.authEmailPlaceholder), text: $email).textContentType(.emailAddress).keyboardType(.emailAddress).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .padding().background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control))
                    PrimaryButton(title: loc.t(.authEmailSend), isLoading: busy) { Task { await sendCode() } }.disabled(!email.contains("@"))
                case .code:
                    Text(loc.t(.authCodeTitle)).font(Typo.title)
                    TextField("000000", text: $code).textContentType(.oneTimeCode).keyboardType(.numberPad)
                        .padding().background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control))
                    PrimaryButton(title: loc.t(.authCodeVerify), isLoading: busy) { Task { await verify() } }.disabled(code.count < 6)
                }
                Text(loc.t(.welcomeLegal)).font(Typo.caption).foregroundStyle(Palette.muted)
                Menu { ForEach(AppLanguage.allCases) { l in Button(l.nativeName) { model.language = l } } } label: { Label(model.language.nativeName, systemImage: "globe") }
            }.padding(Spacing.l)
        }
    }

    private func appleDone(_ result: Result<ASAuthorization, Error>) async {
        guard case .success(let auth) = result, let cred = auth.credential as? ASAuthorizationAppleIDCredential,
              let tokenData = cred.identityToken, let idToken = String(data: tokenData, encoding: .utf8), let service = model.auth else { return }   // user cancelled: no error banner
        busy = true; defer { busy = false }
        do { await model.adopt(try await service.signInWithApple(idToken: idToken, nonce: nonce)) }
        catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
    private func sendCode() async {
        busy = true; defer { busy = false }
        do { try await model.auth?.requestEmailCode(email: email.trimmingCharacters(in: .whitespaces)); stage = .code; errorKey = nil }
        catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
    private func verify() async {
        busy = true; defer { busy = false }
        do { if let t = try await model.auth?.verifyEmailCode(email: email.trimmingCharacters(in: .whitespaces), code: code) { await model.adopt(t) } }
        catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }

    nonisolated static func randomNonce(length: Int = 32) -> String {
        var bytes = [UInt8](repeating: 0, count: length)
        precondition(SecRandomCopyBytes(kSecRandomDefault, length, &bytes) == errSecSuccess)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
    nonisolated static func sha256(_ s: String) -> String { SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined() }
}
