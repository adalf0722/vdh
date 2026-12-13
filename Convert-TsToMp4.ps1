<#
.SYNOPSIS
    Remuxes a TS video to MP4 with FFmpeg stream copy.
.EXAMPLE
    .\Convert-TsToMp4.ps1 "D:\Videos\my video.ts"
.EXAMPLE
    .\Convert-TsToMp4.ps1 "input.ts" -OutputPath "output.mp4" -FFmpegPath "C:\ffmpeg\bin\ffmpeg.exe"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [string]$InputPath,

    [string]$OutputPath,

    [string]$FFmpegPath
)

$ErrorActionPreference = 'Stop'

$inputFile = Get-Item -LiteralPath $InputPath
if ($inputFile -isnot [System.IO.FileInfo]) {
    throw 'InputPath must point to a file.'
}

if ($OutputPath) {
    $destination = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
} else {
    $destination = [System.IO.Path]::ChangeExtension($inputFile.FullName, '.mp4')
}
if ([System.IO.Path]::GetExtension($destination) -ine '.mp4') {
    throw 'OutputPath must end in .mp4.'
}
if (Test-Path -LiteralPath $destination) {
    throw "Output already exists: $destination"
}
$outputDirectory = [System.IO.Path]::GetDirectoryName($destination)
if (-not [System.IO.Directory]::Exists($outputDirectory)) {
    throw "Output folder does not exist: $outputDirectory"
}

if ($FFmpegPath) {
    $ffmpeg = (Get-Command $FFmpegPath -CommandType Application).Source
} else {
    $localFFmpeg = Join-Path $PSScriptRoot 'ffmpeg.exe'
    if (Test-Path -LiteralPath $localFFmpeg -PathType Leaf) {
        $ffmpeg = $localFFmpeg
    } else {
        $ffmpeg = (Get-Command ffmpeg -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if (-not $ffmpeg) {
            throw 'FFmpeg was not found. Add it to PATH, place ffmpeg.exe next to this script, or pass -FFmpegPath.'
        }
    }
}

$temporary = Join-Path $outputDirectory ('.ts-to-mp4-' + [guid]::NewGuid().ToString('N') + '.mp4')
$ffmpegArguments = @(
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-n',
    '-i', $inputFile.FullName,
    '-map', '0:v?', '-map', '0:a?',
    '-c', 'copy', '-movflags', '+faststart',
    $temporary
)

try {
    & $ffmpeg @ffmpegArguments
    if ($LASTEXITCODE -ne 0) {
        throw "FFmpeg exited with code $LASTEXITCODE. Check the FFmpeg error above."
    }
    [System.IO.File]::Move($temporary, $destination)
    Write-Output $destination
} finally {
    if ([System.IO.File]::Exists($temporary)) {
        [System.IO.File]::Delete($temporary)
    }
}
