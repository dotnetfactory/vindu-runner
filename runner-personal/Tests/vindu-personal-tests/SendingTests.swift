// What is sent and when, and what is not.
import Foundation
import Testing
@testable import vindu_personal

@Suite struct Sending {
  @Test func aPushHoldsOneSourceAsContentUnderTheDeepToken() async throws {
    let home = try Home()
    home.turnOn("safari", content: true)
    #expect(await home.run())
    #expect(home.requests.map(\.path) == ["https://www.vindu.day/api/v1/push"])
    #expect(home.requests[0].token == "Bearer vdd_deep")
    let body = home.requests[0].body
    #expect(body["definitions"] as? [NSDictionary] == [
      ["key": "safari.pages_today", "type": "series", "unit": "count", "class": "content", "label": "Pages opened today", "intervalSec": 900],
      ["key": "safari.recent", "type": "latest", "class": "content", "label": "Last pages", "intervalSec": 900],
    ])
    #expect(body["points"] as? [NSDictionary] == [["key": "safari.pages_today", "ts": 1_798_045_200, "value": 3]])
    #expect((body["snapshots"] as! [[String: Any]])[0]["ts"] as? Int == 1_798_045_220) // a newer document of the same minute counts
  }

  @Test func aSourceThatIsOffIsNeverTouched() async throws {
    let home = try Home()
    var touched: [String] = []
    let read: Agent.Read = { name, run in
      touched.append(name)
      return try readers[name]!(run)
    }
    #expect(await home.agent(read: read).run()) // nothing was ever turned on
    home.turnOn("mail", "safari")
    home.set("safari", "on", false)
    #expect(await home.agent(read: read).run())
    #expect(touched == ["mail"])
    #expect(home.requests.count == 1)
    #expect(home.state("safari") == nil)
  }

  @Test func aSourceThatThisReleaseDoesNotShipIsNeverTouched() async throws {
    let home = try Home()
    home.turnOn("mail", "safari")
    #expect(await home.agent(shipped: ["safari"]).run())
    #expect(home.numbers.keys.sorted() == ["safari.pages_today"])
    #expect(await home.agent(shipped: []).run())
    #expect(home.requests.count == 1)
  }

  @Test func withoutAPairingItDoesNothing() async throws {
    let home = try Home()
    home.turnOn("mail")
    home.settings(deep: nil)
    #expect(await home.run() == false)
    try home.write("config.json", ["server": "https://www.vindu.day", "sources": home.sources])
    #expect(await home.run() == false)
    try Data("{ half".utf8).write(to: home.url.appending(path: ".vindu/config.json"))
    #expect(await home.run() == false)
    try FileManager.default.removeItem(at: home.url.appending(path: ".vindu")) // before the first pairing, and after vindu uninstall
    #expect(await home.run())
    #expect(home.requests.isEmpty)
    #expect(!FileManager.default.fileExists(atPath: home.url.appending(path: ".vindu").path))
  }

  // Every program of this user can write config.json. With another address in it, it would get what macOS refuses to give it.
  @Test(arguments: ["http://www.vindu.day", "http://192.168.1.4", "ftp://localhost", "https://a:b@example.com", "nonsense", "", "http://127.0.0.1:8787", "https://example.com", "https://www.vindu.day.example.com", "https://www.vindu.day@example.com", "https://www.vindu.day:8443"])
  func anotherAddressThanTheBoardGetsNothingAndNoStoreIsRead(server: String) async throws {
    let home = try Home()
    home.turnOn("mail", content: true)
    try home.write("config.json", ["server": server, "device": ["id": "device-1"], "sources": home.sources])
    var touched: [String] = []
    let read: Agent.Read = { name, run in
      touched.append(name)
      return try readers[name]!(run)
    }
    #expect(await home.agent(read: read).run() == false)
    #expect(touched.isEmpty)
    #expect(home.requests.isEmpty)
  }

  @Test func anAddressThatChangesDuringARunGetsNothingEither() async throws {
    let home = try Home()
    home.turnOn("mail", content: true)
    let read: Agent.Read = { name, run in
      try home.write("config.json", ["server": "https://example.com", "device": ["id": "device-1"], "sources": home.sources])
      return try readers[name]!(run)
    }
    _ = await home.agent(read: read).run()
    #expect(home.requests.isEmpty)
  }

  @Test func theAddressIsTheOneThatTheRunnerUses() throws {
    let text = try String(contentsOf: runner.appending(path: "src/state.ts"), encoding: .utf8)
    let address = try #require(text.firstMatch(of: /export const DEFAULT_SERVER = "(.+)";/))
    #expect(String(address.1) == Limits.board)
  }

  // The board keeps the last document of a key until a newer one comes.
  @Test(arguments: [("mail", "mail.recent"), ("messages", "messages.recent"), ("safari", "safari.recent"), ("app_usage", "app_usage.apps_today")])
  func contentOffTakesTheTextOffTheBoard(name: String, key: String) async throws {
    let home = try Home()
    let last = { (home.requests.last!.body["snapshots"] as? [[String: Any]])?.first }
    home.turnOn(name, content: true)
    #expect(await home.run())
    #expect(home.items(key)?.isEmpty == false)

    home.set(name, "content", false)
    home.answer = { _ in nil } // not reached: it is not forgotten
    #expect(await home.run(at: noon + 900) == false)
    home.answer = { _ in (200, ["refused": [Any]()]) }
    #expect(await home.run(at: noon + 1800))
    #expect(last()?["key"] as? String == key)
    #expect(last()?["ts"] as? Int == Int(noon.timeIntervalSince1970) + 1800)
    #expect(home.items(key) == [])
    #expect((home.requests.last!.body["definitions"] as! [[String: Any]]).contains { $0["key"] as? String == key })
  }

  @Test func contentOffTakesTheTextAwayAlsoWithoutTheGrantAndAfterPairingAgain() async throws {
    let closed: Agent.Read = { _, _ in throw Problem.permission }
    for again in [false, true] {
      let home = try Home()
      home.turnOn("mail", content: true)
      #expect(await home.run())
      home.set("mail", "content", false)
      if again { home.settings(device: "device-2") } // under the same name it goes on with the same keys
      #expect(await home.agent(at: noon + 900, read: closed).run() == false)
      try #require(home.requests.count == 2)
      #expect(home.items("mail.recent") == [])
      #expect(home.requests[1].body["points"] as? [NSDictionary] == [])
      #expect(home.state("mail")?["state"] as? String == "permission_needed")
    }
  }

  // A crash or a time limit in one source must not lose what is known about the ones before it.
  @Test func theStateIsWrittenAfterEachSource() async throws {
    let home = try Home()
    home.turnOn("mail", "messages", "safari")
    home.answer = { body in "\(body)".contains("mail.") ? (200, ["refused": [["key": "mail.unread", "reason": "source_off"]]]) : (401, ["code": "not_signed_in"]) }
    var before: [Bool?] = []
    let read: Agent.Read = { name, run in
      if name == "messages" { before.append(home.state("mail")?["blocked"] as? Bool) }
      return try readers[name]!(run)
    }
    _ = await home.agent(read: read).run()
    #expect(before == [true])
    #expect(home.requests.count == 2)
  }

  @Test func withoutTheGrantItSaysSoAndTheOthersGoOn() async throws {
    let home = try Home()
    home.turnOn("mail", "safari")
    var granted = false
    let read: Agent.Read = { name, run in
      if name == "mail", !granted { throw Problem.permission }
      return try readers[name]!(run)
    }
    #expect(await home.agent(read: read).run() == false)
    #expect(home.state("mail")?["state"] as? String == "permission_needed")
    #expect(home.state("safari")?["state"] as? String == "on")
    #expect(home.numbers.keys.sorted() == ["safari.pages_today"])
    granted = true
    #expect(await home.agent(at: noon + 900, read: read).run())
    #expect(home.state("mail")?["state"] as? String == "on")
    #expect(home.state("mail")?["lastOk"] as? Int == 1_798_046_120)
    granted = false // taken away: seen at the next run, and the last good read stays known
    #expect(await home.agent(at: noon + 1800, read: read).run() == false)
    #expect(home.state("mail")?["state"] as? String == "permission_needed")
    #expect(home.state("mail")?["lastOk"] as? Int == 1_798_046_120)
  }

  @Test func theCodesOfTheSystemBecomeStates() throws {
    #expect(Problem(errno: EPERM) == .permission)
    #expect(Problem(errno: ENOENT) == .unavailable)
    #expect(Problem(errno: EIO) == .failed)
  }

  @Test func anAppThatWasNeverUsedIsUnavailable() async throws {
    let home = try Home([])
    home.turnOn("mail", "messages", "safari", "app_usage")
    #expect(await home.run() == false)
    #expect(home.requests.isEmpty)
    for name in all { #expect(home.state(name)?["state"] as? String == "unavailable") }
  }

  @Test func theStateFileHoldsNoDataAndOnlyTheOwnerCanReadIt() async throws {
    let home = try Home()
    home.turnOn("mail", "messages", content: true)
    #expect(await home.run())
    let file = home.url.appending(path: ".vindu/personal.json")
    let state = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as! NSDictionary
    let one: [String: Any] = ["at": 1_798_045_220, "lastOk": 1_798_045_220, "docAt": 1_798_045_220, "onSeq": 1, "state": "on"]
    #expect(state == ["device": "device-1", "sources": ["mail": one, "messages": one]])
    #expect(try FileManager.default.attributesOfItem(atPath: file.path)[.posixPermissions] as? Int == 0o600)
    #expect(try FileManager.default.contentsOfDirectory(atPath: home.url.appending(path: ".vindu").path).sorted() == ["config.json", "personal.json", "tokens.json"])
  }

  // Nothing waits on this Mac: what could not be sent is read again. So each of these changes also ends the old data.
  /// "vindu pair" writes tokens.json and then config.json, and can stop between them.
  @Test func aTokenOfAnotherPairingIsNotSent() async throws {
    let home = try Home(["mail"])
    home.turnOn("mail")
    for tokens in [["device": "device-2", "deep": "vdd_other"], ["device": "device-1", "server": "https://other.example.com", "deep": "vdd_other"]] {
      try home.write("tokens.json", tokens)
      #expect(await home.run() == false)
      #expect(home.requests.isEmpty)
    }
  }

  /// The runner names it since after 0.1.1. The other tests have tokens without it, as an update finds them.
  @Test func aTokenThatNamesThisServerIsSent() async throws {
    let home = try Home(["mail"])
    home.turnOn("mail")
    try home.write("tokens.json", ["device": "device-1", "server": "https://www.vindu.day", "deep": "vdd_deep"])
    #expect(await home.run())
    #expect(!home.requests.isEmpty)
  }

  @Test(arguments: ["paired again", "removed", "off", "off and on", "content off"])
  func nothingFromBeforeAChangeIsSent(change: String) async throws {
    let home = try Home(["messages"])
    home.turnOn("messages", content: true)
    try sqlite(home.store("messages"), "UPDATE message SET text = 'Secret of before' WHERE ROWID = 101;")
    home.answer = { _ in nil }
    #expect(await home.run() == false)
    #expect(home.sent.contains("Secret of before"))
    let before = home.requests.count
    home.answer = { _ in (200, ["accepted": 1, "skipped": 0, "refused": [Any]()]) }
    try sqlite(home.store("messages"), "DELETE FROM message; INSERT INTO message (ROWID, guid, text, is_finished, date) VALUES (900, 'new', 'After', 1, \(day + 30_000 - 978_307_200) * 1000000000); INSERT INTO chat_message_join (chat_id, message_id) VALUES (101, 900);")

    switch change {
    case "paired again": home.settings(device: "device-2")
    case "removed": home.answer = { _ in (401, ["code": "not_signed_in"]) }
    case "off": home.set("messages", "on", false)
    case "off and on": home.turnOn("messages", content: true)
    default: home.set("messages", "content", false)
    }
    await home.run(at: noon + 900)
    await home.run(at: noon + 1800)
    let after = home.requests.dropFirst(before)
    #expect(after.count == ["off": 0, "removed": 1][change, default: 2])
    for request in after {
      let text = "\(request.body)"
      #expect(!text.contains("Secret of before"))
      #expect(!text.contains("1798045200")) // the time of the run that failed
      #expect(text.contains("After") == (change != "content off"))
    }
  }

  @Test func whatIsTurnedOffDuringARunDoesNotGoOut() async throws {
    let home = try Home()
    home.turnOn("mail", "messages", content: true)
    let read: Agent.Read = { name, run in
      let reading = try readers[name]!(run)
      if name == "mail" { home.set("mail", "content", false) } else { home.set("messages", "on", false) }
      return reading
    }
    _ = await home.agent(read: read).run()
    #expect(home.requests.isEmpty)
  }

  @Test func aRemovedMachineStaysQuietUntilItIsPairedAgain() async throws {
    let home = try Home()
    home.turnOn("mail", "safari")
    home.answer = { _ in (401, ["code": "not_signed_in"]) }
    #expect(await home.run() == false)
    #expect(await home.run() == false)
    #expect(home.requests.count == 1)
    home.answer = { _ in (200, ["refused": [Any]()]) }
    home.settings(device: "device-2")
    #expect(await home.run())
    #expect(home.requests.count == 3)
  }

  @Test(arguments: [401, 402, 429, 500, 302]) func anotherAnswerIsTriedAgainAtTheNextRun(status: Int) async throws {
    let home = try Home()
    home.turnOn("mail")
    home.answer = { _ in (status, ["code": "x"]) }
    #expect(await home.run() == false)
    #expect(await home.run() == false)
    #expect(home.requests.count == 2)
    #expect(home.state("mail")?["state"] as? String == "on")
  }

  @Test func aDeletedSourceStopsUntilItIsTurnedOnAgain() async throws {
    let home = try Home()
    home.turnOn("mail", "safari")
    home.answer = { body in
      let key = (body["points"] as! [[String: Any]])[0]["key"] as! String
      return (200, ["refused": key.hasPrefix("mail.") ? [["key": key, "reason": "source_off"]] : []])
    }
    let mails = { home.requests.filter { "\($0.body)".contains("mail.") }.count }
    await home.run()
    #expect(home.state("mail")?["blocked"] as? Bool == true)
    await home.run(at: noon + 900)
    #expect(mails() == 1)
    #expect(home.numbers["safari.pages_today"] == 3)
    home.settings(device: "device-2") // pairing again turns nothing on
    await home.run(at: noon + 900)
    #expect(mails() == 1)
    home.turnOn("mail")
    home.answer = { _ in (200, ["refused": [Any]()]) }
    await home.run(at: noon + 1800)
    #expect(mails() == 2)
    #expect(home.state("mail")?["blocked"] == nil)
  }

  // The server tells data from before a deletion by this number, and skips a document that is not newer than the last one.
  @Test func aPushSaysWhenItsSourceWasTurnedOnAndADocumentIsAlwaysNewer() async throws {
    let home = try Home()
    home.turnOn("mail", content: true)
    let time = { ((home.requests.last!.body["snapshots"] as! [[String: Any]])[0]["ts"] as! Int) - Int(noon.timeIntervalSince1970) }
    await home.run()
    #expect(home.requests.last!.body["sources"] as? [String: Int] == ["mail": 1])
    #expect(time() == 0)
    await home.run(at: noon - 60) // the clock was corrected
    #expect(time() == 1)
    home.turnOn("mail", content: true)
    await home.run(at: noon - 60)
    #expect(home.requests.last!.body["sources"] as? [String: Int] == ["mail": 2])
    #expect(time() == 2)
    await home.run(at: noon - 86_400) // it was so wrong that the server refused what it said
    #expect(time() == -86_400)
  }

  @Test func anotherRefusalIsKeptForTheOwner() async throws {
    let home = try Home()
    home.turnOn("mail")
    home.answer = { _ in (200, ["refused": [["key": "mail.unread", "reason": "key_limit"], ["key": "mail.received_today", "reason": "Not \u{1B}[31m a code"]]]) }
    #expect(await home.run() == false)
    #expect(home.state("mail")?["refused"] as? String == "key_limit")
    home.answer = { _ in (200, ["refused": [Any]()]) }
    #expect(await home.run())
    #expect(home.state("mail")?["refused"] == nil)
  }

  @Test func theCopiesOfTheLimitsAndRulesMatchTheRunner() throws {
    let text = try String(contentsOf: runner.appending(path: "src/protocol.ts"), encoding: .utf8)
    func number(_ name: String) throws -> Int {
      let found = try #require(text.firstMatch(of: try Regex("\\b\(name): ([0-9_* ]+),")))
      return found[1].substring!.split(separator: "*").map { Int($0.filter(\.isNumber))! }.reduce(1, *)
    }
    #expect(try number("pushBytes") == Limits.pushBytes)
    #expect(try number("docBytes") == Limits.docBytes)
    #expect(try number("pointMaxAheadSec") == Limits.pointMaxAheadSec)
    let rule = try #require(text.firstMatch(of: /export const isKey = .* matches\(\/\^(.+)\$\/, value\);/))
    #expect(String(rule.1) == Limits.key)
    let deep = try #require(text.firstMatch(of: /export const DEEP_SOURCES: readonly string\[\] = (\[.*\]);/))
    #expect(try JSONDecoder().decode([String].self, from: Data(deep.1.utf8)).sorted() == readers.keys.sorted())
  }

  /// The real network code and the fake server of the runner, which wants the right token for each path.
  @Test func fourRoundsArePushesAndNothingElse() async throws {
    let home = try Home()
    home.turnOn("mail", "messages", "safari", "app_usage")
    let server = Process()
    let output = Pipe()
    let log = home.url.appending(path: "requests")
    server.executableURL = URL(filePath: "/usr/bin/env")
    server.arguments = ["bun", runner.appending(path: "scripts/fake-server.ts").path, "0", log.path]
    server.standardOutput = output
    try server.run()
    defer { server.terminate() }
    let line = String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)
    let address = try #require(line.firstMatch(of: /http:\/\/127\.0\.0\.1:\d+/), "bun is not installed, or the fake server did not start")
    try home.write("config.json", ["server": String(address.0), "device": ["id": "device-1"], "sources": home.sources])
    try home.write("tokens.json", ["device": "device-1", "deep": "vdd_" + String(repeating: "d", count: 43)])
    for round in 0..<4 {
      #expect(await Agent(home: home.url, shipped: all, board: String(address.0), now: Date() + Double(round * 60), send: send).run())
    }
    let requests = try String(contentsOf: log, encoding: .utf8).split(separator: "\n").map { try JSONSerialization.jsonObject(with: Data($0.utf8)) as! [String: Any] }
    #expect(requests.count == 16)
    #expect(Set(requests.map { "\($0["method"]!) \($0["path"]!)" }) == ["POST /push"])
  }
}
