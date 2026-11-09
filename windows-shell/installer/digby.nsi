; digby.nsi — NSIS 3 per-user installer for the Digby Windows shell (W2).
;
; Build: windows-shell/installer/build-installer.sh (publishes the shell to
; windows-shell/publish, then compiles with the local-layout defines below),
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
; ${__FILEDIR__} = the directory THIS script lives in (windows-shell/installer),
; regardless of the CWD makensis was invoked from. Everything below is relative
; to it, so CI can run `makensis <repo-root>\windows-shell\installer\digby.nsi`
; from the repo root with no cd and no defines.
!cd "${__FILEDIR__}"

; Where the published shell is staged. DEFAULT = the CI layout
; (.github/workflows/windows.yml): dotnet publish -o <workspace>\publish\shell,
; which is ..\..\publish\shell relative to this script. build-installer.sh
; overrides it with its own windows-shell\publish layout via -DPUBLISH_DIR=...
!ifndef PUBLISH_DIR
  !define PUBLISH_DIR "..\..\publish\shell"
!endif

; Where the AGENT bundle is staged (W3): CI stages it at
; <workspace>\publish\agent (cargo-built digby-win-helper.exe + node.exe +
; agent dist/ + production node_modules — see windows.yml's "Stage the agent
; bundle" step). build-installer.sh overrides with its own layout via
; -DAGENT_PUBLISH_DIR=..\publish\agent. Kept SEPARATE from PUBLISH_DIR so
; the shell dir (which contains only Digby.Shell.exe + the icon) and the
; agent dir never alias.
!ifndef AGENT_PUBLISH_DIR
  !define AGENT_PUBLISH_DIR "..\..\publish\agent"
!endif

; Where the installer EXE is written. DEFAULT = the CI layout: ..\..\publish
; (the workspace publish\ folder) — inside the workflow's upload path
; (publish/**) and the installer-sign step's files-folder (<workspace>\publish,
; non-recursive), so the artifact is uploaded AND signed. build-installer.sh
; overrides to windows-shell\dist via -DDIST_DIR=... for local builds.
!ifndef DIST_DIR
  !define DIST_DIR "..\..\publish"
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

; ── Ticket bb3bf7a1: the agent-daemon kill (see DIGBY_STOP_PROCESSES below) ──
; -EncodedCommand wants base64 of the script as UTF-16LE. The script kills ONLY
; node.exe processes whose ExecutablePath is under $env:DIGBY_AGENT_DIR (set
; from $INSTDIR\agent at call time), so an unrelated Node app on the same PC is
; never touched. Decoded source, exactly:
;   $d=$env:DIGBY_AGENT_DIR; if(-not $d){exit 0};
;   $c=$d.TrimEnd([char]92)+[char]92;      # a DIRECTORY boundary: "...\agent\"
;   Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
;     | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($c,[System.StringComparison]::OrdinalIgnoreCase) }
;     | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue };
;   exit 0
; The trailing separator is the difference between a boundary and a string
; prefix: "...\Programs\Digby\agent-backup\node.exe" must NOT match.
; A test decodes this literal and asserts the path-prefix predicate is present
; (windows-agent/test/win-installer-upgrade.bb3bf7a1.test.mjs), so the blob can
; never silently drift into a blanket kill.
!define DIGBY_KILL_AGENT_PS_B64 "JABkAD0AJABlAG4AdgA6AEQASQBHAEIAWQBfAEEARwBFAE4AVABfAEQASQBSADsAaQBmACgALQBuAG8AdAAgACQAZAApAHsAZQB4AGkAdAAgADAAfQA7ACQAYwA9ACQAZAAuAFQAcgBpAG0ARQBuAGQAKABbAGMAaABhAHIAXQA5ADIAKQArAFsAYwBoAGEAcgBdADkAMgA7AEcAZQB0AC0AQwBpAG0ASQBuAHMAdABhAG4AYwBlACAAVwBpAG4AMwAyAF8AUAByAG8AYwBlAHMAcwAgAC0ARgBpAGwAdABlAHIAIAAiAE4AYQBtAGUAPQAnAG4AbwBkAGUALgBlAHgAZQAnACIAIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAfABXAGgAZQByAGUALQBPAGIAagBlAGMAdAB7ACQAXwAuAEUAeABlAGMAdQB0AGEAYgBsAGUAUABhAHQAaAAgAC0AYQBuAGQAIAAkAF8ALgBFAHgAZQBjAHUAdABhAGIAbABlAFAAYQB0AGgALgBTAHQAYQByAHQAcwBXAGkAdABoACgAJABjACwAWwBTAHkAcwB0AGUAbQAuAFMAdAByAGkAbgBnAEMAbwBtAHAAYQByAGkAcwBvAG4AXQA6ADoATwByAGQAaQBuAGEAbABJAGcAbgBvAHIAZQBDAGEAcwBlACkAfQB8AEYAbwByAEUAYQBjAGgALQBPAGIAagBlAGMAdAB7AFMAdABvAHAALQBQAHIAbwBjAGUAcwBzACAALQBJAGQAIAAkAF8ALgBQAHIAbwBjAGUAcwBzAEkAZAAgAC0ARgBvAHIAYwBlACAALQBFAHIAcgBvAHIAQQBjAHQAaQBvAG4AIABTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlAH0AOwBlAHgAaQB0ACAAMAA="

; ── Ticket bb3bf7a1: put the box back the way we found it ────────────────────
; Stopping the agent daemon to replace node.exe and then NOT restarting it
; leaves the device advertising nothing until the next logon — i.e. the offline
; device this ticket was filed from. So: capture what was running BEFORE the
; kill, and restart exactly that (and only that) once the install succeeded.
; Marker FILES, not exit codes: the PowerShell wrapper's return value is not a
; reliable channel, while "the marker exists" either does or does not.
; CAPTURE source (base64 → UTF-16LE):
;   $m=$env:DIGBY_MARKER;$d=$env:DIGBY_AGENT_DIR;
;   if(-not $m -or -not $d){exit 0};
;   New-Item -ItemType Directory -Force -Path $m | Out-Null;
;   if(Get-Process -Name 'Digby.Shell' …){New-Item … (Join-Path $m 'shell')};
;   if(@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" … StartsWith($d,…)).Count -gt 0)
;     {New-Item … (Join-Path $m 'agent')};
;   exit 0
!define DIGBY_CAPTURE_PS_B64 "JABtAD0AJABlAG4AdgA6AEQASQBHAEIAWQBfAE0AQQBSAEsARQBSADsAJABkAD0AJABlAG4AdgA6AEQASQBHAEIAWQBfAEEARwBFAE4AVABfAEQASQBSADsAaQBmACgALQBuAG8AdAAgACQAbQAgAC0AbwByACAALQBuAG8AdAAgACQAZAApAHsAZQB4AGkAdAAgADAAfQA7ACQAYwA9ACQAZAAuAFQAcgBpAG0ARQBuAGQAKABbAGMAaABhAHIAXQA5ADIAKQArAFsAYwBoAGEAcgBdADkAMgA7ACQAaQA9ACgAUwBwAGwAaQB0AC0AUABhAHQAaAAgACQAZAAuAFQAcgBpAG0ARQBuAGQAKABbAGMAaABhAHIAXQA5ADIAKQAgAC0AUABhAHIAZQBuAHQAKQArAFsAYwBoAGEAcgBdADkAMgA7AE4AZQB3AC0ASQB0AGUAbQAgAC0ASQB0AGUAbQBUAHkAcABlACAARABpAHIAZQBjAHQAbwByAHkAIAAtAEYAbwByAGMAZQAgAC0AUABhAHQAaAAgACQAbQB8AE8AdQB0AC0ATgB1AGwAbAA7AGkAZgAoAEAAKABHAGUAdAAtAEMAaQBtAEkAbgBzAHQAYQBuAGMAZQAgAFcAaQBuADMAMgBfAFAAcgBvAGMAZQBzAHMAIAAtAEYAaQBsAHQAZQByACAAIgBOAGEAbQBlAD0AJwBEAGkAZwBiAHkALgBTAGgAZQBsAGwALgBlAHgAZQAnACIAIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAfABXAGgAZQByAGUALQBPAGIAagBlAGMAdAB7ACQAXwAuAEUAeABlAGMAdQB0AGEAYgBsAGUAUABhAHQAaAAgAC0AYQBuAGQAIAAkAF8ALgBFAHgAZQBjAHUAdABhAGIAbABlAFAAYQB0AGgALgBTAHQAYQByAHQAcwBXAGkAdABoACgAJABpACwAWwBTAHkAcwB0AGUAbQAuAFMAdAByAGkAbgBnAEMAbwBtAHAAYQByAGkAcwBvAG4AXQA6ADoATwByAGQAaQBuAGEAbABJAGcAbgBvAHIAZQBDAGEAcwBlACkAfQApAC4AQwBvAHUAbgB0ACAALQBnAHQAIAAwACkAewBOAGUAdwAtAEkAdABlAG0AIAAtAEkAdABlAG0AVAB5AHAAZQAgAEYAaQBsAGUAIAAtAEYAbwByAGMAZQAgAC0AUABhAHQAaAAgACgASgBvAGkAbgAtAFAAYQB0AGgAIAAkAG0AIAAnAHMAaABlAGwAbAAnACkAfABPAHUAdAAtAE4AdQBsAGwAfQA7AGkAZgAoAEAAKABHAGUAdAAtAEMAaQBtAEkAbgBzAHQAYQBuAGMAZQAgAFcAaQBuADMAMgBfAFAAcgBvAGMAZQBzAHMAIAAtAEYAaQBsAHQAZQByACAAIgBOAGEAbQBlAD0AJwBuAG8AZABlAC4AZQB4AGUAJwAiACAALQBFAHIAcgBvAHIAQQBjAHQAaQBvAG4AIABTAGkAbABlAG4AdABsAHkAQwBvAG4AdABpAG4AdQBlAHwAVwBoAGUAcgBlAC0ATwBiAGoAZQBjAHQAewAkAF8ALgBFAHgAZQBjAHUAdABhAGIAbABlAFAAYQB0AGgAIAAtAGEAbgBkACAAJABfAC4ARQB4AGUAYwB1AHQAYQBiAGwAZQBQAGEAdABoAC4AUwB0AGEAcgB0AHMAVwBpAHQAaAAoACQAYwAsAFsAUwB5AHMAdABlAG0ALgBTAHQAcgBpAG4AZwBDAG8AbQBwAGEAcgBpAHMAbwBuAF0AOgA6AE8AcgBkAGkAbgBhAGwASQBnAG4AbwByAGUAQwBhAHMAZQApAH0AKQAuAEMAbwB1AG4AdAAgAC0AZwB0ACAAMAApAHsATgBlAHcALQBJAHQAZQBtACAALQBJAHQAZQBtAFQAeQBwAGUAIABGAGkAbABlACAALQBGAG8AcgBjAGUAIAAtAFAAYQB0AGgAIAAoAEoAbwBpAG4ALQBQAGEAdABoACAAJABtACAAJwBhAGcAZQBuAHQAJwApAHwATwB1AHQALQBOAHUAbABsAH0AOwBlAHgAaQB0ACAAMAA="

; RESTORE source: start what the capture recorded, then drop the markers.
; `-WindowStyle Hidden` on the launcher: the agent is a background daemon and an
; upgrade must not pop a console at the user.
!define DIGBY_RESTORE_PS_B64 "JABtAD0AJABlAG4AdgA6AEQASQBHAEIAWQBfAE0AQQBSAEsARQBSADsAJABkAD0AJABlAG4AdgA6AEQASQBHAEIAWQBfAEkATgBTAFQAQQBMAEwAXwBEAEkAUgA7AGkAZgAoAC0AbgBvAHQAIAAkAG0AIAAtAG8AcgAgAC0AbgBvAHQAIAAkAGQAIAAtAG8AcgAgAC0AbgBvAHQAIAAoAFQAZQBzAHQALQBQAGEAdABoACAALQBMAGkAdABlAHIAYQBsAFAAYQB0AGgAIAAkAG0AKQApAHsAZQB4AGkAdAAgADAAfQA7AGkAZgAoAFQAZQBzAHQALQBQAGEAdABoACAALQBMAGkAdABlAHIAYQBsAFAAYQB0AGgAIAAoAEoAbwBpAG4ALQBQAGEAdABoACAAJABtACAAJwBzAGgAZQBsAGwAJwApACkAewBTAHQAYQByAHQALQBQAHIAbwBjAGUAcwBzACAALQBGAGkAbABlAFAAYQB0AGgAIAAoAEoAbwBpAG4ALQBQAGEAdABoACAAJABkACAAJwBEAGkAZwBiAHkALgBTAGgAZQBsAGwALgBlAHgAZQAnACkAIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAfQA7AGkAZgAoAFQAZQBzAHQALQBQAGEAdABoACAALQBMAGkAdABlAHIAYQBsAFAAYQB0AGgAIAAoAEoAbwBpAG4ALQBQAGEAdABoACAAJABtACAAJwBhAGcAZQBuAHQAJwApACkAewBTAHQAYQByAHQALQBQAHIAbwBjAGUAcwBzACAALQBGAGkAbABlAFAAYQB0AGgAIAAoAEoAbwBpAG4ALQBQAGEAdABoACAAJABkACAAJwBhAGcAZQBuAHQAXABsAGEAdQBuAGMAaAAtAGEAZwBlAG4AdAAuAGIAYQB0ACcAKQAgAC0AVwBpAG4AZABvAHcAUwB0AHkAbABlACAASABpAGQAZABlAG4AIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAfQA7AFIAZQBtAG8AdgBlAC0ASQB0AGUAbQAgAC0ATABpAHQAZQByAGEAbABQAGEAdABoACAAJABtACAALQBSAGUAYwB1AHIAcwBlACAALQBGAG8AcgBjAGUAIAAtAEUAcgByAG8AcgBBAGMAdABpAG8AbgAgAFMAaQBsAGUAbgB0AGwAeQBDAG8AbgB0AGkAbgB1AGUAOwBlAHgAaQB0ACAAMAA="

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
  ; The script is passed as -EncodedCommand (base64 of UTF-16LE) so there is no
  ; temp file to clean up, no quoting to get wrong, and the identical literal
  ; works in the installer and the uninstaller. The install dir crosses into it
  ; as an ENVIRONMENT VARIABLE, never interpolated into the script text: a
  ; custom install path with spaces, `$` or an apostrophe must not break it
  ; (the same apostrophe-in-path class that bit the macOS installer).
  System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_AGENT_DIR", t "$INSTDIR\agent")'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${DIGBY_KILL_AGENT_PS_B64}'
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
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${DIGBY_CAPTURE_PS_B64}'
FunctionEnd

; Puts the box back the way the upgrade found it. Hooked on the install-SUCCESS
; callback, so an aborted install never relaunches the old build over the new
; files. Only what was captured is restarted.
Function DigbyRestoreRunning
  ; $PLUGINSDIR is already initialised by DigbyCaptureRunning in every installer
  ; run; InitPluginsDir here is idempotent and keeps this function self-contained.
  InitPluginsDir
  System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_MARKER", t "$PLUGINSDIR\digby-running")'
  System::Call 'kernel32::SetEnvironmentVariable(t "DIGBY_INSTALL_DIR", t "$INSTDIR")'
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${DIGBY_RESTORE_PS_B64}'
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
