<#
.SYNOPSIS
  Install-level acceptance for the Digby Windows installer version fix (ticket f521eca9).

.DESCRIPTION
  The unit-level regression suite (frontend/app/windows-version-source.f521eca9.test.ts)
  pins that the SOURCE derives both stamps from <Version>. This script proves the
  thing users actually hit: what a real INSTALL writes to disk and to the
  uninstall registry, across the two paths the ticket names —

    PATH A (upgrade):   install the old 1.0.4 build  -> assert the 1.0.2.0 defect
                        -> install the NEW build     -> assert every surface agrees
    PATH B (clean):     uninstall  -> install the NEW build fresh -> assert every surface agrees

  Four surfaces are asserted for the new install (the -ExpectedNewVersion):
    1. installed Digby.Shell.exe  FileVersion      (the stamp Windows shows)
    2. installed Digby.Shell.exe  ProductVersion
    3. HKCU uninstall key         DisplayVersion   (what "Apps & features" shows)
    4. the RUNTIME version         = AssemblyName.GetAssemblyName().Version, which is
       exactly what Program.AppVersion returns at launch
       (windows-shell/Program.cs: Assembly.GetName().Version.ToString(3)).

  PATH A deliberately asserts the OLD build reports FileVersion 1.0.2.0 while
  DisplayVersion says 1.0.4 — that IS the reported defect, pinned at install level
  so it can never silently return.

  HONEST LIMIT — the update PROMPT itself is not asserted, because it is a WebView2
  GUI dialog and this script runs headless. Instead the update GATE is evaluated
  directly on the observed numbers: the gate is IsNewer(feed.Version, AppVersion)
  (windows-shell/UpdateCheck.cs), so "no stale 1.0.4 offer" is asserted as
  feed.Version <= AppVersion. A GUI no-prompt check remains an explicit residual
  (printed at the end) to be confirmed on a real desktop, never claimed here.

  The CLI-shim acceptance runs on top: after ANY install of the new build
  (upgrade OR clean), agent\bin\digby-win-agent.cmd exists, agent\bin (a
  directory holding ONLY the shim) is a whole segment of the per-user PATH and
  agent\ itself is NOT (it holds the bundled node.exe — on PATH it shadowed
  `node` on PCs without Node), a NEW PowerShell (PATH recomputed from the
  registry, as at logon) resolves Get-Command digby-win-agent, and
  `digby-win-agent unattended status` executes with exit 0 — and the
  uninstaller removes both the shim and the PATH entries. The old 1.0.4 build
  is asserted to ship NO shim (the defect's precondition); before the upgrade
  the harness seeds the legacy agent\ PATH segment an interim installer
  wrote, and asserts the upgrade migrates it to agent\bin.

  The upgrade's kill/capture/restore payloads are made observable: a Digby process (the agent daemon) is started from the
  OLD install and left running across the upgrade (-LeaveRunning — the
  wrapper's usual pre-stop is what made capture/restore no-ops in every prior
  run); each payload's own diag log (%LOCALAPPDATA%\Digby\upgrade-{kill,
  capture,restore}.log) must then record exit=0, and on the real-launcher path
  the restored daemon must be observed running again after the install. A
  clean install must run the payloads (exit 0) and start NOTHING.

  Safe to run on a real PC: everything is per-user (HKCU, $LOCALAPPDATA), needs no
  admin, and the script uninstalls what it installed. It does NOT delete
  %LOCALAPPDATA%\Digby (user profile) — same contract as the installer.

.PARAMETER OldInstallerPath
  Path to the OLD (broken 1.0.4) Digby-Setup.exe.

.PARAMETER NewInstallerPath
  Path to the NEW Digby-Setup.exe under test (the version -ExpectedNewVersion names).

.PARAMETER FeedJsonPath
  Path to frontend/public/windows-latest.json (the update feed the app reads).

.EXAMPLE
  pwsh -File windows-shell/acceptance/Test-InstallerAcceptance.ps1 `
    -OldInstallerPath C:\tmp\Digby-Setup-104.exe `
    -NewInstallerPath .\publish\Digby-Setup.exe `
    -FeedJsonPath .\frontend\public\windows-latest.json
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string] $OldInstallerPath,
  [Parameter(Mandatory = $true)][string] $NewInstallerPath,
  [Parameter(Mandatory = $true)][string] $FeedJsonPath,
  # The defect, as observed on the owner's own PC: 1.0.4 installed, app said 1.0.2.
  [string] $ExpectedOldFileVersion = '1.0.2.0',
  [string] $ExpectedOldDisplayVersion = '1.0.4',
  # The fix.
  [string] $ExpectedNewVersion = '1.0.5',
  # Old installer size guard (git-history blob at 9aae84f11f). 0 disables the check.
  [long] $ExpectedOldInstallerBytes = 74951180
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\Digby'
$ShellExe   = Join-Path $InstallDir 'Digby.Shell.exe'
$UninstExe  = Join-Path $InstallDir 'uninstall.exe'
$UninstKey  = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Digby'

$script:Failures = New-Object System.Collections.Generic.List[string]
$script:Residuals = New-Object System.Collections.Generic.List[string]
$script:Checks   = 0

function Write-Head([string] $t) { Write-Host ""; Write-Host "=== $t ===" }

function Assert-Equal([string] $Label, $Actual, $Expected) {
  $script:Checks++
  if ("$Actual" -eq "$Expected") {
    Write-Host ("  PASS  {0} = {1}" -f $Label, $Actual)
  } else {
    Write-Host ("  FAIL  {0} = '{1}' (expected '{2}')" -f $Label, $Actual, $Expected)
    $script:Failures.Add("$Label was '$Actual', expected '$Expected'")
  }
}

function Assert-False([string] $Label, [bool] $Condition, [string] $Detail) {
  # PASSES when $Condition is FALSE. Read it as "assert this condition does NOT hold".
  $script:Checks++
  if (-not $Condition) {
    Write-Host ("  PASS  {0}" -f $Label)
  } else {
    Write-Host ("  FAIL  {0} — {1}" -f $Label, $Detail)
    $script:Failures.Add("$Label — $Detail")
  }
}

function Assert-True([string] $Label, [bool] $Condition, [string] $Detail) {
  # PASSES when $Condition is TRUE — the mirror of Assert-False, so a positive
  # assertion can never be satisfied by a FALSE argument routed through
  # Assert-False by mistake.
  $script:Checks++
  if ($Condition) {
    Write-Host ("  PASS  {0}" -f $Label)
  } else {
    Write-Host ("  FAIL  {0} — {1}" -f $Label, $Detail)
    $script:Failures.Add("$Label — $Detail")
  }
}

function Wait-Until([scriptblock] $Condition, [int] $TimeoutSec, [string] $What) {
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while ((Get-Date) -lt $deadline) {
    if (& $Condition) { return $true }
    Start-Sleep -Milliseconds 500
  }
  Write-Host ("  (timed out after {0}s waiting for {1})" -f $TimeoutSec, $What)
  return $false
}

# Kill only processes whose executable lives under OUR install dir. Never a
# blanket node.exe kill — the installer's own fix (bb3bf7a1) exists because
# a title-filtered kill could never match and an unrelated Node app must not die.
function Stop-DigbyProcesses {
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
      $_.ExecutablePath -and
      $_.ExecutablePath.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase)
    } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
# Root-level launchers that live in the install dir but may report a different path.
function Stop-DigbyShell {
  Get-Process -Name 'Digby.Shell' -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
}

function Get-InstalledVersions {
  $vi = (Get-Item -Path $ShellExe -ErrorAction Stop).VersionInfo
  $disp = $null
  if (Test-Path $UninstKey) {
    $disp = (Get-ItemProperty -Path $UninstKey -ErrorAction SilentlyContinue).DisplayVersion
  }
  [pscustomobject]@{
    FileVersion    = $vi.FileVersion
    ProductVersion = $vi.ProductVersion
    DisplayVersion = $disp
  }
}

# The RUNTIME version, read the way the app itself produces it.
#
# [AssemblyName]::GetAssemblyName() CANNOT read a single-file self-contained
# apphost ($PublishSingleFile=true) — it throws, which is why the first CI run
# reported '<unreadable>'. The honest read is the app's own boot line:
# MainForm.cs logs  "boot: Main → WebView init started (shell {Program.AppVersion}, …"
# to %LOCALAPPDATA%\Digby\shell.log, and Program.AppVersion IS
# Assembly.GetName().Version.ToString(3). So launching the freshly installed exe
# and parsing that line proves the real runtime-reported version AND that the
# installed payload actually launches — the ticket asks for both.
#
# COUNT-BASED, not offset-based: an earlier version recorded the log's BYTE
# length and used it as a CHARACTER index into the text, so the "new" tail
# still contained the PREVIOUS install's boot line and the upgrade read 1.0.2
# (CI run 42724924340). Counting boot lines before the launch and waiting for
# that count to grow cannot read a stale line, whatever the encoding.
# Count boot lines matching a pattern in a file. Top-level with EXPLICIT params:
# an earlier version nested this inside Get-RuntimeVersionFromLog and relied on
# the closure seeing the parent's $log/$pattern — fragile, and the Wait-Until
# scriptblock also referenced a parent local ($before). Explicit args remove the
# whole class. Always returns an ARRAY: PowerShell unrolls a returned collection,
# so a single match came back as a bare Match with no .Count (CI 42726164329).
function Get-BootMatchValues([string] $Path, [string] $Pattern) {
  $out = @()
  if (Test-Path $Path) {
    $t = Get-Content -Raw -Path $Path -ErrorAction SilentlyContinue
    if ($t) {
      foreach ($m in [regex]::Matches($t, $Pattern)) { $out += $m.Groups[1].Value }
    }
  }
  return ,$out
}

# The RUNTIME version, read the way the app itself produces it.
#
# [AssemblyName]::GetAssemblyName() CANNOT read a single-file self-contained
# apphost ($PublishSingleFile=true) — it throws, which is why the first CI run
# reported '<unreadable>'. The honest read is the app's own boot line:
# MainForm.cs logs  "boot: Main → WebView init started (shell {Program.AppVersion}, …"
# to %LOCALAPPDATA%\Digby\shell.log, and Program.AppVersion IS
# Assembly.GetName().Version.ToString(3). Launching the freshly installed exe and
# parsing that line proves the real runtime-reported version AND that the
# installed payload actually launches — the ticket asks for both.
#
# COUNT-BASED, not offset-based: an earlier version recorded the log's BYTE
# length and used it as a CHARACTER index, so the "new" tail still held the
# PREVIOUS install's boot line and the upgrade read 1.0.2 (CI 42724924340).
function Get-RuntimeVersionFromLog {
  $log = Join-Path $env:LOCALAPPDATA 'Digby\shell.log'
  $pattern = 'shell (\d+\.\d+\.\d+)'

  # The installer's onInstSuccess may have relaunched the shell. A second
  # instance does NOT log a boot line — it takes the single-instance mutex,
  # logs "second launch: …", and exits — which would stall the wait below.
  Stop-DigbyShell
  Start-Sleep -Milliseconds 700

  $before = @(Get-BootMatchValues -Path $log -Pattern $pattern).Count

  Start-Process -FilePath $ShellExe -ErrorAction SilentlyContinue | Out-Null

  # Poll with the values re-read each tick; no captured loop variable.
  $deadline = (Get-Date).AddSeconds(90)
  $vals = @()
  while ((Get-Date) -lt $deadline) {
    $vals = @(Get-BootMatchValues -Path $log -Pattern $pattern)
    if ($vals.Count -gt $before) { break }
    Start-Sleep -Milliseconds 500
  }

  if ($vals.Count -le $before) {
    Write-Host ("  (no new boot line within 90s; {0} before, {1} now)" -f $before, $vals.Count)
    return '<unreadable>'
  }
  # LAST value wins — the newest boot of the newest install.
  return $vals[$vals.Count - 1]
}

# Strip SemVer BUILD METADATA: "1.0.5+95df7a42…" → "1.0.5". AppVeyor/SourceLink
# stamp InformationalVersion, and .NET surfaces that as ProductVersion.
function Get-CoreVersion([string] $v) {
  if (-not $v) { return '' }
  return ($v -split '\+')[0]
}

# ProductVersion carries SemVer BUILD METADATA (e.g. "1.0.5+95df7a42…") and its
# core is 3-PART ("1.0.5"), not the 4-part form FileVersion uses. Assert a
# PREFIX — the same comparison the repo's own build gate makes with StartsWith —
# so a legitimate metadata/core shape never reds the job. This is not laxity:
# the defect was 1.0.2 vs 1.0.4, which a prefix test still catches.
function Assert-VersionPrefix([string] $Label, [string] $Actual, [string] $Expected) {
  $core = Get-CoreVersion $Actual
  $script:Checks++
  if ($core -and $core.StartsWith($Expected, [StringComparison]::Ordinal)) {
    Write-Host ("  PASS  {0} = {1} (starts with {2})" -f $Label, $core, $Expected)
  } else {
    Write-Host ("  FAIL  {0} = '{1}' (expected to start with '{2}')" -f $Label, $core, $Expected)
    $script:Failures.Add("$Label was '$core', expected to start with '$Expected'")
  }
}

# Runtime-version assertion that degrades HONESTLY on a headless runner.
#
# The runtime value comes from launching the installed WebView2 shell, which
# needs a desktop/GPU context. GitHub's windows-latest service session may not
# provide one, in which case the boot line never appears and the value is
# '<unreadable>' — a LIMIT OF THIS ENVIRONMENT, not a defect in the installer.
# Asserting it hard would red the job forever on a machine that can never
# satisfy it, so: assert when readable, and otherwise RECORD A RESIDUAL that is
# printed in the verdict and must be closed on a real desktop. Never silently
# passes, never fabricates.
function Assert-RuntimeVersion([string] $Label, [string] $Actual, [string] $Expected) {
  if ($Actual -eq '<unreadable>' -or [string]::IsNullOrWhiteSpace($Actual)) {
    Write-Host ("  RESIDUAL  {0} — runtime version not readable on this host" -f $Label)
    $script:Residuals.Add("$Label — runtime version unreadable here (headless session?); confirm on a real desktop")
    return
  }
  Assert-Equal $Label $Actual $Expected
}

# ── The digby-win-agent CLI shim + per-user PATH ──────────────────────────────

$AgentDir = Join-Path $InstallDir 'agent'
# The shim lives in a SHIM-ONLY directory, and only that directory goes on
# PATH: agent\ holds the bundled node.exe and launch-agent.bat.
$CliDir   = Join-Path $AgentDir 'bin'
$ShimPath = Join-Path $CliDir 'digby-win-agent.cmd'

<# The per-user PATH as RAW segments — the same view the installer's payload
   uses (DoNotExpandEnvironmentNames, split on ';', empties dropped), so the
   assertion checks what the installer actually wrote, not an expanded proxy. #>
function Get-UserPathSegments {
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  if (-not $k) { return @() }
  try {
    $raw = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -eq $raw -or "$raw" -eq '') { return @() }
    return @("$raw" -split ';' | Where-Object { $_ -ne '' })
  } finally { $k.Close() }
}

<# Whole-segment, case-insensitive membership — the same compare the installer
   payload performs, so the assertion cannot pass on a substring coincidence
   (e.g. ...\Digby\agent-backup matching ...\Digby\agent, or ...\agent\bin
   matching ...\agent). #>
function Test-PathSegment([string] $Dir) {
  $d = $Dir.TrimEnd('\')
  foreach ($seg in (Get-UserPathSegments)) {
    if ($seg.TrimEnd('\') -ieq $d) { return $true }
  }
  return $false
}

<# Seed the LEGACY agent\ segment (what an interim installer appended) so the
   upgrade's migration is exercised — the 1.0.4 build adds no PATH entry at
   all. Same raw read + kind preservation as the installer payload. #>
function Add-LegacyAgentDirToPath {
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  if (-not $k) { return }
  try {
    $raw = $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    $segs = @()
    if ($raw) { $segs = @("$raw" -split ';' | Where-Object { $_ -ne '' }) }
    if (-not (Test-PathSegment $AgentDir)) {
      $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
      try { $kind = $k.GetValueKind('Path') } catch {}
      $k.SetValue('Path', (@($segs + $AgentDir) -join ';'), $kind)
    }
  } finally { $k.Close() }
}

<# agent\bin is the ONE directory on PATH, so every file in it is a command:
   it must hold the shim and nothing else (never node.exe, never the launcher). #>
function Test-CliDirHoldsOnlyShim {
  if (-not (Test-Path $CliDir)) { return $false }
  $names = @(Get-ChildItem -Force -LiteralPath $CliDir | ForEach-Object { $_.Name })
  return ($names.Count -eq 1 -and $names[0] -ieq 'digby-win-agent.cmd')
}

<# "A NEW PowerShell resolves Get-Command digby-win-agent" — the CLI
   acceptance, honestly simulated on a headless runner. A child of THIS process
   inherits the pre-install PATH, so a plain child would lie (either way). A
   real new shell computes its PATH from the registry (machine + user) at
   logon; this probe does exactly that composition FIRST, then asks
   Get-Command to resolve the bare name and runs the read-only
   `unattended status` through the resolved command. #>
function Invoke-NewShellCliProbe {
  $probe = @'
$ErrorActionPreference = 'Stop'
$machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$user    = [Environment]::GetEnvironmentVariable('Path', 'User')
$env:Path = "$machine;$user"
$c = Get-Command digby-win-agent -ErrorAction SilentlyContinue
if (-not $c) { Write-Output 'RESOLVE:FAILED'; exit 3 }
Write-Output ("RESOLVE:{0}" -f $c.Source)
$out = & digby-win-agent unattended status 2>&1
Write-Output ("STATUS-EXIT:{0}" -f $LASTEXITCODE)
Write-Output ("STATUS-OUT:{0}" -f (($out | Out-String).Trim() -replace "\r?\n", " | "))
exit 0
'@
  $b64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($probe))
  # powershell.exe (5.1), not pwsh: the acceptance must match the shell an
  # user's stock Windows actually opens.
  $out = & "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -EncodedCommand $b64 2>&1 | Out-String
  return [pscustomobject]@{ Code = $LASTEXITCODE; Output = $out }
}

function Invoke-SilentInstall([string] $SetupPath, [switch] $LeaveRunning) {
  # -LeaveRunning: skip BOTH stop bookends. The default stops
  # exist so file/registry reads never race a live process — but for the UPGRADE
  # leg they defeat the test itself: pre-stopping is exactly what the
  # installer's own capture/kill must do, and with everything already stopped
  # the capture and restore no-op (why every prior acceptance run was blind to
  # their silent truncation).
  if (-not $LeaveRunning) { Stop-DigbyProcesses; Stop-DigbyShell }
  Write-Host ("  running: {0} /S /AUTOSTART" -f (Split-Path $SetupPath -Leaf))
  # BOUNDED wait: an unbounded -Wait turns a hung installer (e.g. nsExec never
  # returning from a payload whose children outlive it) into a whole-job
  # timeout whose log ends at "running:".
  # 300s is ~5x the slowest green install; on a hang the installer's own diag
  # logs are dumped BEFORE this VM is discarded, and the leg fails fast.
  $p = Start-Process -FilePath $SetupPath -ArgumentList '/S', '/AUTOSTART' -PassThru
  if (-not $p.WaitForExit(300000)) {
    Write-Host '  installer DID NOT exit within 300s (hung) — payload diag logs before this VM dies:'
    Write-DiagDump
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    Stop-DigbyProcesses; Stop-DigbyShell
    $script:Failures.Add("installer hung (no exit within 300s): $SetupPath")
    return
  }
  Write-Host ("  installer exit code: {0}" -f $p.ExitCode)
  if ($p.ExitCode -ne 0) { $script:Failures.Add("installer exited $($p.ExitCode) for $SetupPath") }
  $ok = Wait-Until { Test-Path $ShellExe } 180 'Digby.Shell.exe to appear'
  if (-not $ok) { $script:Failures.Add("Digby.Shell.exe never appeared after installing $SetupPath") }
  # The installer restarts the shell/agent it stopped; stop them so the next
  # file/registry read is not racing a live process.
  if (-not $LeaveRunning) { Stop-DigbyProcesses; Stop-DigbyShell }
}

function Invoke-SilentUninstall {
  if (-not (Test-Path $UninstExe)) { Write-Host '  (nothing to uninstall)'; return }
  Stop-DigbyProcesses; Stop-DigbyShell
  Write-Host '  running: uninstall.exe /S'
  $p = Start-Process -FilePath $UninstExe -ArgumentList '/S' -Wait -PassThru
  # An NSIS uninstaller relaunches itself from %TEMP%; -Wait returns early. Poll.
  $gone = Wait-Until { -not (Test-Path $UninstKey) -and -not (Test-Path $ShellExe) } 180 'uninstall to finish'
  if (-not $gone) { $script:Failures.Add('uninstall did not remove the HKCU key / installed exe within 180s') }
}

# ── preflight ────────────────────────────────────────────────────────────────
Write-Head 'Preflight'
foreach ($f in @($OldInstallerPath, $NewInstallerPath, $FeedJsonPath)) {
  if (-not (Test-Path $f)) { throw "required input not found: $f" }
  Write-Host ("  found {0} ({1:N0} bytes)" -f $f, (Get-Item $f).Length)
}
if ($ExpectedOldInstallerBytes -gt 0) {
  $actualOld = (Get-Item $OldInstallerPath).Length
  Assert-Equal 'old (1.0.4) installer size' $actualOld $ExpectedOldInstallerBytes
}
if (Test-Path $UninstKey) {
  Write-Host '  a Digby install already exists — removing it so the test starts clean'
  Invoke-SilentUninstall
}
Assert-False 'no prior Digby install at start' (Test-Path $ShellExe) "$ShellExe still present"

# ── PATH A: upgrade 1.0.4 -> the new build ───────────────────────────────────
Write-Head 'PATH A — install the OLD 1.0.4 build (must reproduce the defect)'
Invoke-SilentInstall $OldInstallerPath
$a0 = Get-InstalledVersions
$a0Runtime = Get-RuntimeVersionFromLog
Stop-DigbyShell
Write-Host ("  observed: FileVersion={0} ProductVersion={1} Runtime={2} DisplayVersion={3}" -f `
  $a0.FileVersion, (Get-CoreVersion $a0.ProductVersion), $a0Runtime, $a0.DisplayVersion)
# THIS IS THE DEFECT, pinned at install level so it can never silently return:
# the installed exe says 1.0.2 while Windows records 1.0.4 — which is precisely
# the owner's symptom (Uninstall showed 1.0.4, the launched app said 1.0.2).
Assert-Equal 'old build FileVersion (the defect)'  $a0.FileVersion    $ExpectedOldFileVersion
Assert-Equal 'old build DisplayVersion'            $a0.DisplayVersion $ExpectedOldDisplayVersion
# The runtime-reported version is what the USER saw ("you have 1.0.2") — assert
# it directly rather than inferring it from the file stamp.
$expectedOldRuntime = ($ExpectedOldFileVersion -replace '\.0$', '')
Assert-RuntimeVersion 'old build runtime version (what the app reported)' $a0Runtime $expectedOldRuntime

# The defect's precondition, pinned: the OLD build ships no
# CLI shim (and adds no PATH entry; asserted implicitly by the upgrade below
# having to add one).
Assert-False 'old 1.0.4 build ships no CLI shim (the defect)' (Test-Path $ShimPath) "$ShimPath present in the OLD build?!"

# An interim installer put agent\ itself on PATH (exposing the bundled
# node.exe). Seed that legacy segment so the upgrade below must MIGRATE it.
Add-LegacyAgentDirToPath
Assert-True 'legacy agent dir seeded on the per-user PATH before the upgrade' (Test-PathSegment $AgentDir) "could not seed $AgentDir on HKCU\Environment\Path"

# ── Make the upgrade's capture/kill/restore REAL ──────────────────────────────
# The upgrade payloads only do observable work when a Digby process is RUNNING
# when the upgrade starts. The WebView2 shell may not stay up headless ("no new
# boot line"), but the agent daemon — node.exe under agent\, a plain console
# process — is: it is the process the HKCU Run key starts on a real PC, and it
# is exactly what the capture/restore payloads select by ExecutablePath.
Write-Head 'Upgrade payloads — a Digby process is running across the upgrade'

# True when a node.exe whose image lives under the install dir is running (the
# same directory-boundary discriminator the installer payloads use).
function Test-AgentNodeRunning {
  $c = $AgentDir.TrimEnd('\') + '\'
  @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($c, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
}

# The exit code the installer's own diag log recorded for one payload run
# ($null when the log was never written).
function Get-DiagExit([string] $Name) {
  $p = Join-Path $env:LOCALAPPDATA ("Digby\" + $Name)
  if (-not (Test-Path $p)) { return $null }
  if ((Get-Content $p -Raw) -match 'exit=(-?\d+)') { return [int]$Matches[1] }
  return $null
}

# The installer's payload diag logs, verbatim — the only surviving evidence
# when the installer itself hangs and the runner VM (and everything on it) is
# discarded: an unbounded -Wait leaves NOTHING after "running:" and these
# logs die with the VM.
function Write-DiagDump {
  foreach ($n in @('upgrade-kill.log', 'upgrade-capture.log', 'upgrade-restore.log')) {
    $p = Join-Path $env:LOCALAPPDATA ("Digby\" + $n)
    if (Test-Path $p) {
      Write-Host ("  [installer diag] {0}: {1}" -f $n, ((Get-Content $p -Raw).Trim() -replace "\r?\n", ' | '))
    } else {
      Write-Host ("  [installer diag] {0}: (not written — the payload never ran or the log could not be opened)" -f $n)
    }
  }
}

$agentWasRunning = $false
$agentStartStrategy = ''
$launchBat = Join-Path $AgentDir 'launch-agent.bat'
if (Test-Path $launchBat) {
  Start-Process -FilePath $launchBat -WindowStyle Hidden
  $agentStartStrategy = 'launch-agent.bat (the real Run-key daemon)'
  $agentWasRunning = Wait-Until { Test-AgentNodeRunning } 15 'the real agent daemon to start'
}
if (-not $agentWasRunning) {
  # The real launcher would not stay up on this host (no pairing/config?). The
  # capture/kill/restore payloads select processes by ExecutablePath under
  # agent\ — the bundled node.exe with a keepalive is the SAME image at the
  # SAME path, so the payloads still exercise the real code path. Only the
  # post-restore liveness check degrades (see below): a relaunched real
  # launcher would exit again for the same reason it would not start.
  $nodeExe = Join-Path $AgentDir 'node.exe'
  if (Test-Path $nodeExe) {
    Start-Process -FilePath $nodeExe -ArgumentList '-e', 'setTimeout(function(){}, 600000)' -WindowStyle Hidden
    $agentStartStrategy = 'bundled node.exe keepalive (same image path; the real launcher exits on this host)'
    $agentWasRunning = Wait-Until { Test-AgentNodeRunning } 10 'the keepalive node to start'
  }
}
Assert-True 'a Digby process is running before the upgrade' $agentWasRunning `
  "no Digby process could be started from the old install — the upgrade's capture/restore cannot be exercised on this host"
Write-Host ("  strategy: {0}" -f $agentStartStrategy)

# The PIDs of the daemon instances the upgrade must KILL. PID, not count: the
# restore relaunches a NEW instance, so only the old ids disappearing proves
# the kill matched anything — the kill payload exits 0 on every path,
# including "nothing matched".
$agentPidsBefore = @(
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith(($AgentDir.TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase) } |
    ForEach-Object { $_.ProcessId }
)
Write-Host ("  daemon pid(s) across the upgrade: {0}" -f ($agentPidsBefore -join ', '))

Write-Head 'PATH A — upgrade to the NEW build over the installed 1.0.4'
# -LeaveRunning: do NOT pre-stop — the installer's own capture/kill must be the
# thing that stops the running daemon, and its restore must bring it back.
Invoke-SilentInstall -LeaveRunning $NewInstallerPath
$a1 = Get-InstalledVersions
$a1Runtime = Get-RuntimeVersionFromLog
Stop-DigbyShell
Write-Host ("  observed: FileVersion={0} ProductVersion={1} Runtime={2} DisplayVersion={3}" -f `
  $a1.FileVersion, (Get-CoreVersion $a1.ProductVersion), $a1Runtime, $a1.DisplayVersion)
Assert-Equal 'upgraded FileVersion'     $a1.FileVersion                     "$ExpectedNewVersion.0"
Assert-VersionPrefix 'upgraded ProductVersion' $a1.ProductVersion           $ExpectedNewVersion
Assert-Equal 'upgraded DisplayVersion'  $a1.DisplayVersion                  $ExpectedNewVersion
Assert-RuntimeVersion 'upgraded runtime version' $a1Runtime                $ExpectedNewVersion

# The UPGRADE path must deliver the shim + PATH entry too: existing installs
# get there by upgrading, not by a clean install.
Assert-True 'upgrade wrote agent\bin\digby-win-agent.cmd' (Test-Path $ShimPath) "$ShimPath missing after the upgrade install"
Assert-True 'upgrade put agent\bin on the per-user PATH' (Test-PathSegment $CliDir) "HKCU\Environment\Path lacks $CliDir after the upgrade install"
Assert-False 'upgrade removed the legacy agent dir from the per-user PATH' (Test-PathSegment $AgentDir) "HKCU\Environment\Path still contains $AgentDir (the bundled node.exe stays on PATH)"
Assert-True 'agent\bin holds ONLY the shim after the upgrade' (Test-CliDirHoldsOnlyShim) "$CliDir holds more than digby-win-agent.cmd"

# The upgrade payloads' own diagnostics: kill, capture and
# restore each ran to completion (exit=0 — not truncated, not parse-broken),
# and with a process running across the upgrade the restore actually
# relaunched what the kill stopped.
foreach ($n in @('upgrade-kill.log', 'upgrade-capture.log')) {
  $code = Get-DiagExit $n
  if ($null -eq $code) {
    Write-Host "  [installer diag] ${n}: (not written — the payload never ran or the log could not be opened)"
  } else {
    Write-Host ("  [installer diag] {0}: exit={1}" -f $n, $code)
  }
  Assert-Equal "upgrade payload ${n} exit code" "$code" 0
}
# The restore rides NSIS ExecShell (an nsExec payload must never spawn the
# relaunch — its children hold the console/output
# pipe and the installer never exits): no PowerShell, so no exit code — its
# diag log records WHAT it relaunched, and with the daemon running across the
# upgrade it must record the agent.
$restoreRaw = ''
if (Test-Path (Join-Path $env:LOCALAPPDATA 'Digby\upgrade-restore.log')) {
  $restoreRaw = (Get-Content (Join-Path $env:LOCALAPPDATA 'Digby\upgrade-restore.log') -Raw).Trim()
}
Write-Host ("  [installer diag] upgrade-restore.log: {0}" -f $(if ($restoreRaw) { $restoreRaw } else { '(not written)' }))
Assert-True 'the upgrade RESTORED the running agent daemon (relaunched=[...] records agent)' ($restoreRaw -match 'relaunched=\[[^\]]*agent') `
  "upgrade-restore.log does not record the agent relaunch: '$restoreRaw'"
Assert-True 'no relaunch FAILED (failed=[none])' ($restoreRaw -match 'failed=\[none\]') `
  "upgrade-restore.log records a failed relaunch: '$restoreRaw'"
# The kill must have STOPPED the old daemon: every pre-upgrade PID gone. A
# green install with the OLD daemon still alive means the kill matched
# nothing — which exit=0 alone cannot distinguish (every payload path exits 0).
$oldStillAlive = @($agentPidsBefore | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
Assert-False 'the upgrade KILLED the running agent daemon (pre-upgrade pid gone)' ($oldStillAlive.Count -gt 0) `
  "pre-upgrade daemon pid(s) $($oldStillAlive -join ', ') still alive after the upgrade — the kill payload matched nothing"

if ($agentStartStrategy -like 'launch-agent.bat*') {
  # The REAL daemon was running pre-upgrade: the restore MUST have relaunched
  # it (the installer has exited, so .onInstSuccess already ran; allow the
  # process a moment to appear).
  $relaunched = Wait-Until { Test-AgentNodeRunning } 30 'the restored agent daemon to reappear'
  Assert-True 'the upgrade RESTORED the running agent daemon' $relaunched `
    "capture saw the daemon, the kill stopped it, but no node.exe under $AgentDir is running after the upgrade"
} else {
  # Keepalive strategy: the restore DID relaunch via launch-agent.bat (its
  # exit=0 is asserted above), but that launcher exits immediately on this
  # host for its own reasons — that is why the keepalive was needed. Relaunch
  # liveness is a real-desktop residual, never silently passed.
  $script:Residuals.Add('restore-relaunch liveness not asserted on this host (the real launcher would not stay up; keepalive strategy was used); confirm on a real desktop')
}
# Restore the wrapper's invariant for the reads below: no live Digby process.
Stop-DigbyProcesses; Stop-DigbyShell

# ── PATH B: clean uninstall -> fresh install ─────────────────────────────────
Write-Head 'PATH B — clean uninstall'
Invoke-SilentUninstall
Assert-False 'uninstall removed the installed exe' (Test-Path $ShellExe) "$ShellExe still present"
Assert-False 'uninstall removed the HKCU key'      (Test-Path $UninstKey) "$UninstKey still present"

# The uninstaller must take the shim and the PATH entry with
# it (a dangling PATH entry after uninstall is the classic complaint about
# PATH-editing installers).
Assert-False 'uninstall removed the CLI shim' (Test-Path $ShimPath) "$ShimPath still present after uninstall"
Assert-False 'uninstall removed the per-user PATH entry' (Test-PathSegment $CliDir) "HKCU\Environment\Path still contains $CliDir after uninstall"
Assert-False 'uninstall left no legacy agent dir on the per-user PATH' (Test-PathSegment $AgentDir) "HKCU\Environment\Path still contains $AgentDir after uninstall"

Write-Head 'PATH B — clean install of the NEW build'
Invoke-SilentInstall $NewInstallerPath
$b1 = Get-InstalledVersions
$b1Runtime = Get-RuntimeVersionFromLog
Stop-DigbyShell
Write-Host ("  observed: FileVersion={0} ProductVersion={1} Runtime={2} DisplayVersion={3}" -f `
  $b1.FileVersion, (Get-CoreVersion $b1.ProductVersion), $b1Runtime, $b1.DisplayVersion)
Assert-Equal 'clean-install FileVersion'     $b1.FileVersion                     "$ExpectedNewVersion.0"
Assert-VersionPrefix 'clean-install ProductVersion' $b1.ProductVersion         $ExpectedNewVersion
Assert-Equal 'clean-install DisplayVersion'  $b1.DisplayVersion                  $ExpectedNewVersion
Assert-RuntimeVersion 'clean-install runtime version' $b1Runtime              $ExpectedNewVersion

# A CLEAN install runs the same payloads (they must still
# exit 0 — the transport must work on a first install too) and, having
# captured nothing, the restore must start nothing: "a fresh install on a
# clean profile must not launch a tray app the user never asked for" (the
# installer's upgrade-hygiene contract).
foreach ($n in @('upgrade-kill.log', 'upgrade-capture.log')) {
  Assert-Equal "clean-install payload ${n} exit code" "$(Get-DiagExit $n)" 0
}
Assert-True 'clean-install restore relaunched nothing (relaunched=[none])' `
  ((Get-Content (Join-Path $env:LOCALAPPDATA 'Digby\upgrade-restore.log') -Raw) -match 'relaunched=\[none\]') `
  "upgrade-restore.log on a clean install must record relaunched=[none]"
Assert-False 'clean install relaunched nothing (no node.exe under the agent dir)' (Test-AgentNodeRunning) `
  "a node.exe under $AgentDir is running after a clean install — the restore started something it never captured"

# ── The CLI acceptance, on a clean install ──────────────────────────────────────
Write-Head 'CLI — the digby-win-agent shim + per-user PATH'
Assert-True 'clean install wrote agent\bin\digby-win-agent.cmd' (Test-Path $ShimPath) "$ShimPath missing after the clean install"
Assert-True 'clean install put agent\bin on the per-user PATH' (Test-PathSegment $CliDir) "HKCU\Environment\Path lacks $CliDir after the clean install"
Assert-False 'clean install did NOT put the agent dir (node.exe) on the per-user PATH' (Test-PathSegment $AgentDir) "HKCU\Environment\Path contains $AgentDir — the bundled node.exe is exposed"
Assert-True 'agent\bin holds ONLY the shim after the clean install' (Test-CliDirHoldsOnlyShim) "$CliDir holds more than digby-win-agent.cmd"

# The installer's own PATH diagnostics: the PATH payloads
# capture their exit code + PowerShell output into
# %LOCALAPPDATA%\Digby\agent-path-{install,uninstall}.log. Surface them in the
# CI log — the NSIS_MAX_STRLEN truncation failure class was invisible until
# the payloads became observable, and a future regression must be diagnosable
# from THIS run's output, not from a re-run.
foreach ($n in @('agent-path-install.log', 'agent-path-uninstall.log', 'upgrade-kill.log', 'upgrade-capture.log', 'upgrade-restore.log')) {
  $p = Join-Path $env:LOCALAPPDATA ("Digby\" + $n)
  if (Test-Path $p) {
    Write-Host ("  [installer diag] {0}: {1}" -f $n, ((Get-Content $p -Raw).Trim() -replace "\r?\n", ' | '))
  } else {
    Write-Host "  [installer diag] ${n}: (not written — the payload never ran or the log could not be opened)"
  }
}

$p = Invoke-NewShellCliProbe
Assert-Equal 'new-shell CLI probe exit code' $p.Code 0
Assert-True 'a NEW PowerShell resolves Get-Command digby-win-agent' ($p.Output -match 'RESOLVE:' -and $p.Output -notmatch 'RESOLVE:FAILED') "probe output: $($p.Output)"
Assert-True 'the resolved command IS the installed shim' ($p.Output -match [regex]::Escape($ShimPath)) "expected $ShimPath in the probe output: $($p.Output)"
Assert-True 'digby-win-agent unattended status executes with exit 0' ($p.Output -match 'STATUS-EXIT:0\s') "probe output: $($p.Output)"
Assert-True 'unattended status actually ran (its read-only footer printed)' ($p.Output -match [regex]::Escape('Nothing was changed (status is read-only)')) "probe output: $($p.Output)"

# ── the update gate, evaluated on the observed numbers ───────────────────────
Write-Head 'Update gate — feed must NOT offer an update over the installed version'
$feed = Get-Content -Raw -Path $FeedJsonPath | ConvertFrom-Json
Write-Host ("  feed version = {0}" -f $feed.version)
# Model the REAL gate: Program.AppVersion is Assembly.GetName().Version.ToString(3)
# → three parts, and the gate is IsNewer(feed.Version, AppVersion) (UpdateCheck.cs).
#
# The AUTHORITATIVE AppVersion is the runtime value parsed from the app's boot
# line. On a headless runner that line never appears (see Assert-RuntimeVersion),
# and an earlier version of this block fed the '<unreadable>' SENTINEL straight
# into [version] — throwing "Version string portion was too short or too long"
# and reporting the gate itself as failed (CI 42728951153, 3 of 3 failures were
# this one cascade). A sentinel is NOT a version: never parse one. Fall back to a
# documented PROXY instead.
#
# PROXY: the installed exe's FileVersion, first three parts. Legitimate only
# because the fix derives <AssemblyVersion> and <FileVersion> from the same
# <Version> (pinned by frontend/app/windows-version-source.f521eca9.test.ts), so
# the file stamp and the assembly stamp are the same number by construction. It
# keeps real teeth: on the defective 1.0.4 build FileVersion=1.0.2.0, so the
# proxy AppVersion is 1.0.2 and feed 1.0.4 > 1.0.2 — the gate still correctly
# reports "would re-offer an update". A readable runtime value always wins, and
# the source actually used is printed and recorded as a residual when proxied.
$appVersion = ''
$appVersionSource = ''
if ($b1Runtime -match '^(\d+)\.(\d+)\.(\d+)') {
  $appVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3])"
  $appVersionSource = 'runtime boot line (authoritative)'
} elseif ("$($b1.FileVersion)" -match '^(\d+)\.(\d+)\.(\d+)') {
  $appVersion = "$($Matches[1]).$($Matches[2]).$($Matches[3])"
  $appVersionSource = 'installed FileVersion PROXY — runtime unreadable on this host'
  $script:Residuals.Add('update gate evaluated on the FileVersion proxy, not the runtime AppVersion; confirm the dialog on a real desktop')
}
Write-Host ("  AppVersion (ToString(3)) = {0}  [{1}]" -f $appVersion, $appVersionSource)

if (-not $appVersion) {
  # Nothing trustworthy to compare against: record it, never fabricate a verdict.
  Write-Host '  RESIDUAL  update gate NOT evaluated — neither the runtime AppVersion nor a FileVersion proxy was readable'
  $script:Residuals.Add('update gate not evaluated — no readable AppVersion source on this host')
} else {
  $gateOk = $false
  try {
    # IsNewer(feed, app) is true when feed > app — i.e. the app offers an update.
    $gateOk = -not ([version]$feed.version -gt [version]$appVersion)
  } catch {
    $script:Failures.Add("could not compare feed '$($feed.version)' with AppVersion '$appVersion': $($_.Exception.Message)")
  }
  # Assert-Equal on the TRUE value: this assertion must PASS when the gate offers
  # no update, so it cannot go through Assert-False (which passes on a FALSE arg).
  Assert-Equal 'update gate offers no newer build than the installed one' $gateOk $true
  if (-not $gateOk) {
    $script:Failures.Add("feed $($feed.version) > AppVersion $appVersion — the app would re-offer an update")
  }
}

# ── leave the machine as we found it ─────────────────────────────────────────
Write-Head 'Teardown'
Invoke-SilentUninstall
Write-Host '  %LOCALAPPDATA%\Digby user data is deliberately LEFT in place (installer contract).'

# ── verdict ──────────────────────────────────────────────────────────────────
Write-Head 'RESIDUAL (not automatable headlessly)'
Write-Host '  The "no false update prompt" check is a WebView2 GUI dialog. It is NOT asserted'
Write-Host '  here; this run proves the versions agree and the gate expression is satisfied.'
Write-Host '  Confirm the dialog on a real desktop before closing any device-acceptance claim.'
# Surface every residual recorded during the run. They are collected but must be
# READ to be honest — a residual nobody prints is a silently-passed gap.
if ($script:Residuals.Count -gt 0) {
  Write-Host ("  {0} recorded residual(s):" -f $script:Residuals.Count)
  foreach ($r in $script:Residuals) { Write-Host ("  - {0}" -f $r) }
}

Write-Head 'VERDICT'
Write-Host ("  {0} checks, {1} failure(s)" -f $script:Checks, $script:Failures.Count)
if ($script:Failures.Count -gt 0) {
  foreach ($f in $script:Failures) { Write-Host ("  - {0}" -f $f) }
  throw ("installer acceptance FAILED ({0} failure(s))" -f $script:Failures.Count)
}
Write-Host '  installer acceptance PASSED'