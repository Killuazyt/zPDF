[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Directory,
    [switch]$RequireSignature
)
$ErrorActionPreference = 'Stop'
$Directory = (Resolve-Path -LiteralPath $Directory).Path
$version = ([xml](Get-Content (Join-Path $PSScriptRoot 'AppxManifest.xml') -Raw -Encoding UTF8)).Package.Identity.Version
$portable = "zPDF-$version-win-x64.zip"
$installer = "zPDF-$version-x64.msix"
$expected = @($portable)
if ($RequireSignature) { $expected += @($installer,'zPDF-signing.cer') }
$lines = @(Get-Content -LiteralPath (Join-Path $Directory 'SHA256SUMS.txt'))
if ($lines.Count -ne $expected.Count) { throw 'Unexpected number of checksums.' }
foreach ($name in $expected) {
    $hash = (Get-FileHash -LiteralPath (Join-Path $Directory $name) -Algorithm SHA256).Hash
    if ($lines -notcontains "$hash  $name") { throw "Checksum mismatch: $name" }
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
function Get-DistributionFiles([string]$name) {
    $zip = [IO.Compression.ZipFile]::OpenRead((Join-Path $Directory $name))
    $digests = @{}
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        foreach ($entry in $zip.Entries) {
            $path = $entry.FullName.Replace('\','/')
            if ($path -match '(^/|:|(^|/)\.\.(/|$)|(^|/)(\.env.*|\.git|node_modules|WebView2/EBWebView|library\.json|qa-profiles\.json|translation\.json)(/|$)|\.(key|pfx|pem|p12|pdb|pdf|epub|mobi|azw3|zpdfbackup|log|map)$)' -or $digests.ContainsKey($path)) {
                throw "Unexpected file in $name - $path"
            }
            if (!$entry.Name) { continue }
            $stream = $entry.Open()
            try { $digests[$path] = [Convert]::ToBase64String($sha.ComputeHash($stream)) }
            finally { $stream.Dispose() }
        }
        foreach ($required in 'zPDF.exe','zPDF.dll','coreclr.dll','hostfxr.dll','PresentationFramework.dll',
            'WebView2Loader.dll','web/index.html','web/app.mjs','web/vendor/pdf.worker.min.mjs','web/vendor/LICENSE',
            'web/vendor/foliate-js/LICENSE','web/vendor/epubjs-LICENSE.txt','web/vendor/JSZip-LICENSE.txt',
            'licenses/zPDF.txt','licenses/WebView2/NOTICE.txt','licenses/Microsoft.NETCore.App/LICENSE.TXT','licenses/Microsoft.WindowsDesktop.App/LICENSE') {
            if (!$digests.ContainsKey($required)) { throw "Missing $required in $name" }
        }
        return $digests
    } finally { $zip.Dispose(); $sha.Dispose() }
}
$files = Get-DistributionFiles $portable
if ($RequireSignature) {
    $packed = Get-DistributionFiles $installer
    foreach ($path in $files.Keys) {
        if ($packed[$path] -cne $files[$path]) { throw "MSIX and ZIP differ at $path" }
    }
    if (!$packed['AppxSignature.p7x']) { throw 'Missing MSIX signature.' }
    $signature = Get-AuthenticodeSignature -LiteralPath (Join-Path $Directory $installer)
    $public = Get-PfxCertificate -FilePath (Join-Path $Directory 'zPDF-signing.cer')
    if (!$signature.SignerCertificate -or $signature.SignerCertificate.Thumbprint -ne $public.Thumbprint -or
        $signature.Status -notin 'Valid','NotTrusted','UnknownError') { throw "MSIX signer mismatch: $($signature.Status)" }
    Write-Output "MSIX signature status on this computer: $($signature.Status)"
}
Write-Output "SHA-256 and package inventory passed ($($files.Count) shared files)."
