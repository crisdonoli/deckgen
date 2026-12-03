<#
.SYNOPSIS
    Rebuilds DeckGen Studio (PyInstaller --onedir) and its Windows installer (Inno Setup).
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1
#>
[CmdletBinding()]
param(
    [switch]$SkipInstaller
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Push-Location $RepoRoot

try {
    $Python = Join-Path $RepoRoot "venv\Scripts\python.exe"
    if (-not (Test-Path $Python)) {
        throw "No se encontró el entorno virtual en '$Python'. Créalo con: python -m venv venv && .\venv\Scripts\python.exe -m pip install -r requirements.txt pyinstaller"
    }

    Write-Host "[1/2] Compilando DeckGenStudio.exe con PyInstaller..." -ForegroundColor Cyan
    & $Python -m PyInstaller --clean --noconfirm build.spec
    if ($LASTEXITCODE -ne 0) {
        throw "PyInstaller falló con código $LASTEXITCODE"
    }

    if ($SkipInstaller) {
        Write-Host "Compilación PyInstaller completada en dist\DeckGenStudio\." -ForegroundColor Green
        return
    }

    $IsccCandidates = @(
        "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
        "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
        "C:\Program Files\Inno Setup 6\ISCC.exe"
    )
    $Iscc = $IsccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $Iscc) {
        $Cmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
        if ($Cmd) { $Iscc = $Cmd.Source }
    }
    if (-not $Iscc) {
        throw "No se encontró ISCC.exe (Inno Setup 6). Instálalo con: winget install JRSoftware.InnoSetup"
    }

    Write-Host "[2/2] Compilando instalador con Inno Setup ($Iscc)..." -ForegroundColor Cyan
    & $Iscc "installer.iss"
    if ($LASTEXITCODE -ne 0) {
        throw "Inno Setup falló con código $LASTEXITCODE"
    }

    Write-Host "Listo. Instalador generado en: $(Join-Path $RepoRoot 'Output\Setup_DeckGenStudio.exe')" -ForegroundColor Green
}
finally {
    Pop-Location
}
