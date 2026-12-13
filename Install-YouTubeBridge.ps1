[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^[a-p]{32}$')]
    [string]$ExtensionId,
    [string]$Python = 'python'
)
$ErrorActionPreference = 'Stop'
$name = 'com.video_collector.youtube'
$dir = Join-Path $env:LOCALAPPDATA 'VideoCollector\YouTubeBridge'
$venv = Join-Path $dir 'env'
$exe = Join-Path $venv 'Scripts\python.exe'
New-Item -ItemType Directory -Path $dir -Force | Out-Null
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    & $Python -m venv $venv
    if ($LASTEXITCODE -ne 0) { throw 'Could not create the bridge Python environment.' }
}
& $exe -m pip install --disable-pip-version-check --no-input 'yt-dlp==2026.10.21'
if ($LASTEXITCODE -ne 0) { throw 'Could not install the bridge dependency.' }

Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'youtube-bridge.py') -Destination $dir -Force
$encoding = [Text.UTF8Encoding]::new($false)
$launcher = Join-Path $dir 'youtube-bridge.cmd'
[IO.File]::WriteAllText($launcher, '@echo off' + "`r`n" +
    '"%~dp0env\Scripts\python.exe" "%~dp0youtube-bridge.py"' + "`r`n", $encoding)
$manifest = Join-Path $dir "$name.json"
[IO.File]::WriteAllText($manifest, (@{
    name = $name
    description = 'Video Collector YouTube source resolver'
    path = $launcher
    type = 'stdio'
    allowed_origins = @("chrome-extension://$ExtensionId/")
} | ConvertTo-Json), $encoding)

$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\Google\Chrome\NativeMessagingHosts\$name")
try {
    $key.SetValue('', $manifest)
} finally {
    $key.Dispose()
}
Write-Output "Registered $name for $ExtensionId."
