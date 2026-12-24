// Copies of what stands in runner/src/protocol.ts. A test compares them.
enum Limits {
  static let pushBytes = 256 * 1024
  static let docBytes = 64 * 1024
  static let pointMaxAheadSec = 5 * 60
  static let key = "[a-z][a-z0-9_]{0,39}(\\.[a-z][a-z0-9_]{0,39}){1,3}"

  /// The only address that gets anything, the one in runner/src/state.ts. It is in the signed program and not only in config.json,
  /// because every program of the same user can write that file, and would get what macOS does not let it read.
  #if TEST_BOARD // macos/build.sh with --ad-hoc or --test, never for a customer
    static let board = "http://127.0.0.1:8787"
  #else
    static let board = "https://www.vindu.day"
  #endif
}
