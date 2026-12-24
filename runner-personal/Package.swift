// swift-tools-version:6.0
// For "swift test". The Mac app is built by runner/macos/build.sh, which calls the compiler on the same files.
import PackageDescription

let package = Package(
  name: "vindu-personal",
  platforms: [.macOS(.v13)],
  targets: [
    .executableTarget(name: "vindu-personal", linkerSettings: [.linkedLibrary("sqlite3")]),
    .executableTarget(name: "login-item"),
    .testTarget(name: "vindu-personal-tests", dependencies: ["vindu-personal"]),
  ]
)
