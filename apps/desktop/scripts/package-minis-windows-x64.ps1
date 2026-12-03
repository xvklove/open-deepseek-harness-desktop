[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$expectedVersion = '0.2.2-rc.5'
$expectedNodeVersion = 'v24.22.1'
$expectedPnpmVersion = '11.28.5'
$requiredBase = 'origin/integrate/minis-rc.5-mac-x64'
$previousDirectory = Get-Location

function Invoke-Checked {
  param(
    [Parameter(Mandatory = $true)] [string] $Command,
    [Parameter(Mandatory = $true)] [string[]] $Arguments
  )

  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$Command $($Arguments -join ' ') exited with code $LASTEXITCODE."
  }
}

try {
  Set-Location -LiteralPath $repositoryRoot

  foreach ($command in @('git', 'node', 'pnpm')) {
    if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
      throw "Required command is missing from PATH: $command"
    }
  }

  $rootManifest = Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json
  $desktopManifest = Get-Content -LiteralPath 'apps/desktop/package.json' -Raw | ConvertFrom-Json
  if ($rootManifest.version -cne $expectedVersion -or $desktopManifest.version -cne $expectedVersion) {
    throw "Expected root and Desktop version $expectedVersion."
  }
  if ($rootManifest.packageManager -cne "pnpm@$expectedPnpmVersion") {
    throw "Expected packageManager pnpm@$expectedPnpmVersion."
  }

  $runtime = (& node -p 'JSON.stringify({platform:process.platform,arch:process.arch,version:process.version})').Trim()
  if ($LASTEXITCODE -ne 0) { throw 'Could not inspect the Node runtime.' }
  $runtimeInfo = $runtime | ConvertFrom-Json
  if ($runtimeInfo.platform -cne 'win32' -or $runtimeInfo.arch -cne 'x64') {
    throw "Windows runtime preparation requires native win32-x64 Node; received $($runtimeInfo.platform)-$($runtimeInfo.arch)."
  }
  if ($runtimeInfo.version -cne $expectedNodeVersion) {
    throw "Expected Node $expectedNodeVersion; received $($runtimeInfo.version)."
  }

  $pnpmVersion = (& pnpm --version).Trim()
  if ($LASTEXITCODE -ne 0 -or $pnpmVersion -cne $expectedPnpmVersion) {
    throw "Expected pnpm $expectedPnpmVersion; received $pnpmVersion."
  }

  & git merge-base --is-ancestor $requiredBase HEAD
  if ($LASTEXITCODE -ne 0) { throw "HEAD must descend from rc.5 base $requiredBase." }

  if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP) -or -not (Test-Path -LiteralPath $env:RUNNER_TEMP -PathType Container)) {
    throw 'Windows package qualification requires an existing RUNNER_TEMP directory.'
  }

  $env:DSH_TELEMETRY_DISABLED = '1'
  $env:DSH_BUNDLED_PLUGINS_REFRESH = '0'
  $env:PNPM_CONFIG_REGISTRY = 'https://registry.npmjs.org'
  $env:NO_PROXY = '127.0.0.1,localhost,::1'

  Invoke-Checked 'pnpm' @('install', '--frozen-lockfile')
  Invoke-Checked 'pnpm' @('run', 'build:native-system')
  Invoke-Checked 'pnpm' @(
    'exec', 'vitest', 'run',
    'packages/core/agent-loop/tests/loop.spec.ts',
    'packages/llm/llm-pi-ai/tests/adapter.spec.ts',
    'packages/llm/llm-pi-ai/tests/discovery.spec.ts',
    'packages/llm/llm-pi-ai/tests/request-headers.spec.ts',
    'packages/llm/llm-pi-ai/tests/loader-composition.spec.ts'
  )
  Invoke-Checked 'pnpm' @('run', 'verify:desktop:external-tools')
  Invoke-Checked 'pnpm' @('run', 'verify:desktop:bundled-plugin-snapshot')
  $manifestCheck = 'const fs=require("node:fs"); const pkg=JSON.parse(fs.readFileSync("apps/desktop/plugins/minis-turn-recovery/package.json","utf8")); const manifest=JSON.parse(fs.readFileSync("apps/desktop/bundled-plugins/manifest.json","utf8")); const entry=manifest.plugins.find(item=>item.packageName===pkg.name&&item.version===pkg.version); if(!entry||!entry.archive||!entry.integrity?.startsWith("sha512-")||!fs.existsSync(`apps/desktop/bundled-plugins/${entry.archive}`)) throw new Error("Minis recovery archive is absent from the integrity-pinned bundled-plugin snapshot");'
  Invoke-Checked 'node' @('-e', $manifestCheck)
  Invoke-Checked 'node' @('apps/desktop/scripts/desktop-smoke.mjs', 'contracts', 'windows-x64')

  Invoke-Checked 'pnpm' @('run', 'package:desktop:win:x64')
  $artifactRoot = Join-Path $repositoryRoot '.artifacts'
  $packagedResources = Join-Path $artifactRoot 'desktop-windows/win-unpacked/resources'
  $packagedHarness = Join-Path $packagedResources 'harness'
  $packagedNode = Join-Path $packagedResources 'runtime/win32-x64/node.exe'
  foreach ($path in @($packagedHarness, $packagedNode)) {
    if (-not (Test-Path -LiteralPath $path)) { throw "Packaged runtime test input is missing: $path" }
  }
  $originalDshInstallDir = $env:DSH_INSTALL_DIR
  $originalDshNodeExecutable = $env:DSH_NODE_EXECUTABLE
  try {
    $env:DSH_INSTALL_DIR = $packagedHarness
    $env:DSH_NODE_EXECUTABLE = $packagedNode
    Invoke-Checked $packagedNode @(
      '--test',
      'apps/desktop/plugins/minis-turn-recovery/test.mjs',
      'apps/desktop/plugins/minis-turn-recovery/runtime.test.mjs'
    )
  } finally {
    $env:DSH_INSTALL_DIR = $originalDshInstallDir
    $env:DSH_NODE_EXECUTABLE = $originalDshNodeExecutable
  }

  Invoke-Checked 'pnpm' @('run', 'build:check')
  Invoke-Checked 'node' @('apps/desktop/scripts/desktop-smoke.mjs', 'unpacked', 'windows-x64')
  Invoke-Checked 'node' @('apps/desktop/scripts/smoke-windows-zip.mjs')

  $artifactRoot = Join-Path $repositoryRoot '.artifacts'
  $snapshotSource = Join-Path $repositoryRoot 'apps/desktop/bundled-plugins'
  $snapshotDestination = Join-Path $artifactRoot 'bundled-plugin-snapshot'
  if (Test-Path -LiteralPath $snapshotDestination) {
    Remove-Item -LiteralPath $snapshotDestination -Recurse -Force
  }
  New-Item -ItemType Directory -Path $snapshotDestination -Force | Out-Null
  Get-ChildItem -LiteralPath $snapshotSource -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $snapshotDestination -Recurse -Force
  }

  $installer = Join-Path $artifactRoot 'desktop-windows/DeepSeek-Harness-windows-x64.exe'
  $candidate = Join-Path $artifactRoot 'desktop-windows/windows-package-candidate.json'
  Invoke-Checked 'node' @(
    'apps/desktop/scripts/windows-package-candidate.mjs', 'create', $repositoryRoot,
    $installer, $snapshotDestination, $candidate
  )

  $originalTemp = $env:TEMP
  $originalTmp = $env:TMP
  try {
    $env:TEMP = $env:RUNNER_TEMP
    $env:TMP = $env:RUNNER_TEMP
    Invoke-Checked 'node' @('apps/desktop/scripts/desktop-smoke.mjs', 'package', 'windows-x64')
  } finally {
    $env:TEMP = $originalTemp
    $env:TMP = $originalTmp
  }

  Invoke-Checked 'node' @(
    'apps/desktop/scripts/report-package-sizes.mjs',
    (Join-Path $artifactRoot 'desktop-windows/DeepSeek-Harness-windows-x64.exe'),
    (Join-Path $artifactRoot 'desktop-windows/DeepSeek-Harness-windows-x64.zip')
  )
} finally {
  Set-Location -LiteralPath $previousDirectory
}
