import Cocoa
import Foundation

final class KausalAppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var statusMenuItem: NSMenuItem!
    private var openMenuItem: NSMenuItem!
    private var childProcess: Process?
    private var launchURL: URL?
    private var originURL: URL?
    private var hasOpenedInitialURL = false
    private var isQuitting = false
    private var lastErrorLine = ""
    private var logHandle: FileHandle?
    private var logFileURL: URL!

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupLogFile()
        setupStatusBar()
        startLauncher()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openWorkbench()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        isQuitting = true
        stopChildProcess()
        try? logHandle?.close()
    }

    private func setupLogFile() {
        let logsDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Kausal", isDirectory: true)
        try? FileManager.default.createDirectory(at: logsDir, withIntermediateDirectories: true)
        logFileURL = logsDir.appendingPathComponent("launcher.log")
        if !FileManager.default.fileExists(atPath: logFileURL.path) {
            FileManager.default.createFile(atPath: logFileURL.path, contents: nil)
        }
        logHandle = try? FileHandle(forWritingTo: logFileURL)
        _ = try? logHandle?.seekToEnd()
        appendLog("=== Kausal 启动 (\(ISO8601DateFormatter().string(from: Date()))) ===")
    }

    private func sanitizeForLog(_ text: String) -> String {
        var result = text
        if let regex = try? NSRegularExpression(pattern: "http://127\\.0\\.0\\.1:\\d+/\\?token=[A-Za-z0-9_-]+") {
            let range = NSRange(result.startIndex..., in: result)
            result = regex.stringByReplacingMatches(in: result, range: range, withTemplate: "[启动链接已隐藏]")
        }
        return result
    }

    private func appendLog(_ line: String) {
        let clean = sanitizeForLog(line)
        if let data = (clean + "\n").data(using: .utf8) {
            try? logHandle?.write(contentsOf: data)
        }
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            button.title = "Kausal"
            button.toolTip = "Kausal 实证研究工作台"
        }

        let menu = NSMenu()
        statusMenuItem = NSMenuItem(title: "Kausal 正在启动…", action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)
        menu.addItem(NSMenuItem.separator())

        openMenuItem = NSMenuItem(title: "打开 Kausal 工作台", action: #selector(openWorkbenchAction), keyEquivalent: "o")
        openMenuItem.target = self
        openMenuItem.isEnabled = false
        menu.addItem(openMenuItem)

        let logItem = NSMenuItem(title: "查看启动日志", action: #selector(openLogAction), keyEquivalent: "l")
        logItem.target = self
        menu.addItem(logItem)

        menu.addItem(NSMenuItem.separator())
        let quitItem = NSMenuItem(title: "退出 Kausal", action: #selector(quitAction), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
    }

    private func updateStatus(_ text: String, ready: Bool? = nil) {
        DispatchQueue.main.async {
            self.statusMenuItem.title = text
            if let ready = ready {
                self.openMenuItem.isEnabled = ready
            }
        }
    }

    private func startLauncher() {
        guard let resourceURL = Bundle.main.resourceURL else {
            showErrorAndQuit("应用资源目录缺失，请重新安装 Kausal.app。")
            return
        }
        let releaseDir = resourceURL.appendingPathComponent("release", isDirectory: true)
        let bunBin = releaseDir.appendingPathComponent("runtime/bun")
        let cliScript = releaseDir.appendingPathComponent("apps/launcher/cli.js")

        guard FileManager.default.isExecutableFile(atPath: bunBin.path),
              FileManager.default.fileExists(atPath: cliScript.path) else {
            showErrorAndQuit("Kausal 发行包不完整，请重新从 .dmg 安装。")
            return
        }

        let proc = Process()
        proc.executableURL = bunBin
        proc.arguments = ["--no-env-file", cliScript.path, "--no-open"]
        proc.currentDirectoryURL = releaseDir

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty, let chunk = String(data: data, encoding: .utf8) else { return }
            self?.handleOutput(chunk, isError: false)
        }
        errPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty, let chunk = String(data: data, encoding: .utf8) else { return }
            self?.handleOutput(chunk, isError: true)
        }

        proc.terminationHandler = { [weak self] p in
            outPipe.fileHandleForReading.readabilityHandler = nil
            errPipe.fileHandleForReading.readabilityHandler = nil
            guard let self = self, !self.isQuitting else { return }
            let code = p.terminationStatus
            self.appendLog("启动器进程退出，状态码: \(code)")
            DispatchQueue.main.async {
                let detail = self.lastErrorLine.isEmpty ? "退出码 \(code)" : self.lastErrorLine
                self.showErrorAndQuit("Kausal 本地服务未能保持运行：\(detail)\n\n日志位置：\(self.logFileURL.path)")
            }
        }

        do {
            try proc.run()
            childProcess = proc
        } catch {
            showErrorAndQuit("无法启动 Kausal 本地服务：\(error.localizedDescription)")
        }
    }

    private func handleOutput(_ chunk: String, isError: Bool) {
        for rawLine in chunk.components(separatedBy: .newlines) {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }
            appendLog(isError ? "[stderr] \(line)" : "[stdout] \(line)")

            if let range = line.range(of: #"http://127\.0\.0\.1:\d+/\?token=[A-Za-z0-9_-]+"#, options: .regularExpression),
               let url = URL(string: String(line[range])) {
                launchURL = url
                if var comps = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                    comps.query = nil
                    originURL = comps.url
                }
                let portText = url.port.map { ":\($0)" } ?? ""
                updateStatus("Kausal 运行中 (127.0.0.1\(portText))", ready: true)
                if !hasOpenedInitialURL {
                    hasOpenedInitialURL = true
                    DispatchQueue.main.async {
                        NSWorkspace.shared.open(url)
                    }
                }
                continue
            }

            if isError {
                lastErrorLine = sanitizeForLog(line)
            } else if line.contains("正在") {
                updateStatus(String(line.prefix(36)))
            }
        }
    }

    @objc private func openWorkbenchAction() {
        openWorkbench()
    }

    private func openWorkbench() {
        let target = hasOpenedInitialURL ? (originURL ?? launchURL) : (launchURL ?? originURL)
        guard let url = target else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func openLogAction() {
        NSWorkspace.shared.open(logFileURL)
    }

    @objc private func quitAction() {
        isQuitting = true
        stopChildProcess()
        NSApplication.shared.terminate(nil)
    }

    private func stopChildProcess() {
        guard let proc = childProcess, proc.isRunning else { return }
        proc.terminate()
        let deadline = Date().addingTimeInterval(3.0)
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if proc.isRunning {
            kill(proc.processIdentifier, SIGKILL)
        }
    }

    private func showErrorAndQuit(_ message: String) {
        DispatchQueue.main.async {
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Kausal 启动提示"
            alert.informativeText = message
            alert.addButton(withTitle: "打开日志")
            alert.addButton(withTitle: "关闭")
            let response = alert.runModal()
            if response == .alertFirstButtonReturn {
                NSWorkspace.shared.open(self.logFileURL)
            }
            self.isQuitting = true
            NSApplication.shared.terminate(nil)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = KausalAppDelegate()
app.delegate = delegate
app.run()
