/**
 * Windows installer: the `digby-win-agent` CLI shim + per-user PATH.
 *
 * THE DEFECT. The Windows unattended / remote-access guidance told the
 * operator to run `digby-win-agent unattended enable`, but the NSIS installer
 * (windows-shell/installer/digby.nsi) installed only agent\node.exe,
 * agent\dist\, agent\node_modules\, agent\digby-win-helper.exe and
 * agent\launch-agent.bat, wrote the DigbyAgent Run key, and created NO command
 * shim and NO PATH entry. windows-agent/package.json declares
 * `bin: { "digby-win-agent": "dist/index.js" }`, but nothing runs `npm link`
 * on an end-user PC, so the bare command answered "is not recognized as the
 * name of a cmdlet" on a stock install.
 *
 * THE FIX THIS FILE PINS (all per-user, no admin):
 *   1. SecAgent writes agent\digby-win-agent.cmd — the shim `npm link` would
 *      have created: the BUNDLED node.exe running dist\index.js with argv
 *      forwarded and the exit code propagated;
 *   2. $INSTDIR\agent is appended to HKCU\Environment\Path (idempotently) and
 *      the change is broadcast (WM_SETTINGCHANGE) so NEW shells resolve the
 *      command;
 *   3. the uninstaller mirrors the PATH removal, and the shim dies with
 *      RMDir /r "$INSTDIR\agent";
 *   4. the guidance prints the ABSOLUTE bundled-runtime invocation, which works
 *      on every default-dir install old and new (pinned by the backend and
 *      frontend suites); this file pins that the INSTALLER actually delivers
 *      the short form the guidance mentions, so the two halves cannot drift.
 *
 * THE TRANSPORT: a base64 -EncodedCommand form of the PATH payload is ~1500
 * chars, and NSIS silently truncates instruction strings at NSIS_MAX_STRLEN
 * (1024 chars on stock makensis builds). The command line is cut mid-script,
 * PowerShell answers only a parse error, and a silent /S install swallows it:
 * the shim file lands, the PATH entry never does. The payloads therefore ship
 * as SOURCE, are written line-by-line with FileWrite to
 * $TEMP\digby-path-{add,del}.ps1 and run with
 * `powershell -ExecutionPolicy Bypass -File`; the exit code and output are
 * captured to %LOCALAPPDATA%\Digby\agent-path-*.log.
 *
 * Same idiom as win-installer-upgrade.bb3bf7a1.test.mjs: makensis only exists
 * on Windows, so the installer CONTRACT is pinned here at source level and
 * the real install is exercised by windows.yml's installer-acceptance job
 * (windows-shell/acceptance/Test-InstallerAcceptance.ps1) on windows-latest.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NSI_PATH = fileURLToPath(
  new URL('../../windows-shell/installer/digby.nsi', import.meta.url),
);
const PKG_PATH = fileURLToPath(
  new URL('../package.json', import.meta.url),
);
const ACCEPTANCE_PATH = fileURLToPath(
  new URL(
    '../../windows-shell/acceptance/Test-InstallerAcceptance.ps1',
    import.meta.url,
  ),
);

const NSI = readFileSync(NSI_PATH, 'utf8');
const PKG = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
const ACCEPTANCE = readFileSync(ACCEPTANCE_PATH, 'utf8');

/** Slice one named block out of the script, asserting it exists and closes. */
function block(haystack, opener, closer) {
  const start = haystack.indexOf(opener);
  assert.ok(start > -1, `expected to contain ${opener}`);
  const end = haystack.indexOf(closer, start);
  assert.ok(end > start, `expected ${opener} to be closed by ${closer}`);
  return haystack.slice(start, end);
}

const secAgent = block(
  NSI,
  'Section "Digby Agent (browser + computer use)" SecAgent',
  'SectionEnd',
);
const uninstallBody = NSI.slice(NSI.search(/^Section "Uninstall"/m));

/**
 * Reconstruct one temp-.ps1 payload from the FileWrite lines that write it
 * (un-escaping `$$` back to `$`). The payloads ship as SOURCE in the .nsi —
 * the b64 -EncodedCommand form is silently truncated at NSIS_MAX_STRLEN and
 * never runs at all (see the header). This reconstruction is also what keeps
 * the FileWrite lines and the documented source listing in sync.
 */
function payloadScript(section, ps1Name) {
  const openAt = section.indexOf(`FileOpen $0 "$TEMP\\${ps1Name}" w`);
  assert.ok(openAt > -1, `expected a FileOpen for $TEMP\\${ps1Name}`);
  const closeAt = section.indexOf('FileClose $0', openAt);
  assert.ok(closeAt > openAt, `expected FileClose for ${ps1Name}`);
  const writes = [
    ...section.slice(openAt, closeAt).matchAll(/FileWrite \$0 "(.*)\$\\r\$\\n"/g),
  ];
  assert.ok(
    writes.length > 0,
    `expected FileWrite lines for ${ps1Name}`,
  );
  return writes.map((m) => m[1].replace(/\$\$/g, '$')).join('\n') + '\n';
}

const pathAdd = payloadScript(secAgent, 'digby-path-add.ps1');
const pathDel = payloadScript(uninstallBody, 'digby-path-del.ps1');

// ── 1. The shim: name, place and content ────────────────────────────────────

test('the shim name is the package.json bin name — one source of truth', () => {
  // If the bin name is ever renamed, the installer shim must be renamed with
  // it, or the guidance's short form resolves to a DIFFERENT command than the
  // one the agent documents.
  const binNames = Object.keys(PKG.bin ?? {});
  assert.deepEqual(binNames, ['digby-win-agent']);
  assert.equal(PKG.bin['digby-win-agent'], 'dist/index.js');
  assert.match(
    secAgent,
    /FileOpen \$0 "\$INSTDIR\\agent\\digby-win-agent\.cmd" w/,
    'SecAgent must write agent\\digby-win-agent.cmd beside the bundled node.exe',
  );
});

test('the shim runs the BUNDLED runtime with argv forwarded and the exit code propagated', () => {
  // The shim content is written line-by-line with FileWrite. Pin the lines
  // that make it a faithful CLI: @echo off, the quoted %~dp0-relative node.exe
  // and dist\index.js (quoting survives spaces in a custom install dir), %*
  // (every argument), and the propagated %ERRORLEVEL% (a CLI whose exit code
  // is always 0 would lie to scripts and to the acceptance probe).
  // NOTE: `$\r$\n` below is the LITERAL NSIS escape text in the file — a JS
  // regex must escape the backslashes (`\$\\r\\$\\n`), never read them as
  // control characters.
  assert.match(secAgent, /FileWrite \$0 "@echo off\$\\r\$\\n"/);
  assert.match(
    secAgent,
    /FileWrite \$0 "\$\\\"%~dp0node\.exe\$\\\" \$\\\"%~dp0dist\\index\.js\$\\\" %\*\$\\r\$\\n"/,
  );
  assert.match(secAgent, /FileWrite \$0 "exit \/b %ERRORLEVEL%\$\\r\$\\n"/);
});

test('the shim + PATH registration are guarded on the bundle actually installing', () => {
  // A bundle-less build is a SUPPORTED shape (the !if staging guard in the
  // same section). It must not leave a shim pointing at a node.exe that is
  // not there, nor a PATH entry for a directory with no CLI in it.
  const guardAt = secAgent.indexOf('IfFileExists "$INSTDIR\\agent\\node.exe"');
  const shimAt = secAgent.indexOf('FileOpen $0 "$INSTDIR\\agent\\digby-win-agent.cmd" w');
  const pathAt = secAgent.indexOf('digby-path-add.ps1');
  assert.ok(guardAt > -1, 'SecAgent must guard the CLI block on node.exe being present');
  assert.ok(shimAt > guardAt, 'the shim write must sit inside the guard');
  assert.ok(pathAt > guardAt, 'the PATH registration must sit inside the guard');
});

// ── 2. The per-user PATH append (install time) ──────────────────────────────

test('the PATH payload reads the RAW value — it never freezes %-references', () => {
  // HKCU\Environment\Path is normally REG_EXPAND_SZ and may contain entries
  // like `%USERPROFILE%\bin`. A naive read-modify-write expands those on read
  // and silently freezes them into absolute paths on write. The payload must
  // use DoNotExpandEnvironmentNames.
  assert.match(pathAdd, /DoNotExpandEnvironmentNames/);
  assert.match(pathAdd, /OpenSubKey\('Environment',\$true\)/);
});

test('the append is IDEMPOTENT and segment-exact (case-insensitive)', () => {
  // Upgrades re-run SecAgent. A plain string append would stack one duplicate
  // PATH entry per upgrade; a substring match would also confuse
  // ...\Digby\agent with ...\Digby\agent-backup (the same directory-boundary
  // rule as the upgrade kill). The payload splits on ';', drops empties, and compares whole
  // segments with -ieq after trimming trailing separators.
  assert.match(pathAdd, /-split ';'/);
  assert.match(pathAdd, /Where-Object \{\$_ -ne ''\}/);
  assert.match(pathAdd, /\$_\.TrimEnd\('\\'\) -ieq \$d\.TrimEnd\('\\'\)/);
  assert.match(pathAdd, /\$hit\.Count -eq 0/);
  // The ADD payload must never delete anything.
  assert.doesNotMatch(pathAdd, /DeleteValue/);
});

test('the write PRESERVES the registry value kind', () => {
  // REG_SZ stays REG_SZ, REG_EXPAND_SZ stays REG_EXPAND_SZ — the payload
  // reads the existing kind and falls back to ExpandString only for a value
  // that did not exist (the kind Windows itself uses for Path).
  assert.match(pathAdd, /GetValueKind\('Path'\)/);
  assert.match(pathAdd, /RegistryValueKind\]::ExpandString/);
  assert.match(pathAdd, /SetValue\('Path',\(\$p -join ';'\),\$t\)/);
});

test('the installer broadcasts WM_SETTINGCHANGE after the append', () => {
  // Without the broadcast nothing notices the PATH change until the next
  // logon; the promise is that a NEW PowerShell sees it.
  // The constants are NAMESPACED (DIGBY_*) on purpose: NSIS's own headers
  // already define HWND_BROADCAST, and re-defining it aborts makensis.
  assert.match(
    secAgent,
    /SendMessage \$\{DIGBY_HWND_BROADCAST\} \$\{DIGBY_WM_SETTINGCHANGE\} 0 "STR:Environment" \/TIMEOUT=5000/,
  );
  assert.match(NSI, /!define DIGBY_HWND_BROADCAST\s+0xffff/);
  assert.match(NSI, /!define DIGBY_WM_SETTINGCHANGE 0x1a/);
  // The NSIS built-in name must NOT be re-defined by us.
  assert.doesNotMatch(NSI, /!define\s+HWND_BROADCAST/);
  assert.doesNotMatch(NSI, /!define\s+WM_SETTINGCHANGE\b(?! 0x1a)/);
});

// ── 3. The transport: temp .ps1 + -File, observable, under the string limit ─

test('the PATH payloads run from a temp .ps1 file, NOT a truncated -EncodedCommand', () => {
  // NSIS silently truncates instruction strings at NSIS_MAX_STRLEN (1024 on
  // stock makensis builds) — a ~1500-char b64 -EncodedCommand is cut
  // mid-script and never registers the PATH. The payloads must ship as
  // FileWrite source, run via -File with -ExecutionPolicy
  // Bypass (a stock Windows policy would otherwise block .ps1), and every
  // command line must stay far under the limit.
  assert.match(
    secAgent,
    /nsExec::ExecToStack '"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "\$TEMP\\digby-path-add\.ps1"'/,
  );
  assert.match(
    uninstallBody,
    /nsExec::ExecToStack '"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "\$TEMP\\digby-path-del\.ps1"'/,
  );
  // Neither PATH block may regress to the truncated transport. (Scoped to
  // nsExec invocations — the sections' COMMENTS deliberately name
  // -EncodedCommand when explaining why it must not be used.)
  assert.doesNotMatch(secAgent, /nsExec::ExecTo\w+[^\r\n]*-EncodedCommand/);
  assert.doesNotMatch(uninstallBody, /nsExec::ExecTo\w+[^\r\n]*-EncodedCommand/);
  // The temp script is cleaned up after the run.
  assert.match(secAgent, /Delete "\$TEMP\\digby-path-add\.ps1"/);
  assert.match(uninstallBody, /Delete "\$TEMP\\digby-path-del\.ps1"/);
});

test('both payloads take the agent dir from the ENVIRONMENT, never interpolated text', () => {
  // Same posture as the kill payloads: the directory crosses as
  // DIGBY_AGENT_DIR (set via kernel32::SetEnvironmentVariable immediately
  // before the nsExec call), so no path with spaces can ever break quoting.
  // (Verified on windows-latest: the env-var channel itself works — only an
  // over-long command line breaks.)
  assert.match(pathAdd, /\$d=\$env:DIGBY_AGENT_DIR/);
  assert.match(pathDel, /\$d=\$env:DIGBY_AGENT_DIR/);
  assert.match(
    secAgent,
    /System::Call 'kernel32::SetEnvironmentVariable\(t "DIGBY_AGENT_DIR", t "\$INSTDIR\\agent"\)'/,
  );
  assert.match(
    uninstallBody,
    /System::Call 'kernel32::SetEnvironmentVariable\(t "DIGBY_AGENT_DIR", t "\$INSTDIR\\agent"\)'/,
  );
  // PowerShell itself is invoked by ABSOLUTE $SYSDIR path (the CWD-planting
  // rule pinned by the upgrade suite).
  assert.match(
    secAgent,
    /nsExec::ExecToStack '"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe"/,
  );
  assert.match(
    uninstallBody,
    /nsExec::ExecToStack '"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe"/,
  );
});

test('the PATH writes are OBSERVABLE — exit code and output land in a log', () => {
  // The 1024-char truncation was invisible precisely because a silent (/S)
  // install swallows all child output. The installer now captures the exit
  // code and the PowerShell output (ExecToStack, not ExecToLog) into
  // %LOCALAPPDATA%\Digby\agent-path-install.log / -uninstall.log — where the
  // acceptance harness prints them — so this failure class can never hide
  // again.
  assert.match(secAgent, /FileOpen \$2 "\$LOCALAPPDATA\\Digby\\agent-path-install\.log" w/);
  assert.match(
    secAgent,
    /FileWrite \$2 "digby-win-agent PATH add: exit=\$0 out=\[\$1\]\$\\r\$\\n"/,
  );
  assert.match(uninstallBody, /FileOpen \$2 "\$LOCALAPPDATA\\Digby\\agent-path-uninstall\.log" w/);
  assert.match(
    uninstallBody,
    /FileWrite \$2 "digby-win-agent PATH remove: exit=\$0 out=\[\$1\]\$\\r\$\\n"/,
  );
});

test('no line of digby.nsi exceeds the NSIS_MAX_STRLEN budget (truncation class)', () => {
  // NSIS silently truncates instruction strings at 1024 chars on stock
  // makensis builds — measured on windows-latest: a 426-char command line
  // ran fine, 1530+ was cut mid-script and PowerShell saw only a parse
  // error. Any instruction line that grows past this budget ships a payload
  // that is silently cut at runtime.
  // NO EXCEPTIONS: the kill/capture/restore b64 -EncodedCommand payloads that
  // predated this transport are gone too, so every line of digby.nsi is
  // under budget (also pinned, with the transport itself, by
  // windows-agent/test/win-installer-transport.test.mjs).
  const offenders = NSI.split('\n')
    .filter((l) => l.length > 1000)
    .map((l) => `  ${l.length} chars: ${l.slice(0, 60)}...`);
  assert.deepEqual(
    offenders,
    [],
    `digby.nsi has lines over the 1000-char NSIS_MAX_STRLEN budget ` +
      `(silently truncated at runtime):\n${offenders.join('\n')}`,
  );
});

// ── 4. The uninstall mirror ─────────────────────────────────────────────────

test('the uninstaller removes the PATH entry the installer added', () => {
  assert.match(uninstallBody, /digby-path-del\.ps1/);
  assert.match(
    uninstallBody,
    /SendMessage \$\{DIGBY_HWND_BROADCAST\} \$\{DIGBY_WM_SETTINGCHANGE\} 0 "STR:Environment" \/TIMEOUT=5000/,
  );
  // Segment-exact, case-insensitive removal — mirrors the append.
  assert.match(pathDel, /-split ';'/);
  assert.match(pathDel, /\$_\.TrimEnd\('\\'\) -ine \$d\.TrimEnd\('\\'\)/);
  // It deletes the VALUE only when nothing but our entry remained (the state
  // a fresh install of ours created), and preserves the kind otherwise.
  assert.match(pathDel, /DeleteValue\('Path',\$false\)/);
  assert.match(pathDel, /GetValueKind\('Path'\)/);
});

// ── 5. The acceptance harness is pinned to the installer it tests ───────────

test('the install-level acceptance harness expects THIS installer version', () => {
  // Test-InstallerAcceptance.ps1 defaults -ExpectedNewVersion; if a version
  // bump forgets it, the acceptance job fails opaquely on windows-latest
  // instead of loudly here on Linux.
  const appVersion = /!define\s+APPVERSION\s+"([^"]+)"/.exec(NSI)?.[1] ?? '';
  const expected = /\[string\]\s+\$ExpectedNewVersion\s*=\s*'([^']+)'/.exec(
    ACCEPTANCE,
  )?.[1];
  assert.ok(expected, 'acceptance script must default -ExpectedNewVersion');
  assert.equal(
    expected,
    appVersion,
    `acceptance default ${expected} != APPVERSION ${appVersion}`,
  );
});

test('the acceptance harness exercises the CLI acceptance end-to-end', () => {
  // The acceptance: after a default per-user install, a NEW PowerShell
  // resolves Get-Command digby-win-agent and `digby-win-agent unattended
  // status` executes. The harness must assert the shim file, the PATH
  // segment, the new-shell resolution, and the uninstall cleanup.
  assert.match(ACCEPTANCE, /digby-win-agent\.cmd/);
  assert.match(ACCEPTANCE, /Get-Command digby-win-agent/);
  assert.match(ACCEPTANCE, /unattended status/);
});

test('the acceptance harness prints the installer PATH diagnostics', () => {
  // The installer writes agent-path-install.log / -uninstall.log (exit code
  // + PowerShell output of the PATH payloads). The harness must surface them
  // in the CI log — the entire 1024-truncation failure was invisible until
  // the payloads became observable.
  assert.match(ACCEPTANCE, /agent-path-install\.log/);
});
