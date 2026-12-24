#requires -Version 5.1
<#
.SYNOPSIS
  Isolated install/upgrade/version-probe/rollback selftest for scripts/install.ps1 and scripts/rollback.ps1.
  Never touches the live desktop profile: profile/data/authorized roots are all under a private temp directory,
  and a loopback mock /v1/status server is used to exercise the version probe (no real bridge/session).

.DESCRIPTION
  1) dry-run: explicit roots validated, no file/data-dir changes;
  2) narrow-root policy: home, temp root, and missing roots are rejected before any change;
  3) -Activate (temp profile/data): ACL preflight first, append managed patch block with scoped config,
     copy plugin, wait endpoint (exit 10 since no host reloads the temp profile);
  4) repeat -Activate with identical config: idempotent (no patch/backup rewrite);
  5) upgrade config (-Force): managed block replaced in place with backup, exactly one block, plugin preserved;
  6) version probe success against loopback mock: exit 0, verified source bridgeVersion/controlProtocol;
  7) version probe mismatch (-ExpectedControlProtocol 2): exit 11, no restart/rollback;
  7b) FIELD REGRESSION stale-module probe: installed files contain source version but the running mock still
      reports an older version -> exit 12 RESTART REQUIRED/NOT EFFECTIVE YET, no restart/rollback; after the
      mock reports the source version the same probe returns exit 0;
  8) rollback removes managed block/plugin/endpoint, preserves other patch content and token/preflight/backups;
     repeated rollback is idempotent;
  9) reinstall then rollback again proves the upgrade/rollback cycle is repeatable;
 10) read-only check that the live desktop profile was not touched.

  Also verifies explicit -DenySessionIds/-DenyTitles are written only to the managed config block (empty by
  default; no hardcoded personal IDs) and survive config upgrade.

  No live host, no installed plugin, no real session, no credentials beyond a temp mock token.
#>
[CmdletBinding()]
param(
  [string]$Workspace = ''
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
if ([string]::IsNullOrWhiteSpace($Workspace)) { $Workspace = Split-Path -Parent $PSScriptRoot }

$installScript = Join-Path $Workspace 'scripts\install.ps1'
$rollbackScript = Join-Path $Workspace 'scripts\rollback.ps1'
$mockScript = Join-Path $Workspace 'test\mock-status-server.mjs'
$sourcePlugin = Join-Path $Workspace 'plugin\dsh-dot-bridge.mjs'
foreach ($required in @($installScript, $rollbackScript, $mockScript, $sourcePlugin)) {
  if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "missing $required" }
}
$sourcePluginText = [System.IO.File]::ReadAllText($sourcePlugin)
$sourceVersionMatch = [regex]::Match($sourcePluginText, "BRIDGE_VERSION\s*=\s*'([^']+)'")
if (-not $sourceVersionMatch.Success) { throw 'cannot parse BRIDGE_VERSION from source plugin' }
$sourceBridgeVersion = $sourceVersionMatch.Groups[1].Value
$oldMockVersion = '0.5.0-old-module-mock'
if ($sourceBridgeVersion -eq $oldMockVersion) { throw 'source version unexpectedly equals old mock version' }
$syntheticDenySessionId = 'synthetic-deny-session-0001'
$syntheticDenyTitle = 'Synthetic Deny Title 01'

$pwshPath = (Get-Process -Id $PID).Path
$nodePath = (Get-Command node -ErrorAction Stop).Source
$root = Join-Path $env:TEMP ('dsh-dot-bridge-installtest-' + [guid]::NewGuid().ToString('N'))
$testProfile = Join-Path $root 'profile'
$testData = Join-Path $root 'data'
$testPatch = Join-Path $testProfile 'cordis.patch.yml'
$testPluginDest = Join-Path $testProfile 'plugins\dsh-dot-bridge\index.mjs'
$preflightFile = Join-Path $testData 'acl-preflight.json'
$endpointFile = Join-Path $testData 'endpoint.json'
$tokenFile = Join-Path $testData 'token'
$allowedRoot = Join-Path $root 'allowed'
$workspaceRoot = Join-Path $allowedRoot 'workspace'
$outputRoot = Join-Path $allowedRoot 'output'
$inputRoot = Join-Path $allowedRoot 'input'
$markerStart = '# >>> dsh-dot-bridge managed block: Dot -> live desktop DSH narrow bridge >>>'
$markerEnd = '# <<< dsh-dot-bridge managed block <<<'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$liveProfile = Join-Path $env:USERPROFILE '.dsh\profiles\desktop'
$livePatch = Join-Path $liveProfile 'cordis.patch.yml'
$livePluginDir = Join-Path $liveProfile 'plugins\dsh-dot-bridge'

New-Item -ItemType Directory -Force -Path $testProfile, $workspaceRoot, $outputRoot, $inputRoot | Out-Null
$originalPatch = "# test-only profile patch`n# existing entry`n- id: ui-chat`n  config:`n    enabled: true`n"
[System.IO.File]::WriteAllText($testPatch, $originalPatch, $utf8NoBom)

$script:mockProc = $null

function Invoke-ChildScript {
  param([string]$Script, [string[]]$Arguments)
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $pwshPath -NoProfile -File $Script @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prev
  }
  $text = (($out | ForEach-Object { "$_" }) -join "`n").Trim()
  return [pscustomobject]@{ Code = $code; Text = $text }
}

function Get-PatchHash {
  if (-not (Test-Path -LiteralPath $testPatch -PathType Leaf)) { return '(absent)' }
  return (Get-FileHash -LiteralPath $testPatch -Algorithm SHA256).Hash
}

function Get-BackupCount {
  return @(Get-ChildItem -LiteralPath $testProfile -Filter 'cordis.patch.yml.bak-before-dot-bridge-*' -File -ErrorAction SilentlyContinue).Count
}

function Get-PatchBlockCount([string]$Text) {
  $starts = ([regex]::Matches($Text, [regex]::Escape($markerStart))).Count
  $ends = ([regex]::Matches($Text, [regex]::Escape($markerEnd))).Count
  if ($starts -ne $ends) { throw "managed block markers mismatched: start=$starts end=$ends" }
  return $starts
}

function Assert-Contains([string]$Text, [string]$Needle, [string]$Label) {
  if (-not $Text.Contains($Needle)) {
    throw "$Label missing expected text: $Needle`n--- actual ---`n$Text"
  }
}

function Stop-MockStatus {
  if ($null -ne $script:mockProc) {
    try {
      if (-not $script:mockProc.HasExited) {
        Stop-Process -Id $script:mockProc.Id -Force -ErrorAction SilentlyContinue
        $script:mockProc.WaitForExit(3000) | Out-Null
      }
    } catch { }
    $script:mockProc = $null
  }
}

function Start-MockStatus([int]$ControlProtocol, [string]$BridgeVersion = '') {
  Stop-MockStatus
  if (Test-Path -LiteralPath $endpointFile) { Remove-Item -LiteralPath $endpointFile -Force }
  if ([string]::IsNullOrWhiteSpace($BridgeVersion)) { $BridgeVersion = $sourceBridgeVersion }
  $token = ([guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N'))
  [System.IO.File]::WriteAllText($tokenFile, $token, $utf8NoBom)
  $mockArgs = @(
    '--data-dir', $testData,
    '--control-protocol', "$ControlProtocol",
    '--bridge-version', $BridgeVersion
  )
  $script:mockProc = Start-Process -FilePath $nodePath -ArgumentList (@($mockScript) + $mockArgs) -PassThru -WindowStyle Hidden
  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Date) -lt $deadline) {
    if (Test-Path -LiteralPath $endpointFile -PathType Leaf) { return }
    if ($script:mockProc.HasExited) { throw "mock status server exited early with code $($script:mockProc.ExitCode)" }
    Start-Sleep -Milliseconds 100
  }
  throw 'mock status server did not write endpoint.json in time'
}

$livePatchBefore = if (Test-Path -LiteralPath $livePatch -PathType Leaf) { (Get-FileHash -LiteralPath $livePatch -Algorithm SHA256).Hash } else { '(absent)' }
$livePluginBefore = Test-Path -LiteralPath $livePluginDir

try {
  Write-Host '== install/upgrade/version-probe/rollback staged selftest =='
  Write-Host "workspace    : $Workspace"
  Write-Host "temp root    : $root"
  Write-Host "test profile : $testProfile"
  Write-Host "test data    : $testData"
  Write-Host ''

  # ---- 1) dry-run with scoped roots --------------------------------------
  $patchBeforeDry = Get-PatchHash
  $dry = Invoke-ChildScript -Script $installScript -Arguments @(
    '-ProfileDir', $testProfile, '-DataDir', $testData, '-Workspace', $Workspace,
    '-AllowedWorkspaceRoots', $workspaceRoot, '-AllowedOutputRoots', $outputRoot, '-AllowedInputRoots', $inputRoot,
    '-DenySessionIds', $syntheticDenySessionId, '-DenyTitles', $syntheticDenyTitle,
    '-AllowWorkspaceCreation'
  )
  if ($dry.Code -ne 0) { Write-Host $dry.Text; throw "install.ps1 dry-run failed with exit $($dry.Code)" }
  if ((Get-PatchHash) -ne $patchBeforeDry) { throw 'dry-run modified cordis.patch.yml' }
  if ([System.IO.File]::ReadAllText($testPatch) -ne $originalPatch) { throw 'dry-run changed cordis.patch.yml content' }
  if (Test-Path -LiteralPath $testData) { throw 'dry-run created the data directory' }
  Assert-Contains $dry.Text 'append managed insert block' 'dry-run plan'
  Assert-Contains $dry.Text 'config policy' 'dry-run plan'
  Write-Host '[PASS] dry-run read-only: roots validated, no patch change, no data dir created'

  # ---- 2) narrow-root policy rejections ----------------------------------
  $patchBeforeReject = Get-PatchHash
  $rejectCases = @(
    @{ Label = 'user home'; Root = $env:USERPROFILE; Needle = 'user home' },
    @{ Label = 'temp root'; Root = $env:TEMP; Needle = 'temp directory' },
    @{ Label = 'missing dir'; Root = (Join-Path $root 'does-not-exist'); Needle = 'not found' }
  )
  foreach ($case in $rejectCases) {
    $rejected = Invoke-ChildScript -Script $installScript -Arguments @(
      '-ProfileDir', $testProfile, '-DataDir', $testData, '-Workspace', $Workspace,
      '-AllowedWorkspaceRoots', $case.Root
    )
    if ($rejected.Code -eq 0) { throw "narrow-root rejection did not fail for $($case.Label)" }
    if (-not $rejected.Text.Contains($case.Needle)) { Write-Host $rejected.Text; throw "narrow-root rejection for $($case.Label) did not mention '$($case.Needle)'" }
    if ((Get-PatchHash) -ne $patchBeforeReject) { throw "rejected root ($($case.Label)) changed cordis.patch.yml" }
    if (Test-Path -LiteralPath $testData) { throw "rejected root ($($case.Label)) created the data directory" }
  }
  Write-Host '[PASS] narrow-root rejections: home, temp root, missing dir fail before any change'

  # ---- 3) first activation (no host reload; expect exit 10) --------------
  $activateArgs = @(
    '-ProfileDir', $testProfile, '-DataDir', $testData, '-Workspace', $Workspace,
    '-WaitSeconds', '1',
    '-AllowedWorkspaceRoots', $workspaceRoot, '-AllowedOutputRoots', $outputRoot, '-AllowedInputRoots', $inputRoot,
    '-DenySessionIds', $syntheticDenySessionId, '-DenyTitles', $syntheticDenyTitle,
    '-AllowWorkspaceCreation'
  )
  $first = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $activateArgs)
  if ($first.Code -ne 10) { Write-Host $first.Text; throw "first activation expected exit 10 (endpoint not loaded), got $($first.Code)" }
  $patchAfterFirst = [System.IO.File]::ReadAllText($testPatch)
  if ((Get-PatchBlockCount $patchAfterFirst) -ne 1) { throw 'first activation should write exactly one managed block' }
  Assert-Contains $patchAfterFirst $markerStart 'first activation patch'
  Assert-Contains $patchAfterFirst '        allowedWorkspaceRoots:' 'first activation patch'
  Assert-Contains $patchAfterFirst ("          - '" + $workspaceRoot + "'") 'first activation patch'
  Assert-Contains $patchAfterFirst ("          - '" + $outputRoot + "'") 'first activation patch'
  Assert-Contains $patchAfterFirst ("          - '" + $inputRoot + "'") 'first activation patch'
  Assert-Contains $patchAfterFirst '        allowWorkspaceCreation: true' 'first activation patch'
  Assert-Contains $patchAfterFirst '        denySessionIds:' 'first activation patch deny ids'
  Assert-Contains $patchAfterFirst ("          - '" + $syntheticDenySessionId + "'") 'first activation patch deny ids value'
  Assert-Contains $patchAfterFirst '        denyTitles:' 'first activation patch deny titles'
  Assert-Contains $patchAfterFirst ("          - '" + $syntheticDenyTitle + "'") 'first activation patch deny titles value'
  Assert-Contains $dry.Text 'denySessionIds=1, denyTitles=1' 'dry-run deny plan counts'
  Assert-Contains $patchAfterFirst '- id: ui-chat' 'first activation patch'
  if (-not (Test-Path -LiteralPath $testPluginDest -PathType Leaf)) { throw 'plugin file was not copied' }
  if ((Get-FileHash -LiteralPath $testPluginDest -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $sourcePlugin -Algorithm SHA256).Hash) { throw 'copied plugin hash differs from source' }
  if (-not (Test-Path -LiteralPath $preflightFile -PathType Leaf)) { throw 'ACL preflight file missing' }
  if (Test-Path -LiteralPath $tokenFile) { throw 'activation without a live host must not create token' }
  if (Test-Path -LiteralPath $endpointFile) { throw 'activation without a live host must not create endpoint' }
  if ((Get-BackupCount) -ne 1) { throw "expected 1 patch backup after first activation, got $(Get-BackupCount)" }
  $firstHash = Get-PatchHash
  $firstBackupCount = Get-BackupCount
  Write-Host '[PASS] first activation (temp profile): ACL preflight first, config block appended, plugin copied, exit 10, no token/endpoint'

  # ---- 4) idempotent repeat with identical config ------------------------
  $repeat = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $activateArgs)
  if ($repeat.Code -ne 10) { Write-Host $repeat.Text; throw "repeat activation expected exit 10, got $($repeat.Code)" }
  if ((Get-PatchHash) -ne $firstHash) { throw 'idempotent repeat rewrote cordis.patch.yml' }
  if ((Get-BackupCount) -ne $firstBackupCount) { throw 'idempotent repeat created an extra patch backup' }
  if ((Get-PatchBlockCount ([System.IO.File]::ReadAllText($testPatch))) -ne 1) { throw 'idempotent repeat duplicated managed block' }
  Assert-Contains $repeat.Text 'already present with identical config' 'repeat activation plan'
  Write-Host '[PASS] repeat activation with same config is idempotent: no patch/backup rewrite, one block'

  # ---- 4b) plugin update requires -Force and backs up the old file -------
  $oldPluginText = [System.IO.File]::ReadAllText($testPluginDest)
  [System.IO.File]::WriteAllText($testPluginDest, $oldPluginText + "`n// simulated older staged plugin`n", $utf8NoBom)
  $patchBeforePluginUpdate = Get-PatchHash
  $refusePlugin = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $activateArgs)
  if ($refusePlugin.Code -eq 0) { throw 'plugin difference without -Force should have been refused' }
  Assert-Contains $refusePlugin.Text 'differs from workspace copy' 'plugin upgrade refusal'
  if ((Get-PatchHash) -ne $patchBeforePluginUpdate) { throw 'refused plugin update changed cordis.patch.yml' }
  $refusedHash = (Get-FileHash -LiteralPath $testPluginDest -Algorithm SHA256).Hash
  if ($refusedHash -eq (Get-FileHash -LiteralPath $sourcePlugin -Algorithm SHA256).Hash) { throw 'refused plugin update overwrote the differing plugin' }
  $pluginBackupsBefore = @(Get-ChildItem -LiteralPath $testProfile -Recurse -Filter 'index.mjs.bak-before-dot-bridge-*' -File -ErrorAction SilentlyContinue).Count
  if ($pluginBackupsBefore -ne 0) { throw "unexpected plugin backups before -Force update: $pluginBackupsBefore" }
  $forcePlugin = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate', '-Force') + $activateArgs)
  if ($forcePlugin.Code -ne 10) { Write-Host $forcePlugin.Text; throw "plugin -Force update expected exit 10, got $($forcePlugin.Code)" }
  if ((Get-FileHash -LiteralPath $testPluginDest -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $sourcePlugin -Algorithm SHA256).Hash) { throw '-Force did not install the staged plugin' }
  $pluginBackupsAfter = @(Get-ChildItem -LiteralPath $testProfile -Recurse -Filter 'index.mjs.bak-before-dot-bridge-*' -File -ErrorAction SilentlyContinue)
  if ($pluginBackupsAfter.Count -ne 1) { throw "expected 1 plugin backup after -Force update, got $($pluginBackupsAfter.Count)" }
  if (-not ([System.IO.File]::ReadAllText($pluginBackupsAfter[0].FullName).Contains('simulated older staged plugin'))) { throw 'plugin backup does not preserve the previous file' }
  if ((Get-PatchHash) -ne $patchBeforePluginUpdate) { throw 'plugin-only -Force update rewrote an unchanged patch block' }
  Write-Host '[PASS] plugin upgrade requires -Force, backs up old index.mjs, leaves unchanged patch block untouched'

  # ---- 5) upgrade config in place (temp profile) -------------------------
  $upgradeBaseArgs = @(
    '-ProfileDir', $testProfile, '-DataDir', $testData, '-Workspace', $Workspace,
    '-Force', '-AllowedWorkspaceRoots', $workspaceRoot,
    '-DenySessionIds', $syntheticDenySessionId, '-DenyTitles', $syntheticDenyTitle
  )
  $upgrade = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $upgradeBaseArgs + @('-WaitSeconds', '1'))
  if ($upgrade.Code -ne 10) { Write-Host $upgrade.Text; throw "config upgrade expected exit 10, got $($upgrade.Code)" }
  $patchAfterUpgrade = [System.IO.File]::ReadAllText($testPatch)
  if ((Get-PatchBlockCount $patchAfterUpgrade) -ne 1) { throw 'config upgrade duplicated the managed block' }
  Assert-Contains $patchAfterUpgrade '        allowWorkspaceCreation: false' 'upgrade patch'
  Assert-Contains $patchAfterUpgrade '        allowedOutputRoots: []' 'upgrade patch'
  Assert-Contains $patchAfterUpgrade '        allowedInputRoots: []' 'upgrade patch'
  Assert-Contains $patchAfterUpgrade '        denySessionIds:' 'upgrade patch keeps explicit deny ids'
  Assert-Contains $patchAfterUpgrade ("          - '" + $syntheticDenySessionId + "'") 'upgrade patch deny ids value'
  Assert-Contains $patchAfterUpgrade '        denyTitles:' 'upgrade patch keeps explicit deny titles'
  Assert-Contains $patchAfterUpgrade ("          - '" + $syntheticDenyTitle + "'") 'upgrade patch deny titles value'
  if ($patchAfterUpgrade.Contains(('          - ''' + $outputRoot + ''''))) { throw 'upgrade left stale output root in managed block' }
  Assert-Contains $patchAfterUpgrade '- id: ui-chat' 'upgrade patch'
  if ((Get-BackupCount) -ne 2) { throw "expected 2 patch backups after config upgrade, got $(Get-BackupCount)" }
  if ((Get-FileHash -LiteralPath $testPluginDest -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $sourcePlugin -Algorithm SHA256).Hash) { throw 'config upgrade changed plugin content unexpectedly' }
  $upgradeHash = Get-PatchHash
  Write-Host '[PASS] config upgrade replaces only the managed block (backup, one block, other entries preserved)'

  # ---- 6) version probe success against loopback mock --------------------
  Start-MockStatus -ControlProtocol 1
  $probeOk = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $upgradeBaseArgs + @('-WaitSeconds', '3'))
  Stop-MockStatus
  if ($probeOk.Code -ne 0) { Write-Host $probeOk.Text; throw "version probe success expected exit 0, got $($probeOk.Code)" }
  Assert-Contains $probeOk.Text 'ACTIVE + VERSION VERIFIED' 'version probe success'
  Assert-Contains $probeOk.Text 'controlProtocol=1' 'version probe success'
  Assert-Contains $probeOk.Text ("bridgeVersion=" + $sourceBridgeVersion) 'version probe success'
  if ((Get-PatchHash) -ne $upgradeHash) { throw 'version-probe success run changed cordis.patch.yml' }
  if ((Get-BackupCount) -ne 2) { throw 'version-probe success run created an extra backup' }
  Write-Host '[PASS] version probe success: exit 0, bridgeVersion/controlProtocol/controlEnabled verified via loopback /v1/status'

  # ---- 7) version probe mismatch: no restart, no rollback ----------------
  Start-MockStatus -ControlProtocol 1
  $probeBad = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $upgradeBaseArgs + @('-WaitSeconds', '3', '-ExpectedControlProtocol', '2'))
  Stop-MockStatus
  if ($probeBad.Code -ne 11) { Write-Host $probeBad.Text; throw "version probe mismatch expected exit 11, got $($probeBad.Code)" }
  Assert-Contains $probeBad.Text 'VERSION PROBE FAILED' 'version probe mismatch'
  Assert-Contains $probeBad.Text 'control_protocol_mismatch' 'version probe mismatch'
  Assert-Contains $probeBad.Text 'No restart/rollback was performed' 'version probe mismatch'
  if ((Get-PatchHash) -ne $upgradeHash) { throw 'version-probe mismatch run changed cordis.patch.yml' }
  if ((Get-FileHash -LiteralPath $testPluginDest -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $sourcePlugin -Algorithm SHA256).Hash) { throw 'version-probe mismatch run changed plugin' }
  if (Test-Path -LiteralPath $tokenFile) {
    # Token may remain from the mock setup; it is part of the isolated temp data dir only.
    Write-Host 'note: temp token file remains after mock version-probe test (isolated temp dir)'
  }
  Write-Host '[PASS] version probe mismatch: exit 11, no restart/rollback, patch/plugin unchanged'

  # ---- 7b) FIELD REGRESSION: installed files newer than the running module ----
  Start-MockStatus -ControlProtocol 1 -BridgeVersion $oldMockVersion
  $stale = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $upgradeBaseArgs + @('-WaitSeconds', '3'))
  Stop-MockStatus
  if ($stale.Code -ne 12) { Write-Host $stale.Text; throw "stale running module expected exit 12 (restart required), got $($stale.Code)" }
  Assert-Contains $stale.Text 'RESTART REQUIRED / NOT EFFECTIVE YET' 'stale module probe'
  Assert-Contains $stale.Text ("source bridgeVersion=" + $sourceBridgeVersion) 'stale module probe expected source version'
  Assert-Contains $stale.Text ("currently running module reports bridgeVersion=" + $oldMockVersion) 'stale module probe observed old version'
  Assert-Contains $stale.Text 'No restart/rollback was performed' 'stale module probe no restart'
  if ((Get-PatchHash) -ne $upgradeHash) { throw 'stale-module probe changed cordis.patch.yml' }
  if ((Get-FileHash -LiteralPath $testPluginDest -Algorithm SHA256).Hash -ne (Get-FileHash -LiteralPath $sourcePlugin -Algorithm SHA256).Hash) { throw 'stale-module probe changed plugin' }
  if ((Get-BackupCount) -ne 2) { throw 'stale-module probe created an extra patch backup' }
  Start-MockStatus -ControlProtocol 1
  $afterRestartSim = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $upgradeBaseArgs + @('-WaitSeconds', '3'))
  Stop-MockStatus
  if ($afterRestartSim.Code -ne 0) { Write-Host $afterRestartSim.Text; throw "post-restart simulated probe expected exit 0, got $($afterRestartSim.Code)" }
  Assert-Contains $afterRestartSim.Text ("ACTIVE + VERSION VERIFIED: bridgeVersion=" + $sourceBridgeVersion) 'post-restart simulated probe'
  Write-Host '[PASS] stale running module (older bridgeVersion than installed source): exit 12 RESTART REQUIRED, no restart/rollback/files changed; simulated post-restart probe exit 0'

  # ---- 8) rollback then repeated rollback --------------------------------
  $rollback1 = Invoke-ChildScript -Script $rollbackScript -Arguments @('-ProfileDir', $testProfile, '-DataDir', $testData)
  if ($rollback1.Code -ne 0) { Write-Host $rollback1.Text; throw "rollback failed with exit $($rollback1.Code)" }
  $patchAfterRollback = [System.IO.File]::ReadAllText($testPatch)
  if ($patchAfterRollback.Contains($markerStart)) { throw 'rollback left managed block in cordis.patch.yml' }
  if ($patchAfterRollback.Contains($markerEnd)) { throw 'rollback left managed end marker in cordis.patch.yml' }
  Assert-Contains $patchAfterRollback '- id: ui-chat' 'rollback patch'
  if ($patchAfterRollback.Trim() -ne $originalPatch.Trim()) { throw "rollback did not restore other patch content (got: $patchAfterRollback)" }
  if (Test-Path -LiteralPath $testPluginDest) { throw 'rollback left plugin index.mjs' }
  if (Test-Path -LiteralPath $endpointFile) { throw 'rollback left endpoint.json' }
  if (-not (Test-Path -LiteralPath $tokenFile -PathType Leaf)) { throw 'rollback unexpectedly removed token (should be kept without -PurgeData)' }
  if (-not (Test-Path -LiteralPath $preflightFile -PathType Leaf)) { throw 'rollback unexpectedly removed acl-preflight.json' }
  $rollbackHash = Get-PatchHash
  $rollbackBackupCount = Get-BackupCount
  $rollback2 = Invoke-ChildScript -Script $rollbackScript -Arguments @('-ProfileDir', $testProfile, '-DataDir', $testData)
  if ($rollback2.Code -ne 0) { Write-Host $rollback2.Text; throw "second rollback failed with exit $($rollback2.Code)" }
  if ((Get-PatchHash) -ne $rollbackHash) { throw 'second rollback rewrote an already-clean cordis.patch.yml' }
  if ((Get-BackupCount) -ne $rollbackBackupCount) { throw 'second rollback created an extra patch backup' }
  Assert-Contains $rollback2.Text 'managed block not present' 'second rollback'
  Write-Host '[PASS] rollback removes managed block/plugin/endpoint, preserves other entries/token/preflight; repeated rollback is idempotent'

  # ---- 9) repeatable reinstall + rollback cycle --------------------------
  $reinstall = Invoke-ChildScript -Script $installScript -Arguments (@('-Activate') + $activateArgs)
  if ($reinstall.Code -ne 10) { Write-Host $reinstall.Text; throw "reinstall expected exit 10, got $($reinstall.Code)" }
  $patchAfterReinstall = [System.IO.File]::ReadAllText($testPatch)
  if ((Get-PatchBlockCount $patchAfterReinstall) -ne 1) { throw 'reinstall did not produce exactly one managed block' }
  Assert-Contains $patchAfterReinstall '        allowWorkspaceCreation: true' 'reinstall patch'
  $rollback3 = Invoke-ChildScript -Script $rollbackScript -Arguments @('-ProfileDir', $testProfile, '-DataDir', $testData)
  if ($rollback3.Code -ne 0) { Write-Host $rollback3.Text; throw "reinstall rollback failed with exit $($rollback3.Code)" }
  if ([System.IO.File]::ReadAllText($testPatch).Trim() -ne $originalPatch.Trim()) { throw 'reinstall rollback did not restore other patch content' }
  if (Test-Path -LiteralPath $testPluginDest) { throw 'reinstall rollback left plugin index.mjs' }
  Write-Host '[PASS] reinstall after rollback and rollback again: repeatable upgrade/rollback cycle verified'

  # ---- 10) live desktop profile untouched (read-only) --------------------
  $livePatchAfter = if (Test-Path -LiteralPath $livePatch -PathType Leaf) { (Get-FileHash -LiteralPath $livePatch -Algorithm SHA256).Hash } else { '(absent)' }
  $livePluginAfter = Test-Path -LiteralPath $livePluginDir
  if ($livePatchBefore -ne $livePatchAfter) { throw 'live cordis.patch.yml hash changed during staged test' }
  if ($livePluginBefore -ne $livePluginAfter) { throw 'live plugins/dsh-dot-bridge presence changed during staged test' }
  Write-Host '[PASS] live desktop profile untouched (read-only hash/presence check)'

  Write-Host ''
  Write-Host 'INSTALL/UPGRADE/VERSION/ROLLBACK SELFTEST PASSED (isolated temp profile + loopback mock only; live profile untouched)'
  exit 0
} finally {
  Stop-MockStatus
  $resolvedRoot = [System.IO.Path]::GetFullPath($root)
  $resolvedTmp = [System.IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')
  if ((Split-Path -Parent $resolvedRoot) -eq $resolvedTmp -and (Split-Path -Leaf $resolvedRoot).StartsWith('dsh-dot-bridge-installtest-')) {
    try { Remove-Item -LiteralPath $resolvedRoot -Recurse -Force -ErrorAction SilentlyContinue } catch { }
  } else {
    Write-Warning "refusing cleanup of unexpected temp root: $resolvedRoot"
  }
}
