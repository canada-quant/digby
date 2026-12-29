import Foundation

/// Runtime-configurable server origin and local self-host paths for Digby macOS Desktop.
///
/// Lets self-hosters download `Digby.dmg` and either install & run Digby locally
/// on their Mac (zero Terminal via `SelfHostManager`) or point the app at any
/// remote self-hosted Digby instance (via `Digby → Change Server…`, `UserDefaults`,
/// or `DIGBY_SERVER_URL`) without editing Swift sources or re-signing the app.
///
/// Accepts `https://` URLs as well as loopback (`http://localhost`, `http://127.0.0.1`)
/// and local-network (`http://*.local`, RFC1918 private LAN) URLs.
final class DigbyServerConfig {
    static let shared = DigbyServerConfig()
    static let defaultOriginString = "https://digby.ai"
    static let defaultLocalOriginString = "http://localhost:8080"
    private static let defaultsKey = "digbyServerOriginURL"
    private static let localDirDefaultsKey = "digbyLocalInstallDir"
    private static let onboardingDoneKey = "digbyOnboardingCompleted"

    private init() {}

    /// True when the host is loopback (`localhost` / `127.0.0.1`) or a private LAN host.
    static func isLocalOrLanHost(_ rawHost: String) -> Bool {
        let host = rawHost.lowercased()
        if host == "localhost" || host == "127.0.0.1" || host == "::1" || host.hasSuffix(".local") {
            return true
        }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4 && parts.allSatisfy({ $0 >= 0 && $0 <= 255 }) {
            if parts[0] == 10 { return true }
            if parts[0] == 192 && parts[1] == 168 { return true }
            if parts[0] == 172 && parts[1] >= 16 && parts[1] <= 31 { return true }
            if parts[0] == 100 && parts[1] >= 64 && parts[1] <= 127 { return true } // Tailscale CGNAT
        }
        return false
    }

    /// Validate and normalize a user-supplied server URL into a clean origin (`scheme://host[:port]`).
    static func normalizeOrigin(_ raw: String?) -> URL? {
        guard var trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        if !trimmed.contains("://") {
            let hostPart = trimmed.split(separator: "/").first.map(String.init) ?? trimmed
            let bareHost = hostPart.split(separator: ":").first.map(String.init) ?? hostPart
            let isLocal = isLocalOrLanHost(bareHost)
            trimmed = (isLocal ? "http://" : "https://") + trimmed
        }
        guard var comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              let host = comps.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        let allowHTTP = isLocalOrLanHost(host)
        guard scheme == "https" || (scheme == "http" && allowHTTP) else {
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

    /// True once the user has explicitly selected a local, remote, or cloud server (or env override is set).
    var hasConfiguredServer: Bool {
        if let envRaw = ProcessInfo.processInfo.environment["DIGBY_SERVER_URL"],
           Self.normalizeOrigin(envRaw) != nil {
            return true
        }
        if let stored = UserDefaults.standard.string(forKey: Self.defaultsKey),
           Self.normalizeOrigin(stored) != nil {
            return true
        }
        return UserDefaults.standard.bool(forKey: Self.onboardingDoneKey)
    }

    func markOnboardingCompleted() {
        UserDefaults.standard.set(true, forKey: Self.onboardingDoneKey)
    }

    /// Clear persisted server origin, install directory, and onboarding flag so
    /// the app launches cleanly into the Setup Wizard without touching local server files.
    func resetSavedSettings() {
        UserDefaults.standard.removeObject(forKey: Self.defaultsKey)
        UserDefaults.standard.removeObject(forKey: Self.localDirDefaultsKey)
        UserDefaults.standard.removeObject(forKey: Self.onboardingDoneKey)
    }

    /// Persisted local self-host Docker Compose install directory (defaults to `~/digby`).
    var localInstallDirectory: String {
        get {
            if let stored = UserDefaults.standard.string(forKey: Self.localDirDefaultsKey),
               !stored.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return stored
            }
            return FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("digby").path
        }
        set {
            let clean = (newValue as NSString).expandingTildeInPath
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty {
                UserDefaults.standard.set(clean, forKey: Self.localDirDefaultsKey)
            }
        }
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

    var isLoopbackOrigin: Bool {
        let h = host
        return h == "localhost" || h == "127.0.0.1" || h == "::1"
    }

    var apiBaseString: String {
        "\(originString)/api"
    }

    var digbyApiBaseString: String {
        "\(originString)/api/digby"
    }

    var transcribeURL: URL {
        URL(string: "\(digbyApiBaseString)/transcribe")!
    }

    var voiceRewriteURL: URL {
        URL(string: "\(digbyApiBaseString)/voice-rewrite")!
    }

    var desktopLiveWSURL: URL {
        if let envOverride = ProcessInfo.processInfo.environment["DIGBY_LIVE_WS_URL"],
           let u = URL(string: envOverride) {
            return u
        }
        let wsScheme = originURL.scheme?.lowercased() == "http" ? "ws" : "wss"
        var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false) ?? URLComponents()
        comps.scheme = wsScheme
        comps.path = "/api/digby/desktop-live/ws"
        return comps.url ?? URL(string: "wss://digby.ai/api/digby/desktop-live/ws")!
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
            markOnboardingCompleted()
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
        markOnboardingCompleted()
        return true
    }
}
