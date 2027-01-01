// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "NowUIMacHost",
    platforms: [.macOS(.v13)],
    products: [.library(name: "NowUIMacHost", targets: ["NowUIMacHost"])],
    targets: [
        .systemLibrary(name: "CNowUI"),
        .target(name: "NowUIMacHost", dependencies: ["CNowUI"]),
        .testTarget(name: "NowUIMacHostTests", dependencies: ["NowUIMacHost", "CNowUI"]),
    ]
)
