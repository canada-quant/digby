import Carbon
import CoreGraphics
import Foundation

// ── Layout-Aware Carbon Keyboard Resolver ────────────────────────────────────
// Dynamically resolves single ASCII characters to their virtual CGKeyCode on
// the active macOS keyboard layout via TISCopyCurrentKeyboardLayoutInputSource
// + UCKeyTranslate (falling back to TISCopyCurrentASCIICapableKeyboardLayoutInputSource
// for Cyrillic / Arabic / Greek / CJK layouts so Cmd+A / Cmd+C / Cmd+V / Cmd+Q
// land on the intended key across AZERTY, QWERTZ, Dvorak, and non-Latin layouts).

final class KeyboardLayoutResolver {
    static let shared = KeyboardLayoutResolver()

    struct ResolvedKey: Equatable {
        let keyCode: CGKeyCode
        let extraFlags: CGEventFlags
    }

    private let lock = NSLock()
    private var charToKey: [Character: ResolvedKey] = [:]
    private var keyToAscii: [CGKeyCode: Character] = [:]
    private var built = false
    private var observer: NSObjectProtocol?

    private static let fallbackUSKeyCodes: [Character: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7,
        "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
        "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22,
        "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
        "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37,
        "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
        "n": 45, "m": 46, ".": 47, "`": 50, " ": 49,
    ]

    private init() {
        observer = DistributedNotificationCenter.default().addObserver(
            forName: NSNotification.Name(kTISNotifySelectedKeyboardInputSourceChanged as String),
            object: nil,
            queue: nil
        ) { [weak self] _ in
            self?.invalidate()
        }
    }

    deinit {
        if let observer = observer {
            DistributedNotificationCenter.default().removeObserver(observer)
        }
    }

    func invalidate() {
        lock.lock()
        built = false
        charToKey.removeAll(keepingCapacity: true)
        keyToAscii.removeAll(keepingCapacity: true)
        lock.unlock()
    }

    /// Resolve a lowercased single ASCII character (e.g. "a", "c", "v", "q")
    /// to the active keyboard layout's virtual keyCode (falling back to ASCII-capable
    /// layout, then US-ANSI table).
    func keyCode(forCharacter ch: Character) -> CGKeyCode {
        let lower = Character(String(ch).lowercased())
        ensureBuilt()
        lock.lock()
        let hit = charToKey[lower]?.keyCode
        lock.unlock()
        if let hit = hit { return hit }
        return Self.fallbackUSKeyCodes[lower] ?? 0
    }

    /// Reverse lookup: unmodified lowercased ASCII character produced by `keyCode`
    /// on the active keyboard layout.
    func asciiCharacter(forKeyCode keyCode: CGKeyCode) -> Character? {
        ensureBuilt()
        lock.lock()
        let hit = keyToAscii[keyCode]
        lock.unlock()
        return hit
    }

    private func ensureBuilt() {
        lock.lock()
        if built {
            lock.unlock()
            return
        }
        lock.unlock()

        var map: [Character: ResolvedKey] = [:]
        var reverse: [CGKeyCode: Character] = [:]

        // Populate from ASCII-capable layout first (handles Cyrillic/Arabic/CJK shortcuts),
        // then overlay current active layout so AZERTY/QWERTZ/Dvorak win for Latin chars.
        if let asciiSrc = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue() {
            populate(from: asciiSrc, into: &map, reverse: &reverse)
        }
        if let currentSrc = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() {
            populate(from: currentSrc, into: &map, reverse: &reverse)
        }

        lock.lock()
        charToKey = map
        keyToAscii = reverse
        built = true
        lock.unlock()
    }

    private func populate(
        from inputSource: TISInputSource,
        into map: inout [Character: ResolvedKey],
        reverse: inout [CGKeyCode: Character]
    ) {
        guard let rawPtr = TISGetInputSourceProperty(inputSource, kTISPropertyUnicodeKeyLayoutData) else {
            return
        }
        let cfData = Unmanaged<CFData>.fromOpaque(rawPtr).takeUnretainedValue()
        guard let bytes = CFDataGetBytePtr(cfData) else { return }
        let layoutPtr = UnsafeRawPointer(bytes).assumingMemoryBound(to: UCKeyboardLayout.self)
        let keyboardType = UInt32(LMGetKbdType())

        let layers: [(modifierState: UInt32, flags: CGEventFlags)] = [
            (0, []),
            (UInt32(shiftKey >> 8) & 0xFF, .maskShift),
        ]

        for (modState, extraFlags) in layers {
            for code in 0..<128 {
                var deadKeyState: UInt32 = 0
                var chars = [UniChar](repeating: 0, count: 4)
                var length: Int = 0
                let status = UCKeyTranslate(
                    layoutPtr,
                    UInt16(code),
                    UInt16(kUCKeyActionDisplay),
                    modState,
                    keyboardType,
                    OptionBits(kUCKeyTranslateNoDeadKeysBit),
                    &deadKeyState,
                    chars.count,
                    &length,
                    &chars
                )
                guard status == noErr, length == 1 else { continue }
                guard let scalar = UnicodeScalar(chars[0]), scalar.isASCII else { continue }
                let ch = Character(String(Character(scalar)).lowercased())
                let keyCode = CGKeyCode(code)
                if modState == 0 {
                    map[ch] = ResolvedKey(keyCode: keyCode, extraFlags: [])
                    reverse[keyCode] = ch
                } else if map[ch] == nil {
                    map[ch] = ResolvedKey(keyCode: keyCode, extraFlags: extraFlags)
                }
            }
        }
    }
}
