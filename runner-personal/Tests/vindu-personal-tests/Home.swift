import CryptoKit
import Foundation
import Testing
@testable import vindu_personal

let package = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
/// Beside this package, or above it in the public repository.
let runner = [package.appending(path: "../runner"), package.appending(path: "..")].first { FileManager.default.fileExists(atPath: $0.appending(path: "src/protocol.ts").path) }!
let all = ["mail", "messages", "safari", "app_usage"]
/// 12:00:20 in New York. Its day began at 05:00 UTC.
let noon = Date(timeIntervalSince1970: 1_798_045_220)
let newYork: Calendar = {
  var calendar = Calendar(identifier: .gregorian)
  calendar.timeZone = TimeZone(identifier: "America/New_York")!
  return calendar
}()
let day = Int(newYork.startOfDay(for: noon).timeIntervalSince1970)

/// A home folder for one test, with made-up stores where macOS has the real ones.
final class Home {
  static let stores = [
    "mail": "Library/Mail/V10/MailData/Envelope Index",
    "messages": "Library/Messages/chat.db",
    "safari": "Library/Safari/History.db",
    "app_usage": "Library/Application Support/Knowledge/knowledgeC.db",
  ]
  let url = FileManager.default.temporaryDirectory.appending(path: "vindu-personal-\(UUID())")
  private(set) var requests: [(path: String, token: String, body: [String: Any])] = []
  /// The answer to each push. nil: the server cannot be reached.
  var answer: (_ body: [String: Any]) -> (Int, Any)? = { _ in (200, ["accepted": 1, "skipped": 0, "refused": [Any]()]) }

  init(_ names: [String] = all) throws {
    try FileManager.default.createDirectory(at: url.appending(path: ".vindu"), withIntermediateDirectories: true)
    for name in names { try fill(name) }
    settings(device: "device-1")
  }

  deinit {
    try? FileManager.default.removeItem(at: url)
  }

  func store(_ name: String) -> URL { url.appending(path: Self.stores[name]!) }

  func fill(_ name: String) throws {
    let file = store(name)
    try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
    let sql = try ["schema", "rows"].map { try String(contentsOf: package.appending(path: "test/stores/\(name).\($0).sql"), encoding: .utf8) }.joined()
    try sqlite(file, sql.replacingOccurrences(of: "{DAY}", with: "\(day)"))
  }

  /// What the vindu command writes. Each source is on, off or on with text.
  var sources: [String: [String: Any]] = [:]
  func settings(device: String? = nil, deep: String? = "vdd_deep") {
    if let device { self.device = device }
    try! write("config.json", ["server": "https://www.vindu.day", "device": ["id": self.device, "name": "studio", "email": "owner@example.com"], "sources": sources])
    try! write("tokens.json", ["device": self.device, "main": "vdd_main", "deep": deep])
  }
  private var device = ""

  func turnOn(_ names: String..., content: Bool = false) {
    for name in names { sources[name] = ["on": true, "onSeq": (sources[name]?["onSeq"] as? Int ?? 0) + 1, "content": content] }
    settings()
  }

  func set(_ name: String, _ field: String, _ value: Any) {
    sources[name]![field] = value
    settings()
  }

  func write(_ name: String, _ value: Any) throws {
    try JSONSerialization.data(withJSONObject: value).write(to: url.appending(path: ".vindu/\(name)"))
  }

  /// What the runner reads.
  func state(_ name: String) -> [String: Any]? {
    guard let data = try? Data(contentsOf: url.appending(path: ".vindu/personal.json")) else { return nil }
    return ((try! JSONSerialization.jsonObject(with: data) as! [String: Any])["sources"] as! [String: [String: Any]])[name]
  }

  /// A test cannot make macOS refuse, so it can hand in another reading function.
  func agent(at now: Date = noon, shipped: [String] = all, read: Agent.Read? = nil) -> Agent {
    Agent(home: url, shipped: shipped, now: now, calendar: newYork, read: read ?? { try readers[$0]!($1) }) { [unowned self] request in
      let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
      requests.append((request.url!.absoluteString, request.value(forHTTPHeaderField: "Authorization")!, body))
      guard let (status, answer) = answer(body) else { throw URLError(.cannotConnectToHost) }
      return (try JSONSerialization.data(withJSONObject: answer), status)
    }
  }

  @discardableResult func run(at now: Date = noon) async -> Bool { await agent(at: now).run() }

  /// The numbers of all pushes so far, by key.
  var numbers: [String: Double] {
    Dictionary(requests.flatMap { $0.body["points"] as! [[String: Any]] }.map { ($0["key"] as! String, ($0["value"] as! NSNumber).doubleValue) }) { $1 }
  }

  func items(_ key: String) -> [NSDictionary]? {
    let snapshots = requests.flatMap { $0.body["snapshots"] as? [[String: Any]] ?? [] }
    return (snapshots.last { $0["key"] as? String == key }?["doc"] as? [String: Any])?["items"] as? [NSDictionary]
  }

  /// Everything that was sent, as text.
  var sent: String { requests.map { String(decoding: try! JSONSerialization.data(withJSONObject: $0.body, options: .withoutEscapingSlashes), as: UTF8.self) }.joined(separator: "\n") }

  /// Every file under Library with a hash of its bytes.
  func fingerprints() throws -> [String: String] {
    let root = url.appending(path: "Library")
    var result: [String: String] = [:]
    for case let path as String in FileManager.default.enumerator(atPath: root.path)! {
      let data = try? Data(contentsOf: root.appending(path: path))
      result[path] = data.map { SHA256.hash(data: $0).description } ?? "folder"
    }
    return result
  }
}

/// The sqlite3 command. The stores belong to another program, and SQLite shares things between two connections of one
/// program that it does not share between two programs.
final class Writer {
  private let process = Process()
  private let input = Pipe()
  private let output = Pipe()

  init(_ file: URL) throws {
    process.executableURL = URL(filePath: "/usr/bin/sqlite3")
    process.arguments = ["-bail", file.path]
    process.standardInput = input
    process.standardOutput = output
    try process.run()
  }

  /// Comes back when it is done. The store stays open.
  func run(_ sql: String) throws {
    input.fileHandleForWriting.write(Data("\(sql)\n.print done\n".utf8))
    var said = ""
    while !said.hasSuffix("done\n") {
      let more = output.fileHandleForReading.availableData
      try #require(!more.isEmpty, "sqlite3 ended")
      said += String(decoding: more, as: UTF8.self)
    }
  }

  func close() {
    try? input.fileHandleForWriting.close()
    process.waitUntilExit()
  }
}

func sqlite(_ file: URL, _ sql: String) throws {
  let writer = try Writer(file)
  defer { writer.close() }
  try writer.run(sql)
}
