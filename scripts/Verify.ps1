[CmdletBinding()]
param([switch]$AllowMissingEnglishOcr, [switch]$SkipDesktop)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitProcess) {
    throw 'Use x64 Windows PowerShell 5.1 or PowerShell 7.'
}
Push-Location $repo
try {
    $sdk = & dotnet --version
    if ($LASTEXITCODE -or $sdk -notmatch '^10\.0\.') { throw 'Install the x64 .NET 10 SDK.' }
    $node = & node --version
    if ($LASTEXITCODE -or [int]($node.TrimStart('v').Split('.')[0]) -lt 24) { throw 'Install Node.js 24 or later.' }
    if (!$env:BROWSER_PATH) {
        $env:BROWSER_PATH = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
            "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
            "$env:ProgramFiles\Google\Chrome\Application\chrome.exe") |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    }
    if (!$env:BROWSER_PATH -or !(Test-Path -LiteralPath $env:BROWSER_PATH -PathType Leaf)) {
        throw 'Install Edge or set BROWSER_PATH to an Edge or Chrome executable.'
    }
    Write-Output ".NET SDK $sdk, Node $node, browser $env:BROWSER_PATH"
    & npm.cmd --prefix web ci --no-fund --no-audit
    if ($LASTEXITCODE) { throw 'Web dependency restore failed.' }
    & npm.cmd --prefix web test
    if ($LASTEXITCODE) { throw 'Reader unit tests failed.' }
    & npm.cmd --prefix web run test:epub
    if ($LASTEXITCODE) { throw 'Browser tests failed.' }
    & dotnet restore src/ZPdf/ZPdf.csproj --locked-mode
    if ($LASTEXITCODE) { throw 'Desktop dependency restore failed.' }
    & dotnet build src/ZPdf/ZPdf.csproj -c Release --no-restore
    if ($LASTEXITCODE) { throw 'Desktop build failed.' }
    & dotnet run --project tests/TranslationChecks -c Release
    if ($LASTEXITCODE) { throw 'Translation, QA or library checks failed.' }
    $ocrOptions = @()
    if ($AllowMissingEnglishOcr) { $ocrOptions += '--allow-missing-language' }
    & dotnet run --project tests/OcrChecks -c Release -- @ocrOptions
    if ($LASTEXITCODE) { throw 'OCR checks failed.' }
    if (!$SkipDesktop) {
        & dotnet run --project tests/DesktopChecks -c Release
        if ($LASTEXITCODE) { throw 'WebView2 desktop migration failed.' }
    }
} finally { Pop-Location }
