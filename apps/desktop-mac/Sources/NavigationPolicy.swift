import Foundation

/// Where a navigation may happen.
enum NavigationTarget: Equatable {
    /// Inside the app's own web view.
    case inApp
    /// Handed to the user's default browser.
    case systemBrowser
    /// Refused outright.
    case blocked
}

/// The single rule deciding what the web view is allowed to load.
///
/// The app is a window onto ONE origin: the MYEV Media server. Keeping the
/// web view on that origin is what makes the existing session design work
/// unchanged: the httpOnly `SameSite=Lax` cookies belong to it, and the
/// web app's own fetches carry its real `Origin`, so the server's
/// same-origin check on state-changing requests passes exactly as it does
/// in a browser.
///
/// Everything else goes to the system browser. That is required, not just
/// tidy, for the OAuth "Connect" flows: Google refuses sign-in inside
/// embedded web views, and the user's Google/Meta sessions and password
/// manager live in their real browser. The link is still completed by the
/// server (its callback binds the account from the signed `state`, not
/// from a browser session), so the app only has to refresh afterwards.
enum NavigationPolicy {
    static func target(for url: URL, server: URL) -> NavigationTarget {
        guard let scheme = url.scheme?.lowercased() else { return .blocked }
        switch scheme {
        case "about", "blob":
            return .inApp
        case "mailto":
            return .systemBrowser
        case "https", "http":
            break
        default:
            // file:, javascript:, data:, custom schemes: nothing the web
            // app needs, and nothing a page should be able to trigger.
            return .blocked
        }
        return isSameOrigin(url, server) ? .inApp : .systemBrowser
    }

    /// Scheme, host and port must all match, so `http://` can never stand
    /// in for an `https://` server and a look-alike host never qualifies.
    static func isSameOrigin(_ a: URL, _ b: URL) -> Bool {
        guard let sa = a.scheme?.lowercased(), let sb = b.scheme?.lowercased(), sa == sb else { return false }
        guard let ha = a.host?.lowercased(), let hb = b.host?.lowercased(), ha == hb else { return false }
        return effectivePort(a) == effectivePort(b)
    }

    private static func effectivePort(_ url: URL) -> Int {
        if let port = url.port { return port }
        return url.scheme?.lowercased() == "http" ? 80 : 443
    }

    /// True for the provider consent pages the "Connect" buttons lead to.
    /// Used only to know that an account list refresh is worth doing when
    /// the user comes back to the app.
    static func isAccountLinkingHost(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        let suffixes = ["accounts.google.com", "facebook.com", "instagram.com"]
        return suffixes.contains { host == $0 || host.hasSuffix("." + $0) }
    }
}

/// The server the app talks to. Stored as a setting so moving from
/// staging to production later needs no rebuild.
enum ServerSetting {
    static let defaultsKey = "ServerURL"
    static let fallback = URL(string: "https://staging.myevmedia.com")!

    static var current: URL {
        if let raw = UserDefaults.standard.string(forKey: defaultsKey), let url = validated(raw) { return url }
        return fallback
    }

    /// Accepts only a bare https origin (http allowed for localhost
    /// development). Anything with credentials, a path, a query or a
    /// fragment is rejected rather than silently trimmed.
    static func validated(_ raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(), !host.isEmpty,
              components.user == nil, components.password == nil,
              components.query == nil, components.fragment == nil,
              components.path.isEmpty || components.path == "/"
        else { return nil }
        let isLocal = host == "localhost" || host == "127.0.0.1" || host.hasSuffix(".localhost")
        guard scheme == "https" || (scheme == "http" && isLocal) else { return nil }
        var origin = URLComponents()
        origin.scheme = scheme
        origin.host = host
        origin.port = components.port
        return origin.url
    }
}

/// Opens the workspace the user last worked in instead of stopping at the
/// workspace picker after every sign-in or launch.
///
/// The web app sends a signed-in user to `/workspaces`, a list to choose
/// from. For someone who always works in the same workspace that is one
/// wasted click per session, so the app remembers the last workspace it
/// saw (per server) and goes straight there. Choosing the picker on
/// purpose (from inside a workspace, or *View → Switch Workspace*) still
/// shows it.
enum WorkspaceMemory {
    static let pickerPath = "/workspaces"

    /// The workspace id in `/workspaces/<id>` or `/workspaces/<id>/...`.
    /// Only plain URL-safe segments are accepted, so a remembered value
    /// can never smuggle a path or query into the URL built from it.
    static func workspaceId(inPath path: String) -> String? {
        let parts = path.split(separator: "/", omittingEmptySubsequences: true)
        guard parts.count >= 2, parts[0] == "workspaces" else { return nil }
        let id = String(parts[1])
        return isSafeId(id) ? id : nil
    }

    static func isSafeId(_ id: String) -> Bool {
        !id.isEmpty && id.count <= 128 && id.unicodeScalars.allSatisfy {
            CharacterSet.alphanumerics.contains($0) && $0.isASCII || $0 == "-" || $0 == "_"
        }
    }

    static func isPicker(_ path: String) -> Bool {
        path == pickerPath || path == pickerPath + "/"
    }

    /// Whether arriving at `path` should be replaced by the remembered
    /// workspace. Only when the picker was reached from OUTSIDE a
    /// workspace (launch, sign-in): reaching it from inside one, or
    /// reloading it, is the user asking for the picker.
    static func shouldAutoOpen(path: String, previousPath: String?, remembered: String?, pickerRequested: Bool) -> Bool {
        guard isPicker(path), remembered != nil, !pickerRequested else { return false }
        guard let previousPath else { return true }
        if isPicker(previousPath) { return false }
        return workspaceId(inPath: previousPath) == nil
    }

    static func defaultsKey(server: URL) -> String { "LastWorkspace:" + server.absoluteString }

    static func remembered(server: URL) -> String? {
        guard let id = UserDefaults.standard.string(forKey: defaultsKey(server: server)), isSafeId(id) else { return nil }
        return id
    }

    static func remember(_ id: String, server: URL) {
        UserDefaults.standard.set(id, forKey: defaultsKey(server: server))
    }

    static func url(for id: String, server: URL) -> URL? {
        guard isSafeId(id) else { return nil }
        return URL(string: pickerPath + "/" + id, relativeTo: server)?.absoluteURL
    }
}
