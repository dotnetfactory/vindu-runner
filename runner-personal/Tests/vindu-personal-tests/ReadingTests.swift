// Each number and each text, from stores that hold more rows than there are things to count. What each row is: test/stores.
import Foundation
import Testing
@testable import vindu_personal

@Suite struct ReadingStores {
  @Test func mailCountsTheInboxesOnly() async throws {
    let home = try Home(["mail"])
    home.turnOn("mail")
    #expect(await home.run())
    #expect(home.numbers == ["mail.unread": 3, "mail.received_today": 4])
  }

  @Test func messagesCountsNoReactionsNoticesSpamOrDeletedOnes() async throws {
    let home = try Home(["messages"])
    home.turnOn("messages")
    #expect(await home.run())
    #expect(home.numbers == ["messages.unread": 2, "messages.received_today": 2, "messages.sent_today": 1])
  }

  @Test func safariCountsPagesNotRedirectsOrFailures() async throws {
    let home = try Home(["safari"])
    home.turnOn("safari")
    #expect(await home.run())
    #expect(home.numbers == ["safari.pages_today": 3])
  }

  @Test func appUsageCountsMinutesOfThisMacAndNoNotifications() async throws {
    let home = try Home(["app_usage"])
    home.turnOn("app_usage")
    #expect(await home.run())
    #expect(home.numbers == ["app_usage.minutes_today": 9])
  }

  @Test func theDayBeginsAtMidnightHereAlsoWhenTheClockChanges() async throws {
    let home = try Home(["app_usage"])
    home.turnOn("app_usage")
    await home.run(at: noon.addingTimeInterval(86_400))
    #expect(home.numbers == ["app_usage.minutes_today": 0])
    // Nov 1, 2026: 25 hours. The use began 24.5 hours before the end of that day.
    let end = Int(newYork.startOfDay(for: Date(timeIntervalSince1970: 1_793_620_800)).timeIntervalSince1970)
    try sqlite(home.store("app_usage"), "DELETE FROM ZOBJECT; INSERT INTO ZOBJECT (ZSTREAMNAME, ZSTARTDATE, ZENDDATE) VALUES ('/app/usage', \(end - 88_200 - 978_307_200), \(end - 88_080 - 978_307_200));")
    await home.run(at: Date(timeIntervalSince1970: Double(end) - 60))
    #expect(home.numbers == ["app_usage.minutes_today": 2])
  }

  @Test func textGoesOutOnlyWithContentOnAndIsRight() async throws {
    let home = try Home()
    home.turnOn("mail", "messages", "safari", "app_usage", content: true)
    #expect(await home.run())
    #expect(home.items("mail.recent") == [
      ["from": "shop@example.com", "subject": "Your order", "at": day + 300],
      ["from": "Anna Example", "subject": "Lunch plans", "at": day + 180],
      ["from": "shop@example.com", "subject": "Your order", "at": day + 120],
      ["from": "Anna Example", "subject": "Re: Lunch plans", "at": day + 60],
      ["from": "shop@example.com", "subject": "Your order", "at": day - 3600],
    ])
    #expect(home.items("messages.recent") == [
      ["from": "anna@example.com", "text": "See you there", "at": day + 120],
      ["from": "+15550100001", "text": "Lunch at noon?", "at": day + 60],
      ["from": "+15550100001", "text": "From yesterday", "at": day - 3600],
    ])
    // What stands after "?" in an address can be a key, so it stays here.
    #expect(home.items("safari.recent") == [
      ["title": "News today", "address": "https://news.example/today", "at": day + 180],
      ["title": "The long page", "address": "https://long.example/page", "at": day + 121],
      ["title": "News today", "address": "https://news.example/today", "at": day + 60],
      ["title": "News today", "address": "https://news.example/today", "at": day - 3600],
    ])
    #expect(home.items("app_usage.apps_today") == [["app": "Safari", "minutes": 6], ["app": "com.example.notes", "minutes": 3]])
    #expect(!home.sent.contains("made-up"))
  }

  @Test func withoutContentNoTextLeaves() async throws {
    let home = try Home()
    home.turnOn("mail", "messages", "safari", "app_usage")
    await home.run()
    #expect(home.requests.count == 4)
    for text in ["snapshots", "recent", "example", "Lunch", "Safari\"", "+1555"] { #expect(!home.sent.contains(text), "\(text)") }
  }

  @Test(arguments: ["", "Hi", String(repeating: "long ", count: 60), "\u{1F600} caf\u{E9}", String(repeating: "x", count: 70_000)])
  func theTextInsideAnArchiveIsFound(text: String) {
    for value in [NSAttributedString(string: text), NSMutableAttributedString(string: text, attributes: [.init("part"): 0])] {
      let archive = NSArchiver.archivedData(withRootObject: value) // old, and what Messages still uses
      #expect(archivedText(archive) == text)
      for cut in 0..<min(archive.count, 160) { _ = archivedText(archive.prefix(cut)) } // damaged: no crash
    }
    #expect(archivedText(Data("something else NSString".utf8)) == nil)
  }

  @Test func aLongTextNeverMakesADocumentTooLarge() async throws {
    let home = try Home(["messages"])
    try sqlite(home.store("messages"), "UPDATE message SET text = printf('%.70000c', 'x') WHERE ROWID = 101;")
    home.turnOn("messages", content: true)
    #expect(await home.run())
    #expect(home.items("messages.recent")?.map { $0["text"] as! String } == ["See you there", "From yesterday"])
  }

  @Test func aMessageWithAnEmptyArchiveStopsNothing() async throws {
    let home = try Home()
    try sqlite(home.store("messages"), "UPDATE message SET text = NULL, attributedBody = X'' WHERE ROWID = 102;")
    home.turnOn("messages", "safari", content: true)
    #expect(await home.run())
    #expect(home.items("messages.recent")?.map { $0["text"] as! String } == ["", "Lunch at noon?", "From yesterday"])
    #expect(home.numbers["safari.pages_today"] == 3)
  }

  @Test func readingChangesNoFileAndLeavesNone() async throws {
    let home = try Home()
    home.turnOn("mail", "messages", "safari", "app_usage", content: true)
    // As left by a program that ended: no log. Then with a log, while that program has the store open.
    for name in all { try sqlite(home.store(name), "PRAGMA journal_mode = WAL;") }
    let quiet = try home.fingerprints()
    #expect(await home.run())
    #expect(try home.fingerprints() == quiet)

    let writers = try all.map { try Writer(home.store($0)) }
    defer { writers.forEach { $0.close() } }
    try writers[0].run("SELECT count(*) FROM messages;")
    try writers[1].run("UPDATE message SET is_read = 1 WHERE ROWID = 101;")
    try writers[2].run("DELETE FROM history_visits WHERE id = 104;")
    try writers[3].run("SELECT count(*) FROM ZOBJECT;")
    let busy = try home.fingerprints()
    #expect(busy.count > quiet.count)
    #expect(await home.run())
    let after = try home.fingerprints()
    #expect(after.keys.sorted() == busy.keys.sorted())
    #expect(after.filter { busy[$0.key] != $0.value }.isEmpty)
    #expect(home.numbers["messages.unread"] == 1)
    #expect(home.numbers["safari.pages_today"] == 2)

    // The program that wrote was killed: its log stays, and what is in it counts.
    let copy = try Home([])
    try FileManager.default.copyItem(at: home.url.appending(path: "Library"), to: copy.url.appending(path: "Library"))
    copy.turnOn("messages", "safari")
    let left = try copy.fingerprints()
    #expect(await copy.run())
    #expect(try copy.fingerprints() == left)
    #expect(copy.numbers["messages.unread"] == 1)
  }

  @Test func aLockedStoreWaitsForTheNextRun() async throws {
    let home = try Home(["messages"])
    home.turnOn("messages")
    let writer = try Writer(home.store("messages"))
    defer { writer.close() }
    try writer.run("BEGIN EXCLUSIVE; UPDATE message SET is_read = 1;")
    let started = Date()
    #expect(await home.run() == false)
    #expect(Date().timeIntervalSince(started) < 1)
    #expect(home.requests.isEmpty)
    #expect(home.state("messages")?["state"] as? String == "on")
    #expect(home.state("messages")?["lastOk"] == nil)
    try writer.run("ROLLBACK;")
    #expect(await home.run())
    #expect(home.numbers["messages.unread"] == 2)
  }

  @Test(arguments: all) func anUnknownLayoutIsAnErrorAndNeverZero(name: String) async throws {
    for broken in ["ALTER TABLE \(["mail": "messages RENAME COLUMN flags", "messages": "message RENAME COLUMN is_read", "safari": "history_visits RENAME COLUMN load_successful", "app_usage": "ZOBJECT RENAME COLUMN ZENDDATE"][name]!) TO other;", nil] {
      let home = try Home([name])
      if let broken { try sqlite(home.store(name), broken) } else { try Data("not a database, but long enough to look at".utf8).write(to: home.store(name)) }
      home.turnOn(name)
      #expect(await home.run() == false)
      #expect(home.requests.isEmpty)
      #expect(home.state(name)?["state"] as? String == "error")
    }
  }

  @Test func theNewestMailFolderIsRead() async throws {
    let home = try Home(["mail"])
    let old = home.url.appending(path: "Library/Mail/V9/MailData")
    try FileManager.default.createDirectory(at: old, withIntermediateDirectories: true)
    try Data("old".utf8).write(to: old.appending(path: "Envelope Index"))
    home.turnOn("mail")
    #expect(await home.run())
    #expect(home.numbers["mail.unread"] == 3)
  }
}
