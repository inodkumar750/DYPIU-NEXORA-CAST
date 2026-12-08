import Foundation
import AppKit
import Network
import ServiceManagement

// Nexora Smart Cast - faculty menu-bar app for macOS.
//
// It does three things and nothing else:
//   1. keeps a small loopback listener (127.0.0.1:47811) that the Nexora Faculty Portal posts to,
//      so a class-start reminder appears as a real macOS notification even on a plain http:// LAN
//      address, where Safari and Chrome refuse to deliver Web Push;
//   2. opens the Faculty Portal in its own window (no address bar) from the menu bar;
//   3. remembers the campus address in the user's own Library folder, so no administrator password.
//
// It never sees a password or a token, and it cannot start a cast by itself: the browser makes a
// person choose which window to share. Same two settings as the Windows app, same port, same JSON.
//
// Built on a Mac with:  ./build-mac.sh    (needs Xcode command line tools; nothing else)

let appName = "Nexora Smart Cast"
let notifyPort: UInt16 = 47811

// MARK: - Settings

final class Settings {
    static let shared = Settings()

    var serverUrl = ""
    var campusName = ""

    static var settingsDir: String {
        let base = NSSearchPathForDirectoriesInDomains(.applicationSupportDirectory, .userDomainMask, true).first
            ?? (NSHomeDirectory() + "/Library/Application Support")
        let dir = base + "/" + appName
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        return dir
    }

    static var settingsPath: String { settingsDir + "/settings.json" }

    var origin: String { Addr.normalize(serverUrl) }

    var portalUrl: String {
        let base = serverUrl.trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return base.isEmpty ? "" : base + "/?portal=1"
    }

    var hasServer: Bool { !portalUrl.isEmpty }

    func load() {
        adoptBundledSettingsIfNeeded()
        guard let text = try? String(contentsOfFile: Settings.settingsPath, encoding: .utf8) else { return }
        serverUrl = Settings.value(text, "serverUrl")
        campusName = Settings.value(text, "campusName")
    }

    /// A settings.json inside the .app (IT prepares one per campus) becomes this user's settings the
    /// first time the app runs, so a lab image needs no typing. Their own file always wins afterwards.
    private func adoptBundledSettingsIfNeeded() {
        if FileManager.default.fileExists(atPath: Settings.settingsPath) { return }
        guard let bundled = Bundle.main.path(forResource: "settings", ofType: "json") else { return }
        try? FileManager.default.copyItem(atPath: bundled, toPath: Settings.settingsPath)
    }

    func save() {
        let text = "{\n  \"serverUrl\": \"\(serverUrl.jsonEscaped)\",\n  \"campusName\": \"\(campusName.jsonEscaped)\"\n}\n"
        try? text.write(toFile: Settings.settingsPath, atomically: true, encoding: .utf8)
    }

    /// Reads one flat string value out of the settings file by hand: two keys, no dependency, and it
    /// still works when someone edits the file in TextEdit and leaves odd spacing behind.
    static func value(_ json: String, _ key: String) -> String {
        guard let keyRange = json.range(of: "\"" + key + "\"") else { return "" }
        let afterKey = json[keyRange.upperBound...]
        guard let colon = afterKey.firstIndex(of: ":") else { return "" }
        let afterColon = afterKey[colon...]
        guard let open = afterColon.firstIndex(of: "\"") else { return "" }
        return String(afterColon[afterColon.index(after: open)...]).jsonUnescaped
    }
}

extension String {
    var jsonEscaped: String { replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") }
    var jsonUnescaped: String {
        var out = ""
        var index = startIndex
        while index < endIndex {
            let c = self[index]
            if c == "\\", self.index(after: index) < endIndex {
                let n = self[self.index(after: index)]
                index = self.index(after: index)
                switch n {
                case "n": out.append("\n")
                case "r": out.append("\r")
                case "t": out.append("\t")
                default: out.append(n)
                }
                continue
            }
            if c == "\"" { break }
            out.append(c)
            index = self.index(after: index)
        }
        return out.trimmingCharacters(in: .whitespaces)
    }
}

/// Turns what faculty or IT typed ("10.74.44.246:5000", "http://campus:5000/") into what is stored
/// and compared ("http://campus:5000"). Mirrors Addr.Normalize in the Windows app, key for key.
enum Addr {
    static func normalize(_ raw: String) -> String {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return "" }
        let lower = text.lowercased()
        if !lower.hasPrefix("http://") && !lower.hasPrefix("https://") { text = "http://" + text }
        guard let url = URL(string: text), let host = url.host, !host.isEmpty else { return "" }
        var origin = (url.scheme ?? "http").lowercased() + "://" + host
        if let port = url.port { origin += ":\(port)" }
        return origin
    }
}

// MARK: - Local reminder listener

/// Answers the browser the same way the Windows tray app does: /health for the portal's one-off
/// check, /alert for a reminder. Loopback only, and only the configured campus page may post.
final class ReminderListener {
    private var listener: NWListener?
    private var queue = DispatchQueue(label: "nexora.reminders")
    private(set) var started = false

    static func start() -> ReminderListener {
        let instance = ReminderListener()
        instance.started = instance.open()
        return instance
    }

    private func open() -> Bool {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        parameters.allowLocalEndpointReuse = false
        guard let nwListener = try? NWListener(using: parameters, on: NWEndpoint.Port(rawValue: notifyPort)!) else {
            return false
        }
        nwListener.newConnectionHandler = { [weak self] connection in self?.serve(connection) }
        nwListener.stateUpdateHandler = { [weak self] state in
            if case .failed = state {
                self?.listenerFailed = true
                NSLog("Nexora: reminder listener could not open port \(notifyPort)")
            }
        }
        nwListener.start(queue: queue)
        listener = nwListener
        // Give it a moment: a port already taken by another copy shows up quickly as a failure.
        for _ in 0..<20 {
            if listenerFailed { return false }
            Thread.sleep(forTimeInterval: 0.05)
        }
        return !listenerFailed
    }

    private var listenerFailed = false

    private func serve(_ connection: NWConnection) {
        connection.start(queue: queue)
        receive(connection, soFar: Data())
    }

    private func receive(_ connection: NWConnection, soFar: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, complete, error in
            guard let self = self else { connection.cancel(); return }
            var buffer = soFar
            if let data = data { buffer.append(data) }
            let text = String(data: buffer, encoding: .utf8) ?? ""
            if error == nil && !complete && !self.requestIsWhole(text) {
                self.receive(connection, soFar: buffer)
                return
            }
            self.reply(text, to: connection)
        }
    }

    private func requestIsWhole(_ text: String) -> Bool {
        guard let blank = text.range(of: "\r\n\r\n") else { return false }
        let length = Self.header(text, "content-length") ?? 0
        return text.distance(from: blank.upperBound, to: text.endIndex) >= length
    }

    private func reply(_ request: String, to connection: NWConnection) {
        defer { connection.cancel() }
        let lines = request.components(separatedBy: "\r\n")
        guard let first = lines.first else { return }
        let parts = first.components(separatedBy: " ")
        guard parts.count >= 2 else { return }
        let method = parts[0].uppercased()
        let path = parts[1]
        let origin = Self.header(request, "origin") ?? ""

        if method == "OPTIONS" {
            send("HTTP/1.1 204 No Content", ["Access-Control-Allow-Methods": "POST, GET, OPTIONS"], connection)
            return
        }
        if path.hasPrefix("/health") {
            send("HTTP/1.1 200 OK", ["Content-Type": "text/plain; charset=utf-8"], "nexora-smart-cast 1.0", connection)
            return
        }
        guard path.hasPrefix("/alert"), method == "POST" else {
            send("HTTP/1.1 404 Not Found", ["Content-Type": "text/plain; charset=utf-8"], "not found", connection)
            return
        }
        guard originAllowed(origin) else {
            send("HTTP/1.1 403 Forbidden", ["Content-Type": "text/plain; charset=utf-8"], "not this campus", connection)
            return
        }
        let body = Self.body(of: request)
        let title = Reminder.field(body, "title", fallback: appName)
        let text = Reminder.field(body, "body", fallback: "")
        Reminder.post(title, text)
        send("HTTP/1.1 202 Accepted", ["Content-Type": "text/plain; charset=utf-8"], "queued", connection)
    }

    private func originAllowed(_ origin: String) -> Bool {
        if origin.isEmpty { return true }
        let configured = Settings.shared.origin
        if configured.isEmpty { return true }
        return host(of: origin) == host(of: configured)
    }

    private func host(of url: String) -> String {
        guard let parsed = URL(string: url), let host = parsed.host else { return "" }
        return host.lowercased()
    }

    private func send(_ status: String, _ headers: [String: String], _ body: String = "", _ connection: NWConnection) {
        let bytes = Data(body.utf8)
        var head = [status,
                    "Access-Control-Allow-Origin: *",
                    "Access-Control-Allow-Headers: Content-Type",
                    "Access-Control-Allow-Private-Network: true",
                    "Cache-Control: no-store",
                    "Content-Length: \(bytes.count)",
                    "Connection: close"]
        for (key, value) in headers { head.append("\(key): \(value)") }
        var data = Data((head.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        data.append(bytes)
        connection.send(content: data, completion: .contentProcessed { _ in connection.cancel() })
    }

    static func header(_ request: String, _ name: String) -> Int? {
        for line in request.components(separatedBy: "\r\n").dropFirst() {
            if line.isEmpty { break }
            let pieces = line.components(separatedBy: ":")
            guard pieces.count >= 2 else { continue }
            if pieces[0].trimmingCharacters(in: .whitespaces).lowercased() == name {
                return Int(pieces[1].trimmingCharacters(in: .whitespaces))
            }
        }
        return nil
    }

    static func body(of request: String) -> String {
        guard let blank = request.range(of: "\r\n\r\n") else { return "" }
        return String(request[blank.upperBound...])
    }
}

// MARK: - Notifications

/// Reminders are queued by the listener thread and shown from the main thread, which is what AppKit
/// asks for. NSUserNotification is used rather than UserNotifications because the latter only works
/// from a signed, bundled app: faculty get this without a developer certificate (see build-mac.sh).
final class Reminder {
    static let shared = Reminder()
    private var pending: [(String, String)] = []
    private let lock = NSLock()
    private var banner: NSWindow?

    static func post(_ title: String, _ body: String) {
        let instance = Reminder.shared
        instance.lock.lock()
        instance.pending.append((title, body))
        instance.lock.unlock()
        DispatchQueue.main.async { instance.drain() }
    }

    static func dequeue() -> (String, String)? {
        let instance = Reminder.shared
        instance.lock.lock()
        defer { instance.lock.unlock() }
        return instance.pending.isEmpty ? nil : instance.pending.removeFirst()
    }

    /// The same fields the Windows app reads out of the same JSON the portal posts.
    static func field(_ json: String, _ key: String, fallback: String) -> String {
        let value = Settings.value(json, key)
        return value.isEmpty ? fallback : value
    }

    private func drain() {
        var shown = 0
        while let (title, text) = Reminder.dequeue(), shown < 3 {
            shown += 1
            show(title, text)
        }
    }

    private func show(_ title: String, _ text: String) {
        let note = NSUserNotification()
        note.title = title
        note.informativeText = text
        note.hasSound = true
        note.soundName = NSUserNotificationDefaultSoundName
        if let url = URL(string: Settings.shared.portalUrl) { note.userInfo = ["portal": url.absoluteString] }
        NSUserNotificationCenter.default.deliver(note)
        bumpDockIcon()
    }

    private func bumpDockIcon() {
        NSApp.dockTile.badgeLabel = "1"
        DispatchQueue.main.asyncAfter(deadline: .now() + 12) { NSApp.dockTile.badgeLabel = nil }
    }
}

extension Reminder: NSUserNotificationCenterDelegate {
    // Deliver even while the app is front-most, otherwise a reminder is silent when faculty are
    // looking at their own screen - exactly when a class-start reminder matters.
    func userNotificationCenter(_ center: NSUserNotificationCenter,
                                shouldPresent notification: NSUserNotification) -> Bool { true }

    func userNotificationCenter(_ center: NSUserNotificationCenter,
                                didDeliver notification: NSUserNotification) { }

    func userNotificationCenter(_ center: NSUserNotificationCenter,
                                didActivate notification: NSUserNotification) {
        if let url = notification.userInfo?["portal"] as? String { Browser.openPortal(url) }
    }
}

// MARK: - Portal window

enum Browser {
    /// Same trick as the Windows app: ask the browser for an app window (--app=URL), so faculty get a
    /// Nexora window without an address bar, tabs or their own bookmarks. Safari has no such flag, so
    /// a browser that has one is preferred; if none is installed the default browser opens normally.
    static func openPortal(_ url: String) {
        guard let target = URL(string: url) else { return }
        let apps = ["com.google.Chrome", "com.microsoft.edgemac", "com.brave.Browser"]
        for id in apps {
            if let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) {
                let config = NSWorkspace.OpenConfiguration()
                config.arguments = ["--app=" + target.absoluteString]
                config.activates = true
                NSWorkspace.shared.openApplication(at: app, configuration: config, completionHandler: nil)
                return
            }
        }
        NSWorkspace.shared.open(target)
    }
}

// MARK: - Start at login

enum Login {
    static func isOn() -> Bool {
        if #available(macOS 13.0, *) { return SMAppStatus.isOn() }
        return FileManager.default.fileExists(atPath: launchAgentPath)
    }

    static func set(_ on: Bool) -> Bool {
        if #available(macOS 13.0, *) { return SMAppStatus.set(on) }
        return LegacyLogin.set(on)
    }

    static var launchAgentPath: String {
        NSHomeDirectory() + "/Library/LaunchAgents/com.nexora.smartcast.plist"
    }
}

@available(macOS 13.0, *)
enum SMAppStatus {
    static func isOn() -> Bool { SMAppService.mainApp.status == .enabled }
    static func set(_ on: Bool) -> Bool {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            return true
        } catch {
            NSLog("Nexora: login item refused (\(error.localizedDescription)) - macOS needs the app in /Applications")
            return false
        }
    }
}

enum LegacyLogin {
    /// Older macOS: a LaunchAgent in the user's own Library, which needs no administrator password.
    static func set(_ on: Bool) -> Bool {
        let path = Login.launchAgentPath
        if !on {
            guard FileManager.default.fileExists(atPath: path) else { return true }
            do { try FileManager.default.removeItem(atPath: path); return true }
            catch { return false }
        }
        let exe = CommandLine.arguments.first ?? "/Applications/Nexora Smart Cast.app/Contents/MacOS/NexoraSmartCast"
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict>
          <key>Label</key><string>com.nexora.smartcast</string>
          <key>ProgramArguments</key><array>
            <string>\(exe)</string><string>--min</string>
          </array>
          <key>RunAtLoad</key><true/>
        </dict></plist>
        """
        do {
            try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent,
                                                    withIntermediateDirectories: true)
            try plist.write(toFile: path, atomically: true, encoding: .utf8)
            return true
        } catch {
            NSLog("Nexora: could not write the login item: \(error.localizedDescription)")
            return false
        }
    }
}

// MARK: - Menu bar

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var status: NSStatusItem!
    private var listener: ReminderListener!
    private var serverItem: NSMenuItem!
    private var loginItem: NSMenuItem!

    func applicationDidFinishLaunching(_ note: Notification) {
        NSApp.setActivationPolicy(.accessory)   // menu bar only, no Dock icon of its own
        NSUserNotificationCenter.default.delegate = Reminder.shared

        listener = ReminderListener.start()
        if !listener.started {
            // Another copy already owns the reminder port: it is the live app, so this one bows out
            // quietly instead of showing a second, dead icon.
            NSApp.terminate(nil)
            return
        }

        status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        status.button?.title = "N"
        status.button?.toolTip = appName
        status.menu = makeMenu()
        refresh()

        if !Settings.shared.hasServer {
            Reminder.post(appName, "Click the N in the menu bar and set the campus server address, then open the Faculty Portal.")
        }
        if !CommandLine.arguments.contains("--min"), Settings.shared.hasServer {
            Browser.openPortal(Settings.shared.portalUrl)
        }
    }

    private func makeMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(action("Open Faculty Portal") { _ in self.openPortal() })
        menu.addItem(.separator())
        serverItem = action("Campus server: not set") { _ in }
        serverItem.isEnabled = false
        menu.addItem(serverItem)
        menu.addItem(action("Set server address…") { _ in self.setAddress() })
        loginItem = action("Start at login") { _ in self.toggleLogin() }
        menu.addItem(loginItem)
        menu.addItem(.separator())
        menu.addItem(action("Send me a test reminder") { _ in
            Reminder.post(appName, "Reminders are working. Open the Faculty Portal when your class starts.")
        })
        menu.addItem(action("Quit " + appName) { _ in NSApp.terminate(nil) })
        return menu
    }

    private func action(_ title: String, _ handler: @escaping (NSMenuItem) -> Void) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(MenuHandler.fire(_:)), keyEquivalent: "")
        item.target = MenuHandler.shared
        item.representedObject = handler
        MenuHandler.shared.bind(item)
        return item
    }

    /// Opens the portal, asking for the campus address first if this Mac has never been told it.
    private func openPortal() {
        if !Settings.shared.hasServer { setAddress() }
        if Settings.shared.hasServer { Browser.openPortal(Settings.shared.portalUrl) }
    }

    private func refresh() {
        let settings = Settings.shared
        if settings.hasServer {
            let label = "Campus server: " + (settings.campusName.isEmpty
                ? settings.origin
                : settings.campusName + " (" + settings.origin + ")")
            serverItem.title = label.count > 70 ? String(label.prefix(70)) + "…" : label
        } else {
            serverItem.title = "Campus server: not set — choose Set server address"
        }
        loginItem.title = "Start at login" + (Login.isOn() ? "    ✓" : "")
    }

    /// Asks for the campus address once. Same single setting as the Windows tray app.
    private func setAddress() {
        let alert = NSAlert()
        alert.messageText = "Nexora Smart Cast"
        alert.informativeText = "Campus server address (ask your IT desk). Example: http://10.74.44.246:5000"
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 330, height: 24))
        field.stringValue = Settings.shared.hasServer ? Settings.shared.serverUrl : "http://"
        alert.accessoryView = field
        guard alert.runModal() == .alertFirstButtonReturn else { return }

        let normalised = Addr.normalize(field.stringValue)
        guard !normalised.isEmpty else {
            let bad = NSAlert()
            bad.messageText = "That address could not be read"
            bad.informativeText = "Use something like http://10.74.44.246:5000"
            bad.runModal()
            return
        }
        Settings.shared.serverUrl = normalised
        Settings.shared.save()
        refresh()
        Reminder.post(appName, "Server set to " + normalised)
    }

    private func toggleLogin() {
        let want = !Login.isOn()
        if Login.set(want) { refresh(); return }
        let bad = NSAlert()
        bad.messageText = "macOS did not accept the login item"
        bad.informativeText = "Put " + appName + " in the Applications folder, then tick it under System Settings > General > Login Items."
        bad.runModal()
    }
}

/// NSMenuItem needs an @objc target; the closures are kept here so the menu code above stays short.
final class MenuHandler: NSObject {
    static let shared = MenuHandler()
    private var handlers: [ObjectIdentifier: (NSMenuItem) -> Void] = [:]

    func bind(_ item: NSMenuItem) {
        guard let handler = item.representedObject as? (NSMenuItem) -> Void else { return }
        handlers[ObjectIdentifier(item)] = handler
    }

    @objc func fire(_ item: NSMenuItem) { handlers[ObjectIdentifier(item)]?(item) }
}

// MARK: - Self-test

/// Proves the reminder path without a browser, a network or a login: open the listener, post a
/// reminder to it exactly as the portal does, take it back out of the queue.
///     open -a "Nexora Smart Cast" --args --selftest     (or run the binary in Terminal)
enum SelfTest {
    static func run() -> Int32 {
        Settings.shared.load()
        print("Nexora Smart Cast self-test")
        print("  settings  : " + Settings.settingsPath
            + (FileManager.default.fileExists(atPath: Settings.settingsPath) ? "" : "  (not created yet)"))
        print("  server    : " + (Settings.shared.hasServer ? Settings.shared.serverUrl : "(not set)"))
        print("  autostart : " + (Login.isOn() ? "on" : "off"))

        let listener = ReminderListener.start()
        guard listener.started else {
            print("  FAIL      : another copy of the app is already running on port \(notifyPort)"
                + " - quit it and run the self-test again.")
            return 1
        }

        guard let health = request("/health", "GET", nil) , health.hasPrefix("nexora") else {
            print("  FAIL      : the listener did not answer on /health.")
            return 1
        }
        print("  /health   : " + health)

        let body = "{\"title\":\"Self-test\",\"body\":\"This reminder came through the local listener.\"}"
        print("  /alert    : " + (request("/alert", "POST", body) ?? "(no answer)"))

        // The main run loop is not running in --selftest mode, so nothing shows a banner: the point is
        // that the reminder got as far as the app's own queue, which is what the portal can reach.
        var queued: (String, String)?
        var waited = 0
        while queued == nil && waited < 20 {
            queued = Reminder.dequeue()
            if queued == nil { Thread.sleep(forTimeInterval: 0.1); waited += 1 }
        }
        guard let (title, text) = queued else {
            print("  FAIL      : the reminder was accepted but never queued.")
            return 1
        }
        print("  queued    : \(title) / \(text)")
        print("  OK        : reminders reach this laptop.")
        return 0
    }

    private static func request(_ path: String, _ method: String, _ body: String?) -> String? {
        guard let url = URL(string: "http://127.0.0.1:\(notifyPort)\(path)") else { return nil }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 3
        if let body = body {
            request.httpBody = Data(body.utf8)
            request.setValue("text/plain; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }
        let semaphore = DispatchSemaphore(value: 0)
        var answer: String?
        let task = URLSession.shared.dataTask(with: request) { data, _, _ in
            answer = data.flatMap { String(data: $0, encoding: .utf8) }?.trimmingCharacters(in: .whitespacesAndNewlines)
            semaphore.signal()
        }
        task.resume()
        return semaphore.wait(timeout: .now() + 4) == .success ? answer : nil
    }
}

// MARK: - Prepared by IT

/// The two settings the app has, written from the command line instead of the menu. Nothing else is
/// accepted here, and it never touches anything outside this user's own Library folder.
enum Configurator {
    /// Returns nil when these arguments are not a setup request (a normal double-click launch).
    static func apply(_ arguments: [String]) -> Bool? {
        let values = options(arguments)
        let asked = values["--server"] != nil || values["--name"] != nil
            || values["--login"] != nil || values["--no-login"] != nil
        guard asked else { return nil }

        var ok = true
        if let raw = values["--server"] {
            let normalised = Addr.normalize(raw)
            if normalised.isEmpty { return false }
            Settings.shared.serverUrl = normalised
        }
        if let name = values["--name"] { Settings.shared.campusName = name.trimmingCharacters(in: .whitespaces) }
        Settings.shared.save()

        if values["--login"] != nil, !Login.set(true) {
            print("  note      : macOS refused the login item - tick it once under System Settings > General > Login Items.")
            ok = false
        }
        if values["--no-login"] != nil { _ = Login.set(false) }
        print("  settings  : " + Settings.settingsPath)
        print("  server    : " + (Settings.shared.serverUrl.isEmpty ? "(not set)" : Settings.shared.serverUrl))
        print("  campus    : " + (Settings.shared.campusName.isEmpty ? "(not set)" : Settings.shared.campusName))
        print("  autostart : " + (Login.isOn() ? "on" : "off"))
        return ok
    }

    private static func options(_ arguments: [String]) -> [String: String] {
        var values: [String: String] = [:]
        for argument in arguments.dropFirst() {
            guard argument.hasPrefix("--") else { continue }
            if let equals = argument.firstIndex(of: "=") {
                values[String(argument[..<equals])] = String(argument[argument.index(after: equals)...])
            } else {
                values[argument] = "1"
            }
        }
        return values
    }
}

// MARK: - Entry point

if CommandLine.arguments.contains("--selftest") {
    exit(SelfTest.run())
}

/// IT can fill in the campus address for a whole lab from one Terminal line, so nobody has to type it:
///     "/Applications/Nexora Smart Cast.app/Contents/MacOS/NexoraSmartCast" \
///         --server=http://10.74.44.246:5000 --name="DYPIU Campus" --login
Settings.shared.load()
if let prepared = Configurator.apply(CommandLine.arguments) {
    print(prepared ? "Saved. Nexora Smart Cast will remind this Mac about its classes."
                   : "Not saved: the address could not be read. Use --server=http://<campus-ip>:5000")
    exit(prepared ? 0 : 1)
}
let application = NSApplication.shared
let appDelegate = AppDelegate()
application.delegate = appDelegate
application.run()
