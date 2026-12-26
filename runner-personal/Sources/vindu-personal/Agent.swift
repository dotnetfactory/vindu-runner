// One run: read the settings, read each source that is on, push it.
// Nothing waits on this Mac. A push that fails is not repeated: the next run reads the stores again. So when a source is
// turned off, content is turned off or the machine is paired again, there is nothing old that could still go out.
import Foundation

/// What the vindu command writes. This program only reads it.
private struct Settings: Decodable, Equatable {
  struct Device: Decodable, Equatable { let id: String }
  struct Source: Decodable, Equatable { let on: Bool, onSeq: Int, content: Bool }
  struct Tokens: Decodable { let device: String, server: String?, deep: String? } // 0.1.0 and 0.1.1 wrote no server
  let server: String
  let device: Device
  let sources: [String: Source]
  var token = ""
  private enum CodingKeys: CodingKey { case server, device, sources }

  init(in folder: URL, for board: String) throws {
    self = try JSONDecoder().decode(Settings.self, from: Data(contentsOf: folder.appending(path: "config.json")))
    let tokens = try JSONDecoder().decode(Tokens.self, from: Data(contentsOf: folder.appending(path: "tokens.json")))
    guard let deep = tokens.deep, tokens.device == device.id, (tokens.server ?? server) == server, server == board else { throw Problem.failed }
    token = deep
  }
}

/// What the runner reads to report and to show. It never holds a number, a text or a path.
private struct State: Codable {
  struct Source: Codable {
    /// The settings it was read under. When this goes up, the rest is forgotten, except the time of the last document. That also
    /// says that the board can hold a text of this source.
    let onSeq: Int
    var docAt: Int?
    /// The last try, and the last one that could read the store.
    var at = 0
    var lastOk: Int?
    var state = "on"
    var refused: String?
    /// It was deleted on the server, which takes nothing more until it is turned on again.
    var blocked: Bool?
  }
  let device: String
  var removed: Bool?
  var sources: [String: Source] = [:]
}

struct Agent {
  typealias Read = (_ source: String, _ run: Run) throws -> Reading
  let home: URL
  let shipped: [String]
  var board = Limits.board
  var now = Date()
  var calendar = Calendar.current
  var read: Read = { try readers[$0]!($1) }
  let send: (URLRequest) async throws -> (Data, Int)

  private var folder: URL { home.appending(path: ".vindu") }
  private var file: URL { folder.appending(path: "personal.json") }
  private var seconds: Int { Int(now.timeIntervalSince1970) }

  /// Whether everything that is on was read and taken.
  func run() async -> Bool {
    guard let settings = try? Settings(in: folder, for: board) else { return !FileManager.default.fileExists(atPath: folder.appending(path: "tokens.json").path) } // not connected yet
    var state = (try? JSONDecoder().decode(State.self, from: Data(contentsOf: file))) ?? State(device: settings.device.id)
    // After pairing again three things stay: what was deleted on the server, under which settings, and the time of the last
    // document, because the board goes on with the same keys.
    if state.device != settings.device.id { state = State(device: settings.device.id, sources: state.sources.mapValues { .init(onSeq: $0.onSeq, docAt: $0.docAt, blocked: $0.blocked) }) }
    save(state)
    var good = state.removed == nil
    for name in readers.keys.sorted() where shipped.contains(name) && state.removed == nil {
      guard let source = settings.sources[name], source.on else { continue }
      var about = state.sources[name] ?? .init(onSeq: source.onSeq)
      if about.onSeq != source.onSeq { about = .init(onSeq: source.onSeq, docAt: about.docAt) }
      if about.blocked == true { continue }
      about.at = seconds
      var reading = Reading(numbers: [])
      do {
        let day = Int(calendar.startOfDay(for: now).timeIntervalSince1970)
        reading = try read(name, Run(home: home, day: day, content: source.content))
        about.state = "on"
        about.lastOk = seconds
      } catch {
        good = false
        switch error as? Problem {
        case .busy: break // it stays as it was
        case .permission: about.state = "permission_needed"
        case .unavailable: about.state = "unavailable"
        default: about.state = "error"
        }
      }
      // The board keeps a text until a newer one comes. So after "vindu content off" an empty one goes there, also when the store is closed.
      if !source.content, about.docAt != nil { reading.items = [] }
      // Turned off or changed while it was read: then it must not go out.
      if !reading.numbers.isEmpty || reading.items != nil, let latest = try? Settings(in: folder, for: board), latest.token == settings.token, latest.device == settings.device, latest.sources[name] == source {
        // The server skips a document that is not newer than the last one. One too far ahead was refused: the clock was wrong.
        if reading.items != nil {
          let last = about.docAt ?? 0
          about.docAt = last > seconds + Limits.pointMaxAheadSec ? seconds : max(seconds, last + 1)
        }
        switch await push(reading, of: name, about, settings) {
        case .done(let reasons):
          about.blocked = reasons.contains("source_off") ? true : nil
          about.refused = reasons.isEmpty ? nil : reasons.joined(separator: ", ")
          if !reasons.isEmpty { good = false }
        case .removed:
          state.removed = true
          good = false
        case .failed: good = false
        }
      }
      state.sources[name] = about
      save(state) // after each one, so a crash in the next one loses nothing
    }
    return good
  }

  /// Written in one step, and not at all after "vindu uninstall" took the folder away.
  private func save(_ state: State) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    if let data = try? encoder.encode(state), (try? data.write(to: file, options: .atomic)) != nil { chmod(file.path, 0o600) }
  }

  private enum Outcome { case done(reasons: [String]), removed, failed }

  private func push(_ reading: Reading, of name: String, _ about: State.Source, _ settings: Settings) async -> Outcome {
    let minute = seconds / 60 * 60
    func definition(_ key: String, _ type: String, _ label: String) -> [String: Any] {
      ["key": key, "type": type, "class": "content", "label": label, "intervalSec": 900]
    }
    var definitions = reading.numbers.map { definition($0.key, "series", $0.label).merging(["unit": $0.unit]) { $1 } }
    var body: [String: Any] = ["sources": [name: about.onSeq], "points": reading.numbers.map { ["key": $0.key, "ts": minute, "value": $0.value] }]
    if let all = reading.items {
      let text = texts[name]!
      definitions.append(definition(text.key, "latest", text.label))
      var items: [[String: Any]] = []
      for item in all where json(["items": items + [item]]).count <= Limits.docBytes { items.append(item) }
      body["snapshots"] = [["key": text.key, "ts": about.docAt!, "doc": ["items": items]]]
    }
    body["definitions"] = definitions

    var request = URLRequest(url: URL(string: board + "/api/v1/push")!)
    request.httpMethod = "POST"
    request.setValue("Bearer \(settings.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = json(body)
    guard request.httpBody!.count <= Limits.pushBytes, let (data, status) = try? await send(request) else { return .failed }
    let answer = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    // Without our own code a 401 comes from something in between, such as the proxy of a company
    if status == 401, answer?["code"] as? String == "not_signed_in" { return .removed }
    guard status == 200, let refused = answer?["refused"] as? [[String: Any]] else { return .failed }
    // Only the codes of our own list look like this. Anything else must not get into a file that is shown in a terminal.
    let reasons = Set(refused.compactMap { $0["reason"] as? String }.filter { $0.wholeMatch(of: /[a-z_]+/) != nil })
    return .done(reasons: reasons.sorted())
  }
}

private func json(_ value: [String: Any]) -> Data { try! JSONSerialization.data(withJSONObject: value, options: .withoutEscapingSlashes) }

/// The only code that uses the network. Nothing is stored: no cookies, no cache.
func send(_ request: URLRequest) async throws -> (Data, Int) {
  let settings = URLSessionConfiguration.ephemeral
  settings.timeoutIntervalForResource = 30
  let session = URLSession(configuration: settings, delegate: NoRedirects(), delegateQueue: nil)
  defer { session.finishTasksAndInvalidate() }
  let (data, response) = try await session.data(for: request)
  return (data, (response as! HTTPURLResponse).statusCode)
}

/// A followed redirect turns a POST into a GET and could carry the token elsewhere.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
  func urlSession(_: URLSession, task _: URLSessionTask, willPerformHTTPRedirection _: HTTPURLResponse, newRequest _: URLRequest) async -> URLRequest? { nil }
}
