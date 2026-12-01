# Start FlowRad Learn with its local de-identified DICOMweb archive on Windows (no Docker needed).
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts/start-local-stack.ps1

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$DataDir = Join-Path $RepoRoot ".local-data\app-store"
$ArchiveDir = Join-Path $RepoRoot ".local-data\dicom-archive"
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
New-Item -ItemType Directory -Force -Path $ArchiveDir | Out-Null

Write-Host "1/2 Starting FlowRad Local DICOMweb Archive on http://127.0.0.1:8042 ..." -ForegroundColor Cyan
$env:LOCAL_ORTHANC_PORT = "8042"
$env:LOCAL_DICOM_ARCHIVE_DIR = $ArchiveDir
Start-Process -FilePath "npx.cmd" -ArgumentList "tsx", "scripts/local-dicomweb-server.ts" -WorkingDirectory $RepoRoot -WindowStyle Minimized

Start-Sleep -Seconds 2

Write-Host "2/2 Starting FlowRad Learn on http://localhost:3000 ..." -ForegroundColor Green
$env:DATA_DIR = $DataDir
$env:ORTHANC_URL = "http://127.0.0.1:8042"
$env:ORTHANC_USER = "flowrad"
$env:ORTHANC_PASSWORD = "flowrad"
$env:DEMO_AUTH_ENABLED = "1"
$env:BETTER_AUTH_URL = "http://localhost:3000"
if (-not $env:BETTER_AUTH_SECRET) {
  $env:BETTER_AUTH_SECRET = "local-flowrad-dev-secret-change-in-production-0123456789"
}

Write-Host "  -> Teacher Studio & Drive Importer: http://localhost:3000/studio/import" -ForegroundColor Yellow
Write-Host "  -> Practice Tests & Exam Hub:       http://localhost:3000/practice" -ForegroundColor Yellow
Write-Host "  -> Case Library:                    http://localhost:3000/library" -ForegroundColor Yellow
npm run dev
