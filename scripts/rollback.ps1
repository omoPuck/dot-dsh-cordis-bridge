#requires -Version 5.1
<#
.SYNOPSIS
  回滚 dsh-dot-bridge 的 live 安装（默认只移除本插件与其受管理 patch 块）。

.DESCRIPTION
  做三件事（都不重启/停止桌面 DSH）：
    1. 从 <profile>\cordis.patch.yml 中移除 dsh-dot-bridge 受管理块（其余内容逐字节保留）；
    2. 删除 <profile>\plugins\dsh-dot-bridge\index.mjs（仅本插件文件；目录空则一并删除）；
    3. 删除桥自己的运行态 endpoint.json（token、audit.jsonl、acl-preflight.json、requests.json
       默认保留；-PurgeData 才删整个 data 目录）。

  不触碰任何其它插件、会话日志、受保护会话、DSH 全局设置或凭据文件。

.EXAMPLE
  pwsh -File .\scripts\rollback.ps1
  pwsh -File .\scripts\rollback.ps1 -PurgeData
#>
[CmdletBinding()]
param(
  [string]$ProfileDir = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop'),
  [string]$DataDir = (Join-Path $env:USERPROFILE '.dsh\data\dot-dsh-bridge'),
  [switch]$PurgeData
)

$ErrorActionPreference = 'Stop'

$patchPath = Join-Path $ProfileDir 'cordis.patch.yml'
$pluginDir = Join-Path $ProfileDir 'plugins\dsh-dot-bridge'
$pluginDest = Join-Path $pluginDir 'index.mjs'
$DataDir = [System.IO.Path]::GetFullPath($DataDir)
$endpointFile = Join-Path $DataDir 'endpoint.json'

$markerStart = '# >>> dsh-dot-bridge managed block: Dot -> live desktop DSH narrow bridge >>>'
$markerEnd = '# <<< dsh-dot-bridge managed block <<<'

Write-Host "== dsh-dot-bridge rollback =="
Write-Host "profile dir : $ProfileDir"
Write-Host "patch file  : $patchPath"
Write-Host "data dir    : $DataDir"

if (-not (Test-Path -LiteralPath $ProfileDir -PathType Container)) {
  throw "desktop profile dir not found: $ProfileDir"
}

if (Test-Path -LiteralPath $patchPath -PathType Leaf) {
  $patchText = [System.IO.File]::ReadAllText($patchPath)
  if ($patchText.Contains($markerStart)) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backupPath = "$patchPath.bak-before-rollback-dot-bridge-$stamp"
    Copy-Item -LiteralPath $patchPath -Destination $backupPath -Force
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $pattern = '(?s)\r?\n*# >>> dsh-dot-bridge managed block[^\r\n]*\r?\n.*?# <<< dsh-dot-bridge managed block <<<[^\r\n]*\r?\n*'
    $newText = [regex]::Replace($patchText, $pattern, "`n")
    $newText = $newText.TrimEnd() + "`n"
    [System.IO.File]::WriteAllText($patchPath, $newText, $utf8NoBom)
    Write-Host "removed managed block from $patchPath (backup: $backupPath)"
  } else {
    Write-Host 'managed block not present; cordis.patch.yml unchanged'
  }
} else {
  Write-Host 'cordis.patch.yml not found; skipped'
}

if (Test-Path -LiteralPath $pluginDest -PathType Leaf) {
  Remove-Item -LiteralPath $pluginDest -Force
  Write-Host "removed $pluginDest"
} else {
  Write-Host "plugin file not present: $pluginDest"
}
if (Test-Path -LiteralPath $pluginDir -PathType Container) {
  $remaining = @(Get-ChildItem -LiteralPath $pluginDir -Force -ErrorAction SilentlyContinue)
  if ($remaining.Count -eq 0) {
    Remove-Item -LiteralPath $pluginDir -Force
    Write-Host "removed empty plugin dir: $pluginDir"
  } else {
    Write-Host "left non-empty plugin dir untouched: $pluginDir"
  }
}

if ($PurgeData) {
  if (Test-Path -LiteralPath $DataDir -PathType Container) {
    Remove-Item -LiteralPath $DataDir -Recurse -Force
    Write-Host "removed bridge data dir: $DataDir"
  } else {
    Write-Host "bridge data dir not present: $DataDir"
  }
} else {
  if (Test-Path -LiteralPath $endpointFile -PathType Leaf) {
    Remove-Item -LiteralPath $endpointFile -Force
    Write-Host "removed $endpointFile"
  } else {
    Write-Host "endpoint file not present: $endpointFile"
  }
  Write-Host "kept token/audit/requests/preflight in $DataDir (use -PurgeData to remove them)"
}

Write-Host ''
Write-Host 'Files rolled back. No running desktop DSH process was stopped or restarted.'
Write-Host 'NOT EFFECTIVE UNTIL THE HOST RELOADS/RESTARTS: the already-loaded old/new module can remain in memory even after index.mjs is removed or restored.'
Write-Host 'Rollback safety: endpoint.json is removed, so clients fail closed (BRIDGE_NOT_ACTIVE) even if a stale module is still listening on a loopback port; a new host load cannot start without the preflight/token files kept in the data dir.'
Write-Host 'Owner procedure: explicitly restart/reload the desktop DSH at a safe time, then verify the endpoint is absent (or the expected restored version after reinstall) before treating rollback as fully effective.'
