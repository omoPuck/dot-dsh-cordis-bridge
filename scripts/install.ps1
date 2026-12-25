#requires -Version 5.1
<#
.SYNOPSIS
  Preview a manual deployment. For one authorized project use quick-install.ps1.
.DESCRIPTION
  Manual activation requires -Activate and explicit roots. Preserve all prior grants and
  deny lists on upgrade. -Force replaces a changed plugin after backup. A manual profile
  without sessionScopeId does not automatically protect existing sessions.
  ACL verification precedes activation. No process is stopped or restarted.
  Exit 10 or 12 means activation is pending. On exit 11 a manual deployment remains
  in place. The quick entry reverts only its own changes. See docs/INSTALL.en.md.
.EXAMPLE
  pwsh -File .\scripts\install.ps1 -AllowedWorkspaceRoots 'D:\projects\my-workspace'
  pwsh -File .\scripts\install.ps1 -Activate -AllowedWorkspaceRoots 'D:\projects\my-workspace' -AllowedOutputRoots 'D:\projects\my-workspace\out' -DenySessionIds '<session-id-to-protect>' -DenyTitles '<exact-title-to-protect>'
  pwsh -File .\scripts\install.ps1 -Activate -Force -AllowedWorkspaceRoots 'D:\projects\my-workspace'
  # After exit 12: explicitly restart DSH at a safe time, then re-run the same -Activate command to probe/verify.
#>
[CmdletBinding()]
param(
  [switch]$Activate,
  [switch]$Force,
  [string]$QuickNode = '',
  [string]$ProfileDir = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop'),
  [string]$DataDir = (Join-Path $env:USERPROFILE '.dsh\data\dot-dsh-bridge'),
  [string]$Workspace = '',
  [int]$WaitSeconds = 15,
  [string[]]$AllowedWorkspaceRoots = @(),
  [string[]]$AllowedOutputRoots = @(),
  [string[]]$AllowedInputRoots = @(),
  [string[]]$DenySessionIds = @(),
  [string[]]$DenyTitles = @(),
  [switch]$AllowWorkspaceCreation,
  [int]$ExpectedControlProtocol = 1,
  [string]$ExpectedBridgeVersion = ''
)

$ErrorActionPreference = 'Stop'
$quick = $QuickNode -ne ''
$scopeId = ''
if ([string]::IsNullOrWhiteSpace($Workspace)) { $Workspace = Split-Path -Parent $PSScriptRoot }

$sourcePlugin = Join-Path $Workspace 'plugin\dsh-dot-bridge.mjs'
$patchPath = Join-Path $ProfileDir 'cordis.patch.yml'
$pluginDir = Join-Path $ProfileDir 'plugins\dsh-dot-bridge'
$pluginDest = Join-Path $pluginDir 'index.mjs'
$DataDir = [System.IO.Path]::GetFullPath($DataDir)
$endpointFile = Join-Path $DataDir 'endpoint.json'
$preflightFile = Join-Path $DataDir 'acl-preflight.json'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$markerStart = '# >>> dsh-dot-bridge managed block: Dot -> live desktop DSH narrow bridge >>>'
$markerEnd = '# <<< dsh-dot-bridge managed block <<<'
$managedPattern = '(?s)# >>> dsh-dot-bridge managed block[^\r\n]*\r?\n.*?# <<< dsh-dot-bridge managed block <<<[^\r\n]*'

function Write-Section([string]$Title) {
  Write-Host ''
  Write-Host "== $Title =="
}

function Get-IcaclsPath {
  $candidate = Join-Path $env:SystemRoot 'System32\icacls.exe'
  if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
  return 'icacls'
}

# 在受限环境下直接重定向原生 stderr 可能触发 NativeCommandError；这里临时降级并显式返回退出码。
function Invoke-Icacls {
  param([string[]]$Arguments)
  $icacls = Get-IcaclsPath
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $output = & $icacls @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previous
  }
  $text = (($output | ForEach-Object { "$_" }) -join "`n").Trim()
  return [pscustomobject]@{ Code = $code; Text = $text }
}

function Assert-RealDirectory([string]$Path, [string]$Label) {
  if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
  }
  $item = Get-Item -LiteralPath $Path -Force
  if (-not $item.PSIsContainer) { throw "$Label is not a directory: $Path" }
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "$Label must not be a symlink/reparse point: $Path"
  }
  $full = [System.IO.Path]::GetFullPath($item.FullName)
  if ($full.TrimEnd('\') -ne [System.IO.Path]::GetFullPath($Path).TrimEnd('\')) {
    throw "$Label path is not canonical: $Path"
  }
  return $item.FullName
}

function Resolve-AuthorizedRoots {
  param([string[]]$Roots, [string]$Label)
  $list = New-Object System.Collections.Generic.List[string]
  foreach ($raw in @($Roots)) {
    if ($null -eq $raw) { continue }
    $trim = ([string]$raw).Trim()
    if ($trim -eq '') { throw "$Label root must not be empty" }
    if ([regex]::IsMatch($trim, '[\x00-\x1F]')) { throw "$Label root contains control characters" }
    $full = [System.IO.Path]::GetFullPath($trim)
    # Trimming the separator first turns a drive root into a drive-relative path.
    if ($full.TrimEnd('\') -eq [IO.Path]::GetPathRoot($full).TrimEnd('\')) {
      throw "$Label root must not be a filesystem/drive root"
    }
    if (-not (Test-Path -LiteralPath $full -PathType Container)) {
      throw "$Label root not found or not a directory: $full"
    }
    $item = Get-Item -LiteralPath $full -Force
    if (-not $item.PSIsContainer) { throw "$Label root is not a directory: $full" }
    Assert-NoReparseComponents -Path $full -Label $Label
    $canonical = [System.IO.Path]::GetFullPath($item.FullName).TrimEnd('\')
    Assert-NarrowAuthorizedRoot -Path $canonical -Label $Label
    if (-not $list.Contains($canonical)) { $list.Add($canonical) }
  }
  return @($list.ToArray())
}

function Assert-NoReparseComponents {
  param([string]$Path, [string]$Label)
  $current = [System.IO.Path]::GetFullPath($Path)
  while ($current -ne '') {
    $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "$Label path contains a symlink/reparse point: $current"
    }
    $parent = [System.IO.Path]::GetDirectoryName($current)
    if ([string]::IsNullOrEmpty($parent) -or $parent -eq $current) { break }
    $current = $parent
  }
}

function Test-PathWithinOrEqual {
  param([string]$Child, [string]$Parent)
  $c = [System.IO.Path]::GetFullPath($Child).TrimEnd('\')
  $p = [System.IO.Path]::GetFullPath($Parent).TrimEnd('\')
  if ($c.Equals($p, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  return $c.StartsWith($p + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

function Assert-NarrowAuthorizedRoot {
  param([string]$Path, [string]$Label)
  $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
  $driveRoot = [System.IO.Path]::GetPathRoot($full)
  if (-not [string]::IsNullOrEmpty($driveRoot)) {
    $dr = [System.IO.Path]::GetFullPath($driveRoot).TrimEnd('\')
    if ($full.Equals($dr, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "$Label root must not be a filesystem/drive root: $full"
    }
  }
  $homeDir = $env:USERPROFILE
  $tempDir = [System.IO.Path]::GetTempPath()
  $dshDir = if (-not [string]::IsNullOrEmpty($homeDir)) { Join-Path $homeDir '.dsh' } else { '' }
  if (-not [string]::IsNullOrEmpty($homeDir)) {
    $homeFull = [System.IO.Path]::GetFullPath($homeDir).TrimEnd('\')
    if ($full.Equals($homeFull, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "$Label root must not be the user home directory: $full"
    }
    if ($homeFull.StartsWith($full + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "$Label root is too broad (contains the user home directory): $full"
    }
    if (-not [string]::IsNullOrEmpty($dshDir)) {
      $dshFull = [System.IO.Path]::GetFullPath($dshDir).TrimEnd('\')
      if (Test-PathWithinOrEqual -Child $full -Parent $dshFull) {
        throw "$Label root must not be inside the DSH profile/data directory: $full"
      }
    }
  }
  $insideTemp = $false
  if (-not [string]::IsNullOrEmpty($tempDir)) {
    $tempFull = [System.IO.Path]::GetFullPath($tempDir).TrimEnd('\')
    if ($full.Equals($tempFull, [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "$Label root must not be the temp directory: $full"
    }
    if ($tempFull.StartsWith($full + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
      throw "$Label root is too broad (contains the temp directory): $full"
    }
    $insideTemp = Test-PathWithinOrEqual -Child $full -Parent $tempFull
  }
  $systemRoots = @($env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData)
  foreach ($systemRoot in $systemRoots) {
    if ([string]::IsNullOrEmpty($systemRoot)) { continue }
    $sysFull = [System.IO.Path]::GetFullPath($systemRoot).TrimEnd('\')
    if (Test-PathWithinOrEqual -Child $full -Parent $sysFull) {
      throw "$Label root must not be inside a system directory: $full"
    }
  }
  if (-not $insideTemp) {
    $appDataRoots = @($env:LOCALAPPDATA, $env:APPDATA)
    foreach ($appDataRoot in $appDataRoots) {
      if ([string]::IsNullOrEmpty($appDataRoot)) { continue }
      $appFull = [System.IO.Path]::GetFullPath($appDataRoot).TrimEnd('\')
      if (Test-PathWithinOrEqual -Child $full -Parent $appFull) {
        throw "$Label root must not be inside AppData: $full"
      }
    }
  }
}

function ConvertTo-YamlSingleQuoted {
  param([string]$Value)
  if ([regex]::IsMatch($Value, '[\x00-\x1F]')) { throw 'authorized root contains control/newline characters and cannot be emitted as YAML' }
  return "'" + ($Value -replace "'", "''") + "'"
}

function Resolve-DenyList {
  param([string[]]$Values, [string]$Label)
  $list = New-Object System.Collections.Generic.List[string]
  foreach ($raw in @($Values)) {
    if ($null -eq $raw) { continue }
    $trim = ([string]$raw).Trim()
    if ($trim -eq '') { continue }
    if ($trim.Length -gt 500) { throw "$Label entry must be at most 500 characters" }
    if ([regex]::IsMatch($trim, '[\x00-\x1F\x7F]')) { throw "$Label entry contains control characters" }
    if (-not $list.Contains($trim)) { $list.Add($trim) }
  }
  return @($list.ToArray())
}

function New-ManagedPatchBlock {
  param(
    [string[]]$WorkspaceRoots,
    [string[]]$OutputRoots,
    [string[]]$InputRoots,
    [string[]]$DenySessionIds,
    [string[]]$DenyTitles,
    [bool]$CreateWorkspace
  )
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add($markerStart)
  $lines.Add('- insert:')
  $lines.Add('    - id: dsh-dot-bridge')
  $lines.Add('      name: ./plugins/dsh-dot-bridge/index.mjs')
  $lines.Add('      config:')
  if ($quick) {
    $lines.Add('        sessionScopeId: ' + (ConvertTo-YamlSingleQuoted $scopeId))
    $lines.Add('        dataDir: ' + (ConvertTo-YamlSingleQuoted $DataDir))
  }
  $groups = @(
    @{ Key = 'allowedWorkspaceRoots'; Values = $WorkspaceRoots },
    @{ Key = 'allowedOutputRoots'; Values = $OutputRoots },
    @{ Key = 'allowedInputRoots'; Values = $InputRoots },
    @{ Key = 'denySessionIds'; Values = $DenySessionIds },
    @{ Key = 'denyTitles'; Values = $DenyTitles }
  )
  foreach ($group in $groups) {
    $values = @($group.Values)
    if ($values.Count -eq 0) {
      $lines.Add('        ' + $group.Key + ': []')
    } else {
      $lines.Add('        ' + $group.Key + ':')
      foreach ($value in $values) {
        $lines.Add('          - ' + (ConvertTo-YamlSingleQuoted ([string]$value)))
      }
    }
  }
  $lines.Add('        allowWorkspaceCreation: ' + $(if ($CreateWorkspace) { 'true' } else { 'false' }))
  $lines.Add($markerEnd)
  return ($lines.ToArray() -join "`n")
}

function New-BackupPath {
  param([string]$Path, [string]$Label)
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
  $candidate = "$Path.bak-$Label-$stamp"
  $n = 1
  while (Test-Path -LiteralPath $candidate) {
    $candidate = "$Path.bak-$Label-$stamp-$n"
    $n += 1
  }
  return $candidate
}

function Invoke-DataDirAclPreflight {
  $resolvedDataDir = Assert-RealDirectory $DataDir 'data directory'

  $userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ([string]::IsNullOrWhiteSpace($userSid)) { throw 'cannot determine current user SID' }
  $allowedSids = @($userSid, 'S-1-5-18', 'S-1-5-32-544')

  Write-Host "data dir           : $resolvedDataDir"
  Write-Host 'allowed ACL SIDs   : current user, S-1-5-18 (SYSTEM), S-1-5-32-544 (Administrators)'

  # Never reset a populated directory to inherited permissions, even briefly.
  $verifyOnly = $quick -and (Test-Path -LiteralPath $preflightFile -PathType Leaf)
  $grantArgs = @(
    $resolvedDataDir, '/inheritance:r', '/grant:r',
    "*${userSid}:(OI)(CI)F",
    '*S-1-5-18:(OI)(CI)F',
    '*S-1-5-32-544:(OI)(CI)F'
  )
  if (!$verifyOnly) {
    $grant = Invoke-Icacls $grantArgs
    if ($grant.Code -ne 0) {
      throw "icacls /inheritance:r /grant:r failed (exit $($grant.Code)); refusing to modify live config: $($grant.Text)"
    }
  }

  $acl = Get-Acl -LiteralPath $resolvedDataDir
  if (-not $acl.AreAccessRulesProtected) {
    throw 'data directory ACL inheritance is still enabled; refusing to continue'
  }
  $entries = New-Object System.Collections.Generic.List[object]
  $seen = @{}
  foreach ($rule in $acl.Access) {
    $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    if ($allowedSids -notcontains $sid) {
      throw "data directory ACL contains unintended principal $sid; refusing to continue"
    }
    if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
      throw "data directory ACL contains a non-Allow entry for $sid; refusing to continue"
    }
    if ($rule.IsInherited -or [int]$rule.InheritanceFlags -ne 3 -or [int]$rule.PropagationFlags -ne 0) {
      throw "data directory ACL must explicitly cover files and subdirectories"
    }
    $rights = $rule.FileSystemRights.ToString()
    if ($rights -notmatch 'FullControl') {
      throw "data directory ACL entry for $sid is not FullControl ($rights); refusing to continue"
    }
    $entries.Add([pscustomobject]@{
      sid = $sid
      access = 'Allow'
      inherited = $false
      rights = 'FullControl'
    })
    $seen[$sid] = $true
  }
  foreach ($required in $allowedSids) {
    if (-not $seen.ContainsKey($required)) {
      throw "data directory ACL is missing required principal $required; refusing to continue"
    }
  }

  if ($verifyOnly) {
    $prior = Get-Content -LiteralPath $preflightFile -Raw | ConvertFrom-Json
    if ($prior.schema -ne 1 -or $prior.bridge -ne 'dsh-dot-bridge' -or $prior.currentUserSid -ne $userSid -or
        $prior.dataDir -ne $resolvedDataDir -or $prior.inheritanceDisabled -isnot [bool] -or !$prior.inheritanceDisabled -or
        $prior.entries.Count -ne 3 -or (Compare-Object $allowedSids @($prior.entries.sid)) -or
        @($prior.entries | Where-Object { $_.access -ne 'Allow' -or $_.inherited -ne $false -or $_.rights -ne 'FullControl' }).Count) {
      throw 'Existing ACL preflight does not match this directory or user.'
    }
    return [pscustomobject]@{ DataDir = $resolvedDataDir; PreflightFile = $preflightFile }
  }
  $preflight = [pscustomobject]@{
    schema = 1
    bridge = 'dsh-dot-bridge'
    dataDir = $resolvedDataDir
    currentUserSid = $userSid
    inheritanceDisabled = $true
    entries = @($entries.ToArray())
    verifiedAt = (Get-Date).ToString('o')
    installer = 'scripts/install.ps1'
  }
  $tmpPreflight = Join-Path $resolvedDataDir ("acl-preflight.json.tmp-" + [guid]::NewGuid().ToString('N'))
  try {
    [System.IO.File]::WriteAllText($tmpPreflight, ($preflight | ConvertTo-Json -Depth 8) + "`n", $utf8NoBom)
    [System.IO.File]::Copy($tmpPreflight, $preflightFile, $true)
  } finally {
    if (Test-Path -LiteralPath $tmpPreflight) {
      Remove-Item -LiteralPath $tmpPreflight -Force -ErrorAction SilentlyContinue
    }
  }
  if (-not (Test-Path -LiteralPath $preflightFile -PathType Leaf)) {
    throw "failed to write ACL preflight attestation: $preflightFile"
  }
  Write-Host "ACL preflight OK   : $preflightFile (3 allowed SIDs, inheritance disabled, FullControl)"
  return [pscustomobject]@{ DataDir = $resolvedDataDir; PreflightFile = $preflightFile; UserSid = $userSid }
}

function Invoke-LocalSkillInstall {
  # Node may parse proxy URLs and print them before the first line of application code.
  $info = [Diagnostics.ProcessStartInfo]::new($QuickNode)
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  foreach ($key in 'HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','NODE_USE_ENV_PROXY') {
    [void]$info.Environment.Remove($key)
  }
  foreach ($arg in @((Join-Path $PSScriptRoot 'skill-install.mjs'),'ensure','--skill-root',$skillRoot)) {
    $info.ArgumentList.Add($arg)
  }
  $child = [Diagnostics.Process]::Start($info)
  try {
    $stderr = $child.StandardError.ReadToEndAsync()
    $json = $child.StandardOutput.ReadToEnd()
    $child.WaitForExit()
    if (!$json) { throw 'The local Node process could not start the Skill installer. Check Node settings.' }
    $reply = $json | ConvertFrom-Json
    if ($child.ExitCode -ne 0 -or $reply.ok -ne $true) {
      throw "Skill refused ($($reply.error.code)). Preserve existing files and review docs/INSTALL.md."
    }
    return $reply
  } finally {
    $child.Dispose()
  }
}

function Invoke-BridgeVersionProbe {
  param(
    [string]$EndpointFilePath,
    [string]$DataDirectory,
    [int]$ExpectedControlProtocolValue,
    [string]$ExpectedBridgeVersionValue
  )
  $result = [ordered]@{
    Ok = $false
    Reason = 'unknown'
    BridgeVersion = $null
    ControlProtocol = $null
    ControlEnabled = $null
    Bridge = $null
  }
  if (-not (Test-Path -LiteralPath $EndpointFilePath -PathType Leaf)) {
    $result.Reason = 'endpoint_missing'
    return [pscustomobject]$result
  }
  try {
    $endpoint = Get-Content -LiteralPath $EndpointFilePath -Raw -ErrorAction Stop | ConvertFrom-Json
  } catch {
    $result.Reason = 'endpoint_invalid'
    return [pscustomobject]$result
  }
  if ($null -eq $endpoint -or [string]$endpoint.host -ne '127.0.0.1') {
    $result.Reason = 'endpoint_host_invalid'
    return [pscustomobject]$result
  }
  $port = 0
  if (-not [int]::TryParse([string]$endpoint.port, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
    $result.Reason = 'endpoint_port_invalid'
    return [pscustomobject]$result
  }
  $tokenFile = Join-Path $DataDirectory 'token'
  if (-not (Test-Path -LiteralPath $tokenFile -PathType Leaf)) {
    $result.Reason = 'token_missing'
    return [pscustomobject]$result
  }
  try {
    $tokenItem = Get-Item -LiteralPath $tokenFile -Force
    if (($tokenItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      $result.Reason = 'token_unsafe'
      return [pscustomobject]$result
    }
    $token = [System.IO.File]::ReadAllText($tokenFile).Trim()
  } catch {
    $result.Reason = 'token_unreadable'
    return [pscustomobject]$result
  }
  if ($token -eq '') {
    $result.Reason = 'token_empty'
    return [pscustomobject]$result
  }

  $uri = "http://127.0.0.1:$port/v1/status"
  $request = $null
  $response = $null
  try {
    $request = [System.Net.HttpWebRequest]::Create($uri)
    $request.Proxy = $null
    $request.Method = 'POST'
    $request.ContentType = 'application/json'
    $request.Accept = 'application/json'
    $request.Timeout = 5000
    $request.ReadWriteTimeout = 5000
    $request.AllowAutoRedirect = $false
    $request.Host = "127.0.0.1:$port"
    $request.Headers.Add('Authorization', "Bearer $token")
    $payload = [System.Text.Encoding]::UTF8.GetBytes('{}')
    $request.ContentLength = $payload.Length
    $stream = $request.GetRequestStream()
    try { $stream.Write($payload, 0, $payload.Length) } finally { $stream.Dispose() }
    $response = $request.GetResponse()
    $reader = New-Object System.IO.StreamReader($response.GetResponseStream(), [System.Text.Encoding]::UTF8)
    try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
  } catch [System.Net.WebException] {
    $webResponse = $_.Exception.Response
    if ($null -ne $webResponse) {
      try { $result.Reason = 'http_' + [int]$webResponse.StatusCode } catch { $result.Reason = 'http_error' }
      try { $webResponse.Close() } catch { }
    } elseif ($null -ne $_.Exception.Status) {
      $result.Reason = 'request_' + ([string]$_.Exception.Status).ToLowerInvariant()
    } else {
      $result.Reason = 'request_failed'
    }
    return [pscustomobject]$result
  } catch {
    $result.Reason = 'request_failed'
    return [pscustomobject]$result
  } finally {
    if ($null -ne $response) { try { $response.Close() } catch { } }
  }

  try {
    $json = $body | ConvertFrom-Json
  } catch {
    $result.Reason = 'response_not_json'
    return [pscustomobject]$result
  }
  if ($null -eq $json -or $json.ok -isnot [bool] -or !$json.ok -or $null -eq $json.value) {
    $result.Reason = 'status_not_ok'
    return [pscustomobject]$result
  }
  $value = $json.value
  $result.Bridge = [string]$value.bridge
  $result.BridgeVersion = if ($null -ne $value.bridgeVersion) { [string]$value.bridgeVersion } else { $null }
  $result.ControlProtocol = if ($null -ne $value.controlProtocol) { [string]$value.controlProtocol } else { $null }
  $result.ControlEnabled = $value.controlEnabled
  if ($value.bridge -ne 'dsh-dot-bridge') { $result.Reason = 'bridge_identity_mismatch'; return [pscustomobject]$result }
  $cp = 0
  $cpParsed = $false
  if ($null -ne $value.controlProtocol) { $cpParsed = [int]::TryParse([string]$value.controlProtocol, [ref]$cp) }
  if (-not $cpParsed -or $cp -lt $ExpectedControlProtocolValue) {
    $result.Reason = 'control_protocol_mismatch'
    return [pscustomobject]$result
  }
  if ($value.controlEnabled -isnot [bool] -or !$value.controlEnabled) {
    $result.Reason = 'control_disabled'
    if ($quick -and $value.localHealth -and !$value.localHealth.inspect) {
      $result.Reason = 'control_disabled (missing sessionController.inspect or sessionQuery.observeSession)'
    }
    return [pscustomobject]$result
  }
  if ([string]::IsNullOrWhiteSpace([string]$value.bridgeVersion)) {
    $result.Reason = 'bridge_version_missing'
    return [pscustomobject]$result
  }
  if (-not [string]::IsNullOrWhiteSpace($ExpectedBridgeVersionValue) -and [string]$value.bridgeVersion -ne $ExpectedBridgeVersionValue) {
    $result.Reason = 'bridge_version_mismatch'
    return [pscustomobject]$result
  }
  if ($quick -and $value.bridgeVersion -ceq $sourceBridgeVersion) {
    $health = $value.localHealth
    if ($health.sessionScopeId -cne $scopeId -or $health.project -ne $workspaceRoots[0] -or $value.dataDir -ne $DataDir -or
        $value.allowedWorkspaceRootCount -ne 1 -or $value.allowedOutputRootCount -ne 0 -or
        $value.allowedInputRootCount -ne 0 -or $value.allowWorkspaceCreation -ne $false) {
      $result.Reason = 'scope_mismatch'
      return [pscustomobject]$result
    }
    if ($health.inspect -notin @('sessionController.inspect','sessionQuery.observeSession') -or
        $health.create -isnot [bool] -or !$health.create -or $health.stores -isnot [bool] -or !$health.stores) {
      $result.Reason = 'local_services_unavailable'
      return [pscustomobject]$result
    }
    if ($health.catalog -notin @('sessionController.modelCatalog','modelController.catalog')) {
      $result.Reason = 'model_catalog_api_unavailable'
      return [pscustomobject]$result
    }
    Write-Host "Local APIs $($health.inspect), $($health.catalog). No model request."
  }
  $result.Ok = $true
  $result.Reason = 'ok'
  return [pscustomobject]$result
}

if (!$quick) {
Write-Section 'dsh-dot-bridge install/upgrade'
Write-Host "mode          : $(if ($Activate) { 'ACTIVATE (live profile change)' } else { 'DRY RUN (no changes)' })"
Write-Host "workspace     : $Workspace"
Write-Host "profile dir   : $ProfileDir"
Write-Host "plugin source : $sourcePlugin"
Write-Host "plugin dest   : $pluginDest"
Write-Host "patch file    : $patchPath"
Write-Host "data dir      : $DataDir"
Write-Host 'ACL policy    : fail closed unless data dir ACL is exactly current-user/Administrators/SYSTEM'
Write-Host 'config policy : explicit authorized roots only; empty lists fail closed; no home/tmp/system roots'
}

if (-not (Test-Path -LiteralPath $sourcePlugin -PathType Leaf)) {
  throw "plugin source not found: $sourcePlugin"
}
if (-not (Test-Path -LiteralPath $ProfileDir -PathType Container)) {
  throw "desktop profile dir not found: $ProfileDir"
}
if (-not (Test-Path -LiteralPath $patchPath -PathType Leaf)) {
  throw "cordis.patch.yml not found: $patchPath"
}
if ($ExpectedControlProtocol -lt 1) {
  throw "ExpectedControlProtocol must be >= 1 (got $ExpectedControlProtocol)"
}

$workspaceRoots = @(Resolve-AuthorizedRoots -Roots $AllowedWorkspaceRoots -Label 'allowedWorkspaceRoots')
$outputRoots = @(Resolve-AuthorizedRoots -Roots $AllowedOutputRoots -Label 'allowedOutputRoots')
$inputRoots = @(Resolve-AuthorizedRoots -Roots $AllowedInputRoots -Label 'allowedInputRoots')
$denySessionIds = @(Resolve-DenyList -Values $DenySessionIds -Label 'denySessionIds')
$denyTitles = @(Resolve-DenyList -Values $DenyTitles -Label 'denyTitles')
$sourcePluginText = [System.IO.File]::ReadAllText($sourcePlugin)
$sourceVersionMatch = [regex]::Match($sourcePluginText, "BRIDGE_VERSION\s*=\s*'([^']+)'")
$sourceBridgeVersion = if ($sourceVersionMatch.Success) { $sourceVersionMatch.Groups[1].Value } else { '' }
if (!$sourceBridgeVersion) { throw 'Cannot determine source plugin version. Check package integrity.' }

if ($Activate -and $workspaceRoots.Count -eq 0) {
  throw 'activation requires at least one explicit -AllowedWorkspaceRoots directory (fail closed; no implicit home/temp allowlist)'
}
if ($workspaceRoots.Count -eq 0) {
  Write-Warning 'no allowedWorkspaceRoots configured; artifact/control/create features will fail closed (old send/history remain available)'
}

$patchText = [System.IO.File]::ReadAllText($patchPath)
if ([regex]::Matches($patchText,[regex]::Escape($markerStart)).Count -gt 1 -or
    [regex]::Matches($patchText,[regex]::Escape($markerEnd)).Count -gt 1) {
  throw 'Duplicate bridge configuration. Review the desktop profile before changing it.'
}
$hasMarkerStart = $patchText.Contains($markerStart)
$hasMarkerEnd = $patchText.Contains($markerEnd)
if ($hasMarkerEnd -and -not $hasMarkerStart) {
  throw 'cordis.patch.yml contains the managed end marker without a start marker; refusing to modify it'
}
$managedMatch = [regex]::Match($patchText, $managedPattern)
if ($hasMarkerStart -and -not $managedMatch.Success) {
  throw 'cordis.patch.yml contains an incomplete managed block (missing end marker); refusing to modify it'
}
$existingBlock = if ($managedMatch.Success) { $managedMatch.Value -replace "`r`n", "`n" } else { '' }
if ($quick) {
  if ($Force -or $workspaceRoots.Count -ne 1 -or $outputRoots.Count -or $inputRoots.Count -or $AllowWorkspaceCreation) {
    throw 'Quick install requires exactly one existing project and no additional grants.'
  }
  $dshRoot = Split-Path -Parent (Split-Path -Parent $ProfileDir)
  if ((Test-PathWithinOrEqual $workspaceRoots[0] $dshRoot) -or (Test-PathWithinOrEqual $dshRoot $workspaceRoots[0])) {
    throw 'Project and DSH home must be separate directories.'
  }
  $skillRoot = Join-Path $dshRoot 'skills'
  foreach ($target in @($patchPath,$pluginDest,$preflightFile,$endpointFile,(Join-Path $DataDir 'token'),$skillRoot)) {
    while (!(Test-Path -LiteralPath $target)) { $target = Split-Path -Parent $target }
    Assert-NoReparseComponents $target 'installation'
  }
  $outside = [regex]::Replace($patchText,$managedPattern,'')
  $body = [regex]::Replace($outside,'(?m)^\s*#.*$','').Trim()
  if ($body -and $body -ne '[]' -and $body -notmatch '^-\s') {
    throw 'PROFILE_FORMAT. Expected a desktop patch list. Review the profile before changing it.'
  }
  if ($outside -match '(?m)^\s*(?:-\s*)?(?:id|name):[^\r\n]*dsh-dot-bridge') { throw 'An unmanaged bridge is already configured.' }
  if ($existingBlock) {
    if ($existingBlock -cnotmatch "(?m)^        sessionScopeId: '([a-f0-9]{32})'$") {
      throw 'EXISTING_INSTALL. Preserve the existing authorizations and history policy. See docs/INSTALL.md.'
    }
    $scopeId = $Matches[1]
  } else {
    $scopeId = [guid]::NewGuid().ToString('N')
    if (Test-Path -LiteralPath $DataDir) {
      $priorFiles = @(Get-ChildItem -LiteralPath $DataDir -Force | Where-Object Name -ne 'acl-preflight.json')
      if ($priorFiles.Count) { throw 'EXISTING_DATA. Preserve prior bridge state and check docs/INSTALL.md.' }
    }
  }
} elseif ($existingBlock -match 'sessionScopeId:') {
  throw 'Use quick-install.ps1 for this scoped installation. Refusing to remove history protection.'
}
$desiredBlock = New-ManagedPatchBlock -WorkspaceRoots $workspaceRoots -OutputRoots $outputRoots -InputRoots $inputRoots -DenySessionIds $denySessionIds -DenyTitles $denyTitles -CreateWorkspace ([bool]$AllowWorkspaceCreation)
$desiredNorm = $desiredBlock -replace "`r`n", "`n"
$blockState = if (-not $hasMarkerStart) {
  'append'
} elseif ($existingBlock.Trim() -ceq $desiredNorm.Trim()) {
  'unchanged'
} else {
  'replace'
}

$destExists = Test-Path -LiteralPath $pluginDest -PathType Leaf
$sameContent = $false
if ($destExists) {
  $srcHash = (Get-FileHash -LiteralPath $sourcePlugin -Algorithm SHA256).Hash
  $dstHash = (Get-FileHash -LiteralPath $pluginDest -Algorithm SHA256).Hash
  $sameContent = ($srcHash -eq $dstHash)
}
$pluginState = if (-not $destExists) {
  'copy'
} elseif ($sameContent) {
  'unchanged'
} elseif ($Force) {
  'overwrite'
} else {
  'differs'
}

if ($quick) {
  if ($blockState -eq 'replace' -or $pluginState -eq 'differs') { throw 'EXISTING_INSTALL. Refusing to change the current project, policy or plugin.' }
  Write-Host "Project $($workspaceRoots[0]) | new bridge sessions only | plugin $pluginState | profile $blockState"
} else {
Write-Section 'plan'
Write-Host "ACL preflight : $(if ($Activate) { 'stage data dir -> harden -> verify -> write acl-preflight.json BEFORE live changes' } else { 'would run BEFORE live changes (dry run does not touch data dir)' })"
Write-Host "plugin file   : $(if ($pluginState -eq 'copy') { 'copy (new)' } elseif ($pluginState -eq 'unchanged') { 'unchanged (identical)' } elseif ($pluginState -eq 'overwrite') { 'overwrite (-Force; old file backed up)' } else { 'DIFFERS -> would refuse without -Force' })"
Write-Host "patch block   : $(if ($blockState -eq 'append') { 'append managed insert block' } elseif ($blockState -eq 'unchanged') { 'already present with identical config (no change)' } else { 'replace managed block/config (backup first)' })"
if ($blockState -ne 'unchanged') {
  Write-Host "backup        : cordis.patch.yml.bak-before-dot-bridge-<timestamp>"
}
Write-Host "allowed roots : workspace=$($workspaceRoots.Count), output=$($outputRoots.Count), input=$($inputRoots.Count), allowWorkspaceCreation=$([bool]$AllowWorkspaceCreation)"
Write-Host "deny config   : denySessionIds=$($denySessionIds.Count), denyTitles=$($denyTitles.Count) (explicit owner lists; empty by default; no hardcoded personal IDs)"
foreach ($r in $workspaceRoots) { Write-Host "  workspace   : $r" }
foreach ($r in $outputRoots) { Write-Host "  output      : $r" }
foreach ($r in $inputRoots) { Write-Host "  input       : $r" }
Write-Host "source version: $(if ($sourceBridgeVersion -ne '') { $sourceBridgeVersion } else { '(not parsed)' }) (files alone are not effective until the running DSH host loads this module)"
Write-Host "version probe : /v1/status expects bridge=dsh-dot-bridge, controlProtocol>=$ExpectedControlProtocol, controlEnabled=true$(if ($ExpectedBridgeVersion -ne '') { ", bridgeVersion=$ExpectedBridgeVersion" } else { '' })$(if ($sourceBridgeVersion -ne '') { "; running module should report source bridgeVersion=$sourceBridgeVersion" } else { '' })"
Write-Host 'exit codes    : 0 active+source version verified; 10 endpoint not yet active/restart required; 11 version probe failed (explicit expected mismatch/control); 12 installed files changed but running module still reports another version -> restart required; not effective yet'

}
if (!$Activate -and $quick) { Write-Host 'PREFLIGHT ONLY. No files changed.'; exit 0 }
if (-not $Activate) {
  Write-Section 'dry run only'
  Write-Host 'No files were changed (data dir was not created/modified, no token was created).'
  Write-Host 'Re-run with -Activate to apply the plan above.'
  exit 0
}

if ($pluginState -eq 'differs') {
  throw "existing plugin file differs from workspace copy: $pluginDest (re-run with -Force to overwrite and back up the old file)"
}

# Publish the patch last so a live watcher can only see a complete installation.
$patchWritten = $false
$pluginWritten = $false
$skillWritten = $false
$pluginBackup = $null
$backupPath = $null
$transaction = [guid]::NewGuid().ToString('N')
$stagedPatch = "$patchPath.tmp-$transaction"
$stagedPlugin = "$pluginDest.tmp-$transaction"

function Undo-BridgeInstall {
  if ($patchWritten) {
    if ([IO.File]::ReadAllText($patchPath) -cne $newText) {
      throw "ROLLBACK_CONFLICT. Profile changed concurrently. Preserve installed files and review $backupPath."
    }
    [IO.File]::Copy($backupPath, $stagedPatch)
    [IO.File]::Replace($stagedPatch, $patchPath, "$patchPath.failed-$transaction")
    if ($quick -and $blockState -eq 'append' -and [IO.File]::Exists($endpointFile)) {
      # Prevent clients from discovering a failed first install while the module is still loaded.
      [IO.File]::Move($endpointFile, "$endpointFile.failed-$transaction")
    }
  }
  if ($pluginWritten) {
    if ((Get-FileHash -LiteralPath $pluginDest).Hash -ne $installedPluginHash) {
      throw 'ROLLBACK_CONFLICT. Installed plugin changed concurrently.'
    }
    if ($pluginBackup) {
      [IO.File]::Copy($pluginBackup, $stagedPlugin)
      [IO.File]::Replace($stagedPlugin, $pluginDest, "$pluginDest.failed-$transaction")
    } else {
      [IO.File]::Delete($pluginDest)
    }
  }
  if ($skillWritten) {
    # Preserve any concurrent edits outside the active Skill directory.
    [IO.Directory]::Move((Join-Path $skillRoot 'dsh-dot-bridge'), (Join-Path $skillRoot ".dsh-dot-bridge.failed-$transaction"))
  }
  if ($patchWritten -or $pluginWritten -or $skillWritten) {
    Write-Warning 'ROLLED BACK this invocation. Backups and protected runtime data retained. A loaded module may remain until Desktop reloads.'
  } else {
    Write-Host 'No deployment changes to undo.'
  }
}

try {
  $preflightResult = Invoke-DataDirAclPreflight
  if ($quick) {
    $skillReply = Invoke-LocalSkillInstall
    $skillWritten = $skillReply.changed
    if ($skillReply.version -cne $sourceBridgeVersion) { throw 'Package mismatch between plugin and Skill.' }
  }

  if ($pluginState -ne 'unchanged') {
    [void][IO.Directory]::CreateDirectory($pluginDir)
    [IO.File]::Copy($sourcePlugin, $stagedPlugin)
    $installedPluginHash = (Get-FileHash -LiteralPath $stagedPlugin).Hash
    if ($pluginState -eq 'copy') {
      [IO.File]::Move($stagedPlugin, $pluginDest)
    } else {
      $pluginBackup = New-BackupPath -Path $pluginDest -Label 'before-dot-bridge'
      [IO.File]::Replace($stagedPlugin, $pluginDest, $pluginBackup)
    }
    $pluginWritten = $true
  }

  if ($blockState -ne 'unchanged') {
    if ($blockState -eq 'append') {
      $prefix = if ($quick -and $body -eq '[]') { $patchText -replace '(?m)^[ \t]*\[\][ \t]*\r?$','' } else { $patchText }
      $newText = $prefix + "`n" + $desiredBlock + "`n"
    } else {
      $newText = $patchText.Substring(0, $managedMatch.Index) + $desiredBlock + $patchText.Substring($managedMatch.Index + $managedMatch.Length)
    }
    $backupPath = New-BackupPath -Path $patchPath -Label 'before-dot-bridge'
    [IO.File]::WriteAllText($stagedPatch, $newText, $utf8NoBom)
    if ([IO.File]::ReadAllText($patchPath) -cne $patchText) { throw 'Desktop profile changed during installation.' }
    [IO.File]::Replace($stagedPatch, $patchPath, $backupPath)
    $patchWritten = $true
    Write-Host "Backup $backupPath"
  }

  $deadline = [Diagnostics.Stopwatch]::StartNew()
  while (!(Test-Path -LiteralPath $endpointFile -PathType Leaf)) {
    if ($deadline.Elapsed.TotalSeconds -ge $WaitSeconds) {
      Write-Host 'DEPLOYED / NOT YET ACTIVE. Start or safely reload DSH Desktop, then run the same command once.'
      exit 10
    }
    Start-Sleep -Milliseconds 100
  }
  $probe = Invoke-BridgeVersionProbe -EndpointFilePath $endpointFile -DataDirectory $DataDir -ExpectedControlProtocolValue $ExpectedControlProtocol -ExpectedBridgeVersionValue $ExpectedBridgeVersion
} catch {
  Undo-BridgeInstall
  throw
} finally {
  foreach ($tmp in @($stagedPatch,$stagedPlugin)) {
    if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) }
  }
}
if (!$probe.Ok) {
  Write-Host "VERSION PROBE FAILED: reason=$($probe.Reason)"
  if ($quick) { Undo-BridgeInstall } else { Write-Host 'No restart/rollback was performed.' }
  exit 11
}
if ($sourceBridgeVersion -and $probe.BridgeVersion -cne $sourceBridgeVersion) {
  Write-Host "RESTART REQUIRED / NOT EFFECTIVE YET: installed files are source bridgeVersion=$sourceBridgeVersion, but the currently running module reports bridgeVersion=$($probe.BridgeVersion)."
  Write-Host 'No restart/rollback was performed. Reload Desktop when safe, then run the same command once.'
  exit 12
}
if ($quick) {
  Write-Host "LOCAL_READY $sourceBridgeVersion | Skill + client installed | no session or prompt sent"
} else {
  Write-Host "ACTIVE + VERSION VERIFIED: bridgeVersion=$($probe.BridgeVersion); controlProtocol=$($probe.ControlProtocol); controlEnabled=$($probe.ControlEnabled)"
}
exit 0
