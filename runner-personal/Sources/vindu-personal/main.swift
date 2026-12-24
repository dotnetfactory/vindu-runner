// The second program of vindu on a Mac. It may read the folders that the owner gave it in System Settings, so it does
// nothing else: launchd starts it every 15 minutes, it reads what is turned on, pushes, and ends. It takes no command,
// starts no program and shows no window. Its only words are "ran" and "failed", because other programs can read a log.
import Foundation
import os

guard CommandLine.arguments.count == 1, let login = getpwuid(getuid()) else { exit(2) }
alarm(300) // a run that hangs must not stop all later ones

let agent = Agent(
  home: URL(filePath: String(cString: login.pointee.pw_dir)), // not HOME, which whoever starts a program can set
  shipped: Bundle.main.object(forInfoDictionaryKey: "VinduSources") as? [String] ?? [],
  send: send
)
let good = await agent.run()
Logger(subsystem: "day.vindu.personal", category: "run").notice("\(good ? "ran" : "failed", privacy: .public)")
exit(good ? 0 : 1)
