#requires -Version 5.1
<#
.SYNOPSIS
  把 dsh-dot-bridge 插件安装/升级进桌面 DSH 的 profile（默认 DRY RUN）。

.DESCRIPTION
  默认只打印将要做什么，不改任何文件、不创建数据目录。传入 -Activate 才会按以下严格顺序执行：

    0) 校验显式授权根（-AllowedWorkspaceRoots / -AllowedOutputRoots / -AllowedInputRoots）与显式保护名单：
       - 激活时至少需要一个允许的 workspace root（否则 fail closed）；
       - 根必须是已存在的真实目录，且路径上不能有 symlink/reparse point；
       - 拒绝磁盘根、用户主目录、临时目录（及其祖先）、.dsh 数据/配置目录、系统目录、AppData；
         允许项目子目录（如 Documents 下的项目目录或临时目录下的测试项目目录）。
       - -DenySessionIds / -DenyTitles 是 owner 显式给出的保护名单（默认空，不写死任何个人/设备 ID；
         例如用于保护正在运行的受保护会话）；写入受管理 config 的 denySessionIds / denyTitles；
         命中名单的 target/control/create/artifact 请求返回 403 TARGET_DENIED。
       - 生成受管理 patch 块里的 config（allowedWorkspaceRoots / allowedOutputRoots /
         allowedInputRoots / denySessionIds / denyTitles / allowWorkspaceCreation）；空列表 = fail closed/不保护。
    1) 数据目录预检（在任何 live 配置改动 / token 创建之前）：
       - 创建/检查 <DataDir>，拒绝 symlink / reparse point；
       - 用 icacls 关闭继承并只授予：当前用户 SID、Administrators (S-1-5-32-544)、
         SYSTEM (S-1-5-18) 的 (OI)(CI)F，检查每条 icacls 的退出码；
       - 用 Get-Acl 逐条验证：继承已关闭、ACL 里只有上述三个 SID、全部 Allow/FullControl/非继承；
         无法证明没有非预期主体时立即失败关闭（throw，绝不继续改 live 配置）；
       - 写出 acl-preflight.json 预检证明（插件启动时只认可该证明，否则 fail closed，
         既不创建 token 也不启动监听）。
    2) 只有预检全部通过后，才复制插件文件并写入 cordis.patch.yml 的受管理块（先备份）：
       - 全新安装：追加受管理块；
       - 重复升级：若受管理块与期望 config 不同，则原位替换并备份；插件内容不同时需 -Force
         并备份旧 index.mjs；相同内容/相同块不重写（幂等）。
    3) 等待 endpoint.json 出现（不重启/不停止桌面 DSH）。
    4) 只读版本探活：通过 127.0.0.1 + 同数据目录 token 调 /v1/status，校验 bridge 身份、
       bridgeVersion、controlProtocol >= ExpectedControlProtocol、controlEnabled=true。
       探活失败退出 11（不回滚/不重启；由 owner 决定）。
    5) 现场回归保护：若探活成功但运行中模块的 bridgeVersion 与源插件 BRIDGE_VERSION 不一致，
       退出 12（RESTART REQUIRED / NOT EFFECTIVE YET）。安装文件写入/复制不等于运行中模块已更新；
       旧模块仍可能继续监听旧端点。安装器绝不自动重启/停止/回滚，owner 需在安全时间显式重启 DSH，
       再用相同参数重跑本脚本做只读探活；回滚同样需要显式重启/重载后才真正生效。

  退出码：0 已验证激活（含运行中模块==源版本，或 dry-run）；10 endpoint 未出现（未热加载/需重启）；
        11 endpoint 存在但版本探活失败（显式 ExpectedControlProtocol/ExpectedBridgeVersion 不匹配等）；
        12 安装文件已写但运行中模块仍是旧版本（需显式重启 DSH；当前未生效）。

  没有禁用 ACL 加固的参数（不存在 -HardenAcl 旁路）。

  不会重启/停止正在运行的桌面 DSH，不会改动其它插件、会话日志、受保护会话或任何 DSH 设置。
  经验证：即使 profile 声明 patchReload=live，覆盖 index.mjs 后旧模块仍可能继续运行（换版本化文件名也
  不能保证热加载）；因此把“安装文件写入”与“运行中模块已生效”严格区分。
  本脚本只写受管理块内的 config；不会修改/覆盖其它插件条目。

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
  Write-Host "current user SID   : $userSid"
  Write-Host 'allowed ACL SIDs   : current user, S-1-5-18 (SYSTEM), S-1-5-32-544 (Administrators)'

  # 先 /reset 回到继承默认，再 /inheritance:r 去掉继承并只授予三个 SID，避免旧显式 ACE 残留。
  $reset = Invoke-Icacls @($resolvedDataDir, '/reset')
  if ($reset.Code -ne 0) {
    throw "icacls /reset failed (exit $($reset.Code)); refusing to modify live config: $($reset.Text)"
  }
  $grantArgs = @(
    $resolvedDataDir, '/inheritance:r', '/grant:r',
    "*${userSid}:(OI)(CI)F",
    '*S-1-5-18:(OI)(CI)F',
    '*S-1-5-32-544:(OI)(CI)F'
  )
  $grant = Invoke-Icacls $grantArgs
  if ($grant.Code -ne 0) {
    throw "icacls /inheritance:r /grant:r failed (exit $($grant.Code)); refusing to modify live config: $($grant.Text)"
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
    if ($rule.IsInherited) {
      throw "data directory ACL entry for $sid is inherited; refusing to continue"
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
  if ($null -eq $json -or $json.ok -ne $true -or $null -eq $json.value) {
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
  if ($value.controlEnabled -ne $true) {
    $result.Reason = 'control_disabled'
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
  $result.Ok = $true
  $result.Reason = 'ok'
  return [pscustomobject]$result
}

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
$desiredBlock = New-ManagedPatchBlock -WorkspaceRoots $workspaceRoots -OutputRoots $outputRoots -InputRoots $inputRoots -DenySessionIds $denySessionIds -DenyTitles $denyTitles -CreateWorkspace ([bool]$AllowWorkspaceCreation)
$sourcePluginText = [System.IO.File]::ReadAllText($sourcePlugin)
$sourceVersionMatch = [regex]::Match($sourcePluginText, "BRIDGE_VERSION\s*=\s*'([^']+)'")
$sourceBridgeVersion = if ($sourceVersionMatch.Success) { $sourceVersionMatch.Groups[1].Value } else { '' }

if ($Activate -and $workspaceRoots.Count -eq 0) {
  throw 'activation requires at least one explicit -AllowedWorkspaceRoots directory (fail closed; no implicit home/temp allowlist)'
}
if ($workspaceRoots.Count -eq 0) {
  Write-Warning 'no allowedWorkspaceRoots configured; artifact/control/create features will fail closed (old send/history remain available)'
}

$patchText = [System.IO.File]::ReadAllText($patchPath)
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
$desiredNorm = $desiredBlock -replace "`r`n", "`n"
$blockState = if (-not $hasMarkerStart) {
  'append'
} elseif ($existingBlock.Trim() -eq $desiredNorm.Trim()) {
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

if (-not $Activate) {
  Write-Section 'dry run only'
  Write-Host 'No files were changed (data dir was not created/modified, no token was created).'
  Write-Host 'Re-run with -Activate to apply the plan above.'
  exit 0
}

if ($pluginState -eq 'differs') {
  throw "existing plugin file differs from workspace copy: $pluginDest (re-run with -Force to overwrite and back up the old file)"
}

# 关键顺序：先完成数据目录 ACL 预检（失败即 throw，绝不改 live 配置），再复制插件/改 patch。
Write-Section 'stage + validate data dir ACL (before any live config change)'
$preflightResult = Invoke-DataDirAclPreflight

Write-Section 'applying live profile changes'

if ($blockState -eq 'append' -or $blockState -eq 'replace') {
  $backupPath = New-BackupPath -Path $patchPath -Label 'before-dot-bridge'
  Copy-Item -LiteralPath $patchPath -Destination $backupPath -Force
  Write-Host "patch backup -> $backupPath"
  if ($blockState -eq 'append') {
    $newText = $patchText.TrimEnd() + "`n`n" + $desiredBlock + "`n"
    [System.IO.File]::WriteAllText($patchPath, $newText, $utf8NoBom)
    Write-Host "appended managed insert block + config to $patchPath"
  } else {
    $newText = $patchText.Substring(0, $managedMatch.Index) + $desiredBlock + $patchText.Substring($managedMatch.Index + $managedMatch.Length)
    [System.IO.File]::WriteAllText($patchPath, $newText, $utf8NoBom)
    Write-Host "replaced managed block/config in $patchPath (upgrade)"
  }
} else {
  Write-Host 'managed block + config already identical; cordis.patch.yml left unchanged'
}

New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
if ($pluginState -eq 'copy') {
  Copy-Item -LiteralPath $sourcePlugin -Destination $pluginDest -Force
  Write-Host "copied plugin -> $pluginDest"
} elseif ($pluginState -eq 'unchanged') {
  Write-Host 'plugin file already identical; left unchanged'
} else {
  $pluginBackup = New-BackupPath -Path $pluginDest -Label 'before-dot-bridge'
  Copy-Item -LiteralPath $pluginDest -Destination $pluginBackup -Force
  Write-Host "plugin backup -> $pluginBackup"
  Copy-Item -LiteralPath $sourcePlugin -Destination $pluginDest -Force
  Write-Host "overwrote plugin (-Force) -> $pluginDest"
}

Write-Section 'waiting for live activation (no restart performed)'
$deadline = (Get-Date).AddSeconds($WaitSeconds)
$endpointReady = $false
while ((Get-Date) -lt $deadline) {
  if (Test-Path -LiteralPath $endpointFile -PathType Leaf) {
    $endpointReady = $true
    break
  }
  Start-Sleep -Milliseconds 500
}

if (-not $endpointReady) {
  Write-Host "NOT YET ACTIVE: $endpointFile did not appear within $WaitSeconds s."
  Write-Host 'The desktop profile has patchReload=live, but the running desktop host may not have reloaded the patch.'
  Write-Host "ACL preflight was already verified; token creation/startup is gated by it. Preflight: $($preflightResult.PreflightFile)"
  Write-Host 'Nothing was restarted or stopped. Options for the owner:'
  Write-Host '  1) Check that the desktop DSH window is still running and healthy; wait a little and re-check the endpoint file.'
  Write-Host '  2) Roll back with scripts\rollback.ps1 if the live change should be withdrawn.'
  Write-Host '  3) Only with explicit owner approval, manually reload/restart the desktop app at a safe time (never kill a running translation).'
  exit 10
}

Write-Section 'read-only version probe (loopback /v1/status)'
$probe = Invoke-BridgeVersionProbe -EndpointFilePath $endpointFile -DataDirectory $DataDir -ExpectedControlProtocolValue $ExpectedControlProtocol -ExpectedBridgeVersionValue $ExpectedBridgeVersion
if ($probe.Ok -ne $true) {
  Write-Host "VERSION PROBE FAILED: reason=$($probe.Reason); endpoint=$endpointFile"
  Write-Host "observed: bridge=$($probe.Bridge); bridgeVersion=$($probe.BridgeVersion); controlProtocol=$($probe.ControlProtocol); controlEnabled=$($probe.ControlEnabled)"
  Write-Host "expected: bridge=dsh-dot-bridge; controlProtocol>=$ExpectedControlProtocol; controlEnabled=true"
  Write-Host 'Endpoint exists, but it may belong to an older/stale plugin instance that has not reloaded, or auth/ACL may still be propagating.'
  Write-Host 'No restart/rollback was performed. Owner options: inspect desktop DSH health; re-run the probe after reload; or roll back with scripts\rollback.ps1.'
  exit 11
}
if ($sourceBridgeVersion -ne '' -and [string]$probe.BridgeVersion -ne $sourceBridgeVersion) {
  Write-Host "RESTART REQUIRED / NOT EFFECTIVE YET: installed files are source bridgeVersion=$sourceBridgeVersion, but the currently running module reports bridgeVersion=$($probe.BridgeVersion)."
  Write-Host 'Writing/copying the plugin file and patch block does NOT hot-reload the already-loaded module in this environment; the old module is still serving the bridge.'
  Write-Host 'This is a live field regression: do not treat installation file writes as active. No restart/rollback was performed by this installer.'
  Write-Host 'Safe owner procedure:'
  Write-Host '  1) Confirm no active task/translation needs the old module and pick a safe time.'
  Write-Host '  2) Explicitly restart the desktop DSH host yourself (the installer never kills/restarts/stops DSH).'
  Write-Host '  3) Re-run install.ps1 -Activate with the same arguments (read-only probe; no files should change) and confirm ACTIVE + VERSION VERIFIED with the source version.'
  Write-Host '  4) If the new module is unhealthy, run scripts\rollback.ps1; rollback restores files/removes the endpoint, but the loaded module may remain until the next explicit DSH restart/reload. Clients fail closed once endpoint.json is absent.'
  Write-Host '  5) Same-version module changes are not distinguishable by /v1/status; bump BRIDGE_VERSION for every rollout and treat a version change as restart-required.'
  exit 12
}
Write-Host "ACTIVE + VERSION VERIFIED: bridgeVersion=$($probe.BridgeVersion); controlProtocol=$($probe.ControlProtocol); controlEnabled=$($probe.ControlEnabled)"
Write-Host "endpoint -> $endpointFile"
Write-Host 'Next: run your explicit owner-approved live acceptance process; no restart was performed by this installer.'
exit 0
