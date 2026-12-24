// login-item on|off: has macOS start this app's program every 15 minutes, or stops that. The app has to do this itself: when
// the runner's app does it, macOS counts every folder that vindu-personal opens as opened by the runner's app.
import Foundation
import ServiceManagement

func fail(_ text: String) -> Never {
  FileHandle.standardError.write(Data((text + "\n").utf8))
  exit(1)
}

let words = Array(CommandLine.arguments.dropFirst())
guard words == ["on"] || words == ["off"] else { fail("usage: login-item on|off") }
let on = words == ["on"]
let agent = SMAppService.agent(plistName: "day.vindu.personal.plist")
var refused: (any Error)?
do {
  if on {
    try agent.register()
  } else if agent.status == .enabled || agent.status == .requiresApproval { // to remove what macOS does not know is an error
    try agent.unregister()
  }
} catch { refused = error }

if on, agent.status == .requiresApproval {
  fail("macOS does not start Vindu Personal, because that is switched off. Turn it on in System Settings, General, Login Items & Extensions.")
}
if let refused, !(on && agent.status == .enabled) {
  fail("macOS refused to \(on ? "add" : "remove") the login item of Vindu Personal (error \((refused as NSError).code)).")
}
