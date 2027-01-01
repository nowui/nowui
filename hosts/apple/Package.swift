// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "NowUIApple",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [
        .library(name: "NowUIMacHost", targets: ["NowUIMacHost"]),
        .library(name: "NowUIiOSHost", targets: ["NowUIiOSHost"]),
    ],
    targets: [
        .systemLibrary(name: "CNowUI"),
        .target(name: "NowUITexts", dependencies: ["CNowUI"]),
        .target(name: "NowUIMacHost", dependencies: ["NowUITexts", "CNowUI"]),
        .target(name: "NowUIiOSHost", dependencies: ["NowUITexts", "CNowUI"]),
        .testTarget(name: "NowUIiOSHostTests", dependencies: ["NowUIiOSHost"]),
        .testTarget(name: "NowUIMacHostTests", dependencies: ["NowUIMacHost", "CNowUI"]),
    ]
)
