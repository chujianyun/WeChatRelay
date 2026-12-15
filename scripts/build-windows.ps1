param(
    [ValidateSet("x64", "arm64", "all")]
    [string]$Arch = "x64"
)

$ErrorActionPreference = "Stop"

function Build-Target([string]$TargetArch) {
    $rustTarget = if ($TargetArch -eq "arm64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
    Write-Host "=== Building WeChatRelay CLI ($rustTarget) ==="
    cargo build --release -p wechat-relay-cli --target $rustTarget

    Write-Host "=== Building WeChatRelay Desktop App ($rustTarget) ==="
    pnpm tauri build --target $rustTarget --bundles nsis,msi
}

if ($Arch -eq "all") {
    Build-Target "x64"
    Build-Target "arm64"
} else {
    Build-Target $Arch
}
