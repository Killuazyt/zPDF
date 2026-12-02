[CmdletBinding()]
param(
    [string]$OutputDirectory,
    [string]$CertificateThumbprint,
    [switch]$DevelopmentCertificate
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot
if (!$OutputDirectory) { $OutputDirectory = Join-Path (Split-Path $repo) 'dist' }
$outputDir = [IO.Path]::GetFullPath($OutputDirectory)
$stage = Join-Path (Split-Path $repo) ('.scratch/zPDF-build/stage-' + [Guid]::NewGuid().ToString('N'))
$sdkBin = Get-ChildItem "${env:ProgramFiles(x86)}/Windows Kits/10/bin" -Directory |
    Where-Object { $_.Name -match '^10\.0\.\d+\.\d+$' -and (Test-Path (Join-Path $_.FullName 'x64/makeappx.exe')) } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
if (!$sdkBin) { throw 'Install the Windows 10 or 11 SDK packaging tools.' }
if (!$CertificateThumbprint -and !$DevelopmentCertificate) { throw 'Specify -DevelopmentCertificate or -CertificateThumbprint.' }

Push-Location (Join-Path $repo 'web')
try {
    & npm.cmd ci
    if ($LASTEXITCODE) { throw 'npm ci failed.' }
    & npm.cmd run build
    if ($LASTEXITCODE) { throw 'Reader asset build failed.' }
} finally { Pop-Location }

& dotnet publish (Join-Path $repo 'src/ZPdf/ZPdf.csproj') -c Release -r win-x64 --self-contained false -o $stage
if ($LASTEXITCODE) { throw 'Desktop publish failed.' }
New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'AppxManifest.xml') -Destination $stage
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Assets') -Destination $stage -Recurse

$subject = 'CN=zPDF Local Development'
if (!$CertificateThumbprint) {
    $cert = Get-ChildItem Cert:/CurrentUser/My -CodeSigningCert |
        Where-Object { $_.Subject -eq $subject -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date).AddDays(7) } |
        Sort-Object NotAfter -Descending | Select-Object -First 1
    if (!$cert) {
        $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $subject -FriendlyName 'zPDF local package signing' -KeyExportPolicy NonExportable -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 -CertStoreLocation 'Cert:/CurrentUser/My' -NotAfter (Get-Date).AddYears(1)
    }
} else {
    $cert = Get-Item -LiteralPath "Cert:/CurrentUser/My/$CertificateThumbprint"
}
$manifestPath = Join-Path $stage 'AppxManifest.xml'
$manifest = [xml](Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8)
$manifest.Package.Identity.Publisher = $cert.Subject
$manifest.Save($manifestPath)
$msix = Join-Path $outputDir ("zPDF-" + $manifest.Package.Identity.Version + "-x64.msix")
& (Join-Path $sdkBin.FullName 'x64/makeappx.exe') pack /d $stage /p $msix /o
if ($LASTEXITCODE) { throw 'MSIX packaging failed.' }
& (Join-Path $sdkBin.FullName 'x64/signtool.exe') sign /fd SHA256 /sha1 $cert.Thumbprint /s My $msix
if ($LASTEXITCODE) { throw 'MSIX signing failed.' }
Export-Certificate -Cert $cert -FilePath (Join-Path $outputDir 'zPDF-signing.cer') -Force | Out-Null
Write-Output "Package: $msix"
Write-Output "Signer thumbprint: $($cert.Thumbprint)"
Write-Output "Published application: $stage"
