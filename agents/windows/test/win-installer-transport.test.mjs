/**
 * Windows installer: NO PowerShell payload rides the inline -EncodedCommand
 * transport.
 *
 * THE CLASS DEFECT: NSIS silently truncates instruction strings at
 * NSIS_MAX_STRLEN — 1024 chars on stock makensis builds. Measured on
 * windows-latest, a 426-char command line ran fine; 1530+ arrived cut
 * mid-script and PowerShell answered only a parse error, which a silent /S
 * install swallowed. The PATH add/del payloads use a temp-.ps1 transport
 * (FileWrite the payload line-by-line to $PLUGINSDIR, run with -File, Delete),
 * pinned by win-cli-shim.test.mjs.
 *
 * The three upgrade payloads — the agent-daemon KILL (~1.07K command), the
 * running-state CAPTURE (~2.25K) and the RESTORE (~1.42K) — used to ride the
 * b64 -EncodedCommand transport. EVERY one of them was over the 1024 budget,
 * and none of the nsExec::ExecToLog calls popped or checked the exit code, so
 * a truncated payload failed SILENTLY: a truncated kill leaves the files
 * locked (the upgrade dies on the blockers dialog), a truncated
 * capture/restore stops Digby's processes and never relaunches them. The
 * install acceptance could not see it either: it upgraded over an install
 * whose processes never ran, so capture/restore no-op either way.
 *
 * THE FIX, pinned here (digby.nsi):
 *   1. every PowerShell payload rides the temp-.ps1 transport — FileOpen w +
 *      FileWrite lines + nsExec::ExecToStack `-File` + Delete — and NO
 *      -EncodedCommand invocation remains anywhere in the script;
 *   2. the b64 define lines (1018/2199/1367 chars — all over the 1024
 *      budget) are GONE, so digby.nsi has no over-budget line left;
 *   3. each nsExec call POPS its exit code and output and logs a diag line
 *      into %LOCALAPPDATA%\Digby\upgrade-{kill,capture}.log — the same
 *      observability contract as the PATH add; the RESTORE keeps the log
 *      contract but runs no PowerShell at all (see 6);
 *   4. the payload SOURCES are the same as the field-proven b64 decodes —
 *      only the transport moved (the behaviour pins live in
 *      win-installer-upgrade.bb3bf7a1.test.mjs, which reconstructs the
 *      payloads from the same FileWrite lines);
 *   5. Test-InstallerAcceptance.ps1 starts a Digby process before the upgrade
 *      and asserts the kill/capture diag exit codes are 0 and the restore's
 *      relaunched=[...] records the daemon coming back (and bounds the
 *      installer wait at 300s, dumping the diag logs on a hang);
 *   6. the restore is the ONLY payload that spawns anything, and run under
 *      nsExec it hangs the installer: nsExec does not return while the
 *      payload's spawned shell/daemon live on holding its hidden
 *      console/output pipe. It therefore relaunches NSIS-side via ExecShell
 *      (ShellExecuteEx, fire-and-forget): no payload, nothing to truncate,
 *      nothing to hold a pipe.
 *
 * Run: `node --test windows-agent/test/win-installer-transport.test.mjs`
 * (needs no dependencies; same source-pin rationale as the upgrade suite).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const NSI_PATH = fileURLToPath(
  new URL('../../../apps/windows/installer/digby.nsi', import.meta.url),
);
const ACCEPTANCE_PATH = fileURLToPath(
  new URL('../../../apps/windows/acceptance/Test-InstallerAcceptance.ps1', import.meta.url),
);

const NSI = readFileSync(NSI_PATH, 'utf8');
const ACCEPTANCE = readFileSync(ACCEPTANCE_PATH, 'utf8');

/** The script with its `;` comment lines stripped (comments quote the transport
 *  while explaining why it must be used — only CODE may invoke it). */
const NSI_CODE = NSI.split('\n')
  .filter((line) => !/^\s*;/.test(line))
  .join('\n');

/** Slice one named block out of the script, asserting it exists and closes. */
function block(opener, closer) {
  const start = NSI.indexOf(opener);
  assert.ok(start > -1, `expected the installer to contain ${opener}`);
  const end = NSI.indexOf(closer, start);
  assert.ok(end > start, `expected ${opener} to be closed by ${closer}`);
  return NSI.slice(start, end);
}

const stopMacro = block('!macro DIGBY_STOP_PROCESSES', '!macroend');
const captureFn = block('Function DigbyCaptureRunning', 'FunctionEnd');
const restoreFn = block('Function DigbyRestoreRunning', 'FunctionEnd');

/**
 * The payloads as [block, temp .ps1 name, diag log, diag label]: kill lives in
 * the shared macro (installer + uninstaller + retry). The restore is
 * deliberately NOT here — it is not a PowerShell payload at all (see the
 * dedicated tests below).
 */
const PAYLOADS = [
  [stopMacro, 'digby-kill-agent.ps1', 'upgrade-kill.log', 'kill'],
  [captureFn, 'digby-capture.ps1', 'upgrade-capture.log', 'capture'],
];

/**
 * Reconstruct one temp-.ps1 payload from the FileWrite lines that write it
 * (un-escaping NSIS `$$` → `$` and `$\"` → `"`). Mirrors the reconstruction in
 * win-installer-upgrade.bb3bf7a1.test.mjs — kept local so each suite fails
 * independently if the other is deleted.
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

// ── 1. The inline transport is GONE ──────────────────────────────────────────

test('no nsExec invocation in digby.nsi uses -EncodedCommand', () => {
  // Scoped to nsExec invocations, code only: the TRANSPORT comment block
  // deliberately spells -EncodedCommand while explaining why it is banned.
  const offenders = NSI_CODE.split('\n').filter(
    (line) => /nsExec::ExecTo\w+/.test(line) && line.includes('-EncodedCommand'),
  );
  assert.deepEqual(
    offenders,
    [],
    'every nsExec -EncodedCommand is silently truncatable at NSIS_MAX_STRLEN ' +
      '(1024 on stock makensis) — all payloads must ride the temp-.ps1 ' +
      'transport:\n' +
      offenders.join('\n'),
  );
});

test('the over-budget b64 payload defines are gone entirely', () => {
  // The three defines measured 1018/2199/1367 chars (define line incl. the
  // `!define NAME "` prefix) — every one over the 1024 budget. Any new
  // DIGBY_*_PS_B64 define (or any >1000-char line, which the CLI-shim suite
  // pins with NO exception) reintroduces the truncation class.
  assert.doesNotMatch(
    NSI,
    /!define\s+DIGBY_\w*_PS_B64/,
    'a base64 payload define is the truncation class this suite guards — ' +
      'ship PowerShell as FileWrite source lines instead',
  );
  const over = NSI.split('\n').filter((l) => l.length > 1000);
  assert.deepEqual(
    over.map((l) => `${l.length} chars`),
    [],
    'digby.nsi must have no line over the 1000-char NSIS_MAX_STRLEN budget',
  );
});

// ── 2. All three payloads ride the temp-.ps1 transport ───────────────────────

for (const [section, ps1Name, logName, label] of PAYLOADS) {
  test(`the ${label} payload rides the temp-.ps1 transport`, () => {
    // Written line-by-line (every line far under NSIS_MAX_STRLEN) into
    // $PLUGINSDIR — unique per run, deleted on exit — never a fixed $TEMP name…
    assert.match(
      section,
      new RegExp(`FileOpen \\$0 "\\$PLUGINSDIR\\\\${ps1Name.replace(/\./g, '\\.')}\" w`),
      `the ${label} payload must be written to $PLUGINSDIR\\${ps1Name}`,
    );
    // …run with -File + -ExecutionPolicy Bypass (a stock Windows policy would
    // otherwise block .ps1 — the PATH payloads proved this form green in CI)…
    assert.match(
      section,
      new RegExp(
        `nsExec::ExecToStack '\"\\$SYSDIR\\\\WindowsPowerShell\\\\v1\\.0\\\\powershell\\.exe\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"\\$PLUGINSDIR\\\\${ps1Name.replace(/\./g, '\\.')}\"'`,
      ),
      `the ${label} payload must run via powershell -File (never -EncodedCommand)`,
    );
    // …and cleaned up after the run.
    assert.match(
      section,
      new RegExp(`Delete \"\\$PLUGINSDIR\\\\${ps1Name.replace(/\./g, '\\.')}"`),
      `the temp ${ps1Name} must be deleted after the run`,
    );

    // ESCAPING (review finding): every literal `$` in the payload must be
    // `$$` and every `"` must be `$\"` — a bare `$` compiles to warning-6000
    // noise today and silently EXPANDS at compile time the day a payload edit
    // names a real NSIS variable ($TEMP, $0...). Only the CRLF terminator may
    // carry an escaped-`$` sequence.
    const rawOpenAt = section.indexOf(`FileOpen $0 "$PLUGINSDIR\\${ps1Name}" w`);
    const rawWrites = [
      ...section
        .slice(rawOpenAt, section.indexOf('FileClose $0', rawOpenAt))
        .matchAll(/FileWrite \$0 "(.*)"$/gm),
    ];
    assert.ok(rawWrites.length > 0, `expected raw FileWrite lines for ${ps1Name}`);
    for (const m of rawWrites) {
      const stripped = m[1]
        .replace(/\$\\r\$\\n$/, '')
        .replaceAll('$$', '')
        .replaceAll('$\\"', '');
      assert.ok(
        !stripped.includes('$'),
        `a ${label} payload line uses a bare \`$\` (must be \`$$\`): ${m[0].trim()}`,
      );
    }
  });

  test(`the ${label} script is NEVER run when its write failed, and $PLUGINSDIR is initialised first`, () => {
    // A FileOpen (or FileWrite) failure used to fall straight through to
    // `powershell -File` on whatever sat at the fixed $TEMP path. The write's
    // failure reason now lands in $1, the exec is gated on $1 == "", and the
    // skipped run logs exit=skipped instead.
    const code = section.split('\n').filter((l) => !/^\s*;/.test(l)).join('\n');
    const initAt = code.indexOf('InitPluginsDir');
    const firstUse = code.indexOf('$PLUGINSDIR');
    assert.ok(initAt > -1 && initAt < firstUse, `${label}: InitPluginsDir must precede the first $PLUGINSDIR use`);
    const openAt = code.indexOf(`FileOpen $0 "$PLUGINSDIR\\${ps1Name}" w`);
    const tail = code.slice(openAt);
    const reason = `StrCpy $1 "${ps1Name} could not be written"`;
    // Both the open failure and a failed write/close set the reason.
    assert.equal(tail.split(reason).length - 1, 2, `${label}: both the FileOpen and the FileWrite failure must set $1`);
    const gateAt = tail.indexOf('${If} $1 == ""');
    const execAt = tail.indexOf('nsExec::ExecToStack');
    const elseAt = tail.indexOf('${Else}', execAt);
    const endAt = tail.indexOf('${EndIf}', elseAt);
    assert.ok(gateAt > -1 && gateAt < execAt && execAt < elseAt && elseAt < endAt, `${label}: the exec must sit inside the \${If} $1 == "" gate`);
    assert.match(tail.slice(elseAt, endAt), /StrCpy \$0 "skipped"/, `${label}: a skipped run must log exit=skipped`);
    assert.match(tail.slice(elseAt, endAt), /DetailPrint "\$1 /, `${label}: a skipped run must say why`);
    // No fixed-name script in $TEMP anywhere in this step's CODE.
    assert.doesNotMatch(code, /\$TEMP\\/, `${label}: no temp script may use a fixed $TEMP name`);
  });

  test(`the ${label} exit code is popped and logged`, () => {
    // nsExec::ExecToStack pushes the output and THEN the exit code, so
    // Pop $0 = exit code, Pop $1 = output — the same contract the PATH add
    // logs. Without popping, a truncated/failed payload is invisible.
    const nsExecAt = section.indexOf('nsExec::ExecToStack');
    assert.ok(nsExecAt > -1, `expected the nsExec call for ${label}`);
    const after = section.slice(nsExecAt);
    assert.match(after, /Pop \$0/, `the ${label} exit code must be popped`);
    assert.match(after, /Pop \$1/, `the ${label} output must be popped`);
    assert.match(
      section,
      new RegExp(`FileOpen \\$2 \"\\$LOCALAPPDATA\\\\Digby\\\\${logName.replace(/\./g, '\\.')}\" w`),
      `the ${label} exit code must be logged to %LOCALAPPDATA%\\Digby\\${logName}`,
    );
    assert.match(
      section,
      new RegExp(
        `FileWrite \\$2 "[^"]*: exit=\\$0 out=\\[\\$1\\]\\$\\\\r\\$\\\\n"`,
      ),
      `the ${label} diag line must carry exit=$0 and out=[$1]`,
    );
  });

  test(`the ${label} payload source survives the transport change`, () => {
    // The decoded behaviours are pinned in the upgrade suite; here we pin
    // that the reconstruction is real PowerShell that still takes its inputs
    // from the ENVIRONMENT (never interpolated text) and exits 0 on the
    // no-input path — the shape that made the b64 forms field-safe.
    const ps = reconstructPayload(section, ps1Name);
    assert.match(ps, /\$env:DIGBY_(AGENT_DIR|INSTALL_DIR|MARKER)/, `${label} must read its inputs from the environment`);
    assert.match(ps, /exit 0/, `${label} must have an explicit exit 0 path`);
  });
}

test('the kill transport compiles in BOTH installer and uninstaller', () => {
  // The kill macro is inlined into the installer (twice: stop + retry) and the
  // uninstaller. The temp-file body must stay in the SHARED macro so both
  // sides get it — a hand-copied second body is how they drift apart again.
  const total = NSI.split('!insertmacro DIGBY_STOP_PROCESSES').length - 1;
  assert.ok(total >= 3, `the shared kill body must be expanded for both sides + the retry (saw ${total})`);
  assert.match(
    stopMacro,
    /FileOpen \$0 \"\$PLUGINSDIR\\digby-kill-agent\.ps1\" w/,
    'the kill temp-file body must live in the shared macro itself',
  );
});

// ── 3. The acceptance harness makes the upgrade REAL ─────────────────────────

test('Test-InstallerAcceptance.ps1 asserts the diag exit codes around a running Digby process', () => {
  // The old acceptance upgraded over an install whose processes never ran, so
  // capture/restore no-oped either way — their truncation was invisible. The
  // harness must now (a) start a Digby process before the upgrade, (b) assert
  // each diag log says exit=0, and (c) on the real-launcher path assert the
  // restore actually relaunched the daemon.
  assert.match(
    ACCEPTANCE,
    /Test-AgentNodeRunning/,
    'the acceptance must be able to observe a node.exe under the agent dir',
  );
  assert.match(
    ACCEPTANCE,
    /launch-agent\.bat/,
    'the acceptance must start the REAL Run-key daemon before the upgrade',
  );
  assert.match(
    ACCEPTANCE,
    /Invoke-SilentInstall -LeaveRunning \$NewInstallerPath/,
    'the upgrade leg must NOT pre-stop Digby (Invoke-SilentInstall pre-stops by ' +
      'default — that is why capture/restore were no-ops in every prior run)',
  );
  for (const logName of ['upgrade-kill.log', 'upgrade-capture.log', 'upgrade-restore.log']) {
    assert.match(
      ACCEPTANCE,
      new RegExp(logName.replace(/\./g, '\\.')),
      `the acceptance must read ${logName}`,
    );
  }
  assert.match(
    ACCEPTANCE,
    /upgrade-capture\.log[^\r\n]*[\s\S]{0,400}?exit code/,
    'the capture diag exit code must be ASSERTED, not just printed',
  );
  assert.match(
    ACCEPTANCE,
    /relaunched=\[/,
    'the restore diag (relaunched=[...]) must be ASSERTED — it has no payload exit code anymore',
  );
  assert.match(
    ACCEPTANCE,
    /WaitForExit\(300000\)/,
    'the installer wait must be BOUNDED (300s) so a hung installer fails fast with its diag logs dumped — never a 30-minute job cancel',
  );
  assert.match(
    ACCEPTANCE,
    /Write-DiagDump/,
    'a hang must dump the installer diag logs before the runner VM is discarded',
  );
});

// ── 4. The restore relaunches NOTHING from inside an nsExec child ───────────
// A WORKING restore payload hangs a silent installer indefinitely — nsExec
// never returns while the payload's spawned shell/daemon live on holding its
// console/output pipe. The restore is the ONLY payload that spawns anything,
// and it must do so NSIS-side (ExecShell = ShellExecuteEx, fire-and-forget):
// no payload, nothing to truncate, nothing to hold a pipe.

test('the restore runs NO PowerShell payload (it would hang the installer)', () => {
  // CODE assertions (comments stripped) so future comment edits cannot
  // confuse the pin: the restore must not run under nsExec at all.
  const restoreCode = restoreFn
    .split('\n')
    .filter((line) => !/^\s*;/.test(line))
    .join('\n');
  assert.doesNotMatch(
    restoreCode,
    /nsExec::/,
    'the restore must not run under nsExec — its spawned relaunch holds the console/output pipe and the installer never exits',
  );
  assert.doesNotMatch(
    restoreCode,
    /powershell/i,
    'the restore must spawn no PowerShell child',
  );
  assert.doesNotMatch(
    restoreCode,
    /Start-Process/,
    'no relaunch may be spawned from inside an nsExec-run child',
  );
  assert.doesNotMatch(
    restoreFn,
    /FileOpen \$0 "\$(TEMP|PLUGINSDIR)\\/,
    'the restore must not write a temp payload script',
  );
});

test('the restore relaunches NSIS-side, guarded per marker, hidden for the daemon', () => {
  assert.match(
    restoreFn,
    /IfFileExists "\$PLUGINSDIR\\digby-running\\shell"/,
    'the shell relaunch must be guarded by the capture marker',
  );
  assert.match(
    restoreFn,
    /ExecShell "open" '"\$INSTDIR\\Digby\.Shell\.exe"'/,
    'the shell must relaunch via ExecShell (fire-and-forget, no wait)',
  );
  assert.match(
    restoreFn,
    /IfFileExists "\$PLUGINSDIR\\digby-running\\agent"/,
    'the agent relaunch must be guarded by the capture marker',
  );
  assert.match(
    restoreFn,
    /ExecShell "open" '"\$INSTDIR\\agent\\launch-agent\.bat"' "" SW_HIDE/,
    'the daemon must relaunch via ExecShell, hidden — an upgrade must not pop a console',
  );
  assert.match(
    restoreFn,
    /RMDir \/r "\$PLUGINSDIR\\digby-running"/,
    'stale markers must be cleared so a later run cannot read them',
  );
});

test('the restore checks each ExecShell error flag before recording a relaunch', () => {
  // ExecShell sets the error flag when ShellExecuteEx fails. Logging
  // relaunched=[agent] for a launch that failed told the acceptance harness
  // (and the user) the daemon was back when it was not.
  const code = restoreFn.split('\n').filter((line) => !/^\s*;/.test(line)).join('\n');
  for (const target of ['\'"$INSTDIR\\Digby.Shell.exe"\'', '\'"$INSTDIR\\agent\\launch-agent.bat"\'']) {
    const execAt = code.indexOf(`ExecShell "open" ${target}`);
    assert.ok(execAt > -1, `expected the ExecShell for ${target}`);
    const before = code.slice(0, execAt);
    assert.match(before.slice(before.lastIndexOf('IfFileExists')), /ClearErrors\s*$/, `ClearErrors must come right before the ExecShell for ${target}`);
    assert.match(code.slice(execAt), /^ExecShell[^\n]*\n\s*\$\{If\} \$\{Errors\}/, `the error flag must be checked right after the ExecShell for ${target}`);
  }
  // Failures go to $4, successes to $3 — never both.
  assert.match(code, /StrCpy \$4 "none"/);
  assert.match(code, /StrCpy \$4 "shell"/);
  assert.match(code, /StrCpy \$4 "\$4 agent"/);
  assert.match(
    restoreFn,
    /FileWrite \$2 "restore running Digby: relaunched=\[\$3\] failed=\[\$4\]/,
    'the diag line must name failed launches separately (failed=[$4])',
  );
});

test('the restore diag log records what it relaunched', () => {
  assert.match(
    restoreFn,
    /FileOpen \$2 "\$LOCALAPPDATA\\Digby\\upgrade-restore\.log" w/,
    'the restore must keep the diag-log contract (upgrade-restore.log)',
  );
  assert.match(
    restoreFn,
    /relaunched=\[\$3\]/,
    'the restore diag line must record relaunched=[$3] (what actually came back)',
  );
  assert.match(
    restoreFn,
    /FileWrite \$2 "restore running Digby: relaunched=\[\$3\]/,
    'the diag line must name the restore so the acceptance harness can find it',
  );
});
