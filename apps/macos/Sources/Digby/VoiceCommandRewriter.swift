import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

// ── System-Wide Voice Command Classifier & Dual-Engine Rewriter ──────────────
// Turns spoken voice commands into instant in-place edits or newly generated
// text at the user's cursor in ANY macOS app:
//   - Highlight text + say "rewrite this more concisely" / "make it friendlier"
//     / "fix grammar" / "translate to French" / "turn this into bullet points"
//   - Or anywhere with no selection, say "Digby, write a polite follow-up email
//     to Sarah about Thursday's meeting" or "Hey Digby, rewrite this to be shorter"
//
// Dual rewrite engine:
//   1. Digby Cloud (`POST https://digby.ai/api/digby/voice-rewrite`) using
//      Digby's fast utility LLM + the signed-in desktop session token.
//   2. On-device Apple Intelligence (`FoundationModels` on macOS 26+) for
//      zero-latency local/offline rewriting.

enum VoiceAction: Equatable {
    case dictate(String)
    case rewriteSelection(instruction: String, sourceText: String)
    case rewriteField(instruction: String, sourceText: String)
    case generate(instruction: String)
    /// Spoken transcript looks like a rewrite command targeting highlighted text
    /// in an external app where AXSelectedText was unavailable (e.g. Chrome/Electron).
    case needsSelectionProbe(instruction: String, wakeTriggered: Bool)
}

enum VoiceCommandClassifier {
    private static let wakeRegex = try! NSRegularExpression(
        pattern: #"^(?:(?:hey|ok|okay|yo|hi)\s+)?digby(?:[,:\-–—\s]+)(.+)$"#,
        options: [.caseInsensitive]
    )

    /// Matches an unambiguous wake-word address ("Hey Digby ...", "OK Digby ...", or
    /// "Digby, ..." / "Digby: ..."), excluding ordinary prose that starts with "Digby ...".
    private static let explicitWakeAddressRegex = try! NSRegularExpression(
        pattern: #"^(?:(?:hey|ok|okay|yo|hi)\s+digby(?:[,:\-–—\s]+)|digby\s*[,:\-–—]\s*)(.+)$"#,
        options: [.caseInsensitive]
    )

    private static let selectionRewriteRegex = try! NSRegularExpression(
        pattern: #"^(?:please\s+|can\s+you\s+|could\s+you\s+)?(?:rewrite|rephrase|reword|polish|proofread|summarize|summarise|shorten|condense|expand(?:\s+on)?|elaborate(?:\s+on)?|translate|improve|clean\s+up|clean\s+(?:this|it)\s+up|tone\s+(?:this|it)\s+down|fix\s+(?:the\s+)?(?:grammar|spelling|punctuation|typos|tone|wording|this|it)|make\s+(?:this|it)\b|turn\s+(?:this|it)\s+into\b|convert\s+(?:this|it)\s+(?:to|into)\b|format\s+(?:this|it)\s+(?:as|into)\b|change\s+(?:the\s+)?tone\b|reply\s+to\s+(?:this|it)\b|respond\s+to\s+(?:this|it)\b|edit\s+(?:this|it)\b|put\s+(?:this|it)\s+in(?:to)?\b)"#,
        options: [.caseInsensitive]
    )

    private static let explicitThisTargetRegex = try! NSRegularExpression(
        pattern: #"\b(?:this|it|the\s+(?:text|draft|message|email|paragraph|sentence|selection|highlighted))\b"#,
        options: [.caseInsensitive]
    )

    private static let generationVerbRegex = try! NSRegularExpression(
        pattern: #"^(?:please\s+|can\s+you\s+|could\s+you\s+)?(?:write|draft|compose|create|generate|reply|respond|explain|list|give\s+me|help\s+me\s+write)\b"#,
        options: [.caseInsensitive]
    )

    private static let conversationalQuestionRegex = try! NSRegularExpression(
        pattern: #"^(?:(?:have|has|had|did|do|does|can|could|will|would|should|shall|may|might|are|is|was|were|am|haven't|hasn't|hadn't|didn't|don't|doesn't|can't|couldn't|won't|wouldn't|shouldn't|aren't|isn't|wasn't|weren't)\s+(?:you|we|they|he|she|it|i|there|this|that|these|those|anyone|anybody|someone|somebody|everyone|everybody)\b|(?:what|where|when|why|who|whom|whose|which|how)\s+(?:is|are|was|were|do|does|did|have|has|had|can|could|will|would|should|much|many|long|far|often|about|else|time|kind|sort|happened|comes?|goes?)\b|(?:what's|what're|what'd|where's|where're|when's|why's|who's|who're|how's|how're|how'd)\b)"#,
        options: [.caseInsensitive]
    )

    static func classify(
        transcript: String,
        target: DictationTarget,
        settings: VoiceSettingsData
    ) -> VoiceAction {
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .dictate("") }
        guard settings.voiceCommandsEnabled else { return .dictate(trimmed) }

        let selected = target.selectedText?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasSelection = (selected != nil && !(selected!.isEmpty))
        let field = target.fieldText?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasField = (field != nil && !(field!.isEmpty))

        // 1. Explicit "Digby, ..." / "Hey Digby, ..." wake command
        if let wake = extractWakeCommand(trimmed) {
            let cmd = wake.body
            // Inside Digby's own chat composer with NO selection, "Digby, ..." is
            // normal conversation directed at Digby — don't hijack it as a rewrite!
            if target.isDigbyMainChat && !hasSelection {
                return .dictate(trimmed)
            }
            // Conversational questions ("Digby, have you done this, this, and this?")
            // must dictate verbatim rather than triggering selection/field rewrites or generation.
            if looksLikeConversationalQuestion(cmd) {
                return .dictate(trimmed)
            }
            if hasSelection, let src = selected {
                if wake.isExplicitAddress || looksLikeRewriteCommand(cmd) {
                    return .rewriteSelection(instruction: cmd, sourceText: src)
                }
            }
            if looksLikeRewriteCommand(cmd) {
                if !target.isDigbyMainChat && SystemDictation.isAccessibilityTrusted {
                    return .needsSelectionProbe(instruction: cmd, wakeTriggered: true)
                }
                if hasField, let f = field {
                    return .rewriteField(instruction: cmd, sourceText: f)
                }
            }
            if !target.isDigbyMainChat && looksLikeGeneration(cmd) {
                return .generate(instruction: cmd)
            }
        }

        // 2. Implicit edit/rewrite command when text IS selected (any app, incl. Digby composer)
        if hasSelection, let src = selected, looksLikeRewriteCommand(trimmed) {
            return .rewriteSelection(instruction: trimmed, sourceText: src)
        }

        // 3. Implicit edit/rewrite command in an external app referencing "this"/"it"
        //    (handles Chrome/Slack/Electron where AXSelectedText may not be exposed)
        if !target.isDigbyMainChat && looksLikeRewriteCommand(trimmed) && referencesExistingText(trimmed) {
            if SystemDictation.isAccessibilityTrusted {
                return .needsSelectionProbe(instruction: trimmed, wakeTriggered: false)
            }
            if hasField, let f = field {
                return .rewriteField(instruction: trimmed, sourceText: f)
            }
        }

        return .dictate(trimmed)
    }

    static func resolveAfterProbe(
        instruction: String,
        wakeTriggered: Bool,
        originalTranscript: String,
        probedSelection: String?,
        target: DictationTarget
    ) -> VoiceAction {
        if looksLikeConversationalQuestion(instruction) {
            return .dictate(originalTranscript)
        }
        if let sel = probedSelection?.trimmingCharacters(in: .whitespacesAndNewlines), !sel.isEmpty {
            return .rewriteSelection(instruction: instruction, sourceText: sel)
        }
        if let field = target.fieldText?.trimmingCharacters(in: .whitespacesAndNewlines), !field.isEmpty {
            return .rewriteField(instruction: instruction, sourceText: field)
        }
        if wakeTriggered && looksLikeGeneration(instruction) {
            return .generate(instruction: instruction)
        }
        return .dictate(originalTranscript)
    }

    private struct WakeMatch {
        let body: String
        let isExplicitAddress: Bool
    }

    private static func extractWakeCommand(_ text: String) -> WakeMatch? {
        let ns = text as NSString
        let range = NSRange(location: 0, length: ns.length)
        if let m = explicitWakeAddressRegex.firstMatch(in: text, options: [], range: range),
           m.numberOfRanges >= 2 {
            let body = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard body.count >= 3 else { return nil }
            return WakeMatch(body: body, isExplicitAddress: true)
        }
        guard let m = wakeRegex.firstMatch(in: text, options: [], range: range),
              m.numberOfRanges >= 2 else { return nil }
        let body = ns.substring(with: m.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
        guard body.count >= 3 else { return nil }
        return WakeMatch(body: body, isExplicitAddress: false)
    }

    private static func looksLikeRewriteCommand(_ text: String) -> Bool {
        let ns = text as NSString
        let range = NSRange(location: 0, length: ns.length)
        return selectionRewriteRegex.firstMatch(in: text, options: [], range: range) != nil
    }

    private static func referencesExistingText(_ text: String) -> Bool {
        let ns = text as NSString
        let range = NSRange(location: 0, length: ns.length)
        return explicitThisTargetRegex.firstMatch(in: text, options: [], range: range) != nil
    }

    static func looksLikeGeneration(_ text: String) -> Bool {
        let ns = text as NSString
        let range = NSRange(location: 0, length: ns.length)
        return generationVerbRegex.firstMatch(in: text, options: [], range: range) != nil
    }

    static func looksLikeConversationalQuestion(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if looksLikeRewriteCommand(trimmed) || looksLikeGeneration(trimmed) {
            return false
        }
        if trimmed.hasSuffix("?") { return true }
        let ns = trimmed as NSString
        let range = NSRange(location: 0, length: ns.length)
        return conversationalQuestionRegex.firstMatch(in: trimmed, options: [], range: range) != nil
    }
}

// MARK: - Dual-Engine Rewriter (Digby Cloud + On-Device Apple Intelligence)

final class VoiceCommandRewriter {
    static let shared = VoiceCommandRewriter()
    private static var endpointURL: URL { DigbyServerConfig.shared.voiceRewriteURL }

    struct RewriteOutput {
        let text: String
        let engineLabel: String
    }

    func execute(
        instruction: String,
        selectedText: String?,
        appName: String,
        settings: VoiceSettingsData,
        authToken: String?,
        ghost: Bool = false,
        completion: @escaping (Result<RewriteOutput, Error>) -> Void
    ) {
        // Ghost chat privacy invariant: NEVER send Ghost text to cloud voice-rewrite.
        // Only on-device Apple Intelligence (FoundationModels) is permitted.
        if ghost {
            if AppleIntelligenceCleaner.isAvailable {
                runAppleIntelligence(
                    instruction: instruction,
                    selectedText: selectedText,
                    appName: appName,
                    settings: settings,
                    completion: completion
                )
            } else {
                completion(.failure(RewriteError.unavailable("Ghost chat voice rewrites stay on-device and require Apple Intelligence (macOS 26+).")))
            }
            return
        }

        let pref = settings.rewriteEngine
        let hasToken = (authToken != nil && !(authToken!.isEmpty))

        switch pref {
        case .appleIntelligence:
            runAppleIntelligence(
                instruction: instruction,
                selectedText: selectedText,
                appName: appName,
                settings: settings,
                completion: completion
            )

        case .digbyCloud:
            runDigbyCloud(
                instruction: instruction,
                selectedText: selectedText,
                appName: appName,
                settings: settings,
                authToken: authToken
            ) { result in
                if case .success = result {
                    completion(result)
                } else if AppleIntelligenceCleaner.isAvailable {
                    // Graceful offline fallback if Digby Cloud is unreachable
                    self.runAppleIntelligence(
                        instruction: instruction,
                        selectedText: selectedText,
                        appName: appName,
                        settings: settings,
                        completion: completion
                    )
                } else {
                    completion(result)
                }
            }

        case .auto:
            if hasToken {
                runDigbyCloud(
                    instruction: instruction,
                    selectedText: selectedText,
                    appName: appName,
                    settings: settings,
                    authToken: authToken
                ) { result in
                    if case .success = result {
                        completion(result)
                    } else if AppleIntelligenceCleaner.isAvailable {
                        self.runAppleIntelligence(
                            instruction: instruction,
                            selectedText: selectedText,
                            appName: appName,
                            settings: settings,
                            completion: completion
                        )
                    } else {
                        completion(result)
                    }
                }
            } else if AppleIntelligenceCleaner.isAvailable {
                runAppleIntelligence(
                    instruction: instruction,
                    selectedText: selectedText,
                    appName: appName,
                    settings: settings,
                    completion: completion
                )
            } else {
                completion(.failure(RewriteError.unavailable("Sign in to Digby or enable Apple Intelligence in macOS Settings to use voice rewrite commands.")))
            }
        }
    }

    enum RewriteError: LocalizedError {
        case unavailable(String)
        case requestFailed(String)

        var errorDescription: String? {
            switch self {
            case .unavailable(let msg), .requestFailed(let msg): return msg
            }
        }
    }

    // MARK: - Engine 1: Digby Cloud (/api/digby/voice-rewrite)

    private func runDigbyCloud(
        instruction: String,
        selectedText: String?,
        appName: String,
        settings: VoiceSettingsData,
        authToken: String?,
        completion: @escaping (Result<RewriteOutput, Error>) -> Void
    ) {
        guard let token = authToken, !token.isEmpty else {
            completion(.failure(RewriteError.unavailable("Sign in to Digby to use cloud voice rewriting.")))
            return
        }

        var req = URLRequest(url: Self.endpointURL)
        req.httpMethod = "POST"
        req.timeoutInterval = 14
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")

        var payload: [String: Any] = [
            "instruction": instruction,
            "appName": appName,
            "mode": (selectedText != nil && !(selectedText!.isEmpty)) ? "rewrite" : "generate",
            "vocabulary": settings.vocabulary,
        ]
        if let sel = selectedText, !sel.isEmpty {
            payload["selectedText"] = sel
        }
        if !settings.customCleanupPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            payload["customPrompt"] = settings.customCleanupPrompt
        }

        guard let bodyData = try? JSONSerialization.data(withJSONObject: payload) else {
            completion(.failure(RewriteError.requestFailed("Couldn't encode rewrite request.")))
            return
        }
        req.httpBody = bodyData

        URLSession.shared.dataTask(with: req) { data, response, error in
            if let error = error {
                DispatchQueue.main.async {
                    completion(.failure(RewriteError.requestFailed(error.localizedDescription)))
                }
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status >= 200 && status < 300,
                  let data = data,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let text = (json["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !text.isEmpty else {
                let errMsg = (data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })?["error"] as? String
                    ?? "Digby rewrite failed (HTTP \(status))"
                DispatchQueue.main.async {
                    completion(.failure(RewriteError.requestFailed(errMsg)))
                }
                return
            }
            DispatchQueue.main.async {
                completion(.success(RewriteOutput(text: text, engineLabel: "Digby Rewrite")))
            }
        }.resume()
    }

    // MARK: - Engine 2: On-Device Apple Intelligence (macOS 26+)

    private func runAppleIntelligence(
        instruction: String,
        selectedText: String?,
        appName: String,
        settings: VoiceSettingsData,
        completion: @escaping (Result<RewriteOutput, Error>) -> Void
    ) {
        #if canImport(FoundationModels)
        if #available(macOS 26.0, *) {
            let isRewrite = (selectedText != nil && !(selectedText!.isEmpty))
            var systemInstructions = isRewrite
                ? """
                  You are Digby Voice, a precision text editor. Apply the user's spoken editing instruction to the provided text. \
                  Output ONLY the final replacement text ready to paste — no preamble, no explanations, no surrounding quotes, \
                  and no markdown fences unless code was requested. Preserve facts, names, URLs, and numbers unless asked to change them.
                  """
                : """
                  You are Digby Voice, a fast writing assistant. Fulfill the user's spoken writing command directly so the result \
                  can be pasted straight into their active app. Output ONLY the ready-to-paste text — no preamble, no 'Sure, here is...', \
                  and no surrounding quotes.
                  """
            if !appName.isEmpty {
                systemInstructions += "\nActive macOS app: \(appName)."
            }
            let cleanedVocab = settings.vocabulary.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            if !cleanedVocab.isEmpty {
                systemInstructions += "\nPreferred spellings: \(cleanedVocab.joined(separator: ", "))."
            }

            let prompt = isRewrite
                ? "Instruction: \(instruction)\n\nText to transform:\n\(selectedText!)"
                : instruction

            let lock = NSLock()
            var finished = false
            func finishOnce(_ res: Result<RewriteOutput, Error>) {
                lock.lock()
                let shouldRun = !finished
                finished = true
                lock.unlock()
                if shouldRun {
                    DispatchQueue.main.async { completion(res) }
                }
            }

            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 10.0) {
                finishOnce(.failure(RewriteError.requestFailed("On-device rewrite timed out.")))
            }

            let finalSys = systemInstructions
            Task.detached(priority: .userInitiated) {
                do {
                    let model = SystemLanguageModel(
                        useCase: .general,
                        guardrails: .permissiveContentTransformations
                    )
                    guard case .available = model.availability else {
                        finishOnce(.failure(RewriteError.unavailable("On-device Apple Intelligence is unavailable.")))
                        return
                    }
                    let session = LanguageModelSession(model: model, instructions: finalSys)
                    let response = try await session.respond(
                        to: prompt,
                        options: GenerationOptions(temperature: 0.3, maximumResponseTokens: 1536)
                    )
                    let cleaned = AppleIntelligenceCleaner.tidy(response.content, original: selectedText ?? instruction)
                    guard !cleaned.isEmpty else {
                        finishOnce(.failure(RewriteError.requestFailed("On-device rewrite returned empty text.")))
                        return
                    }
                    finishOnce(.success(RewriteOutput(text: cleaned, engineLabel: "Digby On-Device")))
                } catch {
                    finishOnce(.failure(RewriteError.requestFailed(error.localizedDescription)))
                }
            }
            return
        }
        #endif
        completion(.failure(RewriteError.unavailable("On-device Apple Intelligence requires macOS 26+.")))
    }
}
