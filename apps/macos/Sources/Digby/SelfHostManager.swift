import Foundation
import Cocoa
import Security

/// Native macOS self-host installer, server lifecycle manager, and 1-click updater.
///
/// Lets non-technical Mac users install, configure, start, stop, and update a full
/// self-hosted Digby Docker Compose stack (Docker Desktop, OrbStack, or Rancher Desktop)
/// with ZERO Terminal commands. Keeps `.env`, branding, and Postgres/Redis volumes intact
/// across updates, generates fresh cryptographic local secrets via `SecRandomCopyBytes`,
/// and enables the in-app 1-click Update button + optional nightly LaunchAgent out of the box.
final class SelfHostManager {
    static let shared = SelfHostManager()

    static let repoSlug = "canada-quant/digby"
    static let rawBase = "https://raw.githubusercontent.com/canada-quant/digby/main"
    static let releasesApiURL = URL(string: "https://api.github.com/repos/canada-quant/digby/releases/latest")!
    static let composeFilename = "docker-compose.selfhost.published.yml"

    private let queue = DispatchQueue(label: "ai.digby.selfhost", qos: .userInitiated)
    private let stateLock = NSLock()
    private var _isBusy = false
    private var cachedLatestTag: String?
    private var cachedLatestTagAt: Date?

    private init() {}

    var isBusy: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _isBusy
    }

    private func beginBusy() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        if _isBusy { return false }
        _isBusy = true
        return true
    }

    private func endBusy() {
        stateLock.lock()
        _isBusy = false
        stateLock.unlock()
    }

    struct InstallOptions {
        var installDir: String
        var adminEmail: String
        var adminPassword: String
        var lanAccess: Bool
        var enableDeployButton: Bool
        var enableAutoUpdate: Bool
        var enableLocalSTT: Bool
        var enableLocalBrowser: Bool
        var refreshCompose: Bool
    }

    struct BootstrapSession {
        let origin: String
        let cookies: [HTTPCookie]
        let accessToken: String?
    }

    struct LaunchTarget {
        let url: URL
        let session: BootstrapSession?
        let needsAdminRecovery: Bool

        init(url: URL, session: BootstrapSession?, needsAdminRecovery: Bool = false) {
            self.url = url
            self.session = session
            self.needsAdminRecovery = needsAdminRecovery
        }
    }

    struct AdminProbe {
        let known: Bool
        let adminCount: Int
        let userCount: Int
        let nonAdminEmails: [String]
    }

    struct ProgressEvent {
        let step: Int
        let totalSteps: Int
        let label: String
        let detail: String?
        let logLine: String?

        func toDictionary() -> [String: Any] {
            var d: [String: Any] = [
                "step": step,
                "totalSteps": totalSteps,
                "label": label,
            ]
            if let detail = detail { d["detail"] = detail }
            if let logLine = logLine { d["logLine"] = logLine }
            return d
        }
    }

    struct Status {
        let installDir: String
        let dockerInstalled: Bool
        let dockerRunning: Bool
        let dockerProvider: String
        let dockerMemoryGB: Int
        let composeInstalled: Bool
        let envInstalled: Bool
        let updateScriptInstalled: Bool
        let stackRunning: Bool
        let stackHealthy: Bool
        let port: Int
        let publicURL: String
        let runningRevision: String?
        let deployButtonEnabled: Bool
        let autoUpdateEnabled: Bool
        let sttEnabled: Bool
        let browserEnabled: Bool
        let latestReleaseTag: String?
        let isBusy: Bool
        let adminKnown: Bool
        let hasAdmin: Bool
        let adminCount: Int
        let userCount: Int
        let nonAdminEmails: [String]

        func toDictionary() -> [String: Any] {
            var d: [String: Any] = [
                "installDir": installDir,
                "dockerInstalled": dockerInstalled,
                "dockerRunning": dockerRunning,
                "dockerProvider": dockerProvider,
                "dockerMemoryGB": dockerMemoryGB,
                "composeInstalled": composeInstalled,
                "envInstalled": envInstalled,
                "updateScriptInstalled": updateScriptInstalled,
                "stackRunning": stackRunning,
                "stackHealthy": stackHealthy,
                "port": port,
                "publicURL": publicURL,
                "deployButtonEnabled": deployButtonEnabled,
                "autoUpdateEnabled": autoUpdateEnabled,
                "sttEnabled": sttEnabled,
                "browserEnabled": browserEnabled,
                "isBusy": isBusy,
                "adminKnown": adminKnown,
                "hasAdmin": hasAdmin,
                "adminCount": adminCount,
                "userCount": userCount,
                "nonAdminEmails": nonAdminEmails,
            ]
            if let rev = runningRevision { d["runningRevision"] = rev }
            if let tag = latestReleaseTag { d["latestReleaseTag"] = tag }
            return d
        }
    }

    // MARK: - Environment & Shell Helpers

    private func augmentedEnvironment(extra: [String: String] = [:]) -> [String: String] {
        var env = ProcessInfo.processInfo.environment
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let extraPaths = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/Applications/Docker.app/Contents/Resources/bin",
            "\(home)/.orbstack/bin",
            "\(home)/.rd/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin",
        ]
        let existing = env["PATH"] ?? ""
        let joined = (extraPaths + existing.split(separator: ":").map(String.init))
            .reduce(into: [String]()) { acc, item in
                if !item.isEmpty && !acc.contains(item) { acc.append(item) }
            }
            .joined(separator: ":")
        env["PATH"] = joined
        env["HOME"] = home
        for (k, v) in extra { env[k] = v }
        return env
    }

    private func resolveExecutable(_ name: String) -> String? {
        let fm = FileManager.default
        let pathStr = augmentedEnvironment()["PATH"] ?? ""
        for dir in pathStr.split(separator: ":") {
            let candidate = "\(dir)/\(name)"
            if fm.isExecutableFile(atPath: candidate) {
                return candidate
            }
        }
        return nil
    }

    private func runCommand(
        _ executable: String,
        arguments: [String],
        cwd: String? = nil,
        extraEnv: [String: String] = [:],
        stdinData: Data? = nil,
        onOutput: ((String) -> Void)? = nil
    ) -> (exitCode: Int32, output: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.environment = augmentedEnvironment(extra: extraEnv)
        if let cwd = cwd {
            process.currentDirectoryURL = URL(fileURLWithPath: cwd)
        }

        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        var stdinPipe: Pipe?
        if stdinData != nil {
            let p = Pipe()
            process.standardInput = p
            stdinPipe = p
        }

        var collected = Data()
        let collectLock = NSLock()
        var lineBuffer = ""

        pipe.fileHandleForReading.readabilityHandler = { handle in
            let chunk = handle.availableData
            if chunk.isEmpty { return }
            collectLock.lock()
            collected.append(chunk)
            if let onOutput = onOutput, let text = String(data: chunk, encoding: .utf8) {
                lineBuffer += text
                while let range = lineBuffer.range(of: "\n") {
                    let line = String(lineBuffer[..<range.lowerBound]).trimmingCharacters(in: .carriageReturns)
                    lineBuffer.removeSubrange(..<range.upperBound)
                    if !line.isEmpty { onOutput(line) }
                }
            }
            collectLock.unlock()
        }

        do {
            try process.run()
            if let data = stdinData, let inPipe = stdinPipe {
                inPipe.fileHandleForWriting.write(data)
                inPipe.fileHandleForWriting.closeFile()
            }
            process.waitUntilExit()
        } catch {
            stdinPipe?.fileHandleForWriting.closeFile()
            pipe.fileHandleForReading.readabilityHandler = nil
            return (-1, error.localizedDescription)
        }

        pipe.fileHandleForReading.readabilityHandler = nil
        let remaining = pipe.fileHandleForReading.readDataToEndOfFile()
        collectLock.lock()
        if !remaining.isEmpty {
            collected.append(remaining)
            if let text = String(data: remaining, encoding: .utf8) {
                lineBuffer += text
            }
        }
        if let onOutput = onOutput {
            let tail = lineBuffer.trimmingCharacters(in: .whitespacesAndNewlines)
            if !tail.isEmpty { onOutput(tail) }
        }
        let fullText = String(data: collected, encoding: .utf8) ?? ""
        collectLock.unlock()
        return (process.terminationStatus, fullText)
    }

    // MARK: - Docker & Status Probing

    private func detectDockerProviderApp() -> (installed: Bool, name: String, appName: String?) {
        let fm = FileManager.default
        if fm.fileExists(atPath: "/Applications/OrbStack.app") {
            return (true, "OrbStack", "OrbStack")
        }
        if fm.fileExists(atPath: "/Applications/Docker.app") {
            return (true, "Docker Desktop", "Docker")
        }
        if fm.fileExists(atPath: "/Applications/Rancher Desktop.app") {
            return (true, "Rancher Desktop", "Rancher Desktop")
        }
        if resolveExecutable("docker") != nil {
            return (true, "Docker CLI", nil)
        }
        return (false, "Not installed", nil)
    }

    func probeStatus(installDir rawDir: String? = nil, completion: @escaping (Status) -> Void) {
        let dir = (rawDir ?? DigbyServerConfig.shared.localInstallDirectory)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        queue.async { [weak self] in
            guard let self = self else { return }
            let status = self.probeStatusSync(installDir: dir)
            DispatchQueue.main.async { completion(status) }
        }
    }

    func probeStatusSync(installDir: String) -> Status {
        let fm = FileManager.default
        let expandedDir = (installDir as NSString).expandingTildeInPath
        let provider = detectDockerProviderApp()
        let dockerBin = resolveExecutable("docker")
        let dockerInstalled = provider.installed || dockerBin != nil

        var dockerRunning = false
        var dockerMemGB = 0
        var stackRunning = false
        var runningRevision: String?

        if let dockerBin = dockerBin {
            let infoRes = runCommand(dockerBin, arguments: ["info", "--format", "{{.MemTotal}}"])
            if infoRes.exitCode == 0 {
                dockerRunning = true
                if let bytes = Int64(infoRes.output.trimmingCharacters(in: .whitespacesAndNewlines)), bytes > 0 {
                    dockerMemGB = Int(bytes / 1_073_741_824)
                }
                let psRes = runCommand(dockerBin, arguments: ["ps", "--filter", "name=^/digby-backend$", "--format", "{{.Names}}"])
                stackRunning = psRes.output.split(separator: "\n").contains { $0.trimmingCharacters(in: .whitespaces) == "digby-backend" }
                if stackRunning {
                    let revRes = runCommand(
                        dockerBin,
                        arguments: ["inspect", "--format", "{{index .Config.Labels \"org.opencontainers.image.revision\"}}", "digby-backend"]
                    )
                    let rev = revRes.output.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !rev.isEmpty && rev != "<no value>" {
                        runningRevision = String(rev.prefix(8))
                    }
                }
            }
        }

        let composePath = "\(expandedDir)/\(Self.composeFilename)"
        let envPath = "\(expandedDir)/.env"
        let updatePath = "\(expandedDir)/update.sh"

        let composeInstalled = fm.fileExists(atPath: composePath)
        let envInstalled = fm.fileExists(atPath: envPath)
        let updateScriptInstalled = fm.fileExists(atPath: updatePath)

        let portStr = readEnvKey("SELFHOST_PORT", envPath: envPath) ?? ""
        let configuredLoopbackPort = DigbyServerConfig.shared.isLoopbackOrigin ? DigbyServerConfig.shared.originURL.port : nil
        let port = Int(portStr) ?? configuredLoopbackPort ?? 8080
        let envPublicURL = readEnvKey("SELFHOST_PUBLIC_URL", envPath: envPath)
        let publicURL = (envPublicURL?.isEmpty == false ? envPublicURL! : "http://localhost:\(port)")
        let deployEnvOn = readEnvKey("DEPLOY_ENABLED", envPath: envPath) == "1"
        let sttURL = readEnvKey("STT_BASE_URL", envPath: envPath) ?? ""
        let sttEnabled = sttURL.hasPrefix("http://stt:") || sttURL.hasPrefix("http://stt/")
        let browserEnabled = readEnvKey("BROWSER_SERVICE_ENABLED", envPath: envPath) == "1"
            && !(readEnvKey("BROWSER_SERVICE_SECRET", envPath: envPath) ?? "").isEmpty

        let home = fm.homeDirectoryForCurrentUser.path
        let laDir = "\(home)/Library/LaunchAgents"
        let watchPlistExists = fm.fileExists(atPath: "\(laDir)/ai.digby.deploy-watch.plist")
            || fm.fileExists(atPath: "\(laDir)/ca.cql.digby.deploy-watch.plist")
        let autoPlistExists = fm.fileExists(atPath: "\(laDir)/ai.digby.update.plist")
            || fm.fileExists(atPath: "\(laDir)/ca.cql.digby.update.plist")

        let stackHealthy = checkLocalHealthSync(port: port, timeout: 1.5)
        let latestTag = fetchLatestReleaseTagSync()
        let adminProbe: AdminProbe
        if dockerRunning, let dockerBin = dockerBin, (stackRunning || stackHealthy) {
            adminProbe = probeLocalAdminStateSync(dockerBin: dockerBin)
        } else {
            adminProbe = AdminProbe(known: false, adminCount: 0, userCount: 0, nonAdminEmails: [])
        }

        return Status(
            installDir: expandedDir,
            dockerInstalled: dockerInstalled,
            dockerRunning: dockerRunning,
            dockerProvider: provider.name,
            dockerMemoryGB: dockerMemGB,
            composeInstalled: composeInstalled,
            envInstalled: envInstalled,
            updateScriptInstalled: updateScriptInstalled,
            stackRunning: stackRunning || stackHealthy,
            stackHealthy: stackHealthy,
            port: port,
            publicURL: publicURL,
            runningRevision: runningRevision,
            deployButtonEnabled: deployEnvOn && watchPlistExists,
            autoUpdateEnabled: autoPlistExists,
            sttEnabled: sttEnabled,
            browserEnabled: browserEnabled,
            latestReleaseTag: latestTag,
            isBusy: isBusy,
            adminKnown: adminProbe.known,
            hasAdmin: adminProbe.known && adminProbe.adminCount > 0,
            adminCount: adminProbe.adminCount,
            userCount: adminProbe.userCount,
            nonAdminEmails: adminProbe.nonAdminEmails
        )
    }

    // MARK: - Local Admin Bootstrap & Zero-Terminal Recovery

    private func probeLocalAdminStateSync(dockerBin: String) -> AdminProbe {
        let pgCheck = runCommand(dockerBin, arguments: ["ps", "--filter", "name=^/digby-postgres$", "--format", "{{.Names}}"])
        let pgRunning = pgCheck.output.split(separator: "\n").contains {
            $0.trimmingCharacters(in: .whitespacesAndNewlines) == "digby-postgres"
        }
        guard pgRunning else {
            return AdminProbe(known: false, adminCount: 0, userCount: 0, nonAdminEmails: [])
        }
        let sql = """
        SELECT
          (SELECT count(*) FROM users WHERE role = 'ADMIN' AND "isActive" = true AND "deletedAt" IS NULL),
          (SELECT count(*) FROM users WHERE "isActive" = true AND "deletedAt" IS NULL AND "isChild" = false),
          COALESCE((SELECT string_agg(email, ',') FROM (
            SELECT email FROM users
            WHERE role <> 'ADMIN' AND "isActive" = true AND "deletedAt" IS NULL AND "isChild" = false
            ORDER BY "createdAt" ASC LIMIT 5
          ) sub), '');
        """
        let res = runCommand(
            dockerBin,
            arguments: ["exec", "-i", "digby-postgres", "psql", "-X", "-U", "admin", "-d", "admin_db", "-At", "-F", "|", "-f", "-"],
            stdinData: Data(sql.utf8)
        )
        guard res.exitCode == 0 else {
            return AdminProbe(known: false, adminCount: 0, userCount: 0, nonAdminEmails: [])
        }
        let lines = res.output
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard let row = lines.first else {
            return AdminProbe(known: false, adminCount: 0, userCount: 0, nonAdminEmails: [])
        }
        let parts = row.components(separatedBy: "|")
        guard parts.count >= 2,
              let adminCount = Int(parts[0]),
              let userCount = Int(parts[1]) else {
            return AdminProbe(known: false, adminCount: 0, userCount: 0, nonAdminEmails: [])
        }
        let emails: [String]
        if parts.count >= 3 && !parts[2].isEmpty {
            emails = parts[2]
                .split(separator: ",")
                .map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
        } else {
            emails = []
        }
        return AdminProbe(known: true, adminCount: adminCount, userCount: userCount, nonAdminEmails: emails)
    }

    private func extractSetupCodeFromLogsSync(dockerBin: String) -> String? {
        let res = runCommand(dockerBin, arguments: ["logs", "--tail", "500", "digby-backend"])
        var found: String?
        for raw in res.output.components(separatedBy: .newlines) {
            if let range = raw.range(of: "Setup code:") {
                let candidate = String(raw[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if candidate.hasPrefix("DIGBY-") && candidate.count >= 20 {
                    found = candidate
                }
            }
        }
        return found
    }

    /// Promotes `email` to ADMIN inside the user's own local `digby-postgres` container
    /// ONLY when zero usable administrators currently exist (atomic single-statement guard).
    private func promoteUserViaLocalPostgresSync(dockerBin: String, email: String) -> Bool {
        let clean = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !clean.isEmpty, clean.contains("@"), !clean.contains("\n"), !clean.contains("\r") else {
            return false
        }
        let sql = """
        BEGIN;
        SELECT pg_advisory_xact_lock(742019331::bigint);
        WITH guard AS (
          SELECT 1 AS ok
          WHERE NOT EXISTS (
            SELECT 1 FROM users
            WHERE role = 'ADMIN' AND "isActive" = true AND "deletedAt" IS NULL
          )
        ),
        promoted AS (
          UPDATE users
          SET role = 'ADMIN'
          WHERE lower(email) = lower(:'target_email')
            AND "isActive" = true
            AND "deletedAt" IS NULL
            AND "isChild" = false
            AND EXISTS (SELECT 1 FROM guard)
          RETURNING id
        ),
        cleanup AS (
          DELETE FROM system_settings
          WHERE key = 'selfhost_setup_claim_hash'
            AND EXISTS (SELECT 1 FROM promoted)
        )
        SELECT count(*) FROM promoted;
        COMMIT;
        """
        let res = runCommand(
            dockerBin,
            arguments: [
                "exec", "-i", "digby-postgres",
                "psql", "-X", "-U", "admin", "-d", "admin_db",
                "-q", "-v", "ON_ERROR_STOP=1",
                "-v", "target_email=\(clean)",
                "-At", "-f", "-",
            ],
            stdinData: Data(sql.utf8)
        )
        guard res.exitCode == 0 else { return false }
        let lastVal = res.output
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .last
        return lastVal == "1"
    }

    private struct LocalHTTPResponse {
        let statusCode: Int
        let json: [String: Any]
        let cookies: [HTTPCookie]
        let errorMessage: String?
    }

    private func localAPIRequestSync(
        method: String,
        url: URL,
        body: [String: Any]? = nil,
        bearerToken: String? = nil,
        timeout: TimeInterval = 15.0
    ) throws -> LocalHTTPResponse {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = true
        let session = URLSession(configuration: cfg)
        defer { session.invalidateAndCancel() }

        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token = bearerToken, !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body = body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }

        let sem = DispatchSemaphore(value: 0)
        var outData: Data?
        var outResp: URLResponse?
        var outErr: Error?
        session.dataTask(with: req) { data, resp, err in
            outData = data
            outResp = resp
            outErr = err
            sem.signal()
        }.resume()

        if sem.wait(timeout: .now() + timeout + 2.0) == .timedOut {
            throw NSError(domain: "DigbySelfHost", code: 30, userInfo: [
                NSLocalizedDescriptionKey: "Timed out talking to local Digby API at \(url.path)."
            ])
        }
        if let err = outErr { throw err }
        guard let http = outResp as? HTTPURLResponse else {
            throw NSError(domain: "DigbySelfHost", code: 31, userInfo: [
                NSLocalizedDescriptionKey: "Unexpected response from local Digby API."
            ])
        }
        let parsed = (outData.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) ?? [:]
        // Read cookies from this request's isolated ephemeral HTTPCookieStorage so
        // multiple Set-Cookie headers (e.g. refreshToken + cm_access) are preserved intact.
        let cookies = cfg.httpCookieStorage?.cookies(for: url) ?? []
        let errMsg = (parsed["error"] as? String) ?? (parsed["message"] as? String)
        return LocalHTTPResponse(statusCode: http.statusCode, json: parsed, cookies: cookies, errorMessage: errMsg)
    }

    private func mergeCookies(_ existing: [HTTPCookie], with newer: [HTTPCookie]) -> [HTTPCookie] {
        var byName: [String: HTTPCookie] = [:]
        for c in existing { byName[c.name] = c }
        for c in newer { byName[c.name] = c }
        return Array(byName.values)
    }

    private func createOrClaimLocalAdminSync(
        port: Int,
        email rawEmail: String,
        password rawPassword: String,
        dockerBin: String
    ) throws -> LaunchTarget {
        let email = rawEmail.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let password = rawPassword.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !email.isEmpty, email.contains("@") else {
            throw NSError(domain: "DigbySelfHost", code: 32, userInfo: [
                NSLocalizedDescriptionKey: "Enter a valid administrator email address."
            ])
        }
        guard password.count >= 8 else {
            throw NSError(domain: "DigbySelfHost", code: 33, userInfo: [
                NSLocalizedDescriptionKey: "Administrator password must be at least 8 characters."
            ])
        }

        let origin = "http://localhost:\(port)"
        guard let registerURL = URL(string: "\(origin)/api/auth/register"),
              let loginURL = URL(string: "\(origin)/api/auth/login"),
              let claimURL = URL(string: "\(origin)/api/auth/claim-first-admin"),
              let meURL = URL(string: "\(origin)/api/auth/me"),
              let setupURL = URL(string: "\(origin)/setup") else {
            throw NSError(domain: "DigbySelfHost", code: 34, userInfo: [
                NSLocalizedDescriptionKey: "Invalid local Digby URL."
            ])
        }

        var authResp = try localAPIRequestSync(
            method: "POST",
            url: registerURL,
            body: ["email": email, "password": password, "acceptedTerms": true]
        )
        if authResp.statusCode == 400,
           let msg = authResp.errorMessage?.lowercased(),
           msg.contains("exists") {
            authResp = try localAPIRequestSync(
                method: "POST",
                url: loginURL,
                body: ["email": email, "password": password]
            )
        }
        guard (200...299).contains(authResp.statusCode) else {
            throw NSError(domain: "DigbySelfHost", code: authResp.statusCode, userInfo: [
                NSLocalizedDescriptionKey: authResp.errorMessage ?? "Could not create or sign in to administrator account (HTTP \(authResp.statusCode))."
            ])
        }

        let dataObj = (authResp.json["data"] as? [String: Any]) ?? [:]
        var userObj = (dataObj["user"] as? [String: Any]) ?? [:]
        var accessToken = dataObj["accessToken"] as? String
        var cookies = authResp.cookies
        var role = (userObj["role"] as? String)?.uppercased() ?? "USER"

        if role != "ADMIN" {
            // Try the audited one-time startup Setup Code first.
            if let token = accessToken, let code = extractSetupCodeFromLogsSync(dockerBin: dockerBin) {
                if let claimResp = try? localAPIRequestSync(
                    method: "POST",
                    url: claimURL,
                    body: ["code": code],
                    bearerToken: token
                ), (200...299).contains(claimResp.statusCode) {
                    let cData = (claimResp.json["data"] as? [String: Any]) ?? [:]
                    if let cUser = cData["user"] as? [String: Any] {
                        userObj = cUser
                        role = (cUser["role"] as? String)?.uppercased() ?? role
                    }
                    if let newTok = cData["accessToken"] as? String, !newTok.isEmpty {
                        accessToken = newTok
                    }
                    cookies = mergeCookies(cookies, with: claimResp.cookies)
                }
            }
        }

        if role != "ADMIN" {
            // Fallback when container logs rotated or .env predated the first-signup flag:
            // promote strictly while zero usable admins exist, then let /api/auth/me mint a fresh ADMIN JWT.
            if promoteUserViaLocalPostgresSync(dockerBin: dockerBin, email: email),
               let token = accessToken,
               let meResp = try? localAPIRequestSync(method: "GET", url: meURL, bearerToken: token),
               (200...299).contains(meResp.statusCode) {
                if let meData = meResp.json["data"] as? [String: Any] {
                    role = (meData["role"] as? String)?.uppercased() ?? role
                }
                if let newTok = meResp.json["accessToken"] as? String, !newTok.isEmpty {
                    accessToken = newTok
                }
                cookies = mergeCookies(cookies, with: meResp.cookies)
            }
        }

        guard role == "ADMIN" else {
            throw NSError(domain: "DigbySelfHost", code: 409, userInfo: [
                NSLocalizedDescriptionKey: "Account signed in, but another administrator already exists on this instance. Sign in as that admin or ask them to promote \(email)."
            ])
        }

        DigbyServerConfig.shared.setServerOrigin(origin)
        return LaunchTarget(
            url: setupURL,
            session: BootstrapSession(origin: origin, cookies: cookies, accessToken: accessToken)
        )
    }

    func createLocalAdmin(
        installDir rawDir: String? = nil,
        email: String,
        password: String,
        completion: @escaping (Result<LaunchTarget, Error>) -> Void
    ) {
        let dir = ((rawDir ?? DigbyServerConfig.shared.localInstallDirectory) as NSString).expandingTildeInPath
        guard beginBusy() else {
            DispatchQueue.main.async {
                completion(.failure(NSError(domain: "DigbySelfHost", code: 10, userInfo: [
                    NSLocalizedDescriptionKey: "Another server operation is already running."
                ])))
            }
            return
        }
        queue.async { [weak self] in
            guard let self = self else { return }
            defer { self.endBusy() }
            do {
                guard let dockerBin = self.resolveExecutable("docker") else {
                    throw NSError(domain: "DigbySelfHost", code: 12, userInfo: [
                        NSLocalizedDescriptionKey: "Docker CLI not found."
                    ])
                }
                let envPath = "\(dir)/.env"
                let configuredLoopbackPort = DigbyServerConfig.shared.isLoopbackOrigin ? DigbyServerConfig.shared.originURL.port : nil
                let port = Int(self.readEnvKey("SELFHOST_PORT", envPath: envPath) ?? "") ?? configuredLoopbackPort ?? 8080
                guard self.checkLocalHealthSync(port: port, timeout: 2.0) else {
                    throw NSError(domain: "DigbySelfHost", code: 17, userInfo: [
                        NSLocalizedDescriptionKey: "Local Digby server is not responding yet. Start it first and try again."
                    ])
                }
                let target = try self.createOrClaimLocalAdminSync(
                    port: port,
                    email: email,
                    password: password,
                    dockerBin: dockerBin
                )
                DispatchQueue.main.async { completion(.success(target)) }
            } catch {
                DispatchQueue.main.async { completion(.failure(error)) }
            }
        }
    }

    func promoteExistingUserToAdmin(
        installDir rawDir: String? = nil,
        email: String,
        completion: @escaping (Result<LaunchTarget, Error>) -> Void
    ) {
        let dir = ((rawDir ?? DigbyServerConfig.shared.localInstallDirectory) as NSString).expandingTildeInPath
        guard beginBusy() else {
            DispatchQueue.main.async {
                completion(.failure(NSError(domain: "DigbySelfHost", code: 10, userInfo: [
                    NSLocalizedDescriptionKey: "Another server operation is already running."
                ])))
            }
            return
        }
        queue.async { [weak self] in
            guard let self = self else { return }
            defer { self.endBusy() }
            guard let dockerBin = self.resolveExecutable("docker") else {
                DispatchQueue.main.async {
                    completion(.failure(NSError(domain: "DigbySelfHost", code: 12, userInfo: [
                        NSLocalizedDescriptionKey: "Docker CLI not found."
                    ])))
                }
                return
            }
            let promoted = self.promoteUserViaLocalPostgresSync(dockerBin: dockerBin, email: email)
            guard promoted else {
                DispatchQueue.main.async {
                    completion(.failure(NSError(domain: "DigbySelfHost", code: 409, userInfo: [
                        NSLocalizedDescriptionKey: "Could not promote \(email). Either an administrator already exists or that account was not found."
                    ])))
                }
                return
            }
            let envPath = "\(dir)/.env"
            let configuredLoopbackPort = DigbyServerConfig.shared.isLoopbackOrigin ? DigbyServerConfig.shared.originURL.port : nil
            let port = Int(self.readEnvKey("SELFHOST_PORT", envPath: envPath) ?? "") ?? configuredLoopbackPort ?? 8080
            let origin = "http://localhost:\(port)"
            DigbyServerConfig.shared.setServerOrigin(origin)
            let setupURL = URL(string: "\(origin)/setup") ?? DigbyServerConfig.shared.homeURL
            DispatchQueue.main.async {
                completion(.success(LaunchTarget(url: setupURL, session: nil)))
            }
        }
    }

    func checkLocalHealthSync(port: Int = 8080, timeout: TimeInterval = 2.0) -> Bool {
        guard let url = URL(string: "http://127.0.0.1:\(port)/api/health") else { return false }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        req.httpMethod = "GET"
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        URLSession.shared.dataTask(with: req) { _, response, _ in
            if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) {
                ok = true
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + timeout + 0.5)
        return ok
    }

    private func fetchLatestReleaseTagSync() -> String? {
        if let cached = cachedLatestTag, let at = cachedLatestTagAt, Date().timeIntervalSince(at) < 300 {
            return cached
        }
        var req = URLRequest(url: Self.releasesApiURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4.0)
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        req.setValue("Digby-macOS", forHTTPHeaderField: "User-Agent")
        let sem = DispatchSemaphore(value: 0)
        var tag: String?
        URLSession.shared.dataTask(with: req) { data, _, _ in
            if let data = data,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let t = json["tag_name"] as? String, !t.isEmpty {
                tag = t
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 4.5)
        if let tag = tag {
            cachedLatestTag = tag
            cachedLatestTagAt = Date()
        }
        return tag ?? cachedLatestTag
    }

    // MARK: - .env & File Helpers

    func readEnvKey(_ key: String, envPath: String) -> String? {
        guard let content = try? String(contentsOfFile: envPath, encoding: .utf8) else { return nil }
        let prefix = "\(key)="
        for rawLine in content.components(separatedBy: .newlines) {
            if rawLine.hasPrefix(prefix) {
                return String(rawLine.dropFirst(prefix.count))
                    .trimmingCharacters(in: CharacterSet(charactersIn: "\r"))
            }
        }
        return nil
    }

    private func setEnvKey(_ key: String, value: String, envPath: String) throws {
        let fm = FileManager.default
        let existing = (try? String(contentsOfFile: envPath, encoding: .utf8)) ?? ""
        let prefix = "\(key)="
        var lines = existing.components(separatedBy: "\n")
        var replaced = false
        for i in 0..<lines.count {
            if lines[i].hasPrefix(prefix) {
                lines[i] = "\(key)=\(value)"
                replaced = true
                break
            }
        }
        if !replaced {
            if let last = lines.last, last.isEmpty {
                lines[lines.count - 1] = "\(key)=\(value)"
                lines.append("")
            } else {
                lines.append("\(key)=\(value)")
            }
        }
        let updated = lines.joined(separator: "\n")
        let dir = (envPath as NSString).deletingLastPathComponent
        let tmpPath = "\(dir)/.digby-env.\(UUID().uuidString)"
        try updated.write(toFile: tmpPath, atomically: true, encoding: .utf8)
        try fm.setAttributes([.posixPermissions: NSNumber(value: Int16(0o600))], ofItemAtPath: tmpPath)
        if fm.fileExists(atPath: envPath) {
            _ = try fm.replaceItemAt(URL(fileURLWithPath: envPath), withItemAt: URL(fileURLWithPath: tmpPath))
        } else {
            try fm.moveItem(atPath: tmpPath, toPath: envPath)
        }
    }

    private func randomHex(byteCount: Int) throws -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        let status = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        guard status == errSecSuccess else {
            throw NSError(domain: "DigbySelfHost", code: Int(status), userInfo: [
                NSLocalizedDescriptionKey: "Could not generate cryptographic random secrets on this Mac."
            ])
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private func downloadAtomically(from urlString: String, to destinationPath: String, mode: Int16 = 0o644) throws {
        guard let url = URL(string: urlString) else {
            throw NSError(domain: "DigbySelfHost", code: 1, userInfo: [
                NSLocalizedDescriptionKey: "Invalid download URL: \(urlString)"
            ])
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 45)
        req.setValue("Digby-macOS", forHTTPHeaderField: "User-Agent")

        let sem = DispatchSemaphore(value: 0)
        var resultData: Data?
        var resultError: Error?
        var statusCode = 0

        URLSession.shared.dataTask(with: req) { data, response, err in
            resultError = err
            if let http = response as? HTTPURLResponse { statusCode = http.statusCode }
            resultData = data
            sem.signal()
        }.resume()

        if sem.wait(timeout: .now() + 50) == .timedOut {
            throw NSError(domain: "DigbySelfHost", code: 2, userInfo: [
                NSLocalizedDescriptionKey: "Timed out downloading \(url.lastPathComponent)."
            ])
        }
        if let err = resultError { throw err }
        guard (200...299).contains(statusCode), let data = resultData, !data.isEmpty else {
            throw NSError(domain: "DigbySelfHost", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "Failed downloading \(url.lastPathComponent) (HTTP \(statusCode))."
            ])
        }

        let fm = FileManager.default
        let dir = (destinationPath as NSString).deletingLastPathComponent
        try fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
        let tmpPath = "\(dir)/.digby-fetch.\(UUID().uuidString)"
        try data.write(to: URL(fileURLWithPath: tmpPath), options: .atomic)
        try fm.setAttributes([.posixPermissions: NSNumber(value: mode)], ofItemAtPath: tmpPath)
        if fm.fileExists(atPath: destinationPath) {
            _ = try fm.replaceItemAt(URL(fileURLWithPath: destinationPath), withItemAt: URL(fileURLWithPath: tmpPath))
        } else {
            try fm.moveItem(atPath: tmpPath, toPath: destinationPath)
        }
    }

    // MARK: - Zero-Terminal Install & Update Flow

    func installOrUpdate(
        options: InstallOptions,
        onProgress: @escaping (ProgressEvent) -> Void,
        completion: @escaping (Result<LaunchTarget, Error>) -> Void
    ) {
        let cleanAdminEmail = options.adminEmail.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanAdminPassword = options.adminPassword.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanAdminPassword.isEmpty {
            if cleanAdminEmail.isEmpty || !cleanAdminEmail.contains("@") {
                DispatchQueue.main.async {
                    completion(.failure(NSError(domain: "DigbySelfHost", code: 32, userInfo: [
                        NSLocalizedDescriptionKey: "Enter your administrator email address along with your password."
                    ])))
                }
                return
            }
            if cleanAdminPassword.count < 8 {
                DispatchQueue.main.async {
                    completion(.failure(NSError(domain: "DigbySelfHost", code: 33, userInfo: [
                        NSLocalizedDescriptionKey: "Administrator password must be at least 8 characters."
                    ])))
                }
                return
            }
        }

        guard beginBusy() else {
            DispatchQueue.main.async {
                completion(.failure(NSError(domain: "DigbySelfHost", code: 10, userInfo: [
                    NSLocalizedDescriptionKey: "An install or update is already running."
                ])))
            }
            return
        }

        let emit: (Int, String, String?, String?) -> Void = { step, label, detail, logLine in
            DispatchQueue.main.async {
                onProgress(ProgressEvent(step: step, totalSteps: 6, label: label, detail: detail, logLine: logLine))
            }
        }

        queue.async { [weak self] in
            guard let self = self else { return }
            defer { self.endBusy() }

            do {
                let fm = FileManager.default
                let dir = (options.installDir as NSString).expandingTildeInPath
                guard !dir.isEmpty else {
                    throw NSError(domain: "DigbySelfHost", code: 11, userInfo: [
                        NSLocalizedDescriptionKey: "Please choose a valid install folder."
                    ])
                }

                // Step 1: Verify Docker daemon & prepare folder layout
                emit(1, "Checking Docker & install folder", dir, "Preparing \(dir)…")
                guard let dockerBin = self.resolveExecutable("docker") else {
                    throw NSError(domain: "DigbySelfHost", code: 12, userInfo: [
                        NSLocalizedDescriptionKey: "Docker CLI was not found. Install Docker Desktop or OrbStack first."
                    ])
                }
                let infoRes = self.runCommand(dockerBin, arguments: ["info", "--format", "{{.MemTotal}}"])
                guard infoRes.exitCode == 0 else {
                    throw NSError(domain: "DigbySelfHost", code: 13, userInfo: [
                        NSLocalizedDescriptionKey: "Docker is installed but not running yet. Click 'Start Docker' and wait a few seconds."
                    ])
                }
                let memBytes = Int64(infoRes.output.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
                let memGB = Int(memBytes / 1_073_741_824)

                let composeCheck = self.runCommand(dockerBin, arguments: ["compose", "version"])
                guard composeCheck.exitCode == 0 else {
                    throw NSError(domain: "DigbySelfHost", code: 14, userInfo: [
                        NSLocalizedDescriptionKey: "Docker Compose v2 is required."
                    ])
                }

                try fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
                try fm.createDirectory(atPath: "\(dir)/branding", withIntermediateDirectories: true)
                try fm.createDirectory(atPath: "\(dir)/deploy/selfhost", withIntermediateDirectories: true)
                try fm.createDirectory(atPath: "\(dir)/deploy-state", withIntermediateDirectories: true)
                try? fm.setAttributes([.posixPermissions: NSNumber(value: Int16(0o775))], ofItemAtPath: "\(dir)/deploy-state")
                DigbyServerConfig.shared.localInstallDirectory = dir

                // Step 2: Download stack files atomically
                emit(2, "Downloading Digby stack files", "Compose, Caddyfile, and updater", nil)
                let composePath = "\(dir)/\(Self.composeFilename)"
                if !fm.fileExists(atPath: composePath) || options.refreshCompose {
                    if fm.fileExists(atPath: composePath) {
                        let bak = "\(composePath).bak.\(Int(Date().timeIntervalSince1970))"
                        try? fm.copyItem(atPath: composePath, toPath: bak)
                    }
                    try self.downloadAtomically(
                        from: "\(Self.rawBase)/\(Self.composeFilename)",
                        to: composePath,
                        mode: 0o644
                    )
                    emit(2, "Downloading Digby stack files", nil, "Downloaded \(Self.composeFilename)")
                }

                let caddyPath = "\(dir)/deploy/selfhost/Caddyfile"
                if !fm.fileExists(atPath: caddyPath) {
                    try self.downloadAtomically(
                        from: "\(Self.rawBase)/deploy/selfhost/Caddyfile",
                        to: caddyPath,
                        mode: 0o644
                    )
                    emit(2, "Downloading Digby stack files", nil, "Downloaded deploy/selfhost/Caddyfile")
                }

                let updatePath = "\(dir)/update.sh"
                try self.downloadAtomically(
                    from: "\(Self.rawBase)/scripts/selfhost/update.sh",
                    to: updatePath,
                    mode: 0o755
                )
                emit(2, "Downloading Digby stack files", nil, "Installed latest update.sh")

                let envPath = "\(dir)/.env"
                let isNewEnv = !fm.fileExists(atPath: envPath)
                if isNewEnv {
                    try self.downloadAtomically(
                        from: "\(Self.rawBase)/selfhost.env.example",
                        to: envPath,
                        mode: 0o600
                    )
                    emit(2, "Downloading Digby stack files", nil, "Created fresh .env (chmod 600)")
                }

                // Step 3: Generate cryptographic local secrets & apply settings (never clobbering existing secrets)
                emit(3, "Configuring local secrets & settings", isNewEnv ? "Generating unique machine secrets" : "Keeping existing .env secrets", nil)
                if (self.readEnvKey("JWT_SECRET", envPath: envPath) ?? "").isEmpty {
                    try self.setEnvKey("JWT_SECRET", value: try self.randomHex(byteCount: 32), envPath: envPath)
                }
                if (self.readEnvKey("JWT_REFRESH_SECRET", envPath: envPath) ?? "").isEmpty {
                    try self.setEnvKey("JWT_REFRESH_SECRET", value: try self.randomHex(byteCount: 32), envPath: envPath)
                }
                let pgVolumeExists = self.runCommand(
                    dockerBin,
                    arguments: ["volume", "inspect", "digby-selfhost_digby_postgres_data"]
                ).exitCode == 0
                let existingPgPass = self.readEnvKey("POSTGRES_PASSWORD", envPath: envPath) ?? ""
                if existingPgPass.isEmpty || (isNewEnv && !pgVolumeExists && existingPgPass == "digby-local-password-change-me") {
                    try self.setEnvKey("POSTGRES_PASSWORD", value: try self.randomHex(byteCount: 16), envPath: envPath)
                }

                let port = Int(self.readEnvKey("SELFHOST_PORT", envPath: envPath) ?? "") ?? 8080
                if isNewEnv {
                    if options.lanAccess {
                        try self.setEnvKey("SELFHOST_BIND_ADDR", value: "0.0.0.0", envPath: envPath)
                    } else {
                        try self.setEnvKey("SELFHOST_BIND_ADDR", value: "127.0.0.1", envPath: envPath)
                        try self.setEnvKey("SELFHOST_PUBLIC_URL", value: "http://localhost:\(port)", envPath: envPath)
                        try self.setEnvKey("COOKIE_SECURE", value: "false", envPath: envPath)
                    }
                    if !cleanAdminEmail.isEmpty {
                        try self.setEnvKey("SELFHOST_ADMIN_EMAIL", value: cleanAdminEmail, envPath: envPath)
                        try self.setEnvKey("SELFHOST_ADMIN_FIRST_SIGNUP", value: "", envPath: envPath)
                    } else if !options.lanAccess {
                        try self.setEnvKey("SELFHOST_ADMIN_EMAIL", value: "", envPath: envPath)
                        try self.setEnvKey("SELFHOST_ADMIN_FIRST_SIGNUP", value: "1", envPath: envPath)
                    }
                    if options.enableLocalSTT && (memBytes == 0 || memGB >= 4) {
                        try self.setEnvKey("STT_BASE_URL", value: "http://stt:5092/v1", envPath: envPath)
                    }
                }
                if options.enableLocalBrowser {
                    if (self.readEnvKey("BROWSER_SERVICE_SECRET", envPath: envPath) ?? "").isEmpty {
                        try self.setEnvKey("BROWSER_SERVICE_SECRET", value: try self.randomHex(byteCount: 32), envPath: envPath)
                    }
                    try self.setEnvKey("BROWSER_SERVICE_ENABLED", value: "1", envPath: envPath)
                    if (self.readEnvKey("BROWSER_SERVICE_URL", envPath: envPath) ?? "").isEmpty {
                        try self.setEnvKey("BROWSER_SERVICE_URL", value: "http://browser-service:3100", envPath: envPath)
                    }
                }

                // Step 4: Configure 1-click UI Update watcher & nightly auto-updates (macOS LaunchAgents)
                emit(4, "Enabling 1-click updates & LaunchAgents", "Setting up native macOS background updater", nil)
                let updaterEnv = ["DIGBY_DIR": dir, "DIGBY_SKIP_DOCKER_RELOAD": "1"]
                if options.enableDeployButton {
                    let res = self.runCommand("/bin/sh", arguments: [updatePath, "--enable-deploy-button"], cwd: dir, extraEnv: updaterEnv) { line in
                        emit(4, "Enabling 1-click updates & LaunchAgents", nil, line)
                    }
                    if res.exitCode != 0 {
                        emit(4, "Enabling 1-click updates & LaunchAgents", nil, "Note: deploy watcher exited \(res.exitCode)")
                    }
                } else {
                    _ = self.runCommand("/bin/sh", arguments: [updatePath, "--disable-deploy-button"], cwd: dir, extraEnv: updaterEnv)
                }

                if options.enableAutoUpdate {
                    let autoRes = self.runCommand("/bin/sh", arguments: [updatePath, "--enable-auto"], cwd: dir, extraEnv: updaterEnv) { line in
                        emit(4, "Enabling 1-click updates & LaunchAgents", nil, line)
                    }
                    if autoRes.exitCode != 0 {
                        emit(4, "Enabling 1-click updates & LaunchAgents", nil, "Note: auto-update setup exited \(autoRes.exitCode)")
                    }
                } else {
                    let autoRes = self.runCommand("/bin/sh", arguments: [updatePath, "--disable-auto"], cwd: dir, extraEnv: updaterEnv)
                    if autoRes.exitCode != 0 {
                        emit(4, "Enabling 1-click updates & LaunchAgents", nil, "Note: auto-update disable exited \(autoRes.exitCode)")
                    }
                }

                // Step 5: Pull published multi-arch images
                emit(5, "Downloading Digby container images", "Pulling latest Apple Silicon / Intel images from GHCR…", nil)
                let sttURL = self.readEnvKey("STT_BASE_URL", envPath: envPath) ?? ""
                let useSTT = sttURL.hasPrefix("http://stt:") || sttURL.hasPrefix("http://stt/")
                let useBrowser = self.readEnvKey("BROWSER_SERVICE_ENABLED", envPath: envPath) == "1"
                    && !(self.readEnvKey("BROWSER_SERVICE_SECRET", envPath: envPath) ?? "").isEmpty
                var baseArgs = ["compose", "-f", Self.composeFilename]
                if useSTT { baseArgs += ["--profile", "stt"] }
                if useBrowser { baseArgs += ["--profile", "browser"] }

                let pullRes = self.runCommand(dockerBin, arguments: baseArgs + ["pull"], cwd: dir) { line in
                    emit(5, "Downloading Digby container images", nil, line)
                }
                guard pullRes.exitCode == 0 else {
                    throw NSError(domain: "DigbySelfHost", code: 15, userInfo: [
                        NSLocalizedDescriptionKey: "Failed to pull Digby Docker images. Check your internet connection and Docker disk space."
                    ])
                }

                // Step 6: Start / recreate stack and wait for healthy
                emit(6, "Starting Digby & waiting for health", "Applying migrations and starting services…", nil)
                let upRes = self.runCommand(dockerBin, arguments: baseArgs + ["up", "-d", "--remove-orphans"], cwd: dir) { line in
                    emit(6, "Starting Digby & waiting for health", nil, line)
                }
                guard upRes.exitCode == 0 else {
                    throw NSError(domain: "DigbySelfHost", code: 16, userInfo: [
                        NSLocalizedDescriptionKey: "Docker Compose failed to start Digby containers."
                    ])
                }

                var ready = false
                for attempt in 1...60 {
                    if self.checkLocalHealthSync(port: port, timeout: 1.5) {
                        ready = true
                        break
                    }
                    if attempt % 5 == 0 {
                        emit(6, "Starting Digby & waiting for health", "Waiting for backend readiness (\(attempt * 2)s)…", nil)
                    }
                    Thread.sleep(forTimeInterval: 2.0)
                }
                guard ready else {
                    throw NSError(domain: "DigbySelfHost", code: 17, userInfo: [
                        NSLocalizedDescriptionKey: "Digby containers started, but /api/health did not respond within 120s. Open Logs or Docker Desktop to inspect."
                    ])
                }

                let targetOrigin = "http://localhost:\(port)"
                DigbyServerConfig.shared.setServerOrigin(targetOrigin)

                let launchTarget: LaunchTarget
                if !cleanAdminEmail.isEmpty && !cleanAdminPassword.isEmpty {
                    emit(6, "Creating Administrator account", "Setting up \(cleanAdminEmail) as Admin…", "Creating administrator account…")
                    launchTarget = try self.createOrClaimLocalAdminSync(
                        port: port,
                        email: cleanAdminEmail,
                        password: cleanAdminPassword,
                        dockerBin: dockerBin
                    )
                } else {
                    let probe = self.probeLocalAdminStateSync(dockerBin: dockerBin)
                    let needsAdmin = probe.known ? (probe.adminCount == 0) : isNewEnv
                    let launchPath: String
                    if needsAdmin {
                        launchPath = (probe.known && probe.userCount > 0)
                            ? "/setup"
                            : "/login?signup=true&redirect=/setup"
                    } else {
                        launchPath = "/"
                    }
                    let launchURL = URL(string: "\(targetOrigin)\(launchPath)") ?? DigbyServerConfig.shared.homeURL
                    let envHasAutoAdmin = !(self.readEnvKey("SELFHOST_ADMIN_EMAIL", envPath: envPath) ?? "").isEmpty
                        || (self.readEnvKey("SELFHOST_ADMIN_FIRST_SIGNUP", envPath: envPath) ?? "") == "1"
                    let stayForAdminRecovery = probe.known && probe.adminCount == 0 && (!isNewEnv || !envHasAutoAdmin)
                    launchTarget = LaunchTarget(
                        url: launchURL,
                        session: nil,
                        needsAdminRecovery: stayForAdminRecovery
                    )
                }

                DispatchQueue.main.async {
                    completion(.success(launchTarget))
                }
            } catch {
                DispatchQueue.main.async {
                    completion(.failure(error))
                }
            }
        }
    }

    // MARK: - Quick Lifecycle Controls

    func startDockerApplication() {
        let provider = detectDockerProviderApp()
        if let appName = provider.appName {
            _ = runCommand("/usr/bin/open", arguments: ["-a", appName])
        } else {
            if let url = URL(string: "https://orbstack.dev") {
                NSWorkspace.shared.open(url)
            }
        }
    }

    func controlStack(action: String, installDir rawDir: String? = nil, completion: @escaping (Result<String, Error>) -> Void) {
        let dir = ((rawDir ?? DigbyServerConfig.shared.localInstallDirectory) as NSString).expandingTildeInPath
        guard beginBusy() else {
            DispatchQueue.main.async {
                completion(.failure(NSError(domain: "DigbySelfHost", code: 10, userInfo: [
                    NSLocalizedDescriptionKey: "Another server operation is already running."
                ])))
            }
            return
        }
        queue.async { [weak self] in
            guard let self = self else { return }
            defer { self.endBusy() }
            guard let dockerBin = self.resolveExecutable("docker") else {
                DispatchQueue.main.async {
                    completion(.failure(NSError(domain: "DigbySelfHost", code: 12, userInfo: [
                        NSLocalizedDescriptionKey: "Docker CLI not found."
                    ])))
                }
                return
            }
            let envPath = "\(dir)/.env"
            let sttURL = self.readEnvKey("STT_BASE_URL", envPath: envPath) ?? ""
            let useSTT = sttURL.hasPrefix("http://stt:") || sttURL.hasPrefix("http://stt/")
            let useBrowser = self.readEnvKey("BROWSER_SERVICE_ENABLED", envPath: envPath) == "1"
                && !(self.readEnvKey("BROWSER_SERVICE_SECRET", envPath: envPath) ?? "").isEmpty
            var args = ["compose", "-f", Self.composeFilename]
            if useSTT { args += ["--profile", "stt"] }
            if useBrowser { args += ["--profile", "browser"] }
            switch action {
            case "start": args += ["up", "-d"]
            case "stop": args += ["stop"]
            case "restart": args += ["restart"]
            default:
                DispatchQueue.main.async {
                    completion(.failure(NSError(domain: "DigbySelfHost", code: 20, userInfo: [
                        NSLocalizedDescriptionKey: "Unknown server action: \(action)"
                    ])))
                }
                return
            }
            let res = self.runCommand(dockerBin, arguments: args, cwd: dir)
            DispatchQueue.main.async {
                if res.exitCode == 0 {
                    completion(.success("Server \(action) completed."))
                } else {
                    completion(.failure(NSError(domain: "DigbySelfHost", code: Int(res.exitCode), userInfo: [
                        NSLocalizedDescriptionKey: res.output.isEmpty ? "docker compose \(action) failed." : String(res.output.suffix(400))
                    ])))
                }
            }
        }
    }

    func setAutoUpdateEnabled(
        _ enabled: Bool,
        installDir rawDir: String? = nil,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        setAutomationFlag(
            flag: enabled ? "--enable-auto" : "--disable-auto",
            successMessage: enabled
                ? "Automatic nightly updates enabled (4:00 AM via macOS LaunchAgent)."
                : "Automatic nightly updates disabled.",
            installDir: rawDir,
            completion: completion
        )
    }

    func setDeployButtonEnabled(
        _ enabled: Bool,
        installDir rawDir: String? = nil,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        setAutomationFlag(
            flag: enabled ? "--enable-deploy-button" : "--disable-deploy-button",
            successMessage: enabled
                ? "1-click in-app updates enabled (macOS LaunchAgent watcher installed)."
                : "1-click in-app updates disabled.",
            installDir: rawDir,
            completion: completion
        )
    }

    private func setAutomationFlag(
        flag: String,
        successMessage: String,
        installDir rawDir: String? = nil,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        let dir = ((rawDir ?? DigbyServerConfig.shared.localInstallDirectory) as NSString).expandingTildeInPath
        guard beginBusy() else {
            DispatchQueue.main.async {
                completion(.failure(NSError(domain: "DigbySelfHost", code: 10, userInfo: [
                    NSLocalizedDescriptionKey: "Another server operation is already running."
                ])))
            }
            return
        }
        queue.async { [weak self] in
            guard let self = self else { return }
            defer { self.endBusy() }
            let fm = FileManager.default
            guard fm.fileExists(atPath: dir) else {
                DispatchQueue.main.async {
                    completion(.failure(NSError(domain: "DigbySelfHost", code: 21, userInfo: [
                        NSLocalizedDescriptionKey: "Install folder not found at \(dir). Install Digby first."
                    ])))
                }
                return
            }
            let updatePath = "\(dir)/update.sh"
            if !fm.fileExists(atPath: updatePath) {
                do {
                    try self.downloadAtomically(
                        from: "\(Self.rawBase)/scripts/selfhost/update.sh",
                        to: updatePath,
                        mode: 0o755
                    )
                } catch {
                    DispatchQueue.main.async { completion(.failure(error)) }
                    return
                }
            }
            let updaterEnv = ["DIGBY_DIR": dir, "DIGBY_SKIP_DOCKER_RELOAD": "1"]
            let res = self.runCommand("/bin/sh", arguments: [updatePath, flag], cwd: dir, extraEnv: updaterEnv)
            DispatchQueue.main.async {
                if res.exitCode == 0 {
                    completion(.success(successMessage))
                } else {
                    let detail = res.output.trimmingCharacters(in: .whitespacesAndNewlines)
                    completion(.failure(NSError(domain: "DigbySelfHost", code: Int(res.exitCode), userInfo: [
                        NSLocalizedDescriptionKey: detail.isEmpty
                            ? "update.sh \(flag) failed (exit \(res.exitCode))."
                            : String(detail.suffix(400))
                    ])))
                }
            }
        }
    }

    func openInstallFolderInFinder(installDir rawDir: String? = nil) {
        let dir = ((rawDir ?? DigbyServerConfig.shared.localInstallDirectory) as NSString).expandingTildeInPath
        let url = URL(fileURLWithPath: dir)
        if FileManager.default.fileExists(atPath: dir) {
            NSWorkspace.shared.open(url)
        } else {
            NSWorkspace.shared.open(FileManager.default.homeDirectoryForCurrentUser)
        }
    }
}

private extension CharacterSet {
    static let carriageReturns = CharacterSet(charactersIn: "\r")
}
