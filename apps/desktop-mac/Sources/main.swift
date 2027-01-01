import Cocoa
import WebKit

// MYEV Media for macOS: a native window onto the MYEV Media web app.
// See README.md for what it does and does not do.

final class AppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var server = ServerSetting.current
    /// Set when a "Connect" flow was handed to the browser, so the page is
    /// refreshed once when the user returns.
    private var refreshOnReturn = false
    private let selfTest = SelfTest.fromArguments()
    /// Path of the page shown before the current one (same server only).
    private var previousPath: String?
    /// Set by *Switch Workspace* so the picker is shown once, not skipped.
    private var pickerRequested = false
    private var urlObservation: NSKeyValueObservation?

    // MARK: Lifecycle

    func applicationDidFinishLaunching(_ notification: Notification) {
        let configuration = WKWebViewConfiguration()
        // The default store is persistent: the session cookies survive a
        // relaunch, so the user stays signed in like in a browser.
        configuration.websiteDataStore = .default()
        configuration.applicationNameForUserAgent = "MYEVMediaMac/\(Self.version)"

        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        // The web app moves between pages without full page loads, so the
        // URL itself is observed rather than relying on navigation callbacks.
        urlObservation = webView.observe(\.url, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.urlDidChange() }
        }

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "MYEV Media"
        window.minSize = NSSize(width: 900, height: 600)
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("MainWindow")
        window.isReleasedWhenClosed = false

        NSApp.mainMenu = buildMenu()
        loadHome()

        if selfTest == nil {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        } else {
            // Rendered off-screen-equivalent: shown without stealing focus.
            window.orderBack(nil)
        }
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        guard refreshOnReturn else { return }
        refreshOnReturn = false
        webView.reload()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag { window.makeKeyAndOrderFront(nil) }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    private static var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    }

    // MARK: Loading

    private func loadHome() {
        webView.load(URLRequest(url: server))
    }

    /// Remembers the workspace in use and skips the workspace picker when
    /// it is reached from sign-in or launch. See `WorkspaceMemory`.
    private func urlDidChange() {
        guard selfTest == nil, let url = webView.url, NavigationPolicy.isSameOrigin(url, server) else { return }
        let path = url.path
        guard path != previousPath else { return }
        defer { previousPath = path }

        if let id = WorkspaceMemory.workspaceId(inPath: path) {
            WorkspaceMemory.remember(id, server: server)
            pickerRequested = false
            return
        }
        let remembered = WorkspaceMemory.remembered(server: server)
        if WorkspaceMemory.shouldAutoOpen(path: path, previousPath: previousPath, remembered: remembered, pickerRequested: pickerRequested),
           let id = remembered, let target = WorkspaceMemory.url(for: id, server: server) {
            webView.load(URLRequest(url: target))
        }
    }

    private func openInBrowser(_ url: URL) {
        if NavigationPolicy.isAccountLinkingHost(url) { refreshOnReturn = true }
        NSWorkspace.shared.open(url)
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { return decisionHandler(.cancel) }
        // Sub-frames are left to the page's own policy; the rule below is
        // about where the WINDOW may go.
        guard navigationAction.targetFrame?.isMainFrame ?? true else { return decisionHandler(.allow) }

        switch NavigationPolicy.target(for: url, server: server) {
        case .inApp:
            decisionHandler(.allow)
        case .systemBrowser:
            decisionHandler(.cancel)
            openInBrowser(url)
        case .blocked:
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        selfTest?.pageDidFinish(webView: webView, window: window)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsError = error as NSError
        // A navigation this app itself cancelled (handed to the browser).
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 { return }
        if let selfTest { selfTest.fail("load failed: \(nsError.localizedDescription)") }
        showOffline(reason: nsError.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    private func showOffline(reason: String) {
        let host = server.host ?? server.absoluteString
        let html = """
        <!doctype html><meta charset="utf-8">
        <style>
          body{font:15px -apple-system,sans-serif;display:flex;min-height:100vh;margin:0;align-items:center;justify-content:center;background:#f6f7f9;color:#1c1e21}
          main{max-width:420px;text-align:center;padding:24px}
          h1{font-size:20px;margin:0 0 8px} p{color:#5b6068;line-height:1.5}
          @media (prefers-color-scheme: dark){body{background:#17181a;color:#eceef1} p{color:#a3a8b0}}
        </style>
        <main><h1>Can’t reach MYEV Media</h1>
        <p>\(Self.escape(host)) did not respond. Check your internet connection, then choose View → Reload (⌘R).</p>
        <p style="font-size:12px">\(Self.escape(reason))</p></main>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    private static func escape(_ text: String) -> String {
        text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    }

    // MARK: WKUIDelegate

    /// `target="_blank"` and `window.open`: never a second window. Same
    /// origin loads here; anything else goes to the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = navigationAction.request.url else { return nil }
        switch NavigationPolicy.target(for: url, server: server) {
        case .inApp: webView.load(navigationAction.request)
        case .systemBrowser: openInBrowser(url)
        case .blocked: break
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    /// `<input type="file">` (media uploads).
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }

    // MARK: Menu actions

    @objc private func reloadPage(_ sender: Any?) {
        if webView.url == nil || webView.url?.scheme == "about" { loadHome() } else { webView.reload() }
    }

    /// The workspace in use, or the server's first page if none is known yet.
    @objc private func goHome(_ sender: Any?) {
        if let id = WorkspaceMemory.remembered(server: server), let url = WorkspaceMemory.url(for: id, server: server) {
            webView.load(URLRequest(url: url))
        } else {
            loadHome()
        }
    }

    @objc private func switchWorkspace(_ sender: Any?) {
        pickerRequested = true
        if let url = URL(string: WorkspaceMemory.pickerPath, relativeTo: server) { webView.load(URLRequest(url: url.absoluteURL)) }
    }
    @objc private func goBack(_ sender: Any?) { webView.goBack() }
    @objc private func goForward(_ sender: Any?) { webView.goForward() }

    @objc private func openCurrentPageInBrowser(_ sender: Any?) {
        if let url = webView.url, url.scheme == "https" || url.scheme == "http" { NSWorkspace.shared.open(url) }
    }

    @objc private func changeServer(_ sender: Any?) {
        let alert = NSAlert()
        alert.messageText = "MYEV Media server"
        alert.informativeText = "The address this app opens. Changing it signs you in separately on the new server."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = server.absoluteString
        field.placeholderString = ServerSetting.fallback.absoluteString
        alert.accessoryView = field
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { [weak self] response in
            guard let self, response == .alertFirstButtonReturn else { return }
            guard let url = ServerSetting.validated(field.stringValue) else {
                let invalid = NSAlert()
                invalid.messageText = "That is not a valid server address"
                invalid.informativeText = "Use a plain https address such as \(ServerSetting.fallback.absoluteString)."
                invalid.beginSheetModal(for: self.window)
                return
            }
            UserDefaults.standard.set(url.absoluteString, forKey: ServerSetting.defaultsKey)
            self.server = url
            self.previousPath = nil
            self.loadHome()
        }
    }

    // MARK: Menu

    private func buildMenu() -> NSMenu {
        let main = NSMenu()

        let app = NSMenu()
        app.addItem(withTitle: "About MYEV Media", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(item("Server…", #selector(changeServer(_:)), ","))
        app.addItem(.separator())
        app.addItem(withTitle: "Hide MYEV Media", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = app.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        app.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit MYEV Media", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        main.addItem(submenu(app, title: "MYEV Media"))

        // Without an Edit menu, ⌘C/⌘V/⌘A do nothing in web form fields.
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        main.addItem(submenu(edit, title: "Edit"))

        let view = NSMenu(title: "View")
        view.addItem(item("Reload", #selector(reloadPage(_:)), "r"))
        view.addItem(item("Home", #selector(goHome(_:)), "H"))
        view.addItem(item("Switch Workspace…", #selector(switchWorkspace(_:)), ""))
        view.addItem(.separator())
        view.addItem(item("Back", #selector(goBack(_:)), "["))
        view.addItem(item("Forward", #selector(goForward(_:)), "]"))
        view.addItem(.separator())
        view.addItem(item("Open This Page in Browser", #selector(openCurrentPageInBrowser(_:)), ""))
        main.addItem(submenu(view, title: "View"))

        let windowMenu = NSMenu(title: "Window")
        windowMenu.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        main.addItem(submenu(windowMenu, title: "Window"))
        NSApp.windowsMenu = windowMenu

        return main
    }

    private func item(_ title: String, _ action: Selector, _ key: String) -> NSMenuItem {
        let menuItem = NSMenuItem(title: title, action: action, keyEquivalent: key)
        menuItem.target = self
        return menuItem
    }

    private func submenu(_ menu: NSMenu, title: String) -> NSMenuItem {
        let holder = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        holder.submenu = menu
        return holder
    }
}

let application = NSApplication.shared
let delegate = AppDelegate()
application.delegate = delegate
application.setActivationPolicy(.regular)
application.run()
