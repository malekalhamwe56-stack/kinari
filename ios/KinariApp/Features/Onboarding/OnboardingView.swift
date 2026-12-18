import SwiftUI
import PhotosUI
import CoreLocation
import UserNotifications
import KinariKit

struct OnboardingView: View {
    @Environment(AppModel.self) private var model
    @State private var vm = OnboardingViewModel()
    @State private var busy = false
    @StateObject private var location = OneShotLocation()
    @State private var pickerItems: [PhotosPickerItem] = []
    @State private var uploadedPhotos = 0

    var body: some View {
        let loc = model.loc
        VStack(spacing: Spacing.m) {
            ProgressView(value: vm.progress).tint(Palette.primary).accessibilityLabel("\(vm.step.rawValue) / \(OnboardingStep.allCases.count)")
            ScrollView {
                VStack(alignment: .leading, spacing: Spacing.m) {
                    Text(loc.t(vm.step.title)).font(Typo.display)
                    if let hint = vm.step.hint { Text(loc.t(hint)).font(Typo.caption).foregroundStyle(Palette.muted) }
                    stepBody(loc)
                    ErrorBanner(loc: loc, key: vm.errorKey)
                }
            }
            HStack {
                if vm.step != .language { SecondaryButton(title: loc.t(.commonBack)) { vm.back() } }
                if vm.step.isOptional && !vm.isLast { SecondaryButton(title: loc.t(.commonSkip)) { vm.skip() } }
                PrimaryButton(title: vm.isLast ? loc.t(.commonDone) : loc.t(.commonContinue), isLoading: busy) { Task { await advance() } }
                    .disabled(!vm.canContinue && !vm.step.isOptional)
            }
        }.padding(Spacing.l)
    }

    @ViewBuilder private func stepBody(_ loc: Localizer) -> some View {
        switch vm.step {
        case .language:
            ForEach(AppLanguage.allCases) { l in
                Button { vm.draft.language = l; model.language = l } label: { Chip(text: l.nativeName, selected: vm.draft.language == l) }.accessibilityAddTraits(vm.draft.language == l ? .isSelected : [])
            }
        case .name:
            TextField(loc.t(.onbName), text: $vm.draft.firstName).textContentType(.givenName).padding().background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control))
        case .birthday:
            DatePicker(loc.t(.onbBirthday), selection: Binding(get: { vm.draft.birthday ?? Calendar.current.date(byAdding: .year, value: -25, to: Date())! }, set: { vm.draft.birthday = $0 }),
                       in: ...Date(), displayedComponents: .date).datePickerStyle(.wheel).labelsHidden().environment(\.locale, model.language.locale)
        case .gender:
            choice(GenderChoice.allCases.map(\.rawValue), selection: Binding(get: { vm.draft.gender.map { [$0] } ?? [] }, set: { vm.draft.gender = $0.first }), single: true,
                   label: { GenderChoice(rawValue: $0).map { loc.t($0.key) } ?? $0 })
        case .interestedIn: choice(GenderChoice.allCases.map(\.rawValue), selection: $vm.draft.interestedIn, label: { GenderChoice(rawValue: $0).map { loc.t($0.key) } ?? $0 })
        case .mode:
            choice(["casual", "serious"], selection: $vm.draft.modes, label: { $0 == "casual" ? loc.t(.modeCasual) : loc.t(.modeSerious) })
        case .intention:
            choice(IntentionChoice.allCases.map(\.rawValue), selection: Binding(get: { vm.draft.intention.map { [$0] } ?? [] }, set: { vm.draft.intention = $0.first }), single: true,
                   label: { IntentionChoice(rawValue: $0).map { loc.t($0.key) } ?? $0 })
        case .photos:
            PhotosPicker(selection: $pickerItems, maxSelectionCount: 6, matching: .images) { Label(loc.t(.onbPhotos), systemImage: "photo.on.rectangle") }
                .onChange(of: pickerItems) { _, items in Task { await upload(items) } }
            Text("\(uploadedPhotos)").font(Typo.title).accessibilityLabel("\(uploadedPhotos)")
        case .bio: TextEditor(text: $vm.draft.bio).frame(minHeight: 140).padding(Spacing.s).background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.control))
        case .interests:
            // the catalogue (slugs + labels in the user's language) comes from the server, so labels are localized and slugs are always valid
            choice(model.interests.map(\.slug), selection: $vm.draft.interests, label: { model.interestLabel($0) })
        case .location:
            PrimaryButton(title: loc.t(.onbLocation)) { Task { await shareLocation() } }
        case .lifestyle: Text(loc.t(.onbLifestyleHint)).foregroundStyle(Palette.muted)
        case .privacy:
            Toggle(loc.t(.settingsPrivacy), isOn: $vm.draft.acceptedPrivacy)
            Toggle(loc.t(.welcomeLegal), isOn: $vm.draft.acceptedTerms)
            Toggle(loc.t(.chatAiTitle), isOn: $vm.draft.aiConsent)                       // optional, separate, OFF by default
        case .notifications:
            PrimaryButton(title: loc.t(.onbNotifications)) { Task { _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound]) } }
        }
    }

    private func choice(_ options: [String], selection: Binding<Set<String>>, label: @escaping (String) -> String) -> some View {
        WrapChips(options: options, selected: selection.wrappedValue, label: label) { tapped in
            if selection.wrappedValue.contains(tapped) { selection.wrappedValue.remove(tapped) } else { selection.wrappedValue.insert(tapped) }
        }
    }
    private func choice(_ options: [String], selection: Binding<[String]>, single: Bool, label: @escaping (String) -> String) -> some View {
        WrapChips(options: options, selected: Set(selection.wrappedValue), label: label) { selection.wrappedValue = [$0] }
    }

    private func advance() async {
        if !vm.isLast { vm.next(); return }
        guard let service = model.service else { return }
        busy = true; defer { busy = false }
        do {
            try await service.saveProfile(vm.profileUpdate())
            try await service.setConsent("terms", granted: vm.draft.acceptedTerms)
            try await service.setConsent("privacy", granted: vm.draft.acceptedPrivacy)
            if vm.draft.aiConsent { try await service.setConsent("ai_processing", granted: true) }
            _ = try await service.completeOnboarding()
            UserDefaultsDraftStore().clear()
            await model.refresh()
        } catch let e as APIError { vm.errorKey = e.code == "UNDERAGE" ? .onbAgeError : e.messageKey } catch { vm.errorKey = .errorGeneric }
    }

    private func shareLocation() async {
        guard let service = model.service, let coord = await location.requestOnce() else { return }
        do { try await service.saveProfile(vm.profileUpdate()); try await service.setLocation(lat: coord.latitude, lon: coord.longitude); vm.draft.locationShared = true }
        catch let e as APIError { vm.errorKey = e.messageKey } catch { vm.errorKey = .errorGeneric }
    }

    /// Photos are converted to JPEG on device (drops HEIC/EXIF where possible); the server strips all metadata again.
    private func upload(_ items: [PhotosPickerItem]) async {
        guard let service = model.service else { return }
        for (i, item) in items.enumerated() {
            guard let data = try? await item.loadTransferable(type: Data.self), let img = UIImage(data: data), let jpeg = img.jpegData(compressionQuality: 0.85) else { continue }
            let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".jpg")
            defer { try? FileManager.default.removeItem(at: tmp) }
            do { try jpeg.write(to: tmp); let up = try await service.createPhoto(position: i); _ = try await service.uploadPhoto(file: tmp, to: up); uploadedPhotos += 1; vm.draft.photoCount = uploadedPhotos }
            catch let e as APIError { vm.errorKey = e.messageKey } catch { vm.errorKey = .errorGeneric }
        }
        pickerItems = []
    }
}

struct WrapChips: View {
    let options: [String]; let selected: Set<String>; let label: (String) -> String; let onTap: (String) -> Void
    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), spacing: Spacing.s)], alignment: .leading, spacing: Spacing.s) {
            ForEach(options, id: \.self) { o in
                Button { Haptics.tap(); onTap(o) } label: { Chip(text: label(o), selected: selected.contains(o)) }
                    .accessibilityAddTraits(selected.contains(o) ? .isSelected : [])
            }
        }
    }
}

/// A single approximate-location fix. Reduced accuracy is requested on purpose; the server snaps it again and never stores exact GPS.
@MainActor final class OneShotLocation: NSObject, ObservableObject, CLLocationManagerDelegate {
    private let manager = CLLocationManager(); private var cont: CheckedContinuation<CLLocationCoordinate2D?, Never>?
    override init() { super.init(); manager.delegate = self; manager.desiredAccuracy = kCLLocationAccuracyReduced }
    func requestOnce() async -> CLLocationCoordinate2D? {
        await withCheckedContinuation { c in cont = c; manager.requestWhenInUseAuthorization(); manager.requestLocation() }
    }
    nonisolated func locationManager(_ m: CLLocationManager, didUpdateLocations l: [CLLocation]) { Task { @MainActor in cont?.resume(returning: l.last?.coordinate); cont = nil } }
    nonisolated func locationManager(_ m: CLLocationManager, didFailWithError e: Error) { Task { @MainActor in cont?.resume(returning: nil); cont = nil } }
    nonisolated func locationManagerDidChangeAuthorization(_ m: CLLocationManager) { if m.authorizationStatus == .authorizedWhenInUse { m.requestLocation() } }
}
