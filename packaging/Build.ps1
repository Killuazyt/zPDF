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
$sign = $DevelopmentCertificate -or $CertificateThumbprint
if ($DevelopmentCertificate -and $CertificateThumbprint) { throw 'Choose one signing option.' }
if ($sign) {
    $sdkBin = Get-ChildItem "${env:ProgramFiles(x86)}/Windows Kits/10/bin" -Directory |
        Where-Object { $_.Name -match '^10\.0\.\d+\.\d+$' -and (Test-Path (Join-Path $_.FullName 'x64/makeappx.exe')) -and (Test-Path (Join-Path $_.FullName 'x64/signtool.exe')) } |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
    if (!$sdkBin) { throw 'Install the Windows 10 or 11 SDK packaging tools.' }
}
$manifest = [xml](Get-Content (Join-Path $PSScriptRoot 'AppxManifest.xml') -Raw -Encoding UTF8)
$version = $manifest.Package.Identity.Version
$project = Join-Path $repo 'src/ZPdf/ZPdf.csproj'
$desktopVersion = ([xml](Get-Content $project -Raw)).Project.PropertyGroup.Version
$webVersion = (Get-Content (Join-Path $repo 'web/package.json') -Raw | ConvertFrom-Json).version
if ($version -ne "$webVersion.0" -or $desktopVersion -ne $webVersion) { throw 'Package, desktop and reader versions must match.' }

Push-Location $repo
try {
    & npm.cmd --prefix web ci --no-fund --no-audit
    if ($LASTEXITCODE) { throw 'npm ci failed.' }
    & npm.cmd --prefix web run build
    if ($LASTEXITCODE) { throw 'Reader asset build failed.' }
    & dotnet restore $project --locked-mode -r win-x64 -p:SelfContained=true
    if ($LASTEXITCODE) { throw 'Check the SDK and packages.lock.json.' }
    & dotnet publish $project -c Release -r win-x64 --self-contained true --no-restore -o $stage
    if ($LASTEXITCODE) { throw 'Desktop publish failed.' }
} finally { Pop-Location }

# Include the terms shipped with the two runtime packs selected by this SDK.
$runtime = (Get-Content (Join-Path $stage 'zPDF.runtimeconfig.json') -Raw | ConvertFrom-Json).runtimeOptions
$folders = (Get-Content (Join-Path $repo 'src/ZPdf/obj/project.assets.json') -Raw | ConvertFrom-Json).packageFolders.PSObject.Properties.Name
foreach ($framework in $runtime.includedFrameworks) {
    $pack = $framework.name.ToLowerInvariant() + '.runtime.win-x64/' + $framework.version
    $root = $folders | ForEach-Object { Join-Path $_ $pack } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (!$root) { throw "Cannot find $pack." }
    $terms = Get-ChildItem -LiteralPath $root -File | Where-Object Name -Match '^(license|third-party-notices)(\.txt)?$'
    if (!$terms) { throw "Missing license for $pack." }
    $dest = New-Item -ItemType Directory -Force -Path (Join-Path $stage "licenses/$($framework.name)")
    $terms | Copy-Item -Destination $dest.FullName
}

New-Item -ItemType Directory -Force -Path $outputDir | Out-Null
$portable = Join-Path $outputDir "zPDF-$version-win-x64.zip"
Add-Type -AssemblyName System.IO.Compression.FileSystem
$tempZip = Join-Path $outputDir ([Guid]::NewGuid().ToString('N') + '.tmp')
try {
    [IO.Compression.ZipFile]::CreateFromDirectory($stage, $tempZip)
    Move-Item -LiteralPath $tempZip -Destination $portable -Force
} finally { if (Test-Path -LiteralPath $tempZip) { Remove-Item -LiteralPath $tempZip -Force } }
$artifacts = @($portable)
if ($sign) {
    foreach ($asset in 'Logo.png','SmallLogo.png','StoreLogo.png','zPDF.ico') {
        $target = New-Item -ItemType Directory -Force -Path (Join-Path $stage 'Assets')
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "Assets/$asset") -Destination $target.FullName
    }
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
    if (!$cert.HasPrivateKey -or $cert.NotAfter -le (Get-Date)) { throw 'Signing requires a valid private key in CurrentUser/My.' }
    $manifest.Package.Identity.Publisher = $cert.Subject
    $manifest.Save($manifestPath)
    $msix = Join-Path $outputDir ("zPDF-" + $manifest.Package.Identity.Version + "-x64.msix")
    & (Join-Path $sdkBin.FullName 'x64/makeappx.exe') pack /d $stage /p $msix /o | Select-Object -Last 3
    if ($LASTEXITCODE) { throw 'MSIX packaging failed.' }
    & (Join-Path $sdkBin.FullName 'x64/signtool.exe') sign /fd SHA256 /sha1 $cert.Thumbprint /s My $msix
    if ($LASTEXITCODE) { throw 'MSIX signing failed.' }
    $publicCert = Join-Path $outputDir 'zPDF-signing.cer'
    Export-Certificate -Cert $cert -FilePath $publicCert -Force | Out-Null
    $artifacts += @($msix,$publicCert)
    Write-Output "Signer thumbprint: $($cert.Thumbprint)"
}
$hashes = foreach ($file in $artifacts) {
    (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() + '  ' + [IO.Path]::GetFileName($file)
}
$hashes | Set-Content -LiteralPath (Join-Path $outputDir 'SHA256SUMS.txt') -Encoding ASCII
& (Join-Path $PSScriptRoot 'Test-Release.ps1') -Directory $outputDir -RequireSignature:$sign
Write-Output "Packages: $outputDir"
Write-Output "Published application: $stage"
