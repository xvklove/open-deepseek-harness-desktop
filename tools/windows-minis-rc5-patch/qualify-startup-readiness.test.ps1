$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'qualify-startup.ps1'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw ($errors | Out-String) }
$definitions = @($ast.FindAll({ param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-DesktopReady'
}, $false))
if ($definitions.Count -ne 1) { throw 'Expected one startup readiness function.' }
# Load only the pure readiness function, without running the qualification fixture.
. ([scriptblock]::Create($definitions[0].Extent.Text))

$web = '[2026-12-03T07:52:09.903Z] [harness-stdout] [info] dsh web: http://127.0.0.1:55126/?token=fixture'
$client = '[2026-12-03T07:52:10.971Z] [desktop-startup] [info] client ready'
$events = '[2026-12-03T07:52:12.268Z] [desktop-startup] [info] event-dispatch is ready'
$first = '[2026-12-03T07:31:55.432Z] [desktop-startup] [info] First-start bundled plugin preparation committed after normal readiness.'
$upgrade = '[2026-12-03T07:52:15.265Z] [desktop-startup] [info] Bundled preset upgrade committed after normal readiness.'
$ready = @($web, $client, $events)
$cases = @(
  @{ Name = 'first-start commit'; Lines = $ready + $first; Kind = 'first-start'; Expected = $true },
  @{ Name = 'upgrade commit'; Lines = $ready + $upgrade; Kind = 'upgrade'; Expected = $true },
  @{ Name = 'upgrade does not satisfy first start'; Lines = $ready + $upgrade; Kind = 'first-start'; Expected = $false },
  @{ Name = 'first start does not satisfy upgrade'; Lines = $ready + $first; Kind = 'upgrade'; Expected = $false },
  @{ Name = 'readiness before commit'; Lines = $ready; Kind = 'upgrade'; Expected = $false },
  @{ Name = 'missing web readiness'; Lines = @($client, $events, $upgrade); Kind = 'upgrade'; Expected = $false },
  @{ Name = 'missing client readiness'; Lines = @($web, $events, $upgrade); Kind = 'upgrade'; Expected = $false },
  @{ Name = 'missing event readiness'; Lines = @($web, $client, $upgrade); Kind = 'upgrade'; Expected = $false },
  @{ Name = 'commit from another logger'; Lines = $ready + $upgrade.Replace('[desktop-startup]', '[other]'); Kind = 'upgrade'; Expected = $false },
  @{ Name = 'commit with error level'; Lines = $ready + $upgrade.Replace('[info]', '[error]'); Kind = 'upgrade'; Expected = $false }
)
foreach ($case in $cases) {
  $script:FirstStartCommitted = $false
  $actual = Test-DesktopReady ($case.Lines -join "`r`n") $case.Kind
  if ($actual -ne $case.Expected) { throw "Startup readiness failed: $($case.Name)." }
  if ($case.Kind -eq 'upgrade' -and $script:FirstStartCommitted) { throw 'Upgrade readiness mutated the first-start evidence.' }
  Write-Output "PASS $($case.Name)"
}
Write-Output "Startup readiness checks passed: $($cases.Count)."
