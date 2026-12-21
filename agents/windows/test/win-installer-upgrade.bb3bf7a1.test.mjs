/**
 * Windows installer upgrade/reinstall locks (ticket bb3bf7a1, 2026-11-08).
 *
 * THE MISHAP. Upgrading the Digby Windows agent on a real PC failed with
 * "shell.exe and node.exe could not be installed". Uninstalling the old Digby
 * then cleared the Digby.Shell.exe failure, and the retry died on node.exe
 * instead. The box stayed offline on agent 0.9.1.
 *
 * THE TWO DEFECTS in windows-shell/installer/digby.nsi, both source-provable:
 *
 *  1. NO UPGRADE PATH. Outside `Section "Uninstall"` the script never stopped a
 *     running Digby, so an in-place upgrade extracted straight over live, mapped
 *     images. Windows refuses to replace the image of a running process:
 *     Digby.Shell.exe is held by the tray shell, and agent\node.exe by the agent
 *     daemon the HKCU Run key starts — the two files the owner reported.
 *
 *  2. THE UNINSTALLER'S NODE KILL COULD NEVER MATCH. It carried a WINDOWTITLE
 *     filter — `taskkill /f /fi "IMAGENAME eq node.exe" /fi "WINDOWTITLE eq
 *     Digby Agent*"` — and launch-agent.bat starts node with no console and no
 *     title of ours (grep the launcher + windows.yml: no `title` anywhere). So
 *     the daemon outlived its own uninstall holding agent\node.exe, and the Run
 *     key brought it straight back at next logon. The shell was never killed at
 *     all, so `Delete "$INSTDIR\${APPEXE}"` failed SILENTLY on a running tray
 *     process and left a half-removed tree behind.
 *
 * That is exactly the reported sequence: the uninstall clears the shell.exe
 * lock, and node.exe is what the retry then hits.
 *
 * WHY SOURCE PINS. makensis/C# only exist on Windows runners, so — like
 * win-helper-bundle.test.mjs and frontend/app/windows-installer-size-guard — this
 * pins the CONTRACT at source level, on Linux, in the windows-agent suite CI
 * already runs (windows.yml `agent-tests`). The real compile happens in that
 * workflow's windows-latest `build` job, on the same PR.
 *
 * Run: `node --test windows-agent/test/win-installer-upgrade.bb3bf7a1.test.mjs`
 * (needs no dependencies).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NSI_PATH = fileURLToPath(
  new URL('../../../apps/windows/installer/digby.nsi', import.meta.url),
);
const BUILD_SH_PATH = fileURLToPath(
  new URL('../../../apps/windows/installer/build-installer.sh', import.meta.url),
);
const CI_PATH = fileURLToPath(
  new URL('../../../.github/workflows/windows.yml', import.meta.url),
);

const NSI = readFileSync(NSI_PATH, 'utf8');
const BUILD_SH = readFileSync(BUILD_SH_PATH, 'utf8');
const CI = readFileSync(CI_PATH, 'utf8');

/** NSIS source literal (single-quoted JS: `${...}` stays literal). */
const FILE_SHELL = 'File "${PUBLISH_DIR}\\${APPEXE}"';
const FILE_NODE = 'File /nonfatal "${AGENT_PUBLISH_DIR}\\node.exe"';

/**
 * The script with its `;` comment lines stripped. Several assertions are about
 * CODE (a taskkill line, a MessageBox) and must not be satisfied — or defeated —
 * by the commentary that explains them.
 */
const NSI_CODE = NSI.split('\n')
  .filter((line) => !/^\s*;/.test(line))
  .join('\n');

// Anchor on the LINE, not the string: the header commentary above quotes
// `Section "Uninstall"` while explaining the old behaviour.
const uninstallAt = NSI.search(/^Section "Uninstall"/m);
assert.ok(uninstallAt > 0, 'digby.nsi must still have a Section "Uninstall"');
const installerBody = NSI.slice(0, uninstallAt);
const uninstallBody = NSI.slice(uninstallAt);

/** Slice one named block out of the script, asserting it exists and closes. */
function block(opener, closer) {
  const start = NSI.indexOf(opener);
  assert.ok(start > -1, `expected the installer to contain ${opener}`);
  const end = NSI.indexOf(closer, start);
  assert.ok(end > start, `expected ${opener} to be closed by ${closer}`);
  return NSI.slice(start, end);
}

const secCore = block('Section "Digby (required)" SecCore', 'SectionEnd');
const secAgent = block('Section "Digby Agent (browser + computer use)" SecAgent', 'SectionEnd');
const stopMacro = block('!macro DIGBY_STOP_PROCESSES', '!macroend');
const probeOne = block('Function DigbyProbeOne', 'FunctionEnd');
const probeAll = block('Function DigbyProbeAll', 'FunctionEnd');
const stopForUpgrade = block('Function DigbyStopForUpgrade', 'FunctionEnd');
const abortFn = block('Function DigbyAbortIfBlocked', 'FunctionEnd');
const unStopFn = block('Function un.DigbyStopProcesses', 'FunctionEnd');

/**
 * Reconstruct one temp-.ps1 payload from the FileWrite lines that write it
 * (the payloads ride the temp-.ps1 transport — the b64
 * -EncodedCommand defines are GONE, so the source is read back out of the
 * installer's own FileWrite lines, un-escaping NSIS `$$` → `$` and `$\"` →
 * `"`). Asserts the FileOpen/FileClose pair exists, so a payload that was
 * deleted (or renamed) fails here instead of decoding to empty.
 */
function reconstructPayload(section, ps1Name) {
  const openAt = section.indexOf(`FileOpen $0 "$PLUGINSDIR\\${ps1Name}" w`);
  assert.ok(openAt > -1, `expected a FileOpen for $PLUGINSDIR\\${ps1Name}`);
  const closeAt = section.indexOf('FileClose $0', openAt);
  assert.ok(closeAt > openAt, `expected FileClose for ${ps1Name}`);
  const writes = [
    ...section.slice(openAt, closeAt).matchAll(/FileWrite \$0 "(.*)\$\\r\$\\n"/g),
  ];
  assert.ok(writes.length > 0, `expected FileWrite lines for ${ps1Name}`);
  return (
    writes
      .map((m) => m[1].replace(/\$\$|\$\\"/g, (esc) => (esc === '$$' ? '$' : '"')))
      .join('\n') + '\n'
  );
}

/** The agent-daemon kill payload, reconstructed to readable PowerShell. */
function decodeAgentKillScript() {
  return reconstructPayload(stopMacro, 'digby-kill-agent.ps1');
}

// ── 1. An UPGRADE stops the running app before it extracts ──────────────────

test('the installer stops a running Digby BEFORE extracting the shell exe', () => {
  // The stop must live in the required (always-run) core section...
  assert.match(
    secCore,
    /Call\s+DigbyStopForUpgrade/,
    'SecCore (the required, always-run section) must stop running Digby ' +
      'processes — without it an in-place upgrade extracts over the live ' +
      'Digby.Shell.exe / agent\\node.exe images (the reported failure)',
  );

  // ...and it must run BEFORE the first File directive, i.e. before NSIS starts
  // writing over a mapped image.
  const killAt = installerBody.indexOf('Call DigbyStopForUpgrade');
  const fileAt = installerBody.indexOf(FILE_SHELL);
  assert.ok(fileAt > -1, `expected ${FILE_SHELL} in the installer`);
  assert.ok(
    killAt < fileAt,
    'the stop must be called BEFORE File "${PUBLISH_DIR}${APPEXE}" — a kill ' +
      'after extraction is too late to release the mapped image',
  );
});

test('the stop step waits for Windows, then RETRIES once', () => {
  // A killed process releases its image asynchronously; and a shell relaunched
  // from the Run key (or a tray icon just clicked) can win the race once.
  assert.match(stopForUpgrade, /Sleep\s+\d+/, 'the upgrade path must wait for Windows to release the images');
  assert.match(
    stopForUpgrade,
    /\$\{If\} \$DigbyBlockers != ""/,
    'the stop must be RE-RUN when the first probe still finds a blocked file',
  );
  const inserts = stopForUpgrade.split('!insertmacro DIGBY_STOP_PROCESSES').length - 1;
  assert.equal(inserts, 2, 'the retry means the stop body is inserted twice');
});

// ── 2. The kill is precise: never a blanket node.exe kill ───────────────────

test('the shell and the helper are killed by image name (unambiguously ours)', () => {
  assert.match(
    stopMacro,
    /taskkill\.exe" \/f \/im "\$\{APPEXE\}"/,
    'the tray shell Digby.Shell.exe must be stopped by image name',
  );
  assert.match(
    stopMacro,
    /taskkill\.exe" \/f \/im "digby-win-helper\.exe"/,
    'the Rust computer-use helper must be stopped by image name',
  );
});

test('system binaries are called by ABSOLUTE path, never through the CWD', () => {
  // The stop runs before SetOutPath, so the CWD is wherever the installer was
  // launched from (usually a user-writable Downloads folder). CreateProcess
  // searches the CWD before System32, so a bare name can run a planted file.
  // (ExecToLog AND ExecToStack — the PowerShell payloads moved
  // to ExecToStack so the exit code can be popped; the $SYSDIR rule is the
  // same for both forms.)
  const calls = NSI_CODE.split('\n').filter((line) => /nsExec::ExecTo(?:Log|Stack)/.test(line));
  assert.ok(calls.length > 0, 'expected nsExec calls');
  for (const name of ['taskkill', 'powershell']) {
    const matching = calls.filter((line) => line.includes(`${name}.exe`));
    assert.ok(matching.length > 0, `expected an nsExec call to ${name}.exe`);
    for (const call of matching) {
      // The executable token must START with $SYSDIR, i.e. it can never be a
      // bare name resolved from the launch directory.
      assert.ok(
        call.includes(`'"$SYSDIR\\`) && call.includes(`${name}.exe"`),
        `${name} must be invoked as "$SYSDIR\\...\\${name}.exe" — a bare name ` +
          `is resolvable from the launch directory: ${call.trim()}`,
      );
    }
  }
});

test('no taskkill line targets node.exe by image name (would kill a stranger)', () => {
  const blanket = NSI_CODE.split('\n').filter(
    (line) => /taskkill/i.test(line) && /node\.exe/i.test(line),
  );
  assert.deepEqual(
    blanket,
    [],
    'node.exe is NOT ours by name — a blanket image kill takes out an ' +
      'unrelated Node app (a dev server, an editor helper) on the same PC:\n' +
      blanket.join('\n'),
  );
});

test('the agent daemon is selected by PATH under the install dir', () => {
  const ps = decodeAgentKillScript();

  assert.match(
    ps,
    /Name='node\.exe'/,
    'the kill must consider node.exe processes (CIM filter in the decoded script)',
  );
  assert.match(
    ps,
    /ExecutablePath/,
    'the selection must read ExecutablePath — the only discriminator that is ours',
  );
  assert.match(
    ps,
    /StartsWith\(\s*\$c\s*,/,
    'the selection must be a path test against the agent dir, so a Node app ' +
      'installed elsewhere is never stopped',
  );
  // A raw string prefix would also match "...\\Digby\\agent-backup\\node.exe".
  // The comparison must be against a directory-BOUNDARY form (trailing separator).
  assert.match(
    ps,
    /TrimEnd\(\[char\]92\)\s*\+\s*\[char\]92/,
    'the agent dir must be normalised to a directory BOUNDARY (trailing `\\`), ' +
      'otherwise a sibling folder whose name merely starts with "agent" matches',
  );
  assert.match(
    ps,
    /\$env:DIGBY_AGENT_DIR/,
    'the agent dir must arrive as an ENVIRONMENT VARIABLE, never interpolated ' +
      'into the script text (a path with spaces/$/apostrophe must not break it)',
  );
  assert.match(ps, /Stop-Process/, 'the selected processes must actually be stopped');
  assert.match(
    ps,
    /ErrorAction SilentlyContinue/,
    'a race (a process that already exited) must not surface as an install error',
  );

  // The variable is set from $INSTDIR\agent at call time.
  assert.match(
    stopMacro,
    /SetEnvironmentVariable\(t "DIGBY_AGENT_DIR", t "\$INSTDIR\\agent"\)/,
    'DIGBY_AGENT_DIR must be set to $INSTDIR\\agent before the payload runs',
  );
  // The kill rides the temp-.ps1 transport — the old b64
  // -EncodedCommand command was ~1.07K chars, silently truncated at
  // NSIS_MAX_STRLEN (1024) on stock builds, and the exit code was never
  // checked (the transport itself is pinned by
  // win-installer-transport.test.mjs).
  assert.match(
    stopMacro,
    /nsExec::ExecToStack '"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "\$PLUGINSDIR\\digby-kill-agent\.ps1"'/,
    'the payload must run from a temp .ps1 file, never an inline -EncodedCommand',
  );
  assert.match(
    stopMacro,
    /Delete "\$PLUGINSDIR\\digby-kill-agent\.ps1"/,
    'the temp script must be cleaned up after the run',
  );
  assert.match(stopMacro, /-WindowStyle Hidden/, 'the kill must never flash a console window');
});

// ── 3. The uninstaller stops the daemon it used to leak ─────────────────────

test('the uninstaller no longer uses the WINDOWTITLE filter that never matched', () => {
  assert.ok(
    !NSI_CODE.includes('WINDOWTITLE'),
    'the launcher sets no console title, so a WINDOWTITLE filter can never ' +
      'match the agent daemon — it silently survived every uninstall',
  );
  assert.match(
    uninstallBody,
    /Call un\.DigbyStopProcesses/,
    'the uninstaller must stop the shell AND the agent before deleting files',
  );
  assert.match(
    unStopFn,
    /!insertmacro DIGBY_STOP_PROCESSES/,
    'the uninstaller must expand the SAME body as the installer — a hand-copied ' +
      'second body is how the two sides drift apart again',
  );
});

test('the uninstaller kills the SHELL too (a running tray process blocks Delete)', () => {
  // `un.`-prefixed functions compile into the uninstaller binary; only that
  // scope makes the kill run during uninstall.
  assert.ok(
    NSI.includes('Function un.DigbyStopProcesses'),
    'the un:* function survives into the uninstaller — without it the call is a no-op',
  );
  const total = NSI.split('!insertmacro DIGBY_STOP_PROCESSES').length - 1;
  assert.ok(
    total >= 3,
    `the shared body must be expanded for both sides + the retry (saw ${total})`,
  );
});

test('the launcher really sets no title (the premise of the fix)', () => {
  // If a future launcher starts adding `title Digby Agent`, the old filter
  // would have become correct — this pin forces that change to be deliberate.
  for (const [name, text] of [
    ['build-installer.sh', BUILD_SH],
    ['windows.yml', CI],
  ]) {
    assert.ok(
      !/^\s*title\s/m.test(text),
      `${name} now sets a console title — re-check the kill strategy`,
    );
  }
});

// ── 4. A blocked file is NAMED, with recovery guidance ──────────────────────

test('a file that cannot be replaced is probed BEFORE NSIS starts extracting', () => {
  assert.match(
    secCore,
    /Call DigbyAbortIfBlocked/,
    'SecCore must abort on a blocked file instead of letting NSIS emit its ' +
      'opaque "Error opening file for writing: <path>"',
  );

  // An append-mode open is the lock test; it truncates NOTHING, so probing a
  // locked file leaves the user's working install byte-identical.
  assert.match(probeOne, /FileOpen \$0 "\$DigbyProbePath" a/, 'the probe must open in APPEND mode');
  assert.match(
    probeOne,
    /\$\{If\} \$\{Errors\}/,
    'a failed open is the lock signal',
  );
  assert.match(
    probeOne,
    /\$\{IfNot\} \$\{FileExists\}/,
    'the probe must skip paths that do not exist (a missing file is never locked)',
  );
});

test('the probe covers every file this upgrade replaces', () => {
  for (const target of [
    '\\${APPEXE}',
    '\\agent\\node.exe',
    '\\agent\\digby-win-helper.exe',
    '\\uninstall.exe',
  ]) {
    assert.ok(
      probeAll.includes(`$INSTDIR${target}`),
      `the blocked-file probe must cover $INSTDIR${target}`,
    );
  }
});

test('the abort dialog names the file and gives the recovery steps', () => {
  assert.match(abortFn, /\$DigbyBlockers/, 'the dialog must interpolate the collected blocking paths');
  assert.match(abortFn, /Task Manager/i, 'the guidance must say how to end the process');
  assert.match(abortFn, /restart Windows/i, 'the guidance must offer the restart fallback');
  assert.match(
    abortFn,
    /Open file location/i,
    'the guidance must tell the user how to check WHERE a node.exe lives before ' +
      'ending it — the tray is already gone by the time this dialog shows',
  );
  assert.match(
    abortFn,
    /leave it alone/i,
    'the guidance must warn that another node.exe belongs to a different program',
  );
  // The dialog shows AFTER Digby has already been force-stopped twice, so
  // "quit it from the tray" would describe something that no longer exists —
  // and it must never instruct the by-name node kill the code refuses.
  //
  // NB these must be PLAIN substring tests. An earlier version used
  // `/End task\.\$\r\$\n"\s*$/`, which can never match NSIS source text (the
  // `$\r$\n` there is literal characters, not a CR/LF) — so the operand was
  // always true and the pin could never fire. Mutation-checked: injecting the
  // forbidden guidance must turn this red.
  const guidance = abortFn
    .split('\n')
    .filter((line) => /StrCpy \$0/.test(line))
    .join('\n');
  assert.ok(
    !/under Digby/i.test(guidance),
    'the guidance must not tell the user to end "node.exe under Digby" by name — ' +
      'that is the blanket kill this installer deliberately refuses, because it ' +
      'takes out an unrelated Node app',
  );
  assert.ok(
    !/choose Quit/i.test(guidance),
    'the dialog appears after Digby was force-stopped, so it must not tell the ' +
      'user to quit it from the tray',
  );
  assert.match(
    abortFn,
    /No administrator rights are needed/i,
    'the old advice was "retry as administrator" — the installer is per-user and ' +
      'must say so, or users keep guessing',
  );
  assert.match(abortFn, /SetErrorLevel/, 'a blocked install must exit non-zero for silent/scripted runs');
  assert.match(abortFn, /\bAbort\b/, 'a blocked install must actually abort');
});

test('every message box is silent-mode safe (/SD), or /S installs hang', () => {
  const boxes = NSI_CODE.split('\n').filter((line) => /MessageBox/.test(line));
  assert.ok(boxes.length > 0, 'expected at least the blocked-file dialog');
  for (const box of boxes) {
    assert.match(
      box,
      /\/SD\s+IDOK/,
      `a MessageBox without /SD blocks an unattended "/S" install: ${box.trim()}`,
    );
  }
});

// ── 5. No leftovers: the managed agent tree is replaced wholesale ────────────

test('the agent section clears its managed tree before writing the new bundle', () => {
  const rmdirAt = secAgent.indexOf('RMDir /r "$INSTDIR\\agent"');
  const fileAt = secAgent.indexOf(FILE_NODE);
  assert.ok(rmdirAt > -1, 'SecAgent must clear $INSTDIR\\agent — a clean upgrade replaces the tree');
  assert.ok(fileAt > -1, `expected ${FILE_NODE} in SecAgent`);
  assert.ok(
    rmdirAt < fileAt,
    'the tree must be cleared BEFORE the new node.exe is written (leftovers from ' +
      'an older bundle are half of this ticket)',
  );
});

// ── 7. Review-hardened guarantees ───────────────────────────────────────────

test('the agent tree is only wiped when a bundle is actually staged (B1)', () => {
  // Every File in SecAgent is /nonfatal by the W2 contract, and bundle-less
  // builds are a SUPPORTED shape (DIGBY_SKIP_AGENT_BUNDLE=1 in
  // build-installer.sh; windows.yml skips staging when cargoCrate != true while
  // makensis still runs). An unconditional RMDir would delete a WORKING agent
  // on such a build and write nothing — silently uninstalling it.
  assert.match(
    secAgent,
    /!if \/FileExists "\$\{AGENT_PUBLISH_DIR\}\\node\.exe"/,
    'the RMDir /r "$INSTDIR\\agent" must be guarded by a compile-time check ' +
      'that the new bundle is staged',
  );
  assert.match(secAgent, /!endif/, 'the guard must be closed');
  const guardAt = secAgent.indexOf('!if /FileExists');
  const rmAt = secAgent.indexOf('RMDir /r "$INSTDIR\\agent"');
  const endifAt = secAgent.indexOf('!endif');
  assert.ok(
    guardAt < rmAt && rmAt < endifAt,
    'the RMDir must sit INSIDE the !if … !endif guard',
  );
});

test('$PLUGINSDIR is initialised before its first use (N2)', () => {
  // Code only: the function's own commentary names $PLUGINSDIR while explaining
  // why it must be initialised, and a comment is not a use.
  const capture = block('Function DigbyCaptureRunning', 'FunctionEnd')
    .split('\n')
    .filter((line) => !/^\s*;/.test(line))
    .join('\n');
  const initAt = capture.indexOf('InitPluginsDir');
  const firstUse = capture.indexOf('$PLUGINSDIR');
  assert.ok(initAt > -1, 'DigbyCaptureRunning must call InitPluginsDir');
  assert.ok(
    initAt < firstUse,
    'NSIS creates $PLUGINSDIR lazily on the first plugin call, so InitPluginsDir ' +
      'must come BEFORE the first $PLUGINSDIR reference',
  );
});

test('the probe clears a read-only attribute before declaring a file locked (N3)', () => {
  // NSIS's own File directive calls remove_ro_attr() first, so a merely
  // read-only file WOULD be replaceable. Probing it read-write without clearing
  // reports "could not be replaced" for a file that is not in use at all.
  assert.match(
    probeOne,
    /SetFileAttributes "\$DigbyProbePath" NORMAL/,
    'the probe must normalise the attribute before the append-mode open',
  );
});

test('user data is still deliberately preserved (reinstall must not log out)', () => {
  assert.ok(
    !/RMDir \/r "\$LOCALAPPDATA\\Digby"/.test(NSI),
    'the WebView2 login profile / window state / logs live in %LOCALAPPDATA%\\Digby ' +
      'and must survive an uninstall+reinstall',
  );
});

test('the installer still needs NO admin rights (the per-user contract)', () => {
  assert.match(
    NSI,
    /RequestExecutionLevel user/,
    'the tempting "fix" for a locked file is to demand elevation; Digby is a ' +
      'per-user install into %LOCALAPPDATA% and elevating breaks that contract',
  );
});

// ── 6. What the upgrade stopped, it puts back ───────────────────────────────

test('the upgrade records what was running BEFORE it stops anything', () => {
  const captureAt = secCore.indexOf('Call DigbyCaptureRunning');
  const stopAt = secCore.indexOf('Call DigbyStopForUpgrade');
  assert.ok(captureAt > -1, 'SecCore must capture what was running');
  assert.ok(stopAt > -1, 'SecCore must stop what it replaces');
  assert.ok(
    captureAt < stopAt,
    'the capture must run BEFORE the stop — after it, there is nothing left to record',
  );
  assert.match(
    block('Function DigbyCaptureRunning', 'FunctionEnd'),
    /-File "\$PLUGINSDIR\\digby-capture\.ps1"/,
    'the capture must use the temp-.ps1 payload transport',
  );
});

test('the capture payload really records the shell and the agent daemon (N-A)', () => {
  // Pinning the payload SOURCE alone is not enough: a payload replaced with a
  // no-op would still satisfy it, and the upgrade would silently stop restarting
  // what it killed — i.e. the device stays offline after an upgrade, which is
  // exactly this ticket's symptom. Reconstruct it and pin the behaviour.
  const ps = reconstructPayload(
    block('Function DigbyCaptureRunning', 'FunctionEnd'),
    'digby-capture.ps1',
  );

  assert.match(
    ps,
    /DIGBY_MARKER/,
    'the capture must write its markers to $env:DIGBY_MARKER (the restore reads them)',
  );
  assert.match(
    ps,
    /DIGBY_AGENT_DIR/,
    'the capture must scope the daemon by $env:DIGBY_AGENT_DIR, not by image name',
  );
  assert.match(ps, /Name='Digby\.Shell\.exe'/, 'the capture must look for the tray shell by name');
  assert.match(ps, /Name='node\.exe'/, 'the capture must look for the agent daemon');
  assert.match(
    ps,
    /ExecutablePath/,
    'the shell/daemon selection must use ExecutablePath so a second install is not counted',
  );
  assert.match(
    ps,
    /TrimEnd\(\[char\]92\)\s*\+\s*\[char\]92/,
    'the path comparison must be a directory BOUNDARY, not a raw string prefix',
  );
  // Both markers the restore consumes must actually be produced here.
  assert.match(ps, /Join-Path \$m 'shell'/, "the capture must create the 'shell' marker");
  assert.match(ps, /Join-Path \$m 'agent'/, "the capture must create the 'agent' marker");
  assert.match(ps, /New-Item/, 'the capture must create the marker files');
  // A capture that throws must not fail the install.
  assert.match(ps, /ErrorAction SilentlyContinue/, 'capture failures must not abort the install');
  assert.match(ps, /exit 0/, 'the capture must always exit 0');
});

test('the capture and the restore agree on the marker contract', () => {
  // The restore reads exactly the markers the capture writes; a rename on one
  // side would silently disable the restart. The
  // restore is NSIS-native (ExecShell) — no payload to reconstruct — so the
  // contract is pinned marker-path to marker-path.
  const cap = reconstructPayload(
    block('Function DigbyCaptureRunning', 'FunctionEnd'),
    'digby-capture.ps1',
  );
  const res = block('Function DigbyRestoreRunning', 'FunctionEnd');
  for (const marker of ['shell', 'agent']) {
    assert.ok(
      cap.includes(`'${marker}'`),
      `the capture must write the '${marker}' marker`,
    );
    assert.ok(
      res.includes(`IfFileExists "$PLUGINSDIR\\digby-running\\${marker}"`),
      `the restore must read the '${marker}' marker the capture writes`,
    );
  }
  assert.match(
    res,
    /IfFileExists/,
    'the restore must only start what has a marker (a fresh install starts nothing)',
  );
});

test('a successful install restarts exactly what it stopped', () => {
  // Hooked on the SUCCESS callback, not the end of a section: an aborted install
  // must never relaunch anything over a half-written tree.
  assert.match(
    NSI,
    /Function \.onInstSuccess[\s\S]*?Call DigbyRestoreRunning/,
    '.onInstSuccess must restore the processes the upgrade stopped',
  );
  assert.ok(
    !secCore.includes('Call DigbyRestoreRunning'),
    'the restore must NOT sit in SecCore — a later section can still fail',
  );

  // The relaunch is NSIS-native ExecShell: an nsExec
  // payload must never spawn the relaunch — the relaunched daemon outlives
  // the PowerShell child and holds its console/output pipe, so nsExec (and
  // with it the whole silent installer) never returns.
  const res = block('Function DigbyRestoreRunning', 'FunctionEnd');
  const resCode = res.split('\n').filter((l) => !/^\s*;/.test(l)).join('\n');
  assert.match(res, /ExecShell "open" '"\$INSTDIR\\Digby\.Shell\.exe"'/, 'the shell must be restarted');
  assert.match(res, /launch-agent\.bat/, 'the agent daemon must be restarted');
  assert.match(
    res,
    /SW_HIDE/,
    'the daemon must restart hidden — an upgrade must not pop a console',
  );
  assert.match(res, /IfFileExists/, 'a missing binary must not be launched');
  assert.doesNotMatch(
    resCode,
    /nsExec::|powershell|Start-Process/i,
    'the relaunch must never run inside an nsExec-spawned child (it would hang the installer)',
  );
});

test('the captured markers are cleaned up (no leftovers in $PLUGINSDIR)', () => {
  assert.match(
    block('Function DigbyRestoreRunning', 'FunctionEnd'),
    /RMDir \/r "\$PLUGINSDIR\\digby-running"/,
    'the marker directory must be removed so a later run cannot read stale state',
  );
  assert.match(
    block('Function DigbyCaptureRunning', 'FunctionEnd'),
    /RMDir \/r "\$PLUGINSDIR\\digby-running"/,
    'a stale marker dir from an interrupted run must be cleared before capturing',
  );
});