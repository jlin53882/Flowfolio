$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Push-Location (Join-Path $Root "frontend")
try {
    if (-not (Test-Path "node_modules")) {
        npm install
        if ($LASTEXITCODE -ne 0) { throw "前端套件安裝失敗。" }
    }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "前端編譯失敗，dist 可能還是舊版。" }
} finally {
    Pop-Location
}
Write-Host "前端編譯完成：$Root\frontend\dist" -ForegroundColor Green
