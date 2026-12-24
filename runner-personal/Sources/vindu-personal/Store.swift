// Opens a database of another program for reading, without changing a byte in its folder.
import Foundation
import SQLite3

/// Why a source gave nothing. Never holds a value or a path.
enum Problem: Error, Equatable {
  /// macOS refused: the folder is not granted.
  case permission
  /// The other app was never used on this Mac.
  case unavailable
  /// Something this version cannot read.
  case failed
  /// The other app is writing. The next run tries again.
  case busy

  init(errno code: Int32) {
    self = code == EPERM ? .permission : code == ENOENT ? .unavailable : .failed
  }
}

final class Store {
  private var db: OpaquePointer?

  init(_ file: URL) throws {
    // SQLite hides why it cannot open a file, so a plain open comes first.
    let plain = open(file.path, O_RDONLY | O_CLOEXEC)
    guard plain >= 0 else { throw Problem(errno: errno) }
    close(plain)
    var code = connect(file, "readonly_shm=1") // without this even a reader writes to the -shm file
    // Its companion files are gone because nobody has it open. With no log beside it, the file alone is complete.
    if code & 0xFF == SQLITE_CANTOPEN, Self.size(file.path + "-wal") == 0 { code = connect(file, "immutable=1") }
    try check(code)
  }

  deinit { sqlite3_close(db) }

  private func connect(_ file: URL, _ option: String) -> Int32 {
    sqlite3_close(db)
    let code = sqlite3_open_v2("\(file.absoluteString)?\(option)", &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil)
    return code == SQLITE_OK ? sqlite3_exec(db, "PRAGMA temp_store = MEMORY; SELECT 1 FROM sqlite_master", nil, nil, nil) : code
  }

  private static func size(_ path: String) -> Int {
    var about = stat()
    return stat(path, &about) == 0 ? Int(about.st_size) : 0
  }

  private func check(_ code: Int32) throws {
    switch code & 0xFF {
    case SQLITE_OK, SQLITE_ROW, SQLITE_DONE: return
    case SQLITE_BUSY, SQLITE_LOCKED, SQLITE_CANTOPEN, SQLITE_READONLY, SQLITE_PROTOCOL: throw Problem.busy
    default: throw Problem.failed
    }
  }

  /// `day` is given to every "?1" in the query.
  func rows(_ sql: String, day: Int) throws -> [[Any?]] {
    var statement: OpaquePointer?
    defer { sqlite3_finalize(statement) }
    try check(sqlite3_prepare_v2(db, sql, -1, &statement, nil))
    sqlite3_bind_int64(statement, 1, Int64(day))
    var rows: [[Any?]] = []
    while true {
      let code = sqlite3_step(statement)
      try check(code)
      guard code == SQLITE_ROW else { return rows }
      rows.append((0..<sqlite3_column_count(statement)).map { column in
        switch sqlite3_column_type(statement, column) {
        case SQLITE_INTEGER: return Int(sqlite3_column_int64(statement, column))
        case SQLITE_TEXT: return String(cString: sqlite3_column_text(statement, column))
        case SQLITE_BLOB: return sqlite3_column_blob(statement, column).map { Data(bytes: $0, count: Int(sqlite3_column_bytes(statement, column))) } ?? Data() // no address for an empty one
        default: return nil
        }
      })
    }
  }

  func number(_ sql: String, day: Int) throws -> Int {
    guard let number = try rows(sql, day: day).first?.first as? Int else { throw Problem.failed }
    return number
  }
}
