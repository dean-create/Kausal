import Cocoa
import Foundation

final class KausalAppDelegate: NSObject, NSApplicationDelegate {
    private let stateQueue = DispatchQueue(label: "io.kausal.launcher.state")
    private var statusItem: NSStatusItem!
    private var statusMenuItem: NSMenuItem!
    private var openMenuItem: NSMenuItem!
    private var repairMenuItem: NSMenuItem!
    private var childProcess: Process?
    private var launchURL: URL?
    private var originURL: URL?
    private var hasOpenedInitialURL = false
    private var isQuitting = false
    private var isRepairing = false
    private var lastErrorLine = ""
    private var stdoutBuffer = Data()
    private var stderrBuffer = Data()
    private var logHandle: FileHandle?
    private var logFileURL: URL!

    private static let maxLineBufferBytes = 64 * 1024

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
        stateQueue.sync {
            self.isQuitting = true
        }
        stopChildProcess()
        stateQueue.sync {
            try? self.logHandle?.close()
            self.logHandle = nil
        }
    }

    private func setupLogFile() {
        let logsDir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Logs/Kausal", isDirectory: true)
        try? FileManager.default.createDirectory(at: logsDir, withIntermediateDirectories: true)
        logFileURL = logsDir.appendingPathComponent("launcher.log")
        if !FileManager.default.fileExists(atPath: logFileURL.path) {
            FileManager.default.createFile(atPath: logFileURL.path, contents: nil)
        }
        let handle = try? FileHandle(forWritingTo: logFileURL)
        _ = try? handle?.seekToEnd()
        stateQueue.sync {
            self.logHandle = handle
            self.appendLogOnQueue("=== Kausal 启动 (\(ISO8601DateFormatter().string(from: Date()))) ===")
        }
    }

    private func sanitizeForLog(_ text: String) -> String {
        var result = text
        if let regex = try? NSRegularExpression(pattern: "http://127\\.0\\.0\\.1:\\d+/\\?token=[A-Za-z0-9_-]+") {
            let range = NSRange(result.startIndex..., in: result)
            result = regex.stringByReplacingMatches(in: result, range: range, withTemplate: "[启动链接已隐藏]")
        }
        return result
    }

    private func appendLogOnQueue(_ line: String) {
        let clean = sanitizeForLog(line)
        if let data = (clean + "\n").data(using: .utf8) {
            try? logHandle?.write(contentsOf: data)
        }
    }

    private func resolveBundledLauncher() -> (releaseDir: URL, bunBin: URL, cliScript: URL)? {
        guard let resourceURL = Bundle.main.resourceURL else { return nil }
        let releaseDir = resourceURL.appendingPathComponent("release", isDirectory: true)
        let bunBin = releaseDir.appendingPathComponent("runtime/bun")
        let cliScript = releaseDir.appendingPathComponent("apps/launcher/cli.js")
        guard FileManager.default.isExecutableFile(atPath: bunBin.path),
              FileManager.default.fileExists(atPath: cliScript.path) else {
            return nil
        }
        return (releaseDir, bunBin, cliScript)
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

        repairMenuItem = NSMenuItem(title: "修复启动锁", action: #selector(repairLocksAction), keyEquivalent: "")
        repairMenuItem.target = self
        menu.addItem(repairMenuItem)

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
        guard let bundled = resolveBundledLauncher() else {
            showErrorAndQuit("Kausal 发行包不完整，请重新从 .dmg 安装。")
            return
        }

        let proc = Process()
        proc.executableURL = bundled.bunBin
        proc.arguments = ["--no-env-file", bundled.cliScript.path, "--no-open"]
        proc.currentDirectoryURL = bundled.releaseDir

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                self?.stateQueue.async {
                    self?.flushPipeBufferOnQueue(isError: false)
                }
                return
            }
            self?.stateQueue.async {
                self?.consumePipeDataOnQueue(data, isError: false)
            }
        }
        errPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty {
                handle.readabilityHandler = nil
                self?.stateQueue.async {
                    self?.flushPipeBufferOnQueue(isError: true)
                }
                return
            }
            self?.stateQueue.async {
                self?.consumePipeDataOnQueue(data, isError: true)
            }
        }

        proc.terminationHandler = { [weak self] p in
            outPipe.fileHandleForReading.readabilityHandler = nil
            errPipe.fileHandleForReading.readabilityHandler = nil
            guard let self = self else { return }
            let code = p.terminationStatus
            self.stateQueue.async {
                self.flushPipeBufferOnQueue(isError: false)
                self.flushPipeBufferOnQueue(isError: true)
                if self.isQuitting { return }
                self.appendLogOnQueue("启动器进程退出，状态码: \(code)")
                let detail = self.lastErrorLine.isEmpty ? "退出码 \(code)" : self.lastErrorLine
                DispatchQueue.main.async {
                    self.showErrorAndQuit("Kausal 本地服务未能保持运行：\(detail)\n\n日志位置：\(self.logFileURL.path)")
                }
            }
        }

        do {
            try proc.run()
            childProcess = proc
        } catch {
            showErrorAndQuit("无法启动 Kausal 本地服务：\(error.localizedDescription)")
        }
    }

    private func consumePipeDataOnQueue(_ data: Data, isError: Bool) {
        if isError {
            stderrBuffer.append(data)
            drainCompleteLinesOnQueue(&stderrBuffer, isError: true)
        } else {
            stdoutBuffer.append(data)
            drainCompleteLinesOnQueue(&stdoutBuffer, isError: false)
        }
    }

    private func drainCompleteLinesOnQueue(_ buffer: inout Data, isError: Bool) {
        let newline: UInt8 = 0x0A
        while let idx = buffer.firstIndex(of: newline) {
            let lineData = buffer[buffer.startIndex..<idx]
            buffer.removeSubrange(buffer.startIndex...idx)
            let rawLine = String(decoding: lineData, as: UTF8.self)
            handleLineOnQueue(rawLine, isError: isError)
        }
        if buffer.count > Self.maxLineBufferBytes {
            let rawLine = String(decoding: buffer, as: UTF8.self)
            buffer.removeAll(keepingCapacity: true)
            handleLineOnQueue(rawLine, isError: isError)
        }
    }

    private func flushPipeBufferOnQueue(isError: Bool) {
        if isError {
            guard !stderrBuffer.isEmpty else { return }
            let remaining = stderrBuffer
            stderrBuffer.removeAll(keepingCapacity: false)
            handleLineOnQueue(String(decoding: remaining, as: UTF8.self), isError: true)
        } else {
            guard !stdoutBuffer.isEmpty else { return }
            let remaining = stdoutBuffer
            stdoutBuffer.removeAll(keepingCapacity: false)
            handleLineOnQueue(String(decoding: remaining, as: UTF8.self), isError: false)
        }
    }

    private func handleLineOnQueue(_ rawLine: String, isError: Bool) {
        let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if line.isEmpty { return }
        appendLogOnQueue(isError ? "[stderr] \(line)" : "[stdout] \(line)")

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
            return
        }

        if isError {
            lastErrorLine = sanitizeForLog(line)
        } else if line.contains("正在") {
            updateStatus(String(line.prefix(36)))
        }
    }

    @objc private func openWorkbenchAction() {
        openWorkbench()
    }

    private func openWorkbench() {
        let target: URL? = stateQueue.sync {
            hasOpenedInitialURL ? (originURL ?? launchURL) : (launchURL ?? originURL)
        }
        guard let url = target else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func repairLocksAction() {
        guard !isRepairing else { return }
        guard let bundled = resolveBundledLauncher() else {
            showInfoAlert(title: "修复启动锁", message: "Kausal 发行包不完整，无法执行修复。", isWarning: true)
            return
        }
        isRepairing = true
        repairMenuItem.isEnabled = false
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let proc = Process()
            proc.executableURL = bundled.bunBin
            proc.arguments = ["--no-env-file", bundled.cliScript.path, "repair"]
            proc.currentDirectoryURL = bundled.releaseDir
            let outPipe = Pipe()
            let errPipe = Pipe()
            proc.standardOutput = outPipe
            proc.standardError = errPipe

            var ok = false
            var outputText = ""
            do {
                try proc.run()
                let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
                let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
                proc.waitUntilExit()
                let stdout = String(decoding: outData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                let stderr = String(decoding: errData, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
                ok = (proc.terminationStatus == 0)
                outputText = ok ? (stdout.isEmpty ? "启动锁检查完成。" : stdout) : (stderr.isEmpty ? "修复失败（退出码 \(proc.terminationStatus)）" : stderr)
            } catch {
                outputText = "无法执行修复：\(error.localizedDescription)"
            }

            let sanitized = self.sanitizeForLog(outputText)
            self.stateQueue.async {
                self.appendLogOnQueue("[repair] \(sanitized)")
            }
            DispatchQueue.main.async {
                self.isRepairing = false
                self.repairMenuItem.isEnabled = true
                self.showInfoAlert(title: "修复启动锁", message: sanitized, isWarning: !ok)
            }
        }
    }

    @objc private func openLogAction() {
        NSWorkspace.shared.open(logFileURL)
    }

    @objc private func quitAction() {
        stateQueue.sync {
            self.isQuitting = true
        }
        stopChildProcess()
        NSApplication.shared.terminate(nil)
    }

    private func stopChildProcess() {
        guard let proc = childProcess, proc.isRunning else { return }
        proc.terminate()
        let deadline = Date().addingTimeInterval(6.5)
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if proc.isRunning {
            kill(proc.processIdentifier, SIGKILL)
        }
    }

    private func showInfoAlert(title: String, message: String, isWarning: Bool) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = isWarning ? .warning : .informational
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        alert.runModal()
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
            self.stateQueue.sync {
                self.isQuitting = true
            }
            NSApplication.shared.terminate(nil)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = KausalAppDelegate()
app.delegate = delegate
app.run()
