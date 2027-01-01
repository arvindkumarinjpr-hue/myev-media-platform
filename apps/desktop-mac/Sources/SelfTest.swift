import Cocoa
import WebKit

/// `--self-test <output-dir>`: a smoke test that needs no account.
///
/// Checks the navigation rule against fixed cases, loads the server's
/// first page, writes `result.json` and a `page.png` snapshot of what the
/// web view rendered, then exits 0 (pass) or 1 (fail). It signs in to
/// nothing and changes nothing on the server.
final class SelfTest {
    private let outputDirectory: URL
    private var finished = false

    static func fromArguments() -> SelfTest? {
        let arguments = CommandLine.arguments
        guard let index = arguments.firstIndex(of: "--self-test"), index + 1 < arguments.count else { return nil }
        return SelfTest(outputDirectory: URL(fileURLWithPath: arguments[index + 1], isDirectory: true))
    }

    private init(outputDirectory: URL) {
        self.outputDirectory = outputDirectory
        try? FileManager.default.createDirectory(at: outputDirectory, withIntermediateDirectories: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 45) { [weak self] in self?.fail("timed out after 45s") }
    }

    /// Returns the failures; empty means every case held.
    static func policyFailures() -> [String] {
        let server = URL(string: "https://staging.myevmedia.com")!
        let cases: [(String, NavigationTarget)] = [
            ("https://staging.myevmedia.com/login", .inApp),
            ("https://staging.myevmedia.com/workspaces/abc/publishing/accounts?connected=youtube", .inApp),
            ("https://STAGING.myevmedia.com/", .inApp),
            ("about:blank", .inApp),
            ("https://accounts.google.com/o/oauth2/v2/auth?client_id=x", .systemBrowser),
            ("https://www.facebook.com/v19.0/dialog/oauth", .systemBrowser),
            ("https://myevmedia.com/", .systemBrowser),
            ("https://staging.myevmedia.com.evil.example/login", .systemBrowser),
            ("https://evil.example/staging.myevmedia.com", .systemBrowser),
            ("http://staging.myevmedia.com/login", .systemBrowser),
            ("https://staging.myevmedia.com:8443/login", .systemBrowser),
            ("https://user@evil.example/", .systemBrowser),
            ("mailto:someone@example.com", .systemBrowser),
            ("javascript:alert(1)", .blocked),
            ("file:///etc/passwd", .blocked),
            ("data:text/html,<h1>x</h1>", .blocked),
            ("myevmedia://anything", .blocked),
        ]
        var failures: [String] = []
        for (raw, expected) in cases {
            guard let url = URL(string: raw) else { failures.append("unparseable case \(raw)"); continue }
            let actual = NavigationPolicy.target(for: url, server: server)
            if actual != expected { failures.append("\(raw): expected \(expected), got \(actual)") }
        }
        let serverCases: [(String, String?)] = [
            ("https://staging.myevmedia.com", "https://staging.myevmedia.com"),
            (" https://app.myevmedia.com/ ", "https://app.myevmedia.com"),
            ("http://localhost:3400", "http://localhost:3400"),
            ("http://staging.myevmedia.com", nil),
            ("https://user:pw@staging.myevmedia.com", nil),
            ("https://staging.myevmedia.com/login", nil),
            ("https://staging.myevmedia.com?x=1", nil),
            ("javascript:alert(1)", nil),
            ("", nil),
        ]
        for (raw, expected) in serverCases {
            let actual = ServerSetting.validated(raw)?.absoluteString
            if actual != expected { failures.append("server \(raw.debugDescription): expected \(expected ?? "nil"), got \(actual ?? "nil")") }
        }
        // (path, previous path, remembered workspace, picker requested) -> auto-open?
        let workspaceCases: [(String, String?, String?, Bool, Bool)] = [
            ("/workspaces", nil, "ws-1", false, true),          // launch
            ("/workspaces", "/login", "ws-1", false, true),     // after sign-in
            ("/workspaces/", "/", "ws-1", false, true),
            ("/workspaces", "/login", nil, false, false),       // nothing remembered yet
            ("/workspaces", "/workspaces/ws-1/blog", "ws-1", false, false), // left a workspace on purpose
            ("/workspaces", "/workspaces", "ws-1", false, false),
            ("/workspaces", "/login", "ws-1", true, false),     // Switch Workspace
            ("/login", nil, "ws-1", false, false),
            ("/workspaces/ws-2", "/login", "ws-1", false, false),
        ]
        for (path, previous, remembered, requested, expected) in workspaceCases {
            let actual = WorkspaceMemory.shouldAutoOpen(path: path, previousPath: previous, remembered: remembered, pickerRequested: requested)
            if actual != expected { failures.append("auto-open \(path) from \(previous ?? "nil"): expected \(expected), got \(actual)") }
        }
        let idCases: [(String, String?)] = [
            ("/workspaces/ws-1", "ws-1"), ("/workspaces/ws_1/publishing/accounts", "ws_1"),
            ("/workspaces", nil), ("/login", nil), ("/workspaces/a b", nil), ("/workspaces/..", nil), ("/workspaces/a%2Fb", nil),
        ]
        for (path, expected) in idCases {
            let actual = WorkspaceMemory.workspaceId(inPath: path)
            if actual != expected { failures.append("workspace id of \(path): expected \(expected ?? "nil"), got \(actual ?? "nil")") }
        }
        if WorkspaceMemory.url(for: "ws-1", server: server)?.absoluteString != "https://staging.myevmedia.com/workspaces/ws-1" { failures.append("workspace url wrong") }
        if WorkspaceMemory.url(for: "../login?x=1", server: server) != nil { failures.append("unsafe workspace id accepted") }
        if !NavigationPolicy.isAccountLinkingHost(URL(string: "https://accounts.google.com/x")!) { failures.append("google not treated as linking host") }
        if NavigationPolicy.isAccountLinkingHost(URL(string: "https://notfacebook.com/x")!) { failures.append("look-alike treated as linking host") }
        return failures
    }

    func pageDidFinish(webView: WKWebView, window: NSWindow) {
        guard !finished else { return }
        // Give client-side rendering a moment before looking at the page.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
            self?.inspect(webView: webView)
        }
    }

    private func inspect(webView: WKWebView) {
        let script = """
        JSON.stringify({
          title: document.title,
          path: location.pathname,
          origin: location.origin,
          hasPasswordField: !!document.querySelector('input[type=password]'),
          hasEmailField: !!document.querySelector('input[type=email], input[name=email]'),
          userAgent: navigator.userAgent
        })
        """
        webView.evaluateJavaScript(script) { [weak self] value, error in
            guard let self else { return }
            guard let json = value as? String, let data = json.data(using: .utf8),
                  var page = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            else { return self.fail("could not read the page: \(error?.localizedDescription ?? "no result")") }

            webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
                // Names only: cookie values are session secrets.
                page["cookieNames"] = cookies.map(\.name).sorted()
                let snapshot = WKSnapshotConfiguration()
                webView.takeSnapshot(with: snapshot) { image, _ in
                    if let image, let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
                       let png = bitmap.representation(using: .png, properties: [:]) {
                        try? png.write(to: self.outputDirectory.appendingPathComponent("page.png"))
                    }
                    let policyFailures = Self.policyFailures()
                    let expectedOrigin = ServerSetting.current.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                    var failures = policyFailures
                    if (page["origin"] as? String) != expectedOrigin { failures.append("page origin is \(page["origin"] ?? "nil"), expected \(expectedOrigin)") }
                    self.finish(page: page, failures: failures)
                }
            }
        }
    }

    func fail(_ reason: String) {
        finish(page: [:], failures: [reason] + Self.policyFailures())
    }

    private func finish(page: [String: Any], failures: [String]) {
        guard !finished else { return }
        finished = true
        let result: [String: Any] = ["passed": failures.isEmpty, "failures": failures, "page": page, "server": ServerSetting.current.absoluteString]
        if let data = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: outputDirectory.appendingPathComponent("result.json"))
        }
        exit(failures.isEmpty ? 0 : 1)
    }
}
