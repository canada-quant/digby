#!/usr/bin/env bash
#
# Build a SIGNED + NOTARIZED macOS app (Digby.dmg) — a native WKWebView wrapper
# around digby.ai. Real .app, dock icon, native menus; no Xcode project needed.
#
# ⚠️  Run on a Mac with Xcode Command Line Tools (swiftc) + your Developer ID
#     Application cert + the `digby-notary` notarytool profile (same setup as
#     agents/macos/pkg). It cannot run in CI/Linux.
#
# Usage:
#   Signed + notarized:  cd apps/macos && TEAM_ID=<YOUR_APPLE_TEAM_ID> ./build-app.sh
#   Ad-hoc / CI smoke:   cd apps/macos && SIGN_MODE=adhoc CI=true STAGE_PUBLIC=0 ./build-app.sh
#
set -euo pipefail

TEAM_ID="${TEAM_ID:-}"
BUNDLE_ID="${BUNDLE_ID:-ai.digby.desktop}"
# 0.1.13 (2026-10-27, ticket 61823826): the app binary is now signed WITH the
# microphone entitlement (apps/macos/Digby.entitlements —
# com.apple.security.device.audio-input). 0.1.12 fixed the ASK ORDER (mic-first,
# 8b13ec2b) but the ask itself was being auto-denied: notarization's hardened
# runtime (`--options runtime`) requires the audio-input entitlement for
# microphone capture, and without it the request API returns granted=false
# immediately with NO TCC prompt and NO Microphone-list entry — the AUTO_DENY
# the owner reproduced on both Macs after `tccutil reset`. 0.1.12 and every
# earlier DMG were entitlement-less, so 0.1.12 must be superseded.
# 0.1.14 (2026-10-27, ticket 9255c3f0): voice dictation no longer leaks the
# transcript into the window title (status is text-free — word count only) and
# long dictation is no longer truncated to its last few words (the recognizer
# session now seals+rotates every 45s with a short audio-overlap ring and a
# seam dedupe, and a mid-utterance isFinal keeps the session alive).
# 0.1.12 (2026-10-23, ticket 8b13ec2b): mic permission requests MIC FIRST and
# unconditionally (a denied Speech record no longer blocks the microphone TCC
# request, so Digby now appears in Privacy & Security → Microphone), denial
# alerts deep-link to the exact sub-pane (Privacy_Microphone /
# Privacy_SpeechRecognition), and ⌃⇧Space aliases Push to Talk.
# 0.1.11 (ticket ce014662, never published) also carries: target=_blank /
# window.open to an external host opens the default browser instead of
# replacing the app's only web view.
# Pass VERSION=<release> (e.g. VERSION=1.3.2) when packaging a release DMG.
VERSION="${VERSION:-0.2.18}"
NODE_VERSION="${NODE_VERSION:-v24.22.3}"
TRANSCRIBE_CPP_VERSION="${TRANSCRIBE_CPP_VERSION:-0.4.2}"
APP_IDENTITY="${APP_IDENTITY:-}"
NOTARY_PROFILE="${NOTARY_PROFILE:-digby-notary}"
SIGN_MODE="${SIGN_MODE:-auto}"       # auto | developer-id | adhoc
CI="${CI:-false}"
SKIP_AGENT="${SKIP_AGENT:-0}"
STAGE_PUBLIC="${STAGE_PUBLIC:-1}"

[ "$(uname)" = "Darwin" ] || { echo "✗ Run this on macOS." >&2; exit 1; }
command -v swiftc >/dev/null || { echo "✗ swiftc not found — run: xcode-select --install" >&2; exit 1; }

if [ "$SIGN_MODE" = "auto" ]; then
  if [ -n "$TEAM_ID" ] || [ -n "$APP_IDENTITY" ]; then
    SIGN_MODE="developer-id"
  else
    echo "✗ Set TEAM_ID=<YOUR_APPLE_TEAM_ID>, APP_IDENTITY='Developer ID Application: ...', or SIGN_MODE=adhoc for unsigned local/CI builds." >&2
    exit 1
  fi
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SRCS=(
  "$HERE/Sources/Digby/main.swift"
  "$HERE/Sources/Digby/DigbyServerConfig.swift"
  "$HERE/Sources/Digby/SelfHostManager.swift"
  "$HERE/Sources/Digby/SelfHostSetupWindow.swift"
  "$HERE/Sources/Digby/DesktopSafety.swift"
  "$HERE/Sources/Digby/KeyboardLayout.swift"
  "$HERE/Sources/Digby/SecureFieldMask.swift"
  "$HERE/Sources/Digby/PermissionHelper.swift"
  "$HERE/Sources/Digby/FrameGate.swift"
  "$HERE/Sources/Digby/AccessibilityEngine.swift"
  "$HERE/Sources/Digby/ScreenStream.swift"
  "$HERE/Sources/Digby/DesktopActuator.swift"
  "$HERE/Sources/Digby/AnnotationLayout.swift"
  "$HERE/Sources/Digby/AnnotationOverlay.swift"
  "$HERE/Sources/Digby/DigbyLiveHUD.swift"
  "$HERE/Sources/Digby/ApprovalCard.swift"
  "$HERE/Sources/Digby/TakeoverMonitor.swift"
  "$HERE/Sources/Digby/InstantCommandRouter.swift"
  "$HERE/Sources/Digby/CrossAppTeachRecorder.swift"
  "$HERE/Sources/Digby/LocalMCPServer.swift"
  "$HERE/Sources/Digby/Notifications.swift"
  "$HERE/Sources/Digby/LatencyTrace.swift"
  "$HERE/Sources/Digby/LiveTransport.swift"
  "$HERE/Sources/Digby/SidebarBrowser.swift"
  "$HERE/Sources/Digby/VoiceSettings.swift"
  "$HERE/Sources/Digby/CalendarBridge.swift"
  "$HERE/Sources/Digby/AudioCaptureSession.swift"
  "$HERE/Sources/Digby/VoiceProcessingAECSession.swift"
  "$HERE/Sources/Digby/SpeechBoundary.swift"
  "$HERE/Sources/Digby/LocalKokoroTTS.swift"
  "$HERE/Sources/Digby/NativeTTSPlayer.swift"
  "$HERE/Sources/Digby/LocalGroundingBridge.swift"
  "$HERE/Sources/Digby/LocalMeetingCapture.swift"
  "$HERE/Sources/Digby/SystemDictation.swift"
  "$HERE/Sources/Digby/VoiceCommandRewriter.swift"
  "$HERE/Sources/Digby/TranscribeEngine.swift"
  "$HERE/Sources/Digby/TranscriptCorrection.swift"
  "$HERE/Sources/Digby/DictationHUD.swift"
  "$HERE/Sources/Digby/VoiceSettingsWindow.swift"
  "$HERE/Sources/Digby/VoiceMode.swift"
)
TRANSCRIBE_HEADER="$HERE/Vendor/transcribe/transcribe.h"
BUILD="$(mktemp -d)"
APP="$BUILD/Digby.app"
OUT_DMG="${OUT_DMG:-$ROOT/Digby.dmg}"
EPHEMERAL_NOTARY_PROFILE=""
cleanup_build() {
  if [ -n "$EPHEMERAL_NOTARY_PROFILE" ]; then
    security delete-generic-password -l "com.apple.gke.notary.tool.saved-creds.$EPHEMERAL_NOTARY_PROFILE" >/dev/null 2>&1 || true
  fi
  rm -rf "$BUILD"
}
trap cleanup_build EXIT

APP_HASH="-"
if [ "$SIGN_MODE" = "developer-id" ]; then
  IDENTITIES="$(security find-identity -v -p codesigning)"
  if [ -n "$APP_IDENTITY" ]; then
    MATCHED_LINE="$(printf '%s\n' "$IDENTITIES" | awk -v n="$APP_IDENTITY" 'index($0,n){print; exit}')"
  elif [ -n "$TEAM_ID" ]; then
    MATCHED_LINE="$(printf '%s\n' "$IDENTITIES" | awk -v t="($TEAM_ID)" 'index($0,"Developer ID Application:") && index($0,t){print; exit}')"
  else
    MATCHED_LINE="$(printf '%s\n' "$IDENTITIES" | awk 'index($0,"Developer ID Application:"){print; exit}')"
  fi
  APP_HASH="$(printf '%s\n' "$MATCHED_LINE" | awk '{print $2}')"
  [ -n "$APP_HASH" ] || { echo "✗ Missing/invalid signing identity: ${APP_IDENTITY:-Developer ID Application (${TEAM_ID:-any})}"; echo "  (see agents/macos/pkg/README.md → Troubleshooting if codesign misbehaves)"; exit 1; }
  if [ -z "$TEAM_ID" ]; then
    TEAM_ID="$(printf '%s\n' "$MATCHED_LINE" | sed -n 's/.*(\([A-Z0-9]\{10\}\)).*/\1/p')"
  fi
  echo "▶ Signing identity: $APP_HASH${TEAM_ID:+ (Team $TEAM_ID)}"
else
  echo "▶ Signing mode: ad-hoc (unsigned distribution — skips Apple notarization)"
fi

# ── Staleness guard (ticket 405927c9) ────────────────────────────────────────
# The DMG's BUNDLED helper is frozen at this build and never self-updates; a
# DMG bundling an agent older than the release tarball ships a downgrade that
# clobbers newer self-managed installs via the one-click setup (the exact
# "still says I have old 0.63" report). Refuse to bundle a stale agent.
# Both reads fail closed (review advisories 3/4): an unreadable version aborts
# the build with the explanatory message instead of skipping the guard or
# dying on a raw set -e error.
AGENT_TREE_VERSION="$(node -p "require('$ROOT/agents/macos/package.json').version" 2>/dev/null || echo "")"
[[ -n "$AGENT_TREE_VERSION" ]] || { echo "✗ could not read the tree's agent version from $ROOT/agents/macos/package.json — is node on PATH?" >&2; exit 1; }
MANIFEST_VERSION="$(sed -n "s/.*version: '\([0-9.]*\)'.*/\1/p" "$ROOT/backend/src/modules/digby/imessage/agent-release.ts" | head -1)"
[[ -n "$MANIFEST_VERSION" ]] || { echo "✗ could not read the release manifest version — the staleness guard cannot run." >&2; exit 1; }
if [[ "$MANIFEST_VERSION" != "$AGENT_TREE_VERSION" ]]; then
  echo "✗ Bundled agent is stale: tree agent $AGENT_TREE_VERSION ≠ release manifest" >&2
  echo "  $MANIFEST_VERSION. The one-click setup would install a downgrade that" >&2
  echo "  clobbers newer self-managed agents (ticket 405927c9)." >&2
  echo "  Fix: run scripts/publish-agent-tarball.sh (bumps agent + manifest together)," >&2
  echo "  then rebuild the DMG." >&2
  exit 1
fi
echo "  Bundled agent $AGENT_TREE_VERSION matches the release manifest ✓"

echo "▶ Compiling (universal: arm64 + x86_64)…"
# Deployment target is macOS 12.0 — WKDownloadDelegate (native in-app downloads)
# requires 11.3+, and 12.0 is a safe modern floor. ScreenCaptureKit is weak-linked
# so macOS 13+ local meeting capture lights up automatically while macOS 12 still boots.
SWIFT_FRAMEWORKS=(
  -framework Cocoa
  -framework WebKit
  -framework AuthenticationServices
  -framework Speech
  -framework AVFoundation
  -framework Accelerate
  -framework CoreMedia
  -framework SwiftUI
  -framework CoreAudio
  -framework AudioToolbox
  -framework CoreImage
  -framework ImageIO
  -framework UniformTypeIdentifiers
  -framework QuartzCore
  -framework Vision
  -framework UserNotifications
  -framework Security
  -Xlinker -weak_framework -Xlinker ScreenCaptureKit
  -framework EventKit
  -framework ApplicationServices
  -framework Carbon
  -framework CryptoKit
  -Xlinker -rpath -Xlinker @executable_path/../Frameworks
)
swiftc -O -target arm64-apple-macos12.0 -import-objc-header "$TRANSCRIBE_HEADER" "${SRCS[@]}" -o "$BUILD/Digby-arm64" "${SWIFT_FRAMEWORKS[@]}"
if swiftc -O -target x86_64-apple-macos12.0 -import-objc-header "$TRANSCRIBE_HEADER" "${SRCS[@]}" -o "$BUILD/Digby-x86_64" "${SWIFT_FRAMEWORKS[@]}" 2>/dev/null; then
  UNIVERSAL=1
else
  echo "  (x86_64 cross-compile unavailable — building arm64-only)"
  UNIVERSAL=0
fi

echo "▶ Assembling Digby.app…"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$APP/Contents/Frameworks"

# ── Bundle transcribe.cpp Metal/CPU runtime (on-device local ASR engine) ─────
echo "▶ Fetching transcribe.cpp v${TRANSCRIBE_CPP_VERSION}…"
TC_ARCHIVE="$BUILD/transcribe-native.tgz"
TC_STAGE="$BUILD/transcribe-native"
mkdir -p "$TC_STAGE"
case "$(uname -m)" in
  arm64)  TC_TARBALL="transcribe-native-${TRANSCRIBE_CPP_VERSION}-macos-arm64-metal.tar.gz" ;;
  x86_64) TC_TARBALL="transcribe-native-${TRANSCRIBE_CPP_VERSION}-macos-x86_64-cpu.tar.gz" ;;
  *) echo "✗ Unsupported arch $(uname -m)"; exit 1 ;;
esac
curl -fsSL "https://github.com/handy-computer/transcribe.cpp/releases/download/v${TRANSCRIBE_CPP_VERSION}/${TC_TARBALL}" -o "$TC_ARCHIVE"
tar -xzf "$TC_ARCHIVE" -C "$TC_STAGE"
find "$TC_STAGE" -name '*.dylib' -type f -exec cp {} "$APP/Contents/Frameworks/" \;
echo "  Bundled transcribe.cpp dylibs into Contents/Frameworks/ ✓"
if [ "$UNIVERSAL" = "1" ]; then
  lipo -create "$BUILD/Digby-arm64" "$BUILD/Digby-x86_64" -output "$APP/Contents/MacOS/Digby"
else
  cp "$BUILD/Digby-arm64" "$APP/Contents/MacOS/Digby"
fi
chmod +x "$APP/Contents/MacOS/Digby"
sed -e "s|__BUNDLE_ID__|$BUNDLE_ID|g" -e "s|__VERSION__|$VERSION|g" "$HERE/Info.plist" > "$APP/Contents/Info.plist"

# App icon from the web app's PNG (optional, best-effort)
ICON_SRC="$ROOT/frontend/public/icon-512x512.png"
if [ -f "$ICON_SRC" ]; then
  ICONSET="$BUILD/Digby.iconset"; mkdir -p "$ICONSET"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$ICON_SRC" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null 2>&1 || true
    d=$((s*2)); sips -z $d $d "$ICON_SRC" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null 2>&1 || true
  done
  iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/Digby.icns" 2>/dev/null || echo "  (icon generation skipped)"
fi

if [ "$SKIP_AGENT" != "1" ]; then
# ── Bundle the iMessage helper agent INTO the app ─────────────────────────────
# One download: the app ships the Node agent and sets it up in-place (writes a
# LaunchAgent) from "Set up on this Mac" — no separate .pkg, no Installer GUI.
# Mirrors agents/macos/pkg/build-pkg.sh, but the payload lands inside the .app bundle.
AGENT_SRC="$ROOT/agents/macos"
AGENT_DEST="$APP/Contents/Resources/imessage-agent"

# Download the Node runtime we ship FIRST — it's used both at runtime AND to
# compile the agent's native module (better-sqlite3). Compiling against the
# build machine's system Node instead produces a NODE_MODULE_VERSION mismatch
# (e.g. built for Node 22 / ABI 127, but we ship Node 20 / ABI 115 → load fails).
case "$(uname -m)" in
  arm64)  NARCH=arm64 ;;
  x86_64) NARCH=x64 ;;
  *) echo "✗ Unsupported arch $(uname -m)"; exit 1 ;;
esac
NODE_DIR="$BUILD/node-$NODE_VERSION-darwin-$NARCH"
echo "▶ Fetching bundled Node runtime ($NODE_VERSION darwin-$NARCH)…"
curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-darwin-$NARCH.tar.gz" -o "$BUILD/node.tgz"
tar -xzf "$BUILD/node.tgz" -C "$BUILD"

echo "▶ Bundling iMessage agent (Node $NODE_VERSION)…"
# Build the TypeScript with the bundled Node runtime so system Node mismatches
# (e.g. Homebrew Node 26 breaking better-sqlite3 gyp) never break the build.
( cd "$AGENT_SRC" && PATH="$NODE_DIR/bin:$PATH" npm ci && PATH="$NODE_DIR/bin:$PATH" npm run build )
mkdir -p "$AGENT_DEST"
cp -R "$AGENT_SRC/dist" "$AGENT_DEST/dist"
cp "$AGENT_SRC/package.json" "$AGENT_DEST/package.json"
# Production-only node_modules, compiled against the BUNDLED Node's ABI (put it
# first on PATH; --build-from-source forces better-sqlite3 to compile for it
# rather than pulling a prebuilt for the system Node).
AGENT_DEPS="$BUILD/agent-deps"; mkdir -p "$AGENT_DEPS"
cp "$AGENT_SRC/package.json" "$AGENT_SRC/package-lock.json" "$AGENT_DEPS/"
( cd "$AGENT_DEPS" && PATH="$NODE_DIR/bin:$PATH" npm ci --omit=dev --build-from-source )
cp -R "$AGENT_DEPS/node_modules" "$AGENT_DEST/node_modules"
# Ship the Node runtime under a recognizable name — this is the binary the user
# adds to Full Disk Access, so "DigbyHelper" reads far better than "node".
cp "$NODE_DIR/bin/node" "$AGENT_DEST/DigbyHelper"
echo "  (agent runtime darwin-$NARCH; better-sqlite3 compiled for Node $NODE_VERSION ABI)"

# ── AGT-6: the accessibility-tree helper (digby-ax) ──────────────────────────
# A small Swift CLI the agent spawns to read the frontmost app's AX tree as a
# bounded JSON element list and to act on one element (AXPress / set value /
# focus). It lands next to the agent (imessage-agent/bin/digby-ax — the path
# computer-ax.ts looks for first) and runs as a child of DigbyHelper, so it
# uses DigbyHelper's existing Accessibility grant: no new permission entry.
# Missing helper = the agent's screenshot-only behaviour, so a failed compile
# here is fatal (a DMG must not silently lose the feature).
AX_SRC="$HERE/Sources/DigbyAX/main.swift"
mkdir -p "$AGENT_DEST/bin"
echo "▶ Compiling digby-ax (accessibility helper)…"
swiftc -O -target arm64-apple-macos12.0 "$AX_SRC" -o "$BUILD/digby-ax-arm64" -framework Cocoa -framework ApplicationServices
if swiftc -O -target x86_64-apple-macos12.0 "$AX_SRC" -o "$BUILD/digby-ax-x86_64" -framework Cocoa -framework ApplicationServices 2>/dev/null; then
  lipo -create "$BUILD/digby-ax-arm64" "$BUILD/digby-ax-x86_64" -output "$AGENT_DEST/bin/digby-ax"
else
  cp "$BUILD/digby-ax-arm64" "$AGENT_DEST/bin/digby-ax"
fi
chmod +x "$AGENT_DEST/bin/digby-ax"
fi

echo "▶ Signing app (inside-out: agent binaries → app)…"
# V8 (node) needs JIT entitlements under the hardened runtime, or it crashes at launch.
NODE_ENT="$BUILD/agent-node.entitlements"
cat > "$NODE_ENT" <<'ENT'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
</dict></plist>
ENT

if [ "$SIGN_MODE" = "developer-id" ]; then
  while IFS= read -r -d '' f; do
    codesign --force --options runtime --timestamp --sign "$APP_HASH" "$f"
  done < <(find "$APP/Contents/Frameworks" -name '*.dylib' -type f -print0)
  if [ "$SKIP_AGENT" != "1" ]; then
    while IFS= read -r -d '' f; do
      codesign --force --options runtime --timestamp --sign "$APP_HASH" "$f"
    done < <(find "$AGENT_DEST" \( -name '*.node' -o -name '*.dylib' \) -type f -print0)
    codesign --force --options runtime --timestamp --entitlements "$NODE_ENT" --sign "$APP_HASH" "$AGENT_DEST/DigbyHelper"
    codesign --force --options runtime --timestamp --sign "$APP_HASH" "$AGENT_DEST/bin/digby-ax"
  fi
  codesign --force --options runtime --timestamp --entitlements "$HERE/Digby.entitlements" --sign "$APP_HASH" "$APP"
else
  while IFS= read -r -d '' f; do
    codesign --force --sign - "$f"
  done < <(find "$APP/Contents/Frameworks" -name '*.dylib' -type f -print0)
  if [ "$SKIP_AGENT" != "1" ]; then
    while IFS= read -r -d '' f; do
      codesign --force --sign - "$f"
    done < <(find "$AGENT_DEST" \( -name '*.node' -o -name '*.dylib' \) -type f -print0)
    codesign --force --entitlements "$NODE_ENT" --sign - "$AGENT_DEST/DigbyHelper"
    codesign --force --sign - "$AGENT_DEST/bin/digby-ax"
  fi
  codesign --force --entitlements "$HERE/Digby.entitlements" --sign - "$APP"
fi
# Prove both microphone and calendars entitlements landed in the signature.
ENT_DUMP="$(codesign -d --entitlements :- "$APP" 2>/dev/null || true)"
echo "$ENT_DUMP" | grep -q "com.apple.security.device.audio-input" \
  || { echo "✗ App signature lacks com.apple.security.device.audio-input — mic would auto-deny (ticket 61823826)."; exit 1; }
echo "  App entitlement com.apple.security.device.audio-input present ✓"
echo "$ENT_DUMP" | grep -q "com.apple.security.personal-information.calendars" \
  || { echo "✗ App signature lacks com.apple.security.personal-information.calendars — EventKit would auto-deny."; exit 1; }
echo "  App entitlement com.apple.security.personal-information.calendars present ✓"
codesign --verify --strict --verbose=2 "$APP"

# Store Apple ID + app-specific password into an ephemeral keychain profile via PTY
# from environment variables so the password never appears in process argv (`ps`).
ensure_notary_profile() {
  if [ -n "$EPHEMERAL_NOTARY_PROFILE" ]; then
    return 0
  fi
  [[ -n "$TEAM_ID" ]] || { echo "✗ TEAM_ID is required with NOTARY_APPLE_ID/NOTARY_APP_PASSWORD." >&2; exit 1; }
  EPHEMERAL_NOTARY_PROFILE="digby-notary-$$"
  NOTARY_TMP_PROFILE="$EPHEMERAL_NOTARY_PROFILE" NOTARY_TEAM_ID="$TEAM_ID" python3 - <<'PY'
import os, pty, select, subprocess, sys, termios

profile = os.environ["NOTARY_TMP_PROFILE"]
apple_id = os.environ["NOTARY_APPLE_ID"]
team_id = os.environ["NOTARY_TEAM_ID"]
password = os.environ["NOTARY_APP_PASSWORD"]

cmd = [
    "xcrun", "notarytool", "store-credentials", profile,
    "--apple-id", apple_id,
    "--team-id", team_id,
]
keychain = os.environ.get("NOTARY_KEYCHAIN", "").strip()
if keychain:
    cmd += ["--keychain", keychain]

master_fd, slave_fd = pty.openpty()
# Disable PTY echo so the app-specific password is never echoed into buf/stderr.
attrs = termios.tcgetattr(slave_fd)
attrs[3] = attrs[3] & ~termios.ECHO
termios.tcsetattr(slave_fd, termios.TCSANOW, attrs)

proc = subprocess.Popen(cmd, stdin=slave_fd, stdout=slave_fd, stderr=slave_fd, close_fds=True)
os.close(slave_fd)

buf = b""
sent = False
try:
    while True:
        r, _, _ = select.select([master_fd], [], [], 30.0)
        if not r:
            if proc.poll() is not None:
                break
            raise RuntimeError("Timed out waiting for notarytool store-credentials prompt")
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        buf += chunk
        if not sent and b"password" in buf.lower() and b":" in buf:
            os.write(master_fd, (password + "\n").encode("utf-8"))
            sent = True
finally:
    os.close(master_fd)

rc = proc.wait(timeout=60)
if rc != 0:
    safe_buf = buf.replace(password.encode("utf-8"), b"<redacted>") if password else buf
    sys.stderr.write(safe_buf.decode("utf-8", errors="replace") + "\n")
    sys.exit(rc)
PY
}

# Headless CI notarization helper: prefers App Store Connect API Key (.p8),
# falls back to an ephemeral keychain profile populated via PTY from
# NOTARY_APPLE_ID + NOTARY_APP_PASSWORD (zero argv exposure), or a local profile.
notary_submit() {
  local artifact="$1"
  if [[ -n "${NOTARY_API_KEY_P8_BASE64:-}" && -n "${NOTARY_KEY_ID:-}" && -n "${NOTARY_ISSUER_ID:-}" ]]; then
    (
      key_file="$(mktemp)"
      trap 'rm -f "$key_file"' EXIT
      chmod 600 "$key_file"
      printf '%s' "$NOTARY_API_KEY_P8_BASE64" | base64 --decode > "$key_file"
      xcrun notarytool submit "$artifact" \
        --key "$key_file" \
        --key-id "$NOTARY_KEY_ID" \
        --issuer "$NOTARY_ISSUER_ID" \
        --wait
    )
  elif [[ -n "${NOTARY_APPLE_ID:-}" && -n "${NOTARY_APP_PASSWORD:-}" ]]; then
    ensure_notary_profile
    xcrun notarytool submit "$artifact" --keychain-profile "$EPHEMERAL_NOTARY_PROFILE" --wait
  else
    xcrun notarytool submit "$artifact" --keychain-profile "$NOTARY_PROFILE" --wait
  fi
}

if [ "$SIGN_MODE" = "developer-id" ]; then
  echo "▶ Notarizing app (a few minutes)…"
  ditto -c -k --keepParent "$APP" "$BUILD/Digby.zip"
  notary_submit "$BUILD/Digby.zip"
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
  spctl -a -vvv -t exec "$APP" || {
    rc=$?
    if [ "$rc" -eq 3 ]; then
      echo "  ⚠ Gatekeeper assessment is disabled on this host (spctl exit 3) — skipping spctl check."
    else
      exit "$rc"
    fi
  }
fi

echo "▶ Building drag-to-Applications DMG…"
rm -f "$OUT_DMG"
STAGE="$BUILD/dmg-stage"
mkdir -p "$STAGE"
cp -R "$APP" "$STAGE/Digby.app"
ln -s /Applications "$STAGE/Applications"          # the drag target
DMG_RW="$BUILD/Digby-rw.dmg"
hdiutil create -volname "Digby" -srcfolder "$STAGE" -fs HFS+ -format UDRW -ov "$DMG_RW" >/dev/null
if [ "$CI" != "true" ]; then
  MNT="$(mktemp -d)"
  hdiutil attach "$DMG_RW" -mountpoint "$MNT" -nobrowse -noverify >/dev/null
  # Lay the window out so Digby sits next to the Applications folder ("drag me there").
  # Best-effort — the Applications symlink alone already makes it a drag-install.
  osascript <<'OSA' >/dev/null 2>&1 || echo "  (Finder layout skipped — symlink still present)"
tell application "Finder"
  tell disk "Digby"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set the bounds of container window to {300, 150, 840, 470}
    set vo to the icon view options of container window
    set arrangement of vo to not arranged
    set icon size of vo to 112
    set position of item "Digby.app" of container window to {140, 160}
    set position of item "Applications" of container window to {400, 160}
    update without registering applications
    delay 1
    close
  end tell
end tell
OSA
  sync
  hdiutil detach "$MNT" -force >/dev/null 2>&1 || true
fi
hdiutil convert "$DMG_RW" -format UDZO -imagekey zlib-level=9 -o "$OUT_DMG" >/dev/null
rm -f "$DMG_RW"
if [ "$SIGN_MODE" = "developer-id" ]; then
  echo "▶ Signing DMG…"
  codesign --force --timestamp --sign "$APP_HASH" "$OUT_DMG"
  echo "▶ Notarizing DMG…"
  notary_submit "$OUT_DMG"
  xcrun stapler staple "$OUT_DMG"
  xcrun stapler validate "$OUT_DMG"
fi

if [ "$STAGE_PUBLIC" = "1" ]; then
  NOTES="${NOTES:-Bug fixes and improvements.}"
  echo "▶ Staging frontend/public (Digby.dmg + desktop-latest.json @ $VERSION)…"
  cp "$OUT_DMG" "$ROOT/frontend/public/Digby.dmg"
  AGENT_VERSION="$(node -p "require('$ROOT/agents/macos/package.json').version")"
  cat > "$ROOT/frontend/public/desktop-latest.json" <<EOF
{
  "version": "$VERSION",
  "url": "https://digby.ai/Digby.dmg",
  "agentVersion": "$AGENT_VERSION",
  "notes": "$NOTES"
}
EOF
  echo ""
  echo "✓ Built: $OUT_DMG (mode=$SIGN_MODE)"
  echo "✓ Staged: frontend/public/Digby.dmg + desktop-latest.json (v$VERSION)"
else
  echo ""
  echo "✓ Built: $OUT_DMG (mode=$SIGN_MODE, v$VERSION)"
fi
