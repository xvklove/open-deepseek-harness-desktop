[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$InstallDirectory,
  [Parameter(Mandatory = $true)][string]$PatchPackage,
  [Parameter(Mandatory = $true)][string]$EvidencePath
)

$ErrorActionPreference = 'Stop'
$script:Phase = 'preflight'
$script:AppProcess = $null
$script:PrivateRoot = $null
$script:DiagnosticDirectory = $null
$script:ProfileHome = $null
$script:AppData = $null
$script:OriginalReady = $false
$script:PatchedReady = $false
$script:FirstStartCommitted = $false
$script:RecoverySeeded = $false
$script:OriginalVersionsPreserved = $false
$script:RollbackTested = $false
$script:PatchEngineSha256 = $null
$script:ManifestSha256 = $null
$script:OriginalPluginVersions = @()
$script:OriginalMarkerVersions = @{}
$script:Failure = $null

function Get-FullPath([string]$Path) {
  if (-not [System.IO.Path]::IsPathRooted($Path)) { $Path = Join-Path (Get-Location) $Path }
  return [System.IO.Path]::GetFullPath($Path)
}

function Get-FileSha256([string]$Path) {
  return ((Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash).ToLowerInvariant()
}

function Read-JsonFile([string]$Path) {
  return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop)
}

function Redact([string]$Text) {
  if ($null -eq $Text) { return '' }
  return ($Text -replace '(?im)([A-Z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSWORD)[A-Z0-9_.-]*\s*[=:]\s*)[^\s,;]+', '$1<redacted>')
}

function Write-Diagnostic([string]$Name, [string]$Text) {
  if ([string]::IsNullOrWhiteSpace($script:DiagnosticDirectory)) { return }
  $path = Join-Path $script:DiagnosticDirectory $Name
  [System.IO.File]::WriteAllText($path, (Redact $Text), [System.Text.UTF8Encoding]::new($false))
}

function New-SanitizedStartInfo([string]$FileName, [string[]]$Arguments, [string]$WorkingDirectory, [bool]$Redirect) {
  $info = [System.Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $FileName
  $info.WorkingDirectory = $WorkingDirectory
  $info.UseShellExecute = $false
  $info.RedirectStandardOutput = $Redirect
  $info.RedirectStandardError = $Redirect
  $info.CreateNoWindow = $true
  $info.Environment.Clear()
  foreach ($pair in [System.Environment]::GetEnvironmentVariables('Process').GetEnumerator()) {
    $name = [string]$pair.Key
    if ($name -notmatch '(?i)(KEY|TOKEN|SECRET|PASSWORD)' -and $name -notin @('NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE')) {
      $info.Environment[$name] = [string]$pair.Value
    }
  }
  $info.Environment['DSH_HOME'] = $script:ProfileHome
  $info.Environment['DSH_PATCH_NO_PAUSE'] = '1'
  $info.Environment['TEMP'] = Join-Path $script:PrivateRoot 'temp'
  $info.Environment['TMP'] = Join-Path $script:PrivateRoot 'temp'
  if ($FileName -like '*Open DeepSeek Harness Desktop.exe') { $info.Environment['ELECTRON_ENABLE_LOGGING'] = '1' }
  foreach ($argument in $Arguments) { [void]$info.ArgumentList.Add($argument) }
  return $info
}

function Invoke-ShortProcess([System.Diagnostics.ProcessStartInfo]$StartInfo, [string]$DiagnosticName, [int]$TimeoutMilliseconds = 300000) {
  $process = [System.Diagnostics.Process]::Start($StartInfo)
  try {
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutMilliseconds)) {
      $process.Kill($true)
      if (-not $process.WaitForExit(30000)) { throw "$DiagnosticName did not exit after tree termination." }
      throw "$DiagnosticName exceeded its timeout."
    }
    if (-not [System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($stdoutTask, $stderrTask), 10000)) {
      throw "$DiagnosticName output pipes remained open after process exit."
    }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    Write-Diagnostic "$DiagnosticName.stdout.log" $stdout
    Write-Diagnostic "$DiagnosticName.stderr.log" $stderr
    if ($process.ExitCode -ne 0) { throw "$DiagnosticName exited with $($process.ExitCode): $(Redact $stderr) $(Redact $stdout)" }
    return [pscustomobject]@{ ExitCode = $process.ExitCode; Stdout = (Redact $stdout); Stderr = (Redact $stderr) }
  } finally { $process.Dispose() }
}

function Invoke-InstallerProcessGuard([ValidateSet('inspect', 'stop')][string]$Action) {
  $guard = Join-Path $script:RepositoryRoot 'apps/desktop/build/installer-process-guard.ps1'
  if (-not (Test-Path -LiteralPath $guard -PathType Leaf)) { throw "Missing installer process guard: $guard" }
  $powershell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
  $arguments = @('-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $guard,
    '-Action', $Action, '-InstallDirectory', $script:Install, '-AppExecutable', 'Open DeepSeek Harness Desktop.exe',
    '-ExcludeProcessId', [string]$PID, '-DiagnosticDirectory', $script:DiagnosticDirectory)
  $info = New-SanitizedStartInfo $powershell $arguments $script:Install $true
  return Invoke-ShortProcess $info "process-guard-$Action" 120000
}

function Get-DesktopDescendantProcesses {
  if ($script:AppProcess.HasExited) { return @() }
  $snapshot = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
  $root = @($snapshot | Where-Object { $_.ProcessId -eq $script:AppProcess.Id })
  if ($root.Count -ne 1 -or [Math]::Abs($root[0].CreationDate.ToUniversalTime().Ticks - $script:AppProcess.StartTime.ToUniversalTime().Ticks) -gt 9) {
    throw 'Desktop process identity changed before descendant capture.'
  }
  $owned = @{ ([int]$root[0].ProcessId) = $root[0] }
  $children = [System.Collections.Generic.List[object]]::new()
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($entry in $snapshot) {
      $parent = $owned[[int]$entry.ParentProcessId]
      if ($owned.ContainsKey([int]$entry.ProcessId) -or $null -eq $parent -or $entry.CreationDate -lt $parent.CreationDate) { continue }
      $owned[[int]$entry.ProcessId] = $entry
      $children.Add($entry)
      $changed = $true
    }
  }
  $handles = [System.Collections.Generic.List[object]]::new()
  try {
    foreach ($entry in $children) {
      $process = $null
      try {
        $process = [System.Diagnostics.Process]::GetProcessById([int]$entry.ProcessId)
        $null = $process.Handle
        if ([Math]::Abs($process.StartTime.ToUniversalTime().Ticks - $entry.CreationDate.ToUniversalTime().Ticks) -gt 9) {
          $process.Dispose()
          continue
        }
        $handles.Add($process)
      } catch [System.ArgumentException] {
        # A captured descendant may exit before its process handle is opened.
        if ($null -ne $process) { $process.Dispose() }
      } catch {
        if ($null -ne $process) {
          $exited = $process.HasExited
          $process.Dispose()
          if ($exited) { continue }
        }
        throw
      }
    }
    return $handles.ToArray()
  } catch {
    foreach ($process in $handles) { $process.Dispose() }
    throw
  }
}

function Stop-InstalledDesktop {
  if ($null -eq $script:AppProcess) { return }
  $descendants = @(Get-DesktopDescendantProcesses)
  try {
    Invoke-InstallerProcessGuard stop | Out-Null
    if (-not $script:AppProcess.HasExited -and -not $script:AppProcess.WaitForExit(30000)) {
      throw 'Installed desktop process did not exit after the precise process guard.'
    }
    # The installation guard excludes external tools such as Git; retain their
    # process handles before shutdown so PID reuse cannot select another root.
    foreach ($process in $descendants) {
      if ($process.HasExited) { continue }
      try { $process.Kill($true) } catch [System.InvalidOperationException] {
        if (-not $process.HasExited) { throw }
      }
      if (-not $process.WaitForExit(30000)) { throw 'A captured desktop descendant remained after termination.' }
    }
  } finally {
    foreach ($process in $descendants) { $process.Dispose() }
  }
  $script:AppProcess.Dispose()
  $script:AppProcess = $null
}

function Remove-StartupFixture {
  if ($null -eq $script:PrivateRoot) { return }
  $deadline = [DateTime]::UtcNow.AddSeconds(15)
  while ($true) {
    try {
      Remove-Item -LiteralPath $script:PrivateRoot -Recurse -Force -ErrorAction Stop
      $script:PrivateRoot = $null
      return
    } catch [System.IO.IOException] {
      if ([DateTime]::UtcNow -ge $deadline) { throw }
      # All owned processes have exited; wait only for Windows file-handle release.
      Start-Sleep -Milliseconds 200
    }
  }
}

function Get-HarnessLog {
  $path = Join-Path $script:AppData 'open-deepseek-harness-desktop/logs/harness.log'
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return '' }
  return ((Get-Content -LiteralPath $path -Tail 2000 -ErrorAction Stop) -join "`n")
}

function Assert-HarnessStartupHealthy([string]$LogText) {
  if ($LogText -match '(?m)^\[[^\r\n]+\] \[desktop-supervisor\] \[error\] (Harness process owner (?:failed|could not start)[^\r\n]*|Harness process range did not become idle[^\r\n]*|Harness startup failed after[^\r\n]*)') {
    throw "Harness startup failed: $($Matches[1])"
  }
  if ($LogText -match 'Diagnostic Profile readiness does not verify the active Profile') {
    throw 'Desktop entered diagnostic Profile mode.'
  }
}

function Test-DesktopReady([string]$LogText, [ValidateSet('first-start', 'upgrade')][string]$CommitKind) {
  $web = $LogText -match '(?m)^\[[^\r\n]+\] \[harness-stdout\] \[info\] dsh web: http://127\.0\.0\.1:\d+(?:/[^\r\n]*)?\r?$'
  $client = $LogText -match '(?m)^\[[^\r\n]+\] \[desktop-startup\] \[info\] client ready\r?$'
  $events = $LogText -match '(?m)^\[[^\r\n]+\] \[desktop-startup\] \[info\] event-dispatch is ready\r?$'
  $message = if ($CommitKind -eq 'first-start') { 'First-start bundled plugin preparation' } else { 'Bundled preset upgrade' }
  $committed = $LogText -match ('(?m)^\[[^\r\n]+\] \[desktop-startup\] \[info\] ' + [regex]::Escape($message) + ' committed after normal readiness\.\r?$')
  if ($committed -and $CommitKind -eq 'first-start') { $script:FirstStartCommitted = $true }
  return $web -and $client -and $events -and $committed
}

function Start-Desktop([ValidateSet('first-start', 'upgrade')][string]$CommitKind) {
  $exe = Join-Path $script:Install 'Open DeepSeek Harness Desktop.exe'
  $info = New-SanitizedStartInfo $exe @("--dsh-package-smoke-root=$($script:AppData)") $script:Install $false
  $script:AppProcess = [System.Diagnostics.Process]::Start($info)
  $deadline = [DateTime]::UtcNow.AddMinutes(8)
  while ([DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 500
    $script:AppProcess.Refresh()
    if ($script:AppProcess.HasExited) {
      throw "Desktop exited before readiness with code $($script:AppProcess.ExitCode)."
    }
    $log = Get-HarnessLog
    Assert-HarnessStartupHealthy $log
    if (Test-DesktopReady $log $CommitKind) { return }
  }
  throw 'Desktop did not reach web/client/event-dispatch readiness within 480 seconds.'
}

function Wait-ProfileUnlocked {
  $paths = @(
    (Join-Path $script:ProfileHome 'profiles/node_modules.lock'),
    (Join-Path $script:ProfileHome 'profiles/web/node_modules.lock'),
    (Join-Path $script:ProfileHome 'plugin-snapshots/v1/.profile-plugin-mutation.web.lock')
  )
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (-not ($paths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })) { return }
    Start-Sleep -Milliseconds 250
  }
  throw 'Profile mutation or node_modules lock remained after desktop shutdown.'
}

function Get-ProfileDependency([object]$Profile, [string]$PackageName) {
  $all = @()
  foreach ($section in @('dependencies', 'devDependencies')) {
    $value = $Profile.$section
    if ($null -eq $value) { continue }
    foreach ($property in $value.PSObject.Properties) {
      $spec = [string]$property.Value
      if ($property.Name -eq $PackageName -or $spec.StartsWith("npm:$PackageName@", [StringComparison]::Ordinal)) {
        $all += [pscustomobject]@{ Name = $property.Name; Spec = $spec }
      }
    }
  }
  return $all | Select-Object -First 1
}

function Assert-ProfileMarkers([object]$Manifest, [bool]$AllowRecovery, [string]$Label) {
  $profilePath = Join-Path $script:ProfileHome 'profiles/web/package.json'
  if (-not (Test-Path -LiteralPath $profilePath -PathType Leaf)) { throw "$Label Profile package.json is missing." }
  $profile = Read-JsonFile $profilePath
  $bundles = @($profile.dsh.profile.bundles)
  foreach ($entry in @($Manifest.plugins | Where-Object { $_.installPolicy -eq 'startup' -and ($AllowRecovery -or $_.packageName -ne '@local/minis-turn-recovery') })) {
    $markerPath = Join-Path $script:ProfileHome "bundled-plugins/$($entry.seedId).seeded.json"
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { throw "$Label marker is missing: $($entry.packageName)" }
    $marker = Read-JsonFile $markerPath
    if ($marker.schema -ne 4 -or $marker.handledBundledVersion -ne $entry.version) { throw "$Label marker is not settled: $($entry.packageName)" }
    $dependency = Get-ProfileDependency $profile ([string]$entry.packageName)
    if ($marker.state -eq 'removed') {
      if ($null -ne $dependency) { throw "$Label removed plugin still has a dependency: $($entry.packageName)" }
      continue
    }
    if ($marker.state -ne 'installed' -or $null -eq $dependency -or $bundles -notcontains $dependency.Name) {
      throw "$Label plugin dependency is not registered: $($entry.packageName)"
    }
    $packagePath = Join-Path $script:ProfileHome ('profiles/web/node_modules/' + (($dependency.Name -split '/') -join '/'))
    $packagePath = Join-Path $packagePath 'package.json'
    if (-not (Test-Path -LiteralPath $packagePath -PathType Leaf)) { throw "$Label installed package is missing: $($entry.packageName)" }
    $installed = Read-JsonFile $packagePath
    if ([string]$installed.name -ne [string]$entry.packageName -or [string]$installed.version -ne [string]$marker.installedVersion) { throw "$Label installed identity disagrees with marker: $($entry.packageName)" }
    if (-not $AllowRecovery) {
      $script:OriginalMarkerVersions[[string]$entry.packageName] = [string]$marker.installedVersion
    } elseif ($script:OriginalMarkerVersions.ContainsKey([string]$entry.packageName) -and [string]$marker.installedVersion -ne $script:OriginalMarkerVersions[[string]$entry.packageName]) {
      throw "Original plugin version changed after patch: $($entry.packageName)"
    }
  }
  return $profile
}

function Invoke-PatchLauncher([string]$Name) {
  $launcher = Join-Path $script:Patch $Name
  if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "Missing patch launcher: $launcher" }
  foreach ($value in @($launcher, $script:Install, $script:ProfileHome)) {
    if ($value -match '["\r\n]') { throw 'Patch launcher paths contain invalid command-line characters.' }
  }
  $info = New-SanitizedStartInfo $env:ComSpec @() $script:Patch $true
  # cmd.exe parses its own command string, rather than CommandLineToArgvW quoting.
  $info.Arguments = '/d /v:off /s /c ""{0}" "{1}" "{2}""' -f $launcher, $script:Install, $script:ProfileHome
  Invoke-ShortProcess $info ([System.IO.Path]::GetFileNameWithoutExtension($Name)) | Out-Null
}

function Write-Evidence([bool]$Passed) {
  $result = [ordered]@{
    schema = 'open-dsh/windows-minis-rc5-startup-evidence/v1'
    passed = $Passed
    platform = 'win32'
    arch = 'x64'
    installDirectory = $script:Install
    originalReady = $script:OriginalReady
    firstStartCommitted = $script:FirstStartCommitted
    patchedReady = $script:PatchedReady
    recoverySeeded = $script:RecoverySeeded
    originalPluginVersionsPreserved = $script:OriginalVersionsPreserved
    originalPluginVersions = @($script:OriginalPluginVersions)
    rollbackTested = $script:RollbackTested
    patchEngineSha256 = $script:PatchEngineSha256
    manifestSha256 = $script:ManifestSha256
    diagnosticsPath = $script:DiagnosticDirectory
  }
  if ($null -ne $script:Failure) { $result.failure = (Redact $script:Failure) }
  $parent = Split-Path -Parent $script:Evidence
  New-Item -ItemType Directory -Path $parent -Force | Out-Null
  [System.IO.File]::WriteAllText($script:Evidence, (($result | ConvertTo-Json -Depth 12) + "`n"), [System.Text.UTF8Encoding]::new($false))
}

$script:Install = Get-FullPath $InstallDirectory
$script:Patch = Get-FullPath $PatchPackage
$script:Evidence = Get-FullPath $EvidencePath
$script:RepositoryRoot = Get-FullPath (Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) '..\..')

try {
  if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -notmatch 'AMD64|x64') { throw 'Native Windows x64 is required.' }
  if (-not (Test-Path -LiteralPath $script:Install -PathType Container)) { throw 'InstallDirectory is not a directory.' }
  if (-not (Test-Path -LiteralPath $script:Patch -PathType Container)) { throw 'PatchPackage is not a directory.' }
  $appExe = Join-Path $script:Install 'Open DeepSeek Harness Desktop.exe'
  if (-not (Test-Path -LiteralPath $appExe -PathType Leaf)) { throw 'InstallDirectory does not contain the packaged desktop executable.' }
  foreach ($name in @('patch.mjs', 'manifest.json', 'Apply-Minis.cmd', 'Verify-Minis.cmd', 'Rollback-Minis.cmd')) {
    if (-not (Test-Path -LiteralPath (Join-Path $script:Patch $name) -PathType Leaf)) { throw "PatchPackage is missing $name." }
  }
  if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) { throw 'RUNNER_TEMP is required.' }
  $runnerTemp = Get-FullPath $env:RUNNER_TEMP
  $installPrefix = $runnerTemp.TrimEnd([char[]]@('\', '/')) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $script:Install.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Startup qualification requires a disposable installation under RUNNER_TEMP.'
  }
  $script:PrivateRoot = Join-Path $runnerTemp ('dsh-minis-startup-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $script:PrivateRoot -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $script:PrivateRoot 'temp') -Force | Out-Null
  $evidenceParent = Split-Path -Parent $script:Evidence
  New-Item -ItemType Directory -Path $evidenceParent -Force | Out-Null
  $script:DiagnosticDirectory = Join-Path $evidenceParent ('qualify-startup-diagnostics-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $script:DiagnosticDirectory -Force | Out-Null
  $script:ProfileHome = Join-Path $script:PrivateRoot 'dsh-home'
  $script:AppData = Join-Path $script:PrivateRoot 'desktop-appdata'
  New-Item -ItemType Directory -Path $script:ProfileHome, $script:AppData -Force | Out-Null
  $script:PatchEngineSha256 = Get-FileSha256 (Join-Path $script:Patch 'patch.mjs')
  $script:ManifestSha256 = Get-FileSha256 (Join-Path $script:Patch 'manifest.json')
  $patchManifest = Read-JsonFile (Join-Path $script:Patch 'manifest.json')
  if ($patchManifest.schema -ne 'open-dsh/windows-minis-rc5-patch/v1' -or @($patchManifest.files).Count -ne 9) { throw 'Patch manifest schema or file count is invalid.' }

  Invoke-InstallerProcessGuard inspect | Out-Null
  $script:Phase = 'original-startup'
  $originalManifest = Read-JsonFile (Join-Path $script:Install 'resources/bundled-plugins/manifest.json')
  $script:OriginalPluginVersions = @($originalManifest.plugins | ForEach-Object {
    [ordered]@{ packageName = [string]$_.packageName; version = [string]$_.version }
  })
  Start-Desktop 'first-start'
  $script:OriginalReady = $true
  Stop-InstalledDesktop
  Wait-ProfileUnlocked
  Assert-ProfileMarkers $originalManifest $false 'Original' | Out-Null
  Write-Diagnostic 'original-harness.log' (Get-HarnessLog)
  Remove-Item -LiteralPath (Join-Path $script:AppData 'open-deepseek-harness-desktop/logs/harness.log') -ErrorAction Stop

  $script:Phase = 'apply-verify-idempotence-rollback'
  Invoke-PatchLauncher 'Apply-Minis.cmd'
  Invoke-PatchLauncher 'Verify-Minis.cmd'
  Invoke-PatchLauncher 'Apply-Minis.cmd'
  Stop-InstalledDesktop
  Invoke-PatchLauncher 'Rollback-Minis.cmd'
  $script:RollbackTested = $true
  Invoke-PatchLauncher 'Apply-Minis.cmd'
  Invoke-PatchLauncher 'Verify-Minis.cmd'

  $script:Phase = 'patched-startup'
  $patchedManifest = Read-JsonFile (Join-Path $script:Install 'resources/bundled-plugins/manifest.json')
  foreach ($original in @($script:OriginalPluginVersions)) {
    $match = @($patchedManifest.plugins | Where-Object { $_.packageName -eq $original.packageName })
    if ($match.Count -ne 1 -or [string]$match[0].version -ne $original.version) { throw "Original bundled plugin version changed: $($original.packageName)" }
  }
  $script:OriginalVersionsPreserved = $true
  Start-Desktop 'upgrade'
  $script:PatchedReady = $true
  $recoveryEntry = @($patchedManifest.plugins | Where-Object { $_.packageName -eq '@local/minis-turn-recovery' })
  if ($recoveryEntry.Count -ne 1) { throw 'Patched manifest has no unique Minis recovery entry.' }
  $recoveryMarkerPath = Join-Path $script:ProfileHome "bundled-plugins/$($recoveryEntry[0].seedId).seeded.json"
  $recoveryArchivePath = Join-Path $script:ProfileHome "bundled-plugins/$($recoveryEntry[0].archive)"
  $recoveryDeadline = [DateTime]::UtcNow.AddMinutes(5)
  while ([DateTime]::UtcNow -lt $recoveryDeadline) {
    if ((Test-Path -LiteralPath $recoveryMarkerPath -PathType Leaf) -and (Test-Path -LiteralPath $recoveryArchivePath -PathType Leaf)) { break }
    Start-Sleep -Milliseconds 500
  }
  if (-not (Test-Path -LiteralPath $recoveryMarkerPath -PathType Leaf)) { throw 'Minis recovery seed marker was not created.' }
  $recoveryMarker = Read-JsonFile $recoveryMarkerPath
  if ($recoveryMarker.schema -ne 4 -or $recoveryMarker.state -ne 'installed' -or $recoveryMarker.handledBundledVersion -ne $recoveryEntry[0].version) { throw 'Minis recovery seed marker is not schema 4 installed.' }
  $script:RecoverySeeded = $true
  if (-not (Test-Path -LiteralPath $recoveryArchivePath -PathType Leaf)) { throw 'Minis recovery archive was not copied into the Profile.' }
  Assert-ProfileMarkers $patchedManifest $true 'Patched' | Out-Null
  if ((Get-FileSha256 $recoveryArchivePath) -ne (Get-FileSha256 (Join-Path $script:Install ('resources/bundled-plugins/' + $recoveryEntry[0].archive)))) { throw 'Installed recovery archive differs from the packaged archive.' }
  Stop-InstalledDesktop
  Wait-ProfileUnlocked
  Write-Diagnostic 'patched-harness.log' (Get-HarnessLog)
  Remove-StartupFixture
  Write-Evidence $true
  Write-Output ("Windows startup qualification passed. Evidence: {0}" -f $script:Evidence)
  exit 0
} catch {
  $script:Failure = "[$($script:Phase)] $($_.Exception.Message)"
  try { Write-Diagnostic 'failure-harness.log' (Get-HarnessLog) } catch { $script:Failure += "; log capture: $($_.Exception.Message)" }
  try {
    Stop-InstalledDesktop
    Wait-ProfileUnlocked
    Remove-StartupFixture
  } catch { $script:Failure += "; cleanup: $($_.Exception.Message)" }
  try { Write-Diagnostic 'failure.log' $script:Failure } catch { $script:Failure += "; diagnostic write: $($_.Exception.Message)" }
  try { Write-Evidence $false } catch { Write-Warning "Evidence write failed: $($_.Exception.Message)" }
  Write-Error ("Windows startup qualification failed: {0}" -f (Redact $script:Failure))
  exit 1
} finally {
  if ($null -ne $script:PrivateRoot) {
    Write-Warning "Preserved startup fixture after incomplete cleanup: $($script:PrivateRoot)"
  }
}
