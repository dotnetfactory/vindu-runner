// What is counted, and how. Each number has its own query, because a row in these stores is often not one of the things
// a person would count. README.md says the same in words.
import CoreServices
import Foundation

struct Run {
  let home: URL
  /// The start of today, in Unix seconds.
  let day: Int
  /// Whether text may leave this Mac.
  let content: Bool
}

struct Reading {
  struct Number { let key, unit, label: String, value: Int }
  let numbers: [Number]
  /// The text, only with content on. The first items matter most. Those that do not fit in a document are left out.
  var items: [[String: Any]]?
}

let readers: [String: @Sendable (Run) throws -> Reading] = ["mail": mail, "messages": messages, "safari": safari, "app_usage": appUsage]

/// Where the text of each source goes on the board.
let texts = [
  "mail": (key: "mail.recent", label: "Last mail"),
  "messages": (key: "messages.recent", label: "Last messages"),
  "safari": (key: "safari.recent", label: "Last pages"),
  "app_usage": (key: "app_usage.apps_today", label: "Apps used today"),
]

/// Seconds between 1970 and 2001, where Apple's own dates begin.
private let apple = 978_307_200
private let lastItems = 10

private func mail(_ run: Run) throws -> Reading {
  let root = run.home.appending(path: "Library/Mail")
  guard let folder = opendir(root.path) else { throw Problem(errno: errno) }
  defer { closedir(folder) }
  // V10 is a version of Mail's own format. An older folder can stay behind.
  var newest: Int?
  while let entry = readdir(folder) {
    let name = withUnsafeBytes(of: entry.pointee.d_name) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    if name.first == "V", let version = Int(name.dropFirst()) { newest = max(newest ?? 0, version) }
  }
  guard let newest else { throw Problem.unavailable }
  let store = try Store(root.appending(path: "V\(newest)/MailData/Envelope Index"))

  // In flags, 1 is read and 2 is deleted. Gmail keeps a message in All Mail and shows it in the inbox by a label.
  // shortcut: an Exchange inbox with a name in another language is not found, use Mail's list of accounts if somebody has one.
  let inbox = "SELECT ROWID FROM mailboxes WHERE lower(url) LIKE '%/inbox'"
  let shown = "FROM messages m WHERE m.flags & 2 = 0 AND (m.mailbox IN (\(inbox)) OR m.ROWID IN (SELECT message_id FROM labels WHERE mailbox_id IN (\(inbox))))"
  var reading = Reading(numbers: [
    .init(key: "mail.unread", unit: "count", label: "Unread mail", value: try store.number("SELECT count(*) \(shown) AND m.flags & 1 = 0", day: run.day)),
    .init(key: "mail.received_today", unit: "count", label: "Mail of today in the inbox", value: try store.number("SELECT count(*) \(shown) AND m.date_received >= ?1", day: run.day)),
  ])
  if run.content {
    let rows = try store.rows("""
      SELECT (SELECT coalesce(nullif(comment, ''), address) FROM addresses WHERE ROWID = m.sender),
        coalesce(m.subject_prefix, '') || coalesce((SELECT subject FROM subjects WHERE ROWID = m.subject), ''), m.date_received
      \(shown) ORDER BY m.date_received DESC LIMIT \(lastItems)
      """, day: run.day)
    reading.items = rows.map { ["from": $0[0] ?? "", "subject": $0[1] ?? "", "at": $0[2] ?? 0] }
  }
  return reading
}

private func messages(_ run: Run) throws -> Reading {
  let store = try Store(run.home.appending(path: "Library/Messages/chat.db"))
  let since = "(?1 - \(apple)) * 1000000000"
  // No reactions, no notices such as a new group name. A deleted message is still in the table, but in no chat.
  let written = "FROM message m WHERE m.is_finished = 1 AND m.item_type = 0 AND m.is_system_message = 0 AND m.is_spam = 0 AND m.associated_message_type < 1000 AND EXISTS (SELECT 1 FROM chat_message_join WHERE message_id = m.ROWID)"
  var reading = Reading(numbers: [
    .init(key: "messages.unread", unit: "count", label: "Unread messages", value: try store.number("SELECT count(*) \(written) AND m.is_from_me = 0 AND m.is_read = 0", day: run.day)),
    .init(key: "messages.received_today", unit: "count", label: "Messages received today", value: try store.number("SELECT count(*) \(written) AND m.is_from_me = 0 AND m.date >= \(since)", day: run.day)),
    .init(key: "messages.sent_today", unit: "count", label: "Messages sent today", value: try store.number("SELECT count(*) \(written) AND m.is_from_me = 1 AND m.error = 0 AND m.date >= \(since)", day: run.day)),
  ])
  if run.content {
    let rows = try store.rows("""
      SELECT (SELECT id FROM handle WHERE ROWID = m.handle_id), m.text, m.attributedBody, m.date / 1000000000 + \(apple)
      \(written) AND m.is_from_me = 0 ORDER BY m.date DESC LIMIT \(lastItems)
      """, day: run.day)
    reading.items = rows.map { ["from": $0[0] ?? "", "text": $0[1] ?? ($0[2] as? Data).flatMap(archivedText) ?? "", "at": $0[3] ?? 0] }
  }
  return reading
}

private func safari(_ run: Run) throws -> Reading {
  let store = try Store(run.home.appending(path: "Library/Safari/History.db"))
  // A visit with a redirect_destination only led to the next one. One with an origin was made on another device and came through
  // iCloud, and a synthesized one was added by Safari itself: nobody opened that page on this Mac.
  let opened = "FROM history_visits v WHERE v.load_successful = 1 AND v.redirect_destination IS NULL AND v.origin = 0 AND v.synthesized = 0"
  var reading = Reading(numbers: [
    .init(key: "safari.pages_today", unit: "count", label: "Pages opened today", value: try store.number("SELECT count(*) \(opened) AND v.visit_time >= ?1 - \(apple)", day: run.day))
  ])
  if run.content {
    let rows = try store.rows("""
      SELECT v.title, (SELECT url FROM history_items WHERE id = v.history_item), CAST(v.visit_time AS INTEGER) + \(apple)
      \(opened) ORDER BY v.visit_time DESC LIMIT \(lastItems)
      """, day: run.day)
    reading.items = rows.map {
      // What follows "?" or "#" can hold a key to an account, so it stays here.
      ["title": $0[0] ?? "", "address": ($0[1] as? String ?? "").prefix { $0 != "?" && $0 != "#" }.description, "at": $0[2] ?? 0]
    }
  }
  return reading
}

private func appUsage(_ run: Run) throws -> Reading {
  let store = try Store(run.home.appending(path: "Library/Application Support/Knowledge/knowledgeC.db"))
  // The same table holds notifications and more. A row with a device came from a phone or another Mac.
  let used = "FROM ZOBJECT WHERE ZSTREAMNAME = '/app/usage' AND ZENDDATE > ?1 - \(apple) AND (ZSOURCE IS NULL OR ZSOURCE IN (SELECT Z_PK FROM ZSOURCE WHERE ZDEVICEID IS NULL))"
  let minutes = "CAST(round(coalesce(sum(ZENDDATE - max(ZSTARTDATE, ?1 - \(apple))), 0) / 60) AS INTEGER)"
  var reading = Reading(numbers: [
    .init(key: "app_usage.minutes_today", unit: "minutes", label: "Minutes in apps today", value: try store.number("SELECT \(minutes) \(used)", day: run.day))
  ])
  if run.content {
    let rows = try store.rows("SELECT ZVALUESTRING, \(minutes) AS minutes \(used) GROUP BY 1 HAVING minutes > 0 ORDER BY 2 DESC, 1 LIMIT \(lastItems)", day: run.day)
    reading.items = rows.map { ["app": appName($0[0] as? String ?? ""), "minutes": $0[1] ?? 0] }
  }
  return reading
}

/// "Safari" for com.apple.Safari, or what came in when the app is not on this Mac.
private func appName(_ id: String) -> String {
  let found = LSCopyApplicationURLsForBundleIdentifier(id as CFString, nil)?.takeRetainedValue() as? [URL]
  return found?.first?.deletingPathExtension().lastPathComponent ?? id
}

/// The text in a message that Messages stored with its formatting. macOS could unpack the archive, but that makes any
/// object that a sender put in it. In it the text follows "+": a length of one byte, or 0x81 and two, or 0x82 and four.
func archivedText(_ archive: Data) -> String? {
  guard let name = archive.range(of: Data("NSString".utf8)),
    let plus = archive.range(of: Data([0x84, 0x01, 0x2B]), in: name.upperBound..<archive.endIndex)
  else { return nil }
  var rest = archive[plus.upperBound...]
  guard var length = rest.popFirst().map(Int.init) else { return nil }
  if length == 0x81 || length == 0x82 {
    let bytes = length == 0x81 ? 2 : 4
    guard rest.count >= bytes else { return nil }
    length = rest.prefix(bytes).reversed().reduce(0) { $0 << 8 | Int($1) }
    rest = rest.dropFirst(bytes)
  }
  return rest.count >= length ? String(data: rest.prefix(length), encoding: .utf8) : nil
}
