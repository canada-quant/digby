; digby.nsi — NSIS 3 per-user installer for the Digby Windows shell (W2).
;
; Build: apps/windows/installer/build-installer.sh (publishes the shell to
; apps/windows/publish, then compiles with the local-layout defines below),
; or manually from this directory:
;   makensis -DPUBLISH_DIR=..\publish -DDIST_DIR=..\dist digby.nsi
; (-D, not /D: the dash form works on both Windows and Linux makensis.)
;
; CWD-INDEPENDENT: !cd "${__FILEDIR__}" pins every relative path to THIS
; directory, so makensis may be invoked from anywhere — CI
; (.github/workflows/windows.yml) runs it from the repo root with the full
; script path and NO defines, relying on the defaults below.
;
; PER-USER by design (roadmap §2.9): RequestExecutionLevel user → NO UAC
; prompt; installs to $LOCALAPPDATA\Programs\Digby; shortcuts + Run key are
; HKCU/per-user (SetShellVarContext current). Nothing touches HKLM or
; Program Files, so a standard user can install and uninstall without admin.
;
; /AUTOSTART command-line flag: pre-checks the "Start Digby when I sign in"
; section (e.g. silent install: Digby-Setup.exe /S /AUTOSTART=D=/D=... no —
; just: Digby-Setup.exe /S /AUTOSTART).
;
; Uninstall keeps %LOCALAPPDATA%\Digby user data (login profile, window state,
; shell.log) ON PURPOSE — a reinstall must not log the user out. See README.

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

; ── CWD-independence + build-layout defines ──────────────────────────────────
; ${__FILEDIR__} = the directory THIS script lives in (apps/windows/installer),
; regardless of the CWD makensis was invoked from. Everything below is relative
; to it, so CI can run `makensis <repo-root>\apps\windows\installer\digby.nsi`
; from the repo root with no cd and no defines.
!cd "${__FILEDIR__}"

; Where the published shell is staged. DEFAULT = the CI layout
; (.github/workflows/windows.yml): dotnet publish -o <workspace>\publish\shell,
; which is ..\..\..\publish\shell relative to this script. build-installer.sh
; overrides it with its own apps\windows\publish layout via -DPUBLISH_DIR=...
!ifndef PUBLISH_DIR
  !define PUBLISH_DIR "..\..\..\publish\shell"
!endif

; Where the AGENT bundle is staged (W3): CI stages it at
; <workspace>\publish\agent (cargo-built digby-win-helper.exe + node.exe +
; agent dist/ + production node_modules — see windows.yml's "Stage the agent
; bundle" step). build-installer.sh overrides with its own layout via
; -DAGENT_PUBLISH_DIR=..\publish\agent. Kept SEPARATE from PUBLISH_DIR so
; the shell dir (which contains only Digby.Shell.exe + the icon) and the
; agent dir never alias.
!ifndef AGENT_PUBLISH_DIR
  !define AGENT_PUBLISH_DIR "..\..\..\publish\agent"
!endif

; Where the installer EXE is written. DEFAULT = the CI layout: ..\..\..\publish
; (the workspace publish\ folder) — inside the workflow's upload path
; (publish/**) and the installer-sign step's files-folder (<workspace>\publish,
; non-recursive), so the artifact is uploaded AND signed. build-installer.sh
; overrides to apps\windows\dist via -DDIST_DIR=... for local builds.
!ifndef DIST_DIR
  !define DIST_DIR "..\..\..\publish"
!endif

; The shell + installer icon: ../digby.ico relative to this script (tracked in
; the repo beside the .csproj). Overridable for out-of-tree builds.
!ifndef ICON_DIR
  !define ICON_DIR ".."
!endif

; ── Compression ──────────────────────────────────────────────────────────────
; LZMA SOLID (NSIS's default is zlib). The payload — self-contained .NET shell
; (~180 MB) + node.exe (~87 MB) + agent JS/node_modules (~19 MB) — lands at
; 103.1 MiB under zlib, which is OVER GitHub's 100 MiB push limit and therefore
; blocks the digby.ai publish path (frontend/public direct commit, the Digby.dmg
; precedent). LZMA-solid compresses this mix ~25-40% smaller (~7x MB) — under
; the limit and a smaller download for every user.
;   /FINAL  — an !include'd script cannot silently re-set it back to zlib.
;   /SOLID  — one data block across all files: best ratio for this payload.
SetCompressor /FINAL /SOLID lzma

!define APPNAME    "Digby"
!define APPEXE      "Digby.Shell.exe"
!define APPICON     "digby.ico"
!define APPVERSION  "1.0.5"   ; keep in sync with <Version> in Digby.Shell.csproj
!define PUBLISHER   "Digby"
!define UNINSTKEY   "Software\Microsoft\Windows\CurrentVersion\Uninstall\Digby"
!define RUNKEY      "Software\Microsoft\Windows\CurrentVersion\Run"
!define SETTINGSKEY "Software\Digby"

; Broadcast after the HKCU\Environment PATH write. Without WM_SETTINGCHANGE
; nothing notices the PATH changed until the next logon. Already-running
; shells keep their inherited environment regardless — which is why the CLI
; is promised to resolve in a NEW shell.
; NAMESPACED on purpose: NSIS's own headers already define HWND_BROADCAST —
; re-defining it aborts makensis — and whether WM_SETTINGCHANGE is predefined
; depends on the includes; carrying our own constants is deterministic
; everywhere.
!define DIGBY_HWND_BROADCAST   0xffff
!define DIGBY_WM_SETTINGCHANGE 0x1a

; ── Ticket bb3bf7a1: the agent-daemon kill (see DIGBY_STOP_PROCESSES below) ──
; TRANSPORT: the payload ships as SOURCE, written line-by-line with FileWrite
; to $PLUGINSDIR\digby-kill-agent.ps1 and run with `powershell -File` — NOT as a
; base64 -EncodedCommand. The old b64 inline command was ~1.07K chars, OVER
; NSIS_MAX_STRLEN (1024 on stock makensis builds, including the CI's
; Chocolatey NSIS), so the daemon kill was silently truncated mid-script on
; every stock build. See the TRANSPORT note above the PATH payloads.
; The script kills ONLY node.exe processes whose ExecutablePath is under
; $env:DIGBY_AGENT_DIR (set from $INSTDIR\agent at call time), so an unrelated
; Node app on the same PC is never touched. Source, exactly (the FileWrite
; lines in DIGBY_STOP_PROCESSES are this listing with `$` escaped `$$` and `"
; escaped `$\"`; they must stay in sync, which the tests pin):
;   $d=$env:DIGBY_AGENT_DIR
;   if(-not $d){exit 0}
;   $c=$d.TrimEnd([char]92)+[char]92      # a DIRECTORY boundary: "...\agent\"
;   Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue|Where-Object{$_.ExecutablePath -and $_.ExecutablePath.StartsWith($c,[System.StringComparison]::OrdinalIgnoreCase)}|ForEach-Object{Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue}
;   exit 0
; The trailing separator is the difference between a boundary and a string
; prefix: "...\Programs\Digby\agent-backup\node.exe" must NOT match.
; A test reconstructs this payload from the FileWrite lines and asserts the
; path-prefix predicate is present
; (windows-agent/test/win-installer-upgrade.bb3bf7a1.test.mjs), so the source
; can never silently drift into a blanket kill.

; ── Ticket bb3bf7a1: put the box back the way we found it ────────────────────
; Stopping the agent daemon to replace node.exe and then NOT restarting it
; leaves the device advertising nothing until the next logon — i.e. the offline
; device this ticket was filed from. So: capture what was running BEFORE the
; kill, and restart exactly that (and only that) once the install succeeded.
; Marker FILES, not exit codes: the PowerShell wrapper's return value is not a
; reliable channel, while "the marker exists" either does or does not.
;
; TRANSPORT: same temp-.ps1 transport as the kill above — the old b64
; -EncodedCommand commands were ~2.25K (capture) and ~1.42K (restore) chars,
; both silently truncated at NSIS_MAX_STRLEN (1024) on stock builds, and the
; nsExec calls never popped the exit code — so an upgrade could stop Digby
; and never relaunch it with NOTHING in the log. The capture
; now writes its exit code to %LOCALAPPDATA%\Digby\upgrade-capture.log, and
; the restore — which spawns nothing under nsExec anymore (see below) — logs
; what it relaunched to upgrade-restore.log (Test-InstallerAcceptance.ps1
; asserts both with a Digby process actually running across the upgrade).
;
; CAPTURE source (written line-by-line to $PLUGINSDIR\digby-capture.ps1 by
; DigbyCaptureRunning — the FileWrite lines there are this listing with `$`
; escaped `$$` and `"` escaped `$\"`; they must stay in sync, which the tests
; pin):
;   $m=$env:DIGBY_MARKER
;   $d=$env:DIGBY_AGENT_DIR
;   if(-not $m -or -not $d){exit 0}
;   $c=$d.TrimEnd([char]92)+[char]92
;   $i=(Split-Path $d.TrimEnd([char]92) -Parent)+[char]92
;   New-Item -ItemType Directory -Force -Path $m|Out-Null
;   if(@(Get-CimInstance Win32_Process -Filter "Name='Digby.Shell.exe'" -ErrorAction SilentlyContinue|Where-Object{$_.ExecutablePath -and $_.ExecutablePath.StartsWith($i,[System.StringComparison]::OrdinalIgnoreCase)}).Count -gt 0){New-Item -ItemType File -Force -Path (Join-Path $m 'shell')|Out-Null}
;   if(@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue|Where-Object{$_.ExecutablePath -and $_.ExecutablePath.StartsWith($c,[System.StringComparison]::OrdinalIgnoreCase)}).Count -gt 0){New-Item -ItemType File -Force -Path (Join-Path $m 'agent')|Out-Null}
;   exit 0
;
; RESTORE — NSIS-NATIVE, NO PAYLOAD: the restore is the ONLY upgrade step
; that starts processes meant to OUTLIVE it (the relaunched shell + daemon).
; Run as a WORKING PowerShell payload (every truncated build's restore had
; been a silent no-op) it hangs the installer solid: nsExec does not return
; while the PowerShell child's spawned tree stays alive holding its hidden
; console/output pipe. An nsExec-run payload must NEVER spawn a process that
; outlives it. The relaunch therefore
; rides NSIS's own ExecShell (ShellExecuteEx: fire-and-forget — no wait
; handle, no shared console, no inherited pipe), guarded per marker, and with
; no PowerShell payload at all there is nothing left to truncate. What it
; relaunched lands in %LOCALAPPDATA%\Digby\upgrade-restore.log as
; relaunched=[...] and the marker dir is removed as before.

; ── The per-user PATH registration payloads ──────────────────────────────────
; `digby-win-agent` (windows-agent/package.json bin) used to be NEVER on PATH:
; the installer shipped the agent bundle and the Run key but created no
; command shim and touched no PATH, so the bare name answered "is not
; recognized as the name of a cmdlet" on a stock install. SecAgent now writes
; agent\bin\digby-win-agent.cmd and appends $INSTDIR\agent\bin — a SHIM-ONLY
; directory — to the PER-USER PATH (HKCU\Environment — per-user like
; everything else in this installer).
;
; ONLY agent\bin goes on PATH, never agent\ itself: agent\ holds the bundled
; node.exe and launch-agent.bat, so putting it on PATH made a bare `node` on a
; PC without Node resolve to Digby's PRIVATE runtime (and exposed the
; launcher). An earlier installer did exactly that, so the ADD payload also
; drops that legacy $INSTDIR\agent segment — an upgrade converges on the one
; bin segment, and re-running it changes nothing.
;
; Why PowerShell and not NSIS registry instructions: the per-user Path value
; is normally REG_EXPAND_SZ and may contain %-references, and stock NSIS has
; no case-insensitive whole-segment compare for an already-present check.
; PowerShell reads the RAW value (DoNotExpandEnvironmentNames — `%USERPROFILE%
; \bin` stays `%USERPROFILE%\bin`, never frozen into an expanded path),
; preserves the value kind on write, and compares segments case-insensitively
; (-ieq), so an upgrade never appends a duplicate entry.
;
; TRANSPORT — a temp .ps1 file, NOT -EncodedCommand: NSIS silently truncates
; instruction strings at NSIS_MAX_STRLEN (1024 chars on stock makensis
; builds, including the CI's Chocolatey NSIS). A base64 -EncodedCommand blob
; of this payload is ~1500 chars: the command line is cut mid-script,
; PowerShell answers only a parse error, and a silent /S install swallows it
; — the shim file lands but the PATH entry never does (measured on
; windows-latest: a 426-char command line ran fine, 1530+ was cut).
; The payloads therefore ship as SOURCE, are written line-by-line with
; FileWrite (every line far under the limit) to $PLUGINSDIR\digby-path-{add,del}.ps1
; and run with `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass
; -File` (the -File form needs Bypass or execution policy blocks .ps1 on
; stock Windows). The directories cross as ENVIRONMENT VARIABLES —
; DIGBY_CLI_DIR (agent\bin, the one segment to keep) and DIGBY_AGENT_DIR
; (agent\, the legacy segment to drop) — verified on windows-latest (only the
; long command line breaks), never interpolated script text, and the exit code + output are captured
; (ExecToStack) into %LOCALAPPDATA%\Digby\agent-path-{install,uninstall}.log
; so a silent install can never hide this failure mode again.
;
; The upgrade payloads (kill / capture / restore), whose b64 inline commands
; were ~1.07K/2.25K/1.42K chars — every one over the 1024 budget — with
; nsExec::ExecToLog calls that never popped the exit code, so a truncated
; payload failed SILENTLY, follow the same rule: kill and capture ride the
; temp-.ps1 transport and the restore is NSIS-native, each with its own diag
; log (%LOCALAPPDATA%\Digby\upgrade-{kill,capture,restore}.log); NO
; -EncodedCommand invocation remains anywhere in this script (pinned by
; windows-agent/test/win-installer-transport.test.mjs).
;
; TEMP SCRIPTS: every payload is written into $PLUGINSDIR — the uniquely
; named directory NSIS creates for this run and deletes when it exits — never
; under a FIXED name in $TEMP, which another process could pre-create or swap
; between the write and the run. And a script whose write FAILED is never
; executed: the step logs exit=skipped with the reason instead of running
; whatever (if anything) sits at that path.
;
; ADD source (written to $PLUGINSDIR\digby-path-add.ps1 by SecAgent — the
; FileWrite lines there are this listing with `$` escaped `$$`; they must stay
; in sync, which the test pins). Keeps exactly ONE agent\bin segment and drops
; the legacy agent\ segment; writes only when that changes the value:
;   $d=$env:DIGBY_CLI_DIR; $o=$env:DIGBY_AGENT_DIR; if(-not $d){exit 0};
;   $k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true); if(-not $k){exit 0};
;   $raw=$k.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);
;   $p=@(); if($raw){$p=@($raw -split ';' | Where-Object {$_ -ne ''})};
;   $n=@($p | Where-Object {-not ($o -and $_.TrimEnd('\') -ieq $o.TrimEnd('\'))});
;   $hit=@($n | Where-Object {$_.TrimEnd('\') -ieq $d.TrimEnd('\')});
;   if($hit.Count -eq 0){$n=@($n+$d)};
;   if(($n -join ';') -cne ($p -join ';')){
;     $t=[Microsoft.Win32.RegistryValueKind]::ExpandString; try{$t=$k.GetValueKind('Path')}catch{};
;     $k.SetValue('Path',($n -join ';'),$t)
;   };
;   $k.Close(); exit 0
;
; REMOVE source (the uninstaller mirror — filters the agent\bin segment AND
; the legacy agent\ segment out case-insensitively, deletes the value
; outright when nothing but our entries remained, preserves the value kind
; otherwise; written to $PLUGINSDIR\digby-path-del.ps1 the same way):
;   $d=$env:DIGBY_CLI_DIR; $o=$env:DIGBY_AGENT_DIR; if(-not $d){exit 0};
;   $k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true); if(-not $k){exit 0};
;   $raw=$k.GetValue('Path',$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);
;   if($null -ne $raw -and [string]$raw -ne ''){
;     $p=@($raw -split ';' | Where-Object {$_ -ne '' -and $_.TrimEnd('\') -ine $d.TrimEnd('\') -and -not ($o -and $_.TrimEnd('\') -ieq $o.TrimEnd('\'))});
;     if($p.Count -eq 0){$k.DeleteValue('Path',$false)}
;     else{
;       $t=[Microsoft.Win32.RegistryValueKind]::ExpandString; try{$t=$k.GetValueKind('Path')}catch{};
;       $k.SetValue('Path',($p -join ';'),$t)
;     }
;   };
;   $k.Close(); exit 0
;
; A test reconstructs both payloads from the FileWrite lines and asserts the
; raw read, the case-insensitive compare and the kind preservation are present
; (windows-agent/test/win-cli-shim.test.mjs), and guards every line
; of this script against the NSIS_MAX_STRLEN truncation class — so the sources
; can never silently drift, and a payload that would be silently cut at
; runtime can never ship again.

; Probe state — INSTALLER only. (No `un.` function reads these: the uninstaller
; has its own compiled copy of the stop body, which needs no probe state. Do not
; read these from an `un.` function — it would get the uninstaller's own
; uninitialised copy at runtime, not the installer's value.)
Var DigbyProbePath
Var DigbyBlockers

Name "${APPNAME}"
OutFile "${DIST_DIR}\Digby-Setup.exe"
Unicode true
ShowInstDetails show
ShowUnInstDetails show
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\Digby"
; Remember a custom install dir across reinstall/upgrade (HKCU — per-user).
InstallDirRegKey HKCU "${SETTINGSKEY}" "InstallDir"

; ── MUI2 configuration (no license page: no LICENSE ships with the installer) ─

!define MUI_ABORTWARNING
!define MUI_ICON "${ICON_DIR}\digby.ico"
!define MUI_UNICON "${ICON_DIR}\digby.ico"

!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "English"

; ── Upgrade hygiene: stop what we are about to overwrite (ticket bb3bf7a1) ───
;
; THE MISHAP (owner, 2026-11-08). Upgrading the agent on a real PC died with
; "shell.exe and node.exe could not be installed". Uninstalling first cleared
; the shell.exe failure and the retry then failed on node.exe.
;
; Two defects, both in THIS file:
;
;  1. The installer had no upgrade path at all — outside Section "Uninstall" it
;     never stopped a running Digby. An in-place upgrade therefore extracted
;     straight over live, mapped images: Digby.Shell.exe is held by the tray
;     shell, and agent\node.exe by the agent daemon the HKCU Run key starts.
;     Windows refuses to write the image of a running process, so NSIS aborted
;     with its opaque "Error opening file for writing: <path>".
;
;  2. The uninstaller's node kill carried a WINDOWTITLE filter —
;     `taskkill /fi "IMAGENAME eq node.exe" /fi "WINDOWTITLE eq Digby Agent*"`.
;     launch-agent.bat starts node with NO console and no title of ours (there
;     is no `title` anywhere in the launcher or CI), so that filter could never
;     match: the daemon outlived its own uninstall still holding agent\node.exe,
;     and the Run key brought it back at next logon. The shell was never killed
;     either, so `Delete "$INSTDIR\${APPEXE}"` failed SILENTLY on a running tray
;     process and left a half-removed tree.
;
; That is exactly the reported order — the uninstall clears the shell.exe lock,
; and node.exe is what the retry hits.
;
; THE FIX keeps the per-user contract intact (RequestExecutionLevel user — no
; elevation, ever: pointing a user at "run as administrator" is what the old
; advice did and it cannot help a %LOCALAPPDATA% install):
;   • stop the shell + helper BY IMAGE NAME (unambiguously ours),
;   • stop the agent daemon BY PATH under $INSTDIR\agent — never a blanket
;     node.exe kill, which would take out an unrelated Node app on the same PC,
;   • wait for Windows to release the images, then PROVE it by trying to open
;     each target for write (a non-destructive lock test: nothing is truncated),
;   • on a surviving lock: name the file(s) and print the real recovery steps
;     instead of letting NSIS emit a bare "Error opening file for writing".

; Kills the Digby processes this install replaces. Inlined into BOTH the
; installer and the uninstaller (an `un.`-prefixed macro body would break the
; installer side), so it uses only directives valid in both contexts.
;
; The system binaries are called by ABSOLUTE path ($SYSDIR): the stop runs before
; SetOutPath, so the CWD is wherever the user launched the installer from —
; typically their Downloads folder, which is user- (sometimes world-)writable.
; CreateProcess searches the CWD before System32, so a bare `powershell` could
; run a planted file instead. Cheap to prevent, so prevented.
!macro DIGBY_STOP_PROCESSES
  ; The tray shell. Image-scoped: the name belongs to us alone.
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /f /im "${APPEXE}"'
  ; The Rust computer-use helper, same reasoning.
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /f /im "digby-win-helper.exe"'

  ; The agent daemon: `launch-agent.bat` runs $INSTDIR\agent\node.exe, so the
  ; ONLY safe discriminator is the executable PATH — a blanket
  ; `taskkill /im node.exe` would also kill an unrelated Node app (a dev
  ; server, an editor's helper) on the same PC, which is real damage.
  ;
  ; TRANSPORT: a temp .ps1 file, NOT -EncodedCommand — the
  ; old b64 inline command was ~1.07K chars, silently truncated at
  ; NSIS_MAX_STRLEN (1024) on stock builds, and this ExecToLog call never
  ; popped the exit code, so a truncated kill failed SILENTLY (files stay
  ; locked → the blockers dialog). The payload is written line-by-line with
  ; FileWrite (every line far under the limit) and run with `-File` +
  ; `-ExecutionPolicy Bypass`. The install dir still crosses as the
  ; DIGBY_AGENT_DIR ENVIRONMENT VARIABLE, never interpolated into the script
  ; text: a custom install path with spaces, `$` or an apostrophe must not
  ; break it (the same apostrophe-in-path class that bit the macOS installer).
  ; Plain instructions only, so the identical body compiles in BOTH the
  ; installer and the uninstaller. The exit code + output are captured
  ; (ExecToStack) into %LOCALAPPDATA%\Digby\upgrade-kill.log; the directory
  ; is created first so the log lands even on a fresh first install (where
  ; the kill is a no-op), and a log that still cannot be opened degrades to a
  ; DetailPrint.
  System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_AGENT_DIR", t "$INSTDIR\agent")'
  ; The script goes into $PLUGINSDIR (unique per run, deleted on exit), never
  ; a fixed name in $TEMP; and a script that could not be fully written is
  ; NEVER run — $1 carries the reason and the log says exit=skipped.
  InitPluginsDir
  StrCpy $1 ""
  ClearErrors
  FileOpen $0 "$PLUGINSDIR\digby-kill-agent.ps1" w
  ${If} ${Errors}
    StrCpy $1 "digby-kill-agent.ps1 could not be written"
  ${Else}
    FileWrite $0 "$$d=$$env:DIGBY_AGENT_DIR$\r$\n"
    FileWrite $0 "if(-not $$d){exit 0}$\r$\n"
    FileWrite $0 "$$c=$$d.TrimEnd([char]92)+[char]92$\r$\n"
    FileWrite $0 "Get-CimInstance Win32_Process -Filter $\"Name='node.exe'$\" -ErrorAction SilentlyContinue|Where-Object{$$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$c,[System.StringComparison]::OrdinalIgnoreCase)}|ForEach-Object{Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue}$\r$\n"
    FileWrite $0 "exit 0$\r$\n"
    FileClose $0
    ${If} ${Errors}
      StrCpy $1 "digby-kill-agent.ps1 could not be written"
    ${EndIf}
  ${EndIf}
  ${If} $1 == ""
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\digby-kill-agent.ps1"'
    Pop $0
    Pop $1
  ${Else}
    DetailPrint "$1 (agent daemon not stopped; the script was not run)"
    StrCpy $0 "skipped"
  ${EndIf}
  ClearErrors
  CreateDirectory "$LOCALAPPDATA\Digby"   ; the diag log must land even on a fresh first install
  FileOpen $2 "$LOCALAPPDATA\Digby\upgrade-kill.log" w
  ${If} ${Errors}
    DetailPrint "upgrade-kill.log could not be written"
  ${Else}
    FileWrite $2 "agent kill: exit=$0 out=[$1]$\r$\n"
    FileClose $2
  ${EndIf}
  Delete "$PLUGINSDIR\digby-kill-agent.ps1"
!macroend

; Is ONE path replaceable? $DigbyProbePath in, appends to $DigbyBlockers.
;
; Opens in append mode, which is the access + sharing mode NSIS's own `File`
; extraction requests (GENERIC_READ|GENERIC_WRITE, FILE_SHARE_READ) — so this
; genuinely predicts whether the extraction below can write. OPEN_ALWAYS never
; truncates and the FileExists guard stops it creating anything, so probing a
; bad file leaves the user's working install untouched.
;
; A READ-ONLY file is cleared first: NSIS's `File` calls remove_ro_attr() before
; writing, so the extraction would SUCCEED there. Probing it read-write without
; clearing would report "still in use" for a file that is merely read-only —
; a false diagnosis that blocks an upgrade that would have worked.
Function DigbyProbeOne
  ${IfNot} ${FileExists} "$DigbyProbePath"
    Return   ; absent ⇒ nothing can be locked; the File directive will create it
  ${EndIf}
  SetFileAttributes "$DigbyProbePath" NORMAL
  ClearErrors
  FileOpen $0 "$DigbyProbePath" a
  ${If} ${Errors}
    StrCpy $DigbyBlockers "$DigbyBlockers    $DigbyProbePath$\r$\n"
  ${Else}
    FileClose $0
  ${EndIf}
FunctionEnd

; Probes every file this upgrade replaces. Leaves $DigbyBlockers empty when the
; tree is replaceable.
Function DigbyProbeAll
  StrCpy $DigbyBlockers ""
  StrCpy $DigbyProbePath "$INSTDIR\${APPEXE}"
  Call DigbyProbeOne
  StrCpy $DigbyProbePath "$INSTDIR\agent\node.exe"
  Call DigbyProbeOne
  StrCpy $DigbyProbePath "$INSTDIR\agent\digby-win-helper.exe"
  Call DigbyProbeOne
  StrCpy $DigbyProbePath "$INSTDIR\uninstall.exe"
  Call DigbyProbeOne
FunctionEnd

; Stop → wait → probe, and stop ONE more time before giving up: a shell that is
; relaunching from the Run key (or a tray icon the user just clicked) can win
; the race once. Only then does a surviving lock become a dialog.
Function DigbyStopForUpgrade
  !insertmacro DIGBY_STOP_PROCESSES
  Sleep 1200          ; Windows releases the image section asynchronously
  Call DigbyProbeAll
  ${If} $DigbyBlockers != ""
    ; Retry once. Two real causes for a surviving lock on the first pass: an
    ; antivirus scanner still holding the image it inspected while we killed
    ; the process (seconds, not milliseconds), and a shell the USER relaunched
    ; from the Start-menu shortcut while the installer was working. (The HKCU
    ; Run key only fires at logon, so it is NOT the cause — do not cite it.)
    !insertmacro DIGBY_STOP_PROCESSES
    Sleep 2500
    Call DigbyProbeAll
  ${EndIf}
FunctionEnd

; Records WHICH Digby processes are running before we stop them, as marker files
; in $PLUGINSDIR (which NSIS deletes with the installer). .onInstSuccess reads
; them back. Nothing is started when nothing was running — a fresh install on a
; clean profile must not launch a tray app the user never asked for.
Function DigbyCaptureRunning
  ; $PLUGINSDIR is created LAZILY by NSIS on the first plugin call, so it must be
  ; initialised before the first reference below — otherwise the RMDir runs
  ; against an empty string instead of the real temp dir.
  InitPluginsDir
  RMDir /r "$PLUGINSDIR\digby-running"
  System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_MARKER", t "$PLUGINSDIR\digby-running")'
  System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_AGENT_DIR", t "$INSTDIR\agent")'
  ; TRANSPORT: temp .ps1, NOT -EncodedCommand — the old b64
  ; inline command was ~2.25K chars, silently truncated at NSIS_MAX_STRLEN
  ; (1024) on stock builds, and the exit code was never checked, so a broken
  ; capture could no-op with nobody noticing (see the TRANSPORT note in the
  ; defines section). Source listing above; `$` escaped `$$`, `"` escaped `$\"`.
  ; The script goes into $PLUGINSDIR (initialised above), never a fixed name
  ; in $TEMP; one that could not be fully written is NEVER run (exit=skipped).
  StrCpy $1 ""
  ClearErrors
  FileOpen $0 "$PLUGINSDIR\digby-capture.ps1" w
  ${If} ${Errors}
    StrCpy $1 "digby-capture.ps1 could not be written"
  ${Else}
    FileWrite $0 "$$m=$$env:DIGBY_MARKER$\r$\n"
    FileWrite $0 "$$d=$$env:DIGBY_AGENT_DIR$\r$\n"
    FileWrite $0 "if(-not $$m -or -not $$d){exit 0}$\r$\n"
    FileWrite $0 "$$c=$$d.TrimEnd([char]92)+[char]92$\r$\n"
    FileWrite $0 "$$i=(Split-Path $$d.TrimEnd([char]92) -Parent)+[char]92$\r$\n"
    FileWrite $0 "New-Item -ItemType Directory -Force -Path $$m|Out-Null$\r$\n"
    FileWrite $0 "if(@(Get-CimInstance Win32_Process -Filter $\"Name='Digby.Shell.exe'$\" -ErrorAction SilentlyContinue|Where-Object{$$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$i,[System.StringComparison]::OrdinalIgnoreCase)}).Count -gt 0){New-Item -ItemType File -Force -Path (Join-Path $$m 'shell')|Out-Null}$\r$\n"
    FileWrite $0 "if(@(Get-CimInstance Win32_Process -Filter $\"Name='node.exe'$\" -ErrorAction SilentlyContinue|Where-Object{$$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$c,[System.StringComparison]::OrdinalIgnoreCase)}).Count -gt 0){New-Item -ItemType File -Force -Path (Join-Path $$m 'agent')|Out-Null}$\r$\n"
    FileWrite $0 "exit 0$\r$\n"
    FileClose $0
    ${If} ${Errors}
      StrCpy $1 "digby-capture.ps1 could not be written"
    ${EndIf}
  ${EndIf}
  ${If} $1 == ""
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\digby-capture.ps1"'
    Pop $0
    Pop $1
  ${Else}
    DetailPrint "$1 (running state not captured; the script was not run)"
    StrCpy $0 "skipped"
  ${EndIf}
  ; Observability (same rationale as the PATH add): a silent /S install
  ; swallows everything — the truncation failure class was INVISIBLE until the
  ; exit code landed somewhere the acceptance harness can read.
  ClearErrors
  CreateDirectory "$LOCALAPPDATA\Digby"   ; the diag log must land even on a fresh first install
  FileOpen $2 "$LOCALAPPDATA\Digby\upgrade-capture.log" w
  ${If} ${Errors}
    DetailPrint "upgrade-capture.log could not be written"
  ${Else}
    FileWrite $2 "capture running Digby: exit=$0 out=[$1]$\r$\n"
    FileClose $2
  ${EndIf}
  Delete "$PLUGINSDIR\digby-capture.ps1"
FunctionEnd

; Puts the box back the way the upgrade found it. Hooked on the install-SUCCESS
; callback, so an aborted install never relaunches the old build over the new
; files. Only what was captured is restarted.
Function DigbyRestoreRunning
  ; $PLUGINSDIR is already initialised by DigbyCaptureRunning in every installer
  ; run; InitPluginsDir here is idempotent and keeps this function self-contained.
  InitPluginsDir
  ; RELAUNCH IS NSIS-NATIVE: this is the ONLY installer step that starts
  ; processes meant to OUTLIVE it, and it must never do so from inside an
  ; nsExec-run child — nsExec does not return while the child's spawned tree
  ; stays alive holding its hidden console/output pipe, which hangs a silent
  ; installer indefinitely. ExecShell is ShellExecuteEx: fire-and-forget — no
  ; wait handle, no shared console or pipe — and with no PowerShell payload at
  ; all there is nothing left to truncate.
  ; HONEST LOG: ExecShell sets the error flag when ShellExecuteEx fails, so
  ; each launch is checked before it is recorded — $3 lists what really
  ; started, $4 what FAILED to (both "none" when empty). A failed launch must
  ; never read as relaunched=[...].
  StrCpy $3 "none"
  StrCpy $4 "none"
  IfFileExists "$PLUGINSDIR\digby-running\shell" 0 digby_restore_no_shell
    ClearErrors
    ExecShell "open" '"$INSTDIR\Digby.Shell.exe"'
    ${If} ${Errors}
      StrCpy $4 "shell"
    ${Else}
      StrCpy $3 "shell"
    ${EndIf}
  digby_restore_no_shell:
  IfFileExists "$PLUGINSDIR\digby-running\agent" 0 digby_restore_no_agent
    ; SW_HIDE: the agent is a background daemon — an upgrade must not pop a
    ; console at the user.
    ClearErrors
    ExecShell "open" '"$INSTDIR\agent\launch-agent.bat"' "" SW_HIDE
    ${If} ${Errors}
      ${If} $4 == "none"
        StrCpy $4 "agent"
      ${Else}
        StrCpy $4 "$4 agent"
      ${EndIf}
    ${ElseIf} $3 == "none"
      StrCpy $3 "agent"
    ${Else}
      StrCpy $3 "$3 agent"
    ${EndIf}
  digby_restore_no_agent:
  ${If} $4 != "none"
    DetailPrint "Digby could not relaunch: $4"
  ${EndIf}
  ; What the restore relaunched, into the same diag-log contract as the other
  ; payloads (Test-InstallerAcceptance.ps1 asserts it — an upgrade that kills
  ; the daemon and quietly restarts nothing leaves the device offline).
  ClearErrors
  CreateDirectory "$LOCALAPPDATA\Digby"   ; the diag log must land even on a fresh first install
  FileOpen $2 "$LOCALAPPDATA\Digby\upgrade-restore.log" w
  ${If} ${Errors}
    DetailPrint "upgrade-restore.log could not be written"
  ${Else}
    FileWrite $2 "restore running Digby: relaunched=[$3] failed=[$4] via NSIS ExecShell (no payload)$\r$\n"
    FileClose $2
  ${EndIf}
  RMDir /r "$PLUGINSDIR\digby-running"
FunctionEnd

; Names what is blocking and says what actually fixes it. Every MessageBox here
; carries /SD IDOK: without it a silent ("/S") install blocks forever on a
; dialog nobody is there to click.
Function DigbyAbortIfBlocked
  ${If} $DigbyBlockers == ""
    Return
  ${EndIf}
  ; Assembled with StrCpy: an NSIS string literal is a SINGLE line, so the
  ; message is concatenated rather than continued with a trailing backslash.
  ; NB the wording: by the time this shows, Digby has ALREADY been force-stopped
  ; twice, so "quit it from the tray" would describe something that no longer
  ; exists. And it must never tell the user to end "node.exe" by name — that is
  ; the blanket kill this installer deliberately refuses, because it takes out
  ; unrelated Node apps on the same PC. Point at the PATH instead.
  StrCpy $0 "Digby could not update because these files could not be replaced:$\r$\n$\r$\n"
  StrCpy $0 "$0$DigbyBlockers$\r$\n"
  StrCpy $0 "$0Windows will not replace a file while a program is using it, so Digby has to stop its own programs to finish the update.$\r$\n$\r$\n"
  StrCpy $0 "$0To finish the update:$\r$\n"
  StrCpy $0 "$0  1. Open Task Manager (Ctrl+Shift+Esc) and look on the Details tab for Digby.Shell.exe and for node.exe.$\r$\n"
  StrCpy $0 "$0  2. Only for node.exe: right-click it, choose Open file location, and end the task ONLY if that folder is inside your Digby install folder (normally %LOCALAPPDATA%\Programs\Digby\agent). Another node.exe belongs to a different program - leave it alone.$\r$\n"
  StrCpy $0 "$0  3. Run this installer again.$\r$\n"
  StrCpy $0 "$0  4. If the files are still in use after that, restart Windows and run the installer once more.$\r$\n$\r$\n"
  StrCpy $0 "$0No administrator rights are needed: Digby installs for your user account only, so running the installer as administrator will not help.$\r$\n$\r$\n"
  StrCpy $0 "$0If nothing above helps, your antivirus may be holding the files - pause it for the few seconds the update takes, or contact support."
  MessageBox MB_ICONSTOP|MB_OK "$0" /SD IDOK

  ; Non-zero exit so a silent /S or scripted run fails loudly instead of
  ; reporting success over a half-written tree.
  SetErrorLevel 2
  Abort
FunctionEnd

; ── Sections ─────────────────────────────────────────────────────────────────

Section "Digby (required)" SecCore
  SectionIn RO    ; always installed, not uncheckable

  ; EVERY upgrade and reinstall passes through here (this section is RO and
  ; always runs), and it runs BEFORE the first File directive below — a kill
  ; after extraction is too late to release a mapped image.
  ; Capture FIRST (what was running), then stop, then prove the tree writable.
  Call DigbyCaptureRunning
  Call DigbyStopForUpgrade
  Call DigbyAbortIfBlocked

  SetOutPath "$INSTDIR"

  ; The published shell (CI stages it at <workspace>\publish\shell via
  ; `dotnet publish -o`; build-installer.sh stages it at ..\publish): a
  ; self-contained single-file exe + the tray/window icon. /nonfatal on the
  ; ico so a publish without it never breaks the build (the exe also embeds
  ; it via ApplicationIcon). The exe is HARD-required (makensis errors on a
  ; missing File) — a publish dir without the exe is a real build failure.
  File "${PUBLISH_DIR}\${APPEXE}"
  File /nonfatal "${PUBLISH_DIR}\${APPICON}"

  ; Per-user shortcuts ($SMPROGRAMS/$DESKTOP are user-scoped via
  ; SetShellVarContext current in .onInit).
  CreateDirectory "$SMPROGRAMS\Digby"
  CreateShortcut  "$SMPROGRAMS\Digby\Digby.lnk" "$INSTDIR\${APPEXE}"
  CreateShortcut  "$SMPROGRAMS\Digby\Uninstall Digby.lnk" "$INSTDIR\uninstall.exe"

  ; Registry: install dir memory (per-user) + Add/Remove Programs entry
  ; (HKCU — visible under "Apps & features" for this user only, no admin).
  WriteRegStr HKCU "${SETTINGSKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayName"     "${APPNAME}"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayVersion"  "${APPVERSION}"
  WriteRegStr HKCU "${UNINSTKEY}" "Publisher"       "${PUBLISHER}"
  WriteRegStr HKCU "${UNINSTKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTKEY}" "DisplayIcon"     "$INSTDIR\${APPEXE}"
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTKEY}" "NoRepair" 1
  WriteRegStr HKCU "${UNINSTKEY}" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""

  WriteUninstaller "$INSTDIR\uninstall.exe"
SectionEnd

Section "Desktop shortcut" SecDesktop
  CreateShortcut "$DESKTOP\Digby.lnk" "$INSTDIR\${APPEXE}"
SectionEnd

; ── W3: the agent daemon bundle (browser + computer use) ─────────────────────
; Default-ON (a checked section — the agent is part of the standard install),
; with its OWN per-user autostart (HKCU Run "DigbyAgent"), deliberately
; SEPARATE from the shell's SecAutostart: shell and agent are independent
; processes with independent lifecycles — a user may want the tray shell
; without the background daemon or vice versa.
;
; Everything here is File /nonfatal: the bundle is staged by
; build-installer.sh (or CI) and ANY piece may be absent (the agent refuses
; cleanly when the helper exe is missing); the SHELL install must never fail
; because the agent bundle is incomplete (the W2 contract).
Section "Digby Agent (browser + computer use)" SecAgent
  ; Replace the managed agent tree WHOLESALE before writing the new bundle
  ; (ticket bb3bf7a1) — but ONLY when a new bundle is actually staged.
  ;
  ; The guard is load-bearing, not decoration. Every File in this section is
  ; /nonfatal BY CONTRACT (the W2 rule above), and bundle-less builds are a
  ; SUPPORTED shape: build-installer.sh honours DIGBY_SKIP_AGENT_BUNDLE=1 and
  ; skips each stage independently, and windows.yml gates the whole "Stage the
  ; agent bundle" step on cargoCrate while `makensis` still runs. Without the
  ; guard, such an installer would delete a WORKING agent and write nothing —
  ; silently uninstalling the agent, leaving the Run key pointing at a missing
  ; launch-agent.bat and the device offline. That is the harm this ticket is
  ; about, so the delete is compiled in only when the bundle's node.exe exists.
  !if /FileExists "${AGENT_PUBLISH_DIR}\node.exe"
    RMDir /r "$INSTDIR\agent"
  !endif

  SetOutPath "$INSTDIR\agent"
  File /nonfatal "${AGENT_PUBLISH_DIR}\launch-agent.bat"
  File /nonfatal "${AGENT_PUBLISH_DIR}\node.exe"
  File /nonfatal "${AGENT_PUBLISH_DIR}\digby-win-helper.exe"
  File /nonfatal /r "${AGENT_PUBLISH_DIR}\dist"
  File /nonfatal /r "${AGENT_PUBLISH_DIR}\node_modules"
  SetOutPath "$INSTDIR"

  ; The agent's OWN autostart — the per-user Run key "DigbyAgent" launches
  ; launch-agent.bat, which runs the agent loop under the bundled node.exe.
  ; Written when this section installs (default on); the uninstaller always
  ; removes it even if the section was never installed (DeleteRegValue on a
  ; missing value is a no-op).
  WriteRegStr HKCU "${RUNKEY}" "DigbyAgent" "$\"$INSTDIR\agent\launch-agent.bat$\""

  ; The agent's log dir (rotation-less append; %LOCALAPPDATA%\Digby\agent.log
  ; is user data — deliberately kept on uninstall like the shell's data).
  CreateDirectory "$LOCALAPPDATA\Digby"

  ; ── The digby-win-agent CLI shim + per-user PATH ────────────────────────────
  ; windows-agent/package.json declares bin "digby-win-agent" = dist\index.js,
  ; but nothing runs `npm link` on an end-user PC, so the bare command never
  ; resolved on a stock install. Two acts make it resolve, both per-user
  ; (HKCU / $LOCALAPPDATA — no admin, the W2 contract):
  ;   1. write agent\bin\digby-win-agent.cmd — the shim `npm link` would have
  ;      created — in a directory that holds NOTHING ELSE. FileOpen "w"
  ;      truncates, so an upgrade rewrites it cleanly.
  ;   2. put $INSTDIR\agent\bin — and ONLY that — on HKCU\Environment\Path
  ;      (the PATH-add payload below; it also drops the legacy $INSTDIR\agent
  ;      segment an earlier installer added), then broadcast
  ;      WM_SETTINGCHANGE so NEW processes see it.
  ; Why a shim-only directory: agent\ holds the bundled node.exe and
  ; launch-agent.bat. With agent\ on PATH, a bare `node` on a PC without Node
  ; resolved to Digby's private runtime, and the launcher was exposed as a
  ; command. agent\bin exposes exactly one name.
  ; Both are guarded on the bundle's node.exe actually being present: a
  ; bundle-less build (a SUPPORTED shape — see the !if guard above) must not
  ; leave a shim pointing at a node.exe that is not there, nor a PATH entry
  ; for a directory with no CLI in it. The guard is at INSTALL time because
  ; the bundle's presence is a property of THIS installer run, not of the
  ; compile-time staging.
  IfFileExists "$INSTDIR\agent\node.exe" 0 digby_cli_done
    ; The legacy shim an earlier installer wrote BESIDE node.exe (a
    ; bundle-less upgrade keeps the old agent tree, so it may still exist).
    Delete "$INSTDIR\agent\digby-win-agent.cmd"
    CreateDirectory "$INSTDIR\agent\bin"
    ClearErrors
    FileOpen $0 "$INSTDIR\agent\bin\digby-win-agent.cmd" w
    ${If} ${Errors}
      DetailPrint "digby-win-agent.cmd could not be written (agent CLI not installed)"
    ${Else}
      ; ANSI on purpose: FileWrite writes an ANSI string even in this Unicode
      ; installer (NSIS docs), and cmd.exe cannot execute a UTF-16 batch file.
      ; Pure-ASCII content, CRLF line ends — the encoding cmd.exe expects.
      ; %~dp0 is agent\bin\ (trailing separator), so ..\ reaches agent\.
      FileWrite $0 "@echo off$\r$\n"
      FileWrite $0 "rem Digby Windows agent CLI shim. The installer writes this file into$\r$\n"
      FileWrite $0 "rem agent\bin, a directory holding only this shim, and puts ONLY that$\r$\n"
      FileWrite $0 "rem directory on the per-user PATH, so digby-win-agent ^<command^> resolves$\r$\n"
      FileWrite $0 "rem in any NEW shell while the bundled node.exe stays off PATH. The name$\r$\n"
      FileWrite $0 "rem mirrors the bin entry in windows-agent/package.json.$\r$\n"
      FileWrite $0 "$\"%~dp0..\node.exe$\" $\"%~dp0..\dist\index.js$\" %*$\r$\n"
      FileWrite $0 "exit /b %ERRORLEVEL%$\r$\n"
      FileClose $0
    ${EndIf}
    ; The PATH payload: a temp .ps1 file, NOT a b64 -EncodedCommand — NSIS
    ; silently truncates instruction strings at 1024 chars, and the encoded
    ; form of this payload never registers the PATH at all (see the TRANSPORT
    ; note in the defines section). Every FileWrite line is far under the limit; `$`
    ; is escaped `$$` (NSIS literal dollar), single quotes only, CRLF ends.
    ; Written into $PLUGINSDIR (unique per run), and NEVER run when the write
    ; failed — the log says exit=skipped instead.
    InitPluginsDir
    StrCpy $1 ""
    ClearErrors
    FileOpen $0 "$PLUGINSDIR\digby-path-add.ps1" w
    ${If} ${Errors}
      StrCpy $1 "digby-path-add.ps1 could not be written"
    ${Else}
      FileWrite $0 "$$d=$$env:DIGBY_CLI_DIR$\r$\n"
      FileWrite $0 "$$o=$$env:DIGBY_AGENT_DIR$\r$\n"
      FileWrite $0 "if(-not $$d){exit 0}$\r$\n"
      FileWrite $0 "$$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$$true)$\r$\n"
      FileWrite $0 "if(-not $$k){exit 0}$\r$\n"
      FileWrite $0 "$$raw=$$k.GetValue('Path',$$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)$\r$\n"
      FileWrite $0 "$$p=@()$\r$\n"
      FileWrite $0 "if($$raw){$$p=@($$raw -split ';' | Where-Object {$$_ -ne ''})}$\r$\n"
      FileWrite $0 "$$n=@($$p | Where-Object {-not ($$o -and $$_.TrimEnd('\') -ieq $$o.TrimEnd('\'))})$\r$\n"
      FileWrite $0 "$$hit=@($$n | Where-Object {$$_.TrimEnd('\') -ieq $$d.TrimEnd('\')})$\r$\n"
      FileWrite $0 "if($$hit.Count -eq 0){$$n=@($$n+$$d)}$\r$\n"
      FileWrite $0 "if(($$n -join ';') -cne ($$p -join ';')){$\r$\n"
      FileWrite $0 "  $$t=[Microsoft.Win32.RegistryValueKind]::ExpandString$\r$\n"
      FileWrite $0 "  try{$$t=$$k.GetValueKind('Path')}catch{}$\r$\n"
      FileWrite $0 "  $$k.SetValue('Path',($$n -join ';'),$$t)$\r$\n"
      FileWrite $0 "}$\r$\n"
      FileWrite $0 "$$k.Close()$\r$\n"
      FileWrite $0 "exit 0$\r$\n"
      FileClose $0
      ${If} ${Errors}
        StrCpy $1 "digby-path-add.ps1 could not be written"
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_CLI_DIR", t "$INSTDIR\agent\bin")'
    System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_AGENT_DIR", t "$INSTDIR\agent")'
    ${If} $1 == ""
      nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\digby-path-add.ps1"'
      Pop $0
      Pop $1
    ${Else}
      DetailPrint "$1 (agent PATH not registered; the script was not run)"
      StrCpy $0 "skipped"
    ${EndIf}
    ; Observability: a silent (/S) install swallows everything — the 1024-char
    ; truncation was INVISIBLE for exactly that reason. The exit code and the
    ; PowerShell output go where the acceptance harness (and the user) can
    ; read them, so this failure mode can never hide again.
    ClearErrors
    FileOpen $2 "$LOCALAPPDATA\Digby\agent-path-install.log" w
    ${If} ${Errors}
      DetailPrint "agent-path-install.log could not be written"
    ${Else}
      FileWrite $2 "digby-win-agent PATH add: exit=$0 out=[$1]$\r$\n"
      FileClose $2
    ${EndIf}
    Delete "$PLUGINSDIR\digby-path-add.ps1"
    SendMessage ${DIGBY_HWND_BROADCAST} ${DIGBY_WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000
  digby_cli_done:
SectionEnd

Section /o "Start Digby when I sign in" SecAutostart
  ; Opt-in (the /o flag = unchecked by default). Writes the per-user Run key;
  ; the uninstaller always removes it, even if this section was never
  ; installed (DeleteRegValue on a missing value is a no-op).
  WriteRegStr HKCU "${RUNKEY}" "${APPNAME}" "$\"$INSTDIR\${APPEXE}$\""
SectionEnd

; ── .onInit: per-user shell context + /AUTOSTART pre-check ───────────────────

Function .onInit
  ; ALL $SMPROGRAMS / $DESKTOP / $APPDATA references in this installer are
  ; per-user (current), never all-users — matches RequestExecutionLevel user.
  SetShellVarContext current

  ; /AUTOSTART on the installer command line pre-checks the autostart section
  ; (it can still be unchecked in the UI; a silent /S install takes it).
  ClearErrors
  ${GetOptions} $CMDLINE "/AUTOSTART" $R0
  ${Unless} ${Errors}
    SectionSetFlags ${SecAutostart} 1   ; SF_SELECTED
  ${EndUnless}
FunctionEnd

; ── .onInstSuccess: put the box back the way the upgrade found it ────────────
; Fires ONLY after every section completes. An aborted install (the blocked-file
; dialog, a disk error, a user cancel) must never relaunch anything over a
; half-written tree, so this is deliberately not at the end of SecCore.
Function .onInstSuccess
  Call DigbyRestoreRunning
FunctionEnd

; ── Uninstaller ──────────────────────────────────────────────────────────────

; The uninstaller's own copy of the stop body. NSIS compiles `un.`-prefixed
; functions into the uninstaller binary, so the SHARED macro is expanded here
; too rather than duplicated by hand (one body, two callers — a future fix
; cannot land on only one side).
Function un.DigbyStopProcesses
  !insertmacro DIGBY_STOP_PROCESSES
FunctionEnd

Section "Uninstall"
  ; Per-user scope for the shortcut folders (mirror of .onInit).
  SetShellVarContext current

  ; Stop EVERY Digby process FIRST — the same body the installer runs
  ; (ticket bb3bf7a1). The old code killed the helper and then tried a
  ; node.exe kill FILTERED BY WINDOW TITLE, which could never match: the
  ; launcher starts node with no console and sets no title, so the agent
  ; daemon outlived its own uninstall still holding agent\node.exe, and the
  ; Run key brought it back at next logon. The shell was never stopped at
  ; all, so `Delete "$INSTDIR\${APPEXE}"` failed SILENTLY on a running tray
  ; process and left a half-removed tree behind — the leftover state the
  ; next upgrade then tripped over.
  Call un.DigbyStopProcesses
  Sleep 1200          ; let Windows release the images before deleting them

  ; Then the agent's OWN Run key — written by SecAgent whenever it installed;
  ; DeleteRegValue on a missing value is a no-op.
  DeleteRegValue HKCU "${RUNKEY}" "DigbyAgent"

  ; The SHELL's Run key — removed even when the autostart section was never
  ; selected.
  DeleteRegValue HKCU "${RUNKEY}" "${APPNAME}"

  ; The per-user PATH entry (mirror of the install-time
  ; append): the agent\bin segment, plus the legacy agent\ segment an earlier
  ; installer added. Runs even when the agent section never installed: the payload
  ; is a no-op unless an entry is present. The shim itself dies with the
  ; RMDir /r "$INSTDIR\agent" below. Same temp-.ps1 transport as the install
  ; side (see the TRANSPORT note in the defines section) — the b64
  ; -EncodedCommand form was silently truncated at NSIS_MAX_STRLEN and never
  ; worked at all. Written into $PLUGINSDIR, never run when the write failed.
  InitPluginsDir
  StrCpy $1 ""
  ClearErrors
  FileOpen $0 "$PLUGINSDIR\digby-path-del.ps1" w
  ${If} ${Errors}
    StrCpy $1 "digby-path-del.ps1 could not be written"
  ${Else}
    FileWrite $0 "$$d=$$env:DIGBY_CLI_DIR$\r$\n"
    FileWrite $0 "$$o=$$env:DIGBY_AGENT_DIR$\r$\n"
    FileWrite $0 "if(-not $$d){exit 0}$\r$\n"
    FileWrite $0 "$$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$$true)$\r$\n"
    FileWrite $0 "if(-not $$k){exit 0}$\r$\n"
    FileWrite $0 "$$raw=$$k.GetValue('Path',$$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)$\r$\n"
    FileWrite $0 "if($$null -ne $$raw -and [string]$$raw -ne ''){$\r$\n"
    FileWrite $0 "  $$p=@($$raw -split ';' | Where-Object {$$_ -ne '' -and $$_.TrimEnd('\') -ine $$d.TrimEnd('\') -and -not ($$o -and $$_.TrimEnd('\') -ieq $$o.TrimEnd('\'))})$\r$\n"
    FileWrite $0 "  if($$p.Count -eq 0){$$k.DeleteValue('Path',$$false)}$\r$\n"
    FileWrite $0 "  else{$\r$\n"
    FileWrite $0 "    $$t=[Microsoft.Win32.RegistryValueKind]::ExpandString$\r$\n"
    FileWrite $0 "    try{$$t=$$k.GetValueKind('Path')}catch{}$\r$\n"
    FileWrite $0 "    $$k.SetValue('Path',($$p -join ';'),$$t)$\r$\n"
    FileWrite $0 "  }$\r$\n"
    FileWrite $0 "}$\r$\n"
    FileWrite $0 "$$k.Close()$\r$\n"
    FileWrite $0 "exit 0$\r$\n"
    FileClose $0
    ${If} ${Errors}
      StrCpy $1 "digby-path-del.ps1 could not be written"
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_CLI_DIR", t "$INSTDIR\agent\bin")'
  System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_AGENT_DIR", t "$INSTDIR\agent")'
  ${If} $1 == ""
    nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\digby-path-del.ps1"'
    Pop $0
    Pop $1
  ${Else}
    DetailPrint "$1 (agent PATH entry not removed; the script was not run)"
    StrCpy $0 "skipped"
  ${EndIf}
  ClearErrors
  FileOpen $2 "$LOCALAPPDATA\Digby\agent-path-uninstall.log" w
  ${If} ${Errors}
    DetailPrint "agent-path-uninstall.log could not be written"
  ${Else}
    FileWrite $2 "digby-win-agent PATH remove: exit=$0 out=[$1]$\r$\n"
    FileClose $2
  ${EndIf}
  Delete "$PLUGINSDIR\digby-path-del.ps1"
  SendMessage ${DIGBY_HWND_BROADCAST} ${DIGBY_WM_SETTINGCHANGE} 0 "STR:Environment" /TIMEOUT=5000

  ; Shortcuts
  Delete "$SMPROGRAMS\Digby\Digby.lnk"
  Delete "$SMPROGRAMS\Digby\Uninstall Digby.lnk"
  RMDir  "$SMPROGRAMS\Digby"
  Delete "$DESKTOP\Digby.lnk"

  ; The agent bundle (SecAgent's mirror).
  RMDir /r "$INSTDIR\agent"

  ; Files + dir
  Delete "$INSTDIR\${APPEXE}"
  Delete "$INSTDIR\${APPICON}"
  Delete "$INSTDIR\uninstall.exe"
  RMDir  "$INSTDIR"    ; removed only if empty — never deletes user data elsewhere

  ; Registry
  DeleteRegKey HKCU "${UNINSTKEY}"
  DeleteRegKey HKCU "${SETTINGSKEY}"

  ; DELIBERATELY NOT REMOVED: %LOCALAPPDATA%\Digby — the WebView2 login
  ; profile, window placement and shell.log. Uninstall+reinstall must not log
  ; the user out. A user who wants a full wipe deletes that folder by hand
  ; (documented in the README).
SectionEnd
