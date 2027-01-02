// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "NativekitCustomNative",
    platforms: [.iOS(.v15)],
    products: [
        .library(
            name: "NativekitCustomNative",
            targets: ["NativeKitCustomPlugin"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "8.5.3")
    ],
    targets: [
        // TinyASR engine (vendored source in tinyasr/, built and committed
        // by .github/workflows/tinyasr-engine.yml).
        .binaryTarget(
            name: "TinyASR",
            path: "ios/Frameworks/TinyASR.xcframework"),
        .target(
            name: "NativeKitCustomPlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "Cordova", package: "capacitor-swift-pm"),
                "TinyASR"
            ],
            path: "ios/Sources/NativeKitCustomPlugin")
    ]
)
