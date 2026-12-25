[CmdletBinding()]
param([string]$Directory)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitProcess) {
    throw 'Use x64 Windows PowerShell 5.1 or PowerShell 7.'
}
if (!$Directory) { $Directory = Join-Path (Split-Path (Split-Path $PSScriptRoot)) '.tools/zPDF' }
$Directory = [IO.Path]::GetFullPath($Directory)
New-Item -Path $Directory -ItemType Directory -Force | Out-Null
Add-Type -AssemblyName System.IO.Compression.FileSystem

# Official Windows x64 ZIPs. When upgrading, check the new hashes against
# Microsoft release-metadata/10.0/releases.json and Node's SHASUMS256.txt.
function Get-ZpdfBuildTool($VersionFolder, $Url, $Algorithm, $Expected, $Exe) {
    $dir = Join-Path $Directory $VersionFolder
    $binary = Join-Path $dir $Exe
    if (!(Test-Path -LiteralPath $binary -PathType Leaf)) {
        if (Test-Path -LiteralPath $dir) { throw "Incomplete tool directory: $dir. Choose another -Directory." }
        $download = Join-Path $Directory ([Guid]::NewGuid().ToString('N') + '.zip')
        try {
            Write-Host "Downloading $Url"
            & curl.exe -q --fail --silent --show-error --location --proto '=https' --retry 2 --connect-timeout 30 --output $download $Url
            if ($LASTEXITCODE) { throw "Could not download $VersionFolder." }
            if ((Get-FileHash -LiteralPath $download -Algorithm $Algorithm).Hash -ne $Expected) {
                throw "Unexpected $Algorithm digest for $VersionFolder."
            }
            [IO.Compression.ZipFile]::ExtractToDirectory($download, $dir)
            if (!(Test-Path -LiteralPath $binary -PathType Leaf)) { throw "Missing $Exe." }
        } finally { if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download -Force } }
    }
    return Split-Path $binary
}
$dotnet = Get-ZpdfBuildTool 'dotnet-10.0.405' 'https://builds.dotnet.microsoft.com/dotnet/Sdk/10.0.405/dotnet-sdk-10.0.405-win-x64.zip' SHA512 '0f6f74b00a3a610520f722ae54ef00fdd5039df797eae23f42ed705a0d7d156759ca4aedbf888f5039d60d75e9a547e330e03e3f73a567a06c519fb09237c282' 'dotnet.exe'
$node = Get-ZpdfBuildTool 'node-24.24.0' 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip' SHA256 '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc' 'node-v24.24.0-win-x64/node.exe'
$env:DOTNET_ROOT = $dotnet
$env:Path = "$dotnet;$node;" + $env:Path
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'
Write-Output "Build tools enabled for this PowerShell session."
& dotnet.exe --version
if ($LASTEXITCODE) { throw 'Could not run the .NET SDK.' }
& node.exe --version
if ($LASTEXITCODE) { throw 'Could not run Node.js.' }
