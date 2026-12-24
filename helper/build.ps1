# Cross-compile snmp-helper for every VS Code platform target into
# ..\bin\<platform>\snmp-helper(.exe).
#
# Usage: .\build.ps1 [-Platforms linux-x64,win32-x64]   (default: all)
param([string[]]$Platforms = @())
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

$Go = if ($env:GO) { $env:GO } else { "go" }
$BinDir = if ($env:BIN_DIR) { $env:BIN_DIR } else { "..\bin" }

$All = @(
    @{ Platform = "linux-x64";    GOOS = "linux";   GOARCH = "amd64"; Suffix = "" },
    @{ Platform = "linux-arm64";  GOOS = "linux";   GOARCH = "arm64"; Suffix = "" },
    @{ Platform = "darwin-x64";   GOOS = "darwin";  GOARCH = "amd64"; Suffix = "" },
    @{ Platform = "darwin-arm64"; GOOS = "darwin";  GOARCH = "arm64"; Suffix = "" },
    @{ Platform = "win32-x64";    GOOS = "windows"; GOARCH = "amd64"; Suffix = ".exe" }
)

foreach ($entry in $All) {
    if ($Platforms.Count -gt 0 -and $Platforms -notcontains $entry.Platform) { continue }
    $out = Join-Path $BinDir (Join-Path $entry.Platform ("snmp-helper" + $entry.Suffix))
    New-Item -ItemType Directory -Force -Path (Split-Path $out) | Out-Null
    Write-Host "building $($entry.Platform) -> $out"
    $env:CGO_ENABLED = "0"
    $env:GOOS = $entry.GOOS
    $env:GOARCH = $entry.GOARCH
    & $Go build -trimpath -ldflags "-s -w" -o $out .
    if ($LASTEXITCODE -ne 0) { throw "build failed for $($entry.Platform)" }
}
Write-Host "done"
