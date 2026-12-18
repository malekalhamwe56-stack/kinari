// swift-tools-version: 5.10
// UNVERIFIED: this package was written without a Swift toolchain (the authoring environment is Linux without Xcode).
// It has never been compiled or run. Build and test it on macOS/Xcode 16+ first: see docs/STATUS.md.
import PackageDescription

let package = Package(
    name: "KinariKit",
    defaultLocalization: "en",
    platforms: [.iOS(.v17), .macOS(.v14)],
    products: [.library(name: "KinariKit", targets: ["KinariKit"])],
    targets: [
        .target(name: "KinariKit", resources: [.process("Resources")]),
        .testTarget(name: "KinariKitTests", dependencies: ["KinariKit"]),
    ]
)
