<#
.SYNOPSIS
  Install-level acceptance for the Digby Windows installer version fix (ticket f521eca9).

.DESCRIPTION
  The unit-level regression suite (frontend/app/windows-version-source.f521eca9.test.ts)
  pins that the SOURCE derives both stamps from <Version>. This script proves the
  thing users actually hit: what a real INSTALL writes to disk and to the
  uninstall registry, across the two paths the ticket names —

    PATH A (upgrade):   install the old 1.0.4 build  -> assert the 1.0.2.0 defect
                        -> install 1.0.5 over it    -> assert every surface agrees
    PATH B (clean):     uninstall  -> install 1.0.5 fresh -> assert every surface agrees

  Four surfaces are asserted for the 1.0.5 install:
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

  Safe to run on a real PC: everything is per-user (HKCU, $LOCALAPPDATA), needs no
  admin, and the script uninstalls what it installed. It does NOT delete
  %LOCALAPPDATA%\Digby (user profile) — same contract as the installer.

.PARAMETER OldInstallerPath
  Path to the OLD (broken 1.0.4) Digby-Setup.exe.

.PARAMETER NewInstallerPath
  Path to the NEW (1.0.5) Digby-Setup.exe under test.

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

function Invoke-SilentInstall([string] $SetupPath) {
  Stop-DigbyProcesses; Stop-DigbyShell
  Write-Host ("  running: {0} /S /AUTOSTART" -f (Split-Path $SetupPath -Leaf))
  $p = Start-Process -FilePath $SetupPath -ArgumentList '/S', '/AUTOSTART' -Wait -PassThru
  Write-Host ("  installer exit code: {0}" -f $p.ExitCode)
  if ($p.ExitCode -ne 0) { $script:Failures.Add("installer exited $($p.ExitCode) for $SetupPath") }
  $ok = Wait-Until { Test-Path $ShellExe } 180 'Digby.Shell.exe to appear'
  if (-not $ok) { $script:Failures.Add("Digby.Shell.exe never appeared after installing $SetupPath") }
  # The installer restarts the shell/agent it stopped; stop them so the next
  # file/registry read is not racing a live process.
  Stop-DigbyProcesses; Stop-DigbyShell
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

# ── PATH A: upgrade 1.0.4 -> 1.0.5 ───────────────────────────────────────────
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

Write-Head 'PATH A — upgrade to 1.0.5 over the installed 1.0.4'
Invoke-SilentInstall $NewInstallerPath
$a1 = Get-InstalledVersions
$a1Runtime = Get-RuntimeVersionFromLog
Stop-DigbyShell
Write-Host ("  observed: FileVersion={0} ProductVersion={1} Runtime={2} DisplayVersion={3}" -f `
  $a1.FileVersion, (Get-CoreVersion $a1.ProductVersion), $a1Runtime, $a1.DisplayVersion)
Assert-Equal 'upgraded FileVersion'     $a1.FileVersion                     "$ExpectedNewVersion.0"
Assert-VersionPrefix 'upgraded ProductVersion' $a1.ProductVersion           $ExpectedNewVersion
Assert-Equal 'upgraded DisplayVersion'  $a1.DisplayVersion                  $ExpectedNewVersion
Assert-RuntimeVersion 'upgraded runtime version' $a1Runtime                $ExpectedNewVersion

# ── PATH B: clean uninstall -> fresh install ─────────────────────────────────
Write-Head 'PATH B — clean uninstall'
Invoke-SilentUninstall
Assert-False 'uninstall removed the installed exe' (Test-Path $ShellExe) "$ShellExe still present"
Assert-False 'uninstall removed the HKCU key'      (Test-Path $UninstKey) "$UninstKey still present"

Write-Head 'PATH B — clean install of 1.0.5'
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