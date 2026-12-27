import AppKit
import Darwin
import Foundation
import WebKit

final class KomaAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate, WKScriptMessageHandler {
    private var window: NSWindow!
    private var webView: WKWebView!
    private let preferredPort: Int = {
        if let raw = ProcessInfo.processInfo.environment["KOMA_PORT"],
           let parsed = Int(raw),
           (1024...65535).contains(parsed) {
            return parsed
        }
        return 9000
    }()
    private var activePort: Int = 9000
    private let daemonLock = NSLock()
    private var isEnsuringDaemon: Bool = false
    private var isTerminating: Bool = false
    private var launchingDaemon: Process?
    private var ownedDaemon: Process?
    private var baseURL: URL { URL(string: "http://127.0.0.1:\(activePort)")! }

    func applicationDidFinishLaunching(_ notification: Notification) {
        activePort = preferredPort
        setupMenuBar()
        setupWindow()
        showInlineStatus(title: "STARTING KOMA", detail: "Connecting to local Rust SSH & MCP engine...")
        ensureDaemonAndLoadAsync(forceReload: false)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            window.makeKeyAndOrderFront(nil)
        }
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func applicationWillTerminate(_ notification: Notification) {
        daemonLock.lock()
        isTerminating = true
        let procs = [launchingDaemon, ownedDaemon].compactMap { $0 }
        launchingDaemon = nil
        ownedDaemon = nil
        daemonLock.unlock()

        for proc in procs where proc.isRunning {
            proc.terminate()
            let deadline = Date().addingTimeInterval(2.2)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.05)
            }
            if proc.isRunning {
                Darwin.kill(proc.processIdentifier, SIGKILL)
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "komaHost", (message.body as? String) == "retry" {
            showInlineStatus(title: "STARTING KOMA", detail: "Retrying local Rust SSH & MCP engine...")
            ensureDaemonAndLoadAsync(forceReload: false)
        }
    }

    private func showInlineStatus(title: String, detail: String, showRetry: Bool = false) {
        let retryBtn = showRetry
            ? "<button onclick=\"if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.komaHost){window.webkit.messageHandlers.komaHost.postMessage('retry');}\" style=\"margin-top:16px;padding:8px 18px;border-radius:8px;border:1px solid #D9531E;background:#D9531E;color:#FFF;font-family:ui-monospace,monospace;font-weight:700;cursor:pointer;\">RETRY</button>"
            : ""
        let html = """
        <!doctype html><html><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0B0B0C;color:#F5F5F4;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">
          <div style="text-align:center;max-width:440px;padding:24px;">
            <div style="font-size:13px;font-weight:800;letter-spacing:0.18em;">\(title)</div>
            <div style="font-size:11px;color:#8C8C94;margin-top:8px;line-height:1.6;">\(detail)</div>
            \(retryBtn)
          </div>
        </body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    private enum HealthProbe {
        case komaHealthy
        case komaVersionMismatch
        case foreignServiceOnPort
        case unreachable
    }

    private var expectedVersion: String? {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    }

    private var expectedBuildId: String? {
        Bundle.main.object(forInfoDictionaryKey: "KomaBuildId") as? String
    }

    private func probePort(_ port: Int, timeout: TimeInterval = 1.8) -> HealthProbe {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/health") else { return .unreachable }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = "GET"
        let sem = DispatchSemaphore(value: 0)
        var result: HealthProbe = .unreachable
        URLSession.shared.dataTask(with: req) { [weak self] data, resp, _ in
            defer { sem.signal() }
            guard let http = resp as? HTTPURLResponse else {
                result = .unreachable
                return
            }
            if http.statusCode == 200,
               let data = data,
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               (obj["service"] as? String) == "koma",
               (obj["ok"] as? Bool) == true {
                // P1-21: Verify running daemon matches this app bundle's exact version & build_id
                let remoteVer = obj["version"] as? String
                let remoteBuild = obj["build_id"] as? String
                if let expVer = self?.expectedVersion, !expVer.isEmpty, remoteVer != expVer {
                    result = .komaVersionMismatch
                    return
                }
                if let expBuild = self?.expectedBuildId, !expBuild.isEmpty, remoteBuild != expBuild {
                    result = .komaVersionMismatch
                    return
                }
                result = .komaHealthy
            } else {
                result = .foreignServiceOnPort
            }
        }.resume()
        _ = sem.wait(timeout: .now() + timeout + 0.25)
        return result
    }

    private func terminateProcessBounded(_ proc: Process, waitSec: TimeInterval = 1.6) {
        guard proc.isRunning else { return }
        proc.terminate()
        let deadline = Date().addingTimeInterval(waitSec)
        while proc.isRunning && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if proc.isRunning {
            Darwin.kill(proc.processIdentifier, SIGKILL)
        }
    }

    private func stopStaleBundledDaemons() {
        let pkill = Process()
        pkill.executableURL = URL(fileURLWithPath: "/usr/bin/pkill")
        pkill.arguments = ["-TERM", "-f", "KOMA.app/Contents/MacOS/koma-bin"]
        try? pkill.run()
        pkill.waitUntilExit()
    }

    private func isTcpPortInUse(_ port: Int) -> Bool {
        guard (1...65535).contains(port) else { return false }
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { Darwin.close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(UInt16(port).bigEndian)
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return connected == 0
    }

    private func allocateFreePort() -> Int? {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        defer { Darwin.close(fd) }
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0 else { return nil }
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let got = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &len)
            }
        }
        guard got == 0 else { return nil }
        return Int(UInt16(bigEndian: addr.sin_port))
    }

    private func ensureDaemonAndLoadAsync(forceReload: Bool) {
        daemonLock.lock()
        if isEnsuringDaemon || isTerminating {
            daemonLock.unlock()
            return
        }
        isEnsuringDaemon = true
        daemonLock.unlock()

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            defer {
                self.daemonLock.lock()
                self.isEnsuringDaemon = false
                self.daemonLock.unlock()
            }

            // 1. P1-20: If we already own a running daemon process, give it up to 3 generous probes
            // so a temporary CPU/SSH burst during Cmd+R NEVER spawns a duplicate background engine!
            self.daemonLock.lock()
            let existingOwned = self.ownedDaemon
            self.daemonLock.unlock()

            if let owned = existingOwned, owned.isRunning {
                for _ in 0..<3 {
                    if self.probePort(self.activePort, timeout: 2.0) == .komaHealthy {
                        DispatchQueue.main.async {
                            if forceReload, self.webView.url?.host == "127.0.0.1" {
                                self.webView.reload()
                            } else {
                                self.webView.load(URLRequest(url: self.baseURL))
                            }
                        }
                        return
                    }
                    if !owned.isRunning { break }
                    Thread.sleep(forTimeInterval: 0.2)
                }
                // Owned daemon stopped responding or mismatched — terminate cleanly before respawning
                self.terminateProcessBounded(owned)
                self.daemonLock.lock()
                if self.ownedDaemon === owned { self.ownedDaemon = nil }
                self.daemonLock.unlock()
            }

            // 2. Check current activePort (or preferredPort)
            var initialProbe = self.probePort(self.activePort)
            if initialProbe == .komaVersionMismatch {
                // P1-21: Older KOMA.app daemon is still running after an app upgrade — reclaim port cleanly!
                self.stopStaleBundledDaemons()
                for _ in 0..<25 {
                    if !self.isTcpPortInUse(self.activePort) { break }
                    Thread.sleep(forTimeInterval: 0.08)
                }
                initialProbe = self.probePort(self.activePort, timeout: 0.8)
            }

            if initialProbe == .komaHealthy {
                DispatchQueue.main.async {
                    if forceReload, self.webView.url?.host == "127.0.0.1" {
                        self.webView.reload()
                    } else {
                        self.webView.load(URLRequest(url: self.baseURL))
                    }
                }
                return
            }

            // 3. If preferred port is occupied by another non-KOMA process (or an external stale CLI koma serve), pick an ephemeral free port!
            var targetPort = self.preferredPort
            var prefProbe = self.probePort(targetPort, timeout: 1.2)
            if prefProbe == .komaVersionMismatch {
                self.stopStaleBundledDaemons()
                for _ in 0..<20 {
                    if !self.isTcpPortInUse(targetPort) { break }
                    Thread.sleep(forTimeInterval: 0.08)
                }
                prefProbe = self.probePort(targetPort, timeout: 0.8)
            }
            if prefProbe == .komaHealthy {
                self.activePort = targetPort
                DispatchQueue.main.async { self.webView.load(URLRequest(url: self.baseURL)) }
                return
            }
            if prefProbe == .foreignServiceOnPort || prefProbe == .komaVersionMismatch || self.isTcpPortInUse(targetPort) {
                if let free = self.allocateFreePort() {
                    targetPort = free
                } else {
                    DispatchQueue.main.async {
                        self.showInlineStatus(
                            title: "PORT CONFLICT",
                            detail: "Port \(self.preferredPort) is occupied by another service and no free port could be allocated.",
                            showRetry: true
                        )
                    }
                    return
                }
            }

            // 3. Spawn bundled koma-bin on targetPort
            let binURL = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/koma-bin")
            guard FileManager.default.isExecutableFile(atPath: binURL.path) else {
                DispatchQueue.main.async {
                    self.showInlineStatus(
                        title: "BINARY MISSING",
                        detail: "Bundled koma-bin executable was not found inside KOMA.app.",
                        showRetry: false
                    )
                }
                return
            }

            let logDir = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".koma")
            try? FileManager.default.createDirectory(at: logDir, withIntermediateDirectories: true)
            let logFile = logDir.appendingPathComponent("koma.log")
            // Hard-cap koma.log at 1 MiB so desktop logs can never accumulate unbounded on disk
            if let attrs = try? FileManager.default.attributesOfItem(atPath: logFile.path),
               let size = attrs[.size] as? UInt64,
               size > 1_048_576 {
                try? Data().write(to: logFile, options: .atomic)
            }
            if !FileManager.default.fileExists(atPath: logFile.path) {
                FileManager.default.createFile(atPath: logFile.path, contents: nil)
            }

            let proc = Process()
            proc.executableURL = binURL
            proc.arguments = ["serve", "--host", "127.0.0.1", "--port", "\(targetPort)"]
            if let fh = try? FileHandle(forWritingTo: logFile) {
                fh.seekToEndOfFile()
                proc.standardOutput = fh
                proc.standardError = fh
            }
            proc.standardInput = FileHandle.nullDevice

            do {
                try proc.run()
            } catch {
                DispatchQueue.main.async {
                    self.showInlineStatus(
                        title: "DAEMON LAUNCH FAILED",
                        detail: error.localizedDescription,
                        showRetry: true
                    )
                }
                return
            }

            self.daemonLock.lock()
            if self.isTerminating {
                self.daemonLock.unlock()
                if proc.isRunning { proc.terminate() }
                return
            }
            self.launchingDaemon = proc
            self.daemonLock.unlock()

            var ready = false
            for _ in 0..<30 {
                if !proc.isRunning { break }
                if self.probePort(targetPort) == .komaHealthy {
                    ready = true
                    break
                }
                Thread.sleep(forTimeInterval: 0.1)
            }

            self.daemonLock.lock()
            let terminatingNow = self.isTerminating
            var displacedOld: Process? = nil
            if ready && !terminatingNow {
                if let old = self.ownedDaemon, old !== proc {
                    displacedOld = old
                }
                self.ownedDaemon = proc
            }
            self.launchingDaemon = nil
            self.daemonLock.unlock()

            if let old = displacedOld {
                self.terminateProcessBounded(old)
            }

            if terminatingNow {
                if proc.isRunning { proc.terminate() }
                return
            }

            DispatchQueue.main.async {
                if ready {
                    self.activePort = targetPort
                    self.window.title = targetPort == 9000 ? "KOMA" : "KOMA (:\(targetPort))"
                    self.webView.load(URLRequest(url: self.baseURL))
                } else {
                    if proc.isRunning { proc.terminate() }
                    self.showInlineStatus(
                        title: "ENGINE STARTUP FAILED",
                        detail: "koma-bin failed to pass health verification on 127.0.0.1:\(targetPort). Inspect ~/.koma/koma.log.",
                        showRetry: true
                    )
                }
            }
        }
    }

    private func setupWindow() {
        let config = WKWebViewConfiguration()
        config.preferences.javaScriptCanOpenWindowsAutomatically = true
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.userContentController.add(self, name: "komaHost")

        webView = WKWebView(frame: .zero, configuration: config)
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = false

        let frame = NSRect(x: 0, y: 0, width: 1320, height: 840)
        window = NSWindow(
            contentRect: frame,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "KOMA"
        window.minSize = NSSize(width: 980, height: 640)
        window.contentView = webView
        window.delegate = self
        window.setFrameAutosaveName("KomaMainWindow")
        if !window.setFrameUsingName("KomaMainWindow") {
            window.center()
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func reloadPage() {
        ensureDaemonAndLoadAsync(forceReload: true)
    }

    @objc private func openInBrowser() {
        NSWorkspace.shared.open(baseURL)
    }

    private func setupMenuBar() {
        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "Open in Default Browser", action: #selector(openInBrowser), keyEquivalent: "O")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide KOMA", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit KOMA", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        let editItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = editMenu
        mainMenu.addItem(editItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")
        viewMenu.addItem(withTitle: "Reload", action: #selector(reloadPage), keyEquivalent: "r")
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        let winItem = NSMenuItem()
        let winMenu = NSMenu(title: "Window")
        winMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        winItem.submenu = winMenu
        mainMenu.addItem(winItem)

        NSApp.mainMenu = mainMenu
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        let disp = (navigationResponse.response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Disposition") ?? ""
        if !navigationResponse.canShowMIMEType
            || navigationResponse.response.mimeType == "application/octet-stream"
            || disp.lowercased().contains("attachment") {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let downloads = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser
        let baseDest = downloads.appendingPathComponent(suggestedFilename)
        if !FileManager.default.fileExists(atPath: baseDest.path) {
            completionHandler(baseDest)
            return
        }
        let stem = baseDest.deletingPathExtension().lastPathComponent
        let ext = baseDest.pathExtension
        var counter = 1
        while true {
            let candidateName = ext.isEmpty ? "\(stem) (\(counter))" : "\(stem) (\(counter)).\(ext)"
            let candidate = downloads.appendingPathComponent(candidateName)
            if !FileManager.default.fileExists(atPath: candidate.path) {
                completionHandler(candidate)
                return
            }
            counter += 1
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        DispatchQueue.main.async { [weak self] in
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Download Failed"
            alert.informativeText = error.localizedDescription
            if let win = self?.window {
                alert.beginSheetModal(for: win, completionHandler: nil)
            } else {
                alert.runModal()
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = KomaAppDelegate()
app.delegate = delegate
app.run()
