// swift-tools-version: 5.10
// Written without a Swift toolchain; first compiled and tested on a GitHub macOS runner (see docs/STATUS.md). Never run on a device.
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
