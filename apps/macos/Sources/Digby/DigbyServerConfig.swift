import Foundation

/// Runtime-configurable server origin for Digby macOS Desktop (SOTA Phase 3B).
///
/// Lets self-hosters download a signed GitHub Release `Digby.dmg` and point it
/// at their own Digby instance (via `Digby → Change Server…`, `UserDefaults`,
/// or `DIGBY_SERVER_URL`) without editing Swift sources or re-signing the app.
///
/// Defaults cleanly to `https://digby.ai` when unset. Only `https://` URLs or
/// loopback `http://localhost` / `http://127.0.0.1` URLs are accepted.
final class DigbyServerConfig {
    static let shared = DigbyServerConfig()
    static let defaultOriginString = "https://digby.ai"
    private static let defaultsKey = "digbyServerOriginURL"

    private init() {}

    /// Validate and normalize a user-supplied server URL into a clean origin (`scheme://host[:port]`).
    static func normalizeOrigin(_ raw: String?) -> URL? {
        guard var trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        if !trimmed.contains("://") {
            let lowered = trimmed.lowercased()
            let isLoopback = lowered.hasPrefix("localhost") || lowered.hasPrefix("127.0.0.1")
            trimmed = (isLoopback ? "http://" : "https://") + trimmed
        }
        guard var comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              let host = comps.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        let isLoopback = host == "localhost" || host == "127.0.0.1"
        guard scheme == "https" || (scheme == "http" && isLoopback) else {
            return nil
        }
        comps.scheme = scheme
        comps.host = host
        comps.user = nil
        comps.password = nil
        comps.path = ""
        comps.query = nil
        comps.fragment = nil
        return comps.url
    }

    /// The configured origin (`https://digby.ai` by default, or overridden via env / UserDefaults).
    var originURL: URL {
        if let envRaw = ProcessInfo.processInfo.environment["DIGBY_SERVER_URL"],
           let envURL = Self.normalizeOrigin(envRaw) {
            return envURL
        }
        if let stored = UserDefaults.standard.string(forKey: Self.defaultsKey),
           let storedURL = Self.normalizeOrigin(stored) {
            return storedURL
        }
        return URL(string: Self.defaultOriginString)!
    }

    var originString: String {
        originURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    var homeURL: URL {
        URL(string: "\(originString)/")!
    }

    var host: String {
        (originURL.host ?? "digby.ai").lowercased()
    }

    var apiBaseString: String {
        "\(originString)/api"
    }

    var crossmodelApiBaseString: String {
        "\(originString)/api/crossmodel"
    }

    var transcribeURL: URL {
        URL(string: "\(crossmodelApiBaseString)/transcribe")!
    }

    var voiceRewriteURL: URL {
        URL(string: "\(crossmodelApiBaseString)/voice-rewrite")!
    }

    var desktopLiveWSURL: URL {
        if let envOverride = ProcessInfo.processInfo.environment["DIGBY_LIVE_WS_URL"],
           let u = URL(string: envOverride) {
            return u
        }
        let wsScheme = originURL.scheme?.lowercased() == "http" ? "ws" : "wss"
        var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false) ?? URLComponents()
        comps.scheme = wsScheme
        comps.path = "/api/crossmodel/desktop-live/ws"
        return comps.url ?? URL(string: "wss://digby.ai/api/crossmodel/desktop-live/ws")!
    }

    /// True when `candidateHost` matches the configured Digby server origin (or a subdomain of it).
    func isAppHost(_ candidateHost: String) -> Bool {
        let h = candidateHost.lowercased()
        let configured = host
        return h == configured || h.hasSuffix(".\(configured)")
    }

    /// Persist a new custom server origin (pass `nil` or empty string to reset to default `https://digby.ai`).
    @discardableResult
    func setServerOrigin(_ raw: String?) -> Bool {
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty {
            UserDefaults.standard.removeObject(forKey: Self.defaultsKey)
            return true
        }
        guard let normalized = Self.normalizeOrigin(trimmed) else {
            return false
        }
        let clean = normalized.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if clean == Self.defaultOriginString {
            UserDefaults.standard.removeObject(forKey: Self.defaultsKey)
        } else {
            UserDefaults.standard.set(clean, forKey: Self.defaultsKey)
        }
        return true
    }
}
