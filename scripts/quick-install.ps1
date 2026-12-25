#requires -Version 5.1
# Windows PowerShell can bootstrap this entry. All filesystem changes run in PowerShell 7.
[CmdletBinding()]
param(
  [string]$Project,
  [string]$DesktopExe,
  [switch]$CheckOnly
)
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Project) -or $Project -notmatch '^[a-zA-Z]:[\\/]') {
  throw 'Specify -Project with the absolute path of one existing local project directory.'
}
if ($PSVersionTable.PSVersion.Major -lt 7) {
  $candidates = @("$env:ProgramFiles\PowerShell\7\pwsh.exe") +
    @(Get-Command pwsh.exe -All -CommandType Application -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
  foreach ($candidate in ($candidates | Select-Object -Unique)) {
    if ((Test-Path -LiteralPath $candidate -PathType Leaf) -and (Get-Item -LiteralPath $candidate).VersionInfo.FileMajorPart -ge 7) {
      $options = @('-NoProfile','-NonInteractive','-File',$PSCommandPath,'-Project',$Project)
      if ($DesktopExe) { $options += @('-DesktopExe',$DesktopExe) }
      if ($CheckOnly) { $options += '-CheckOnly' }
      & $candidate @options
      exit $LASTEXITCODE
    }
  }
  throw 'PowerShell 7 required. Install pwsh or run this file in PowerShell 7.'
}

$running = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
  Where-Object { $_.SessionId -eq [Diagnostics.Process]::GetCurrentProcess().SessionId } |
  Select-Object -ExpandProperty Path -ErrorAction SilentlyContinue | Where-Object { $_ } | Sort-Object -Unique)
if (!$DesktopExe) {
  if ($running.Count -ne 1) { throw 'Start the intended DSH Desktop first or specify -DesktopExe with its full executable path.' }
  $DesktopExe = $running[0]
}
$desktop = Get-Item -LiteralPath $DesktopExe
$version = $desktop.VersionInfo.FileVersion
if ($desktop.VersionInfo.ProductName -ne 'DeepSeek Harness' -or $version -notin @('0.2.0-rc.2','0.3.0-rc.2')) {
  throw "DSH_DESKTOP_UNSUPPORTED ($version). Quick install supports Desktop 0.2.0-rc.2 and 0.3.0-rc.2. No files changed."
}

$runtime = Join-Path $desktop.DirectoryName 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$paths = @(Get-Command node.exe -All -CommandType Application -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
$paths += @($runtime, "$env:ProgramFiles\nodejs\node.exe")
$node = $null
foreach ($path in ($paths | Select-Object -Unique)) {
  if (!(Test-Path -LiteralPath $path -PathType Leaf)) { continue }
  $major = (Get-Item -LiteralPath $path).VersionInfo.FileMajorPart
  if ($major -notin @(22,24) -or ($node -and $major -eq 22)) { continue }
  try {
    $reported = & $path --version 2>$null
    if ($LASTEXITCODE -ne 0 -or $reported -notmatch "^v$major\.\d+\.\d+$") { continue }
    $node = $path
    $nodeVersion = $reported
    if ($major -eq 24) { break }
  } catch { continue }
}
if (!$node) { throw 'NODE_UNAVAILABLE. Use Node.js 24 (preferred) or 22. Checked PATH and the desktop runtime.' }

$proxy = 'unset'
foreach ($value in @($env:HTTP_PROXY,$env:HTTPS_PROXY,$env:ALL_PROXY)) {
  if (!$value) { continue }
  $uri = $null
  if (![uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri) -or !$uri.Host -or $uri.Scheme -notin @('http','https','socks','socks5','socks5h')) {
    $proxy = 'invalid'
    break
  }
  $proxy = 'configured'
}
Write-Host "Desktop $version | PowerShell $($PSVersionTable.PSVersion) | Node $nodeVersion | proxy $proxy | loopback direct"
Write-Host "Node executable $node"
if ($proxy -eq 'invalid') { Write-Warning 'Local installation works offline. Fix proxy syntax before running Node clients with environment proxy support.' }

$root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }
if ($root -notmatch '^[A-Za-z]:[\\/]' -or $env:DSH_DOT_BRIDGE_DIR) {
  throw 'Use an absolute local DSH home and the standard bridge data directory. Check DSH_HOME and DSH_DOT_BRIDGE_DIR.'
}
$root = [IO.Path]::GetFullPath($root)
if (!$CheckOnly -and $running.Count -gt 0 -and $running -notcontains $desktop.FullName) {
  throw 'Desktop executable differs from the running DSH. Verify the target before installation.'
}
$settings = @{
  AllowedWorkspaceRoots = @($Project)
  ProfileDir = Join-Path $root 'profiles\desktop'
  DataDir = Join-Path $root 'data\dot-dsh-bridge'
  QuickNode = $node
  WaitSeconds = if ($running.Count) { 3 } else { 0 }
  Activate = !$CheckOnly
}
& "$PSScriptRoot\install.ps1" @settings
exit $LASTEXITCODE
