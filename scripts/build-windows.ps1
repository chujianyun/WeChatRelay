param(
    [ValidateSet("x64", "arm64", "all")]
    [string]$Arch = "x64"
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
Set-Location $RootDir

function Build-Target([string]$TargetArch) {
    $rustTarget = if ($TargetArch -eq "arm64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }

    Write-Host "=== Building WeChatRelay CLI ($rustTarget) ==="
    cargo build --release -p wechat-relay-cli --target $rustTarget
    if ($LASTEXITCODE -ne 0) { throw "Failed to build wechat-relay-cli for $rustTarget" }

    $cliBin = Join-Path $RootDir "target\$rustTarget\release\wechat-relay.exe"
    if (-not (Test-Path $cliBin)) {
        throw "Expected CLI binary not found: $cliBin"
    }

    $stageBinDir = Join-Path $RootDir "src-tauri\bin"
    New-Item -ItemType Directory -Force -Path $stageBinDir | Out-Null
    Copy-Item -Force $cliBin (Join-Path $stageBinDir "wechat-relay.exe")

    Write-Host "=== Building WeChatRelay Desktop App ($rustTarget) ==="
    pnpm tauri build --target $rustTarget --bundles nsis
    if ($LASTEXITCODE -ne 0) { throw "Failed to build Tauri app for $rustTarget" }
}

if ($Arch -eq "all") {
    Build-Target "x64"
    Build-Target "arm64"
} else {
    Build-Target $Arch
}
