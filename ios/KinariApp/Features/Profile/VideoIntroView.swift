import SwiftUI
import PhotosUI
import AVKit
import UniformTypeIdentifiers
import KinariKit

/// Record or pick a ≤30 s video → upload to a signed URL → the SERVER transcodes, strips metadata and queues it for human moderation.
/// It is visible to others only after approval; until then the user sees "under review".
struct VideoIntroView: View {
    @Environment(AppModel.self) private var model
    @State private var picked: PhotosPickerItem?; @State private var camera = false
    @State private var busy = false; @State private var submitted = false; @State private var errorKey: LKey?

    var body: some View {
        let loc = model.loc
        VStack(alignment: .leading, spacing: Spacing.m) {
            Text(loc.t(.videoTitle)).font(Typo.display)
            if submitted { Label(loc.t(.videoPending), systemImage: "hourglass") }
            else {
                if UIImagePickerController.isSourceTypeAvailable(.camera) { PrimaryButton(title: loc.t(.videoRecord), isLoading: busy) { camera = true } }
                PhotosPicker(selection: $picked, matching: .videos) { Label(loc.t(.videoLibrary), systemImage: "photo.on.rectangle") }.disabled(busy)
                if busy { ProgressView(loc.t(.videoUploading)) }
            }
            ErrorBanner(loc: loc, key: errorKey)
            Spacer()
        }
        .padding(Spacing.l).screenBackground()
        .onChange(of: picked) { _, item in Task { await handle(item) } }
        .fullScreenCover(isPresented: $camera) { CameraPicker { url in camera = false; if let url { Task { await upload(url) } } }.ignoresSafeArea() }
    }

    private func handle(_ item: PhotosPickerItem?) async {
        guard let item, let movie = try? await item.loadTransferable(type: MovieFile.self) else { return }
        await upload(movie.url)
    }

    private func upload(_ file: URL) async {
        guard let service = model.service else { return }
        busy = true; defer { busy = false; try? FileManager.default.removeItem(at: file) }
        let duration = (try? await AVURLAsset(url: file).load(.duration).seconds) ?? 0
        guard duration <= 31 else { errorKey = .errorGeneric; return }               // the server enforces the real limit; this saves a pointless upload
        do {
            let type = file.pathExtension.lowercased() == "mov" ? "video/quicktime" : "video/mp4"
            let up = try await service.createVideo(contentType: type, caption: nil)
            try await service.api.upload(fileURL: file, to: up.uploadUrl, contentType: type)
            try await service.completeVideo(up.videoId)
            submitted = true
        } catch let e as APIError { errorKey = e.messageKey } catch { errorKey = .errorGeneric }
    }
}

struct MovieFile: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { SentTransferredFile($0.url) } importing: { received in
            let dest = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + "." + (received.file.pathExtension.isEmpty ? "mov" : received.file.pathExtension))
            try FileManager.default.copyItem(at: received.file, to: dest); return MovieFile(url: dest)
        }
    }
}

struct CameraPicker: UIViewControllerRepresentable {
    var onFinish: (URL?) -> Void
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let p = UIImagePickerController(); p.sourceType = .camera; p.mediaTypes = ["public.movie"]
        p.videoMaximumDuration = 30; p.videoQuality = .typeMedium; p.delegate = context.coordinator; return p
    }
    func updateUIViewController(_ vc: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(onFinish) }
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let onFinish: (URL?) -> Void; init(_ f: @escaping (URL?) -> Void) { onFinish = f }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) { onFinish(info[.mediaURL] as? URL) }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { onFinish(nil) }
    }
}
