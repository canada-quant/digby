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
 *   1. SecAgent writes agent\bin\digby-win-agent.cmd — the shim `npm link`
 *      would have created: the BUNDLED node.exe (..\node.exe from the shim)
 *      running ..\dist\index.js with argv forwarded and the exit code
 *      propagated — in a directory that holds NOTHING ELSE;
 *   2. ONLY $INSTDIR\agent\bin is put on HKCU\Environment\Path (idempotently;
 *      the legacy $INSTDIR\agent segment an earlier installer added is
 *      dropped on upgrade) and the change is broadcast (WM_SETTINGCHANGE) so
 *      NEW shells resolve the command. agent\ itself must never be on PATH:
 *      it holds the bundled node.exe, so a bare `node` on a PC without Node
 *      resolved to Digby's private runtime, and launch-agent.bat was exposed;
 *   3. the uninstaller mirrors the PATH removal (both segments), and the shim
 *      dies with RMDir /r "$INSTDIR\agent";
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
 * $PLUGINSDIR\digby-path-{add,del}.ps1 (unique per run — never a fixed name
 * in $TEMP) and run with `powershell -ExecutionPolicy Bypass -File` — and
 * NOT run at all when the write failed; the exit code and output (or
 * exit=skipped) are captured to %LOCALAPPDATA%\Digby\agent-path-*.log.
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
  new URL('../../../apps/windows/installer/digby.nsi', import.meta.url),
);
const PKG_PATH = fileURLToPath(
  new URL('../package.json', import.meta.url),
);
const ACCEPTANCE_PATH = fileURLToPath(
  new URL(
    '../../../apps/windows/acceptance/Test-InstallerAcceptance.ps1',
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
  const openAt = section.indexOf(`FileOpen $0 "$PLUGINSDIR\\${ps1Name}" w`);
  assert.ok(openAt > -1, `expected a FileOpen for $PLUGINSDIR\\${ps1Name}`);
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
    /FileOpen \$0 "\$INSTDIR\\agent\\bin\\digby-win-agent\.cmd" w/,
    'SecAgent must write agent\\bin\\digby-win-agent.cmd — in the shim-only directory',
  );
  // The directory is created before the write (FileOpen does not create it).
  const mkAt = secAgent.indexOf('CreateDirectory "$INSTDIR\\agent\\bin"');
  const shimAt = secAgent.indexOf('FileOpen $0 "$INSTDIR\\agent\\bin\\digby-win-agent.cmd" w');
  assert.ok(mkAt > -1 && mkAt < shimAt, 'agent\\bin must be created before the shim is written');
  // No shim may be written beside node.exe any more.
  assert.doesNotMatch(NSI, /FileOpen \$0 "\$INSTDIR\\agent\\digby-win-agent\.cmd"/);
});

test('agent\\bin holds ONLY the shim — nothing else is ever written or extracted there', () => {
  // The whole point of the directory: it is the one thing on PATH, so every
  // file in it is a command. A File/SetOutPath/FileOpen/CopyFiles aimed at
  // agent\bin for anything but the shim would expose that file as a command.
  const binRefs = NSI.split('\n')
    .filter((l) => !/^\s*;/.test(l))
    .filter((l) => /agent\\bin/.test(l))
    .map((l) => l.trim());
  for (const line of binRefs) {
    assert.ok(
      /^CreateDirectory "\$INSTDIR\\agent\\bin"$/.test(line) ||
        /^FileOpen \$0 "\$INSTDIR\\agent\\bin\\digby-win-agent\.cmd" w$/.test(line) ||
        /^FileWrite \$0 "rem /.test(line) || // the shim's own comment lines
        /^System::Call 'kernel32::SetEnvironmentVariable\(t "DIGBY_CLI_DIR", t "\$INSTDIR\\agent\\bin"\)'$/.test(line),
      `unexpected reference to agent\\bin (only the shim may live there): ${line}`,
    );
  }
  assert.doesNotMatch(NSI, /SetOutPath "\$INSTDIR\\agent\\bin"/);
});

test('an upgrade deletes the legacy shim beside node.exe (bundle-less builds keep the old tree)', () => {
  const guardAt = secAgent.indexOf('IfFileExists "$INSTDIR\\agent\\node.exe"');
  const delAt = secAgent.indexOf('Delete "$INSTDIR\\agent\\digby-win-agent.cmd"');
  assert.ok(delAt > guardAt && guardAt > -1, 'the legacy agent\\digby-win-agent.cmd must be deleted inside the CLI guard');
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
  // %~dp0 is agent\bin\ (with its trailing separator), so the runtime and
  // the CLI entry are one level up: ..\node.exe and ..\dist\index.js.
  assert.match(
    secAgent,
    /FileWrite \$0 "\$\\\"%~dp0\.\.\\node\.exe\$\\\" \$\\\"%~dp0\.\.\\dist\\index\.js\$\\\" %\*\$\\r\$\\n"/,
  );
  // The old beside-node.exe form must be gone (it would resolve agent\bin\node.exe).
  assert.doesNotMatch(secAgent, /%~dp0node\.exe/);
  assert.match(secAgent, /FileWrite \$0 "exit \/b %ERRORLEVEL%\$\\r\$\\n"/);
});

test('the shim + PATH registration are guarded on the bundle actually installing', () => {
  // A bundle-less build is a SUPPORTED shape (the !if staging guard in the
  // same section). It must not leave a shim pointing at a node.exe that is
  // not there, nor a PATH entry for a directory with no CLI in it.
  const guardAt = secAgent.indexOf('IfFileExists "$INSTDIR\\agent\\node.exe"');
  const shimAt = secAgent.indexOf('FileOpen $0 "$INSTDIR\\agent\\bin\\digby-win-agent.cmd" w');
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
  // The ADD payload must never delete the VALUE.
  assert.doesNotMatch(pathAdd, /DeleteValue/);
  // It writes only when the segment list actually changed, so a re-run on an
  // already-converged PATH is a no-op (no rewrite, no kind churn).
  assert.match(pathAdd, /if\(\(\$n -join ';'\) -cne \(\$p -join ';'\)\)\{/);
});

test('ONLY agent\\bin goes on PATH; the legacy agent\\ segment is dropped on upgrade', () => {
  // The kept segment is DIGBY_CLI_DIR = $INSTDIR\agent\bin. DIGBY_AGENT_DIR
  // ($INSTDIR\agent — the segment an earlier installer appended, which put the
  // bundled node.exe and launch-agent.bat on PATH) is only ever REMOVED.
  assert.match(pathAdd, /^\$d=\$env:DIGBY_CLI_DIR$/m);
  assert.match(pathAdd, /^\$o=\$env:DIGBY_AGENT_DIR$/m);
  assert.match(
    secAgent,
    /System::Call 'kernel32::SetEnvironmentVariable\(t "DIGBY_CLI_DIR", t "\$INSTDIR\\agent\\bin"\)'/,
  );
  // The legacy segment is filtered out (whole-segment, case-insensitive)
  // BEFORE the presence check, and the append uses the filtered list.
  assert.match(
    pathAdd,
    /\$n=@\(\$p \| Where-Object \{-not \(\$o -and \$_\.TrimEnd\('\\'\) -ieq \$o\.TrimEnd\('\\'\)\)\}\)/,
  );
  assert.match(pathAdd, /\$hit=@\(\$n \| Where-Object/);
  assert.match(pathAdd, /if\(\$hit\.Count -eq 0\)\{\$n=@\(\$n\+\$d\)\}/);
  // Nothing appends the legacy dir: $o is never added to a list.
  assert.doesNotMatch(pathAdd, /\+\$o\b/);
  const filterAt = pathAdd.indexOf('$n=@($p');
  const appendAt = pathAdd.indexOf('$n=@($n+$d)');
  assert.ok(filterAt > -1 && filterAt < appendAt, 'the legacy filter must run before the append');
});

test('the write PRESERVES the registry value kind', () => {
  // REG_SZ stays REG_SZ, REG_EXPAND_SZ stays REG_EXPAND_SZ — the payload
  // reads the existing kind and falls back to ExpandString only for a value
  // that did not exist (the kind Windows itself uses for Path).
  assert.match(pathAdd, /GetValueKind\('Path'\)/);
  assert.match(pathAdd, /RegistryValueKind\]::ExpandString/);
  assert.match(pathAdd, /SetValue\('Path',\(\$n -join ';'\),\$t\)/);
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

test('the PATH scripts live in $PLUGINSDIR and are NEVER run when the write failed', () => {
  // A fixed name in $TEMP can be pre-created or swapped between the write and
  // the run; $PLUGINSDIR is unique per run and deleted on exit. And a write
  // that failed must not fall through to `powershell -File` on whatever sits
  // at that path: the exec is gated on $1 == "" (the write's failure reason).
  for (const [section, name] of [[secAgent, 'digby-path-add.ps1'], [uninstallBody, 'digby-path-del.ps1']]) {
    const initAt = section.indexOf('InitPluginsDir');
    const openAt = section.indexOf(`FileOpen $0 "$PLUGINSDIR\\${name}" w`);
    assert.ok(initAt > -1 && initAt < openAt, `${name}: InitPluginsDir must precede the write`);
    const tail = section.slice(openAt);
    assert.match(tail, new RegExp(`\\$\\{If\\} \\$\\{Errors\\}\\s*\\n\\s*StrCpy \\$1 "${name.replace(/\./g, '\\.')} could not be written"`));
    const gateAt = tail.indexOf('${If} $1 == ""');
    const execAt = tail.indexOf('nsExec::ExecToStack');
    const elseAt = tail.indexOf('${Else}', execAt);
    assert.ok(gateAt > -1 && gateAt < execAt && execAt < elseAt, `${name}: the exec must sit inside the \${If} $1 == "" gate`);
    assert.match(tail.slice(elseAt), /StrCpy \$0 "skipped"/, `${name}: a skipped run logs exit=skipped`);
  }
  // No PATH step references a fixed $TEMP script any more.
  assert.doesNotMatch(secAgent.split('\n').filter((l) => !/^\s*;/.test(l)).join('\n'), /\$TEMP\\/);
  assert.doesNotMatch(uninstallBody.split('\n').filter((l) => !/^\s*;/.test(l)).join('\n'), /\$TEMP\\/);
});

test('the PATH payloads run from a temp .ps1 file, NOT a truncated -EncodedCommand', () => {
  // NSIS silently truncates instruction strings at NSIS_MAX_STRLEN (1024 on
  // stock makensis builds) — a ~1500-char b64 -EncodedCommand is cut
  // mid-script and never registers the PATH. The payloads must ship as
  // FileWrite source, run via -File with -ExecutionPolicy
  // Bypass (a stock Windows policy would otherwise block .ps1), and every
  // command line must stay far under the limit.
  assert.match(
    secAgent,
    /nsExec::ExecToStack '"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "\$PLUGINSDIR\\digby-path-add\.ps1"'/,
  );
  assert.match(
    uninstallBody,
    /nsExec::ExecToStack '"\$SYSDIR\\WindowsPowerShell\\v1\.0\\powershell\.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "\$PLUGINSDIR\\digby-path-del\.ps1"'/,
  );
  // Neither PATH block may regress to the truncated transport. (Scoped to
  // nsExec invocations — the sections' COMMENTS deliberately name
  // -EncodedCommand when explaining why it must not be used.)
  assert.doesNotMatch(secAgent, /nsExec::ExecTo\w+[^\r\n]*-EncodedCommand/);
  assert.doesNotMatch(uninstallBody, /nsExec::ExecTo\w+[^\r\n]*-EncodedCommand/);
  // The temp script is cleaned up after the run.
  assert.match(secAgent, /Delete "\$PLUGINSDIR\\digby-path-add\.ps1"/);
  assert.match(uninstallBody, /Delete "\$PLUGINSDIR\\digby-path-del\.ps1"/);
});

test('both payloads take the agent dir from the ENVIRONMENT, never interpolated text', () => {
  // Same posture as the kill payloads: the directory crosses as
  // DIGBY_AGENT_DIR (set via kernel32::SetEnvironmentVariable immediately
  // before the nsExec call), so no path with spaces can ever break quoting.
  // (Verified on windows-latest: the env-var channel itself works — only an
  // over-long command line breaks.)
  assert.match(pathAdd, /\$d=\$env:DIGBY_CLI_DIR/);
  assert.match(pathDel, /\$d=\$env:DIGBY_CLI_DIR/);
  assert.match(pathAdd, /\$o=\$env:DIGBY_AGENT_DIR/);
  assert.match(pathDel, /\$o=\$env:DIGBY_AGENT_DIR/);
  assert.match(
    uninstallBody,
    /System::Call 'kernel32::SetEnvironmentVariable\(t "DIGBY_CLI_DIR", t "\$INSTDIR\\agent\\bin"\)'/,
  );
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
  // Segment-exact, case-insensitive removal — mirrors the append — of the
  // agent\bin segment AND the legacy agent\ segment.
  assert.match(pathDel, /-split ';'/);
  assert.match(pathDel, /\$_\.TrimEnd\('\\'\) -ine \$d\.TrimEnd\('\\'\)/);
  assert.match(pathDel, /-and -not \(\$o -and \$_\.TrimEnd\('\\'\) -ieq \$o\.TrimEnd\('\\'\)\)/);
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
  // The shim lives in agent\bin and ONLY that directory is on PATH.
  assert.match(ACCEPTANCE, /\$CliDir\s+= Join-Path \$AgentDir 'bin'/);
  assert.match(ACCEPTANCE, /\$ShimPath = Join-Path \$CliDir 'digby-win-agent\.cmd'/);
});

test('the acceptance harness proves the upgrade MIGRATES the legacy PATH segment', () => {
  // The 1.0.4 build adds no PATH entry, so the harness seeds the legacy
  // agent\ segment (what an interim installer wrote) before the upgrade and
  // asserts the upgrade leaves agent\bin on PATH and agent\ off it; it also
  // asserts agent\bin holds nothing but the shim.
  assert.match(ACCEPTANCE, /Add-LegacyAgentDirToPath/);
  assert.match(ACCEPTANCE, /Test-PathSegment \$CliDir/);
  assert.match(ACCEPTANCE, /upgrade removed the legacy agent dir from the per-user PATH/);
  assert.match(ACCEPTANCE, /holds ONLY the shim/);
});

test('the acceptance harness prints the installer PATH diagnostics', () => {
  // The installer writes agent-path-install.log / -uninstall.log (exit code
  // + PowerShell output of the PATH payloads). The harness must surface them
  // in the CI log — the entire 1024-truncation failure was invisible until
  // the payloads became observable.
  assert.match(ACCEPTANCE, /agent-path-install\.log/);
});
