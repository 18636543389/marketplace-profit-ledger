$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'data/tools'
New-Item -ItemType Directory -Path $target -Force | Out-Null
$exe = Join-Path $target 'cloudflared-2026.11.2.exe'
if (-not (Test-Path -LiteralPath $exe)) {
    Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-windows-amd64.exe' -OutFile $exe
}
$digest = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
if ($digest -ne '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113') {
    throw 'Cloudflare connector SHA-256 validation failed.'
}
Write-Output 'Cloudflare connector verified: 2026.11.2'
