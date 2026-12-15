param(
    [Parameter(Mandatory=$true)]
    [string]$ExternalLocation,
    [string]$MsixPath = "$PSScriptRoot\WeChatRelaySparse.msix"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $ExternalLocation)) {
    throw "ExternalLocation does not exist: $ExternalLocation"
}

Write-Host "[WeChatRelay] Registering Windows Sparse MSIX for Share Target..."
Add-AppxPackage -Path $MsixPath -ExternalLocation $ExternalLocation
Write-Host "[WeChatRelay] Done. WeChatRelay is now registered in Windows Share Panel / WeChat 4.1+."
