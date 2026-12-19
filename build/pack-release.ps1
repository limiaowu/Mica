# The public entry point is pack.ps1. Keep build output separate from release assets.
param([switch]$Installer, [string]$IsccPath, [switch]$SkipBuild, [string]$PreviewName)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
[xml]$props = Get-Content -LiteralPath (Join-Path $repo 'Directory.Build.props')
$version = [string]$props.Project.PropertyGroup.Version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Version must be major.minor.patch.' }
$project = Join-Path $repo 'Mica\Mica.csproj'
$output = Join-Path $repo 'Mica\bin\x64\Release\net8.0-windows10.0.19041.0\win-x64'
$releaseRoot = Join-Path $repo 'dist'
if ($PreviewName -and $PreviewName -notmatch '^bounded-preview-\d{8}-\d{4,6}$') {
    throw 'PreviewName must be bounded-preview-YYYYMMDD-HHMM[SS].'
}
$dist = if ($PreviewName) { Join-Path $releaseRoot $PreviewName } else { $releaseRoot }
if ($PreviewName -and (Test-Path -LiteralPath $dist)) { throw 'Preview output already exists.' }
$stage = Join-Path $dist 'Mica'
if (-not $SkipBuild) {
    dotnet build $project -c Release -p:Platform=x64 -r win-x64 --self-contained true
    if ($LASTEXITCODE -ne 0) { throw 'Release build failed.' }
    # Content globs are evaluated before BuildEditor creates newly added web chunks.
    dotnet build $project -c Release -p:Platform=x64 -r win-x64 --self-contained true -p:SkipEditorBuild=true
    if ($LASTEXITCODE -ne 0) { throw 'Content collection build failed.' }
}
foreach ($file in @('Mica.exe', 'Mica.pri', 'Assets\Editor\index.html', 'Assets\Editor\export.html', 'Assets\Editor\compare.html', 'Assets\Editor\presentation.html', 'apply-update.ps1')) {
    if (-not (Test-Path -LiteralPath (Join-Path $output $file))) { throw "Missing release file: $file" }
}
$binaryVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $output 'Mica.exe')).FileVersion
if ([version]$binaryVersion -ne [version]"$version.0") { throw 'Build output version differs from Directory.Build.props. Rebuild before packaging.' }
# Only the known staging directory is replaced, never other release assets or user data.
if ([IO.Path]::GetFullPath($stage) -ne [IO.Path]::GetFullPath((Join-Path $dist 'Mica'))) { throw 'Invalid staging path.' }
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $dist | Out-Null
Copy-Item -LiteralPath $output -Destination $stage -Recurse
Get-ChildItem -LiteralPath $stage -Recurse -File -Filter '*.pdb' | Remove-Item -Force
foreach ($folder in @('publish', 'logs', 'Mica.exe.WebView2')) {
    $target = [IO.Path]::GetFullPath((Join-Path $stage $folder))
    if (-not $target.StartsWith([IO.Path]::GetFullPath($stage) + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid cleanup path.' }
    if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
}
# Replace Editor as a whole to exclude obsolete Vite chunks in the incremental bin directory.
$editorTarget = [IO.Path]::GetFullPath((Join-Path $stage 'Assets\Editor'))
if (-not $editorTarget.StartsWith([IO.Path]::GetFullPath($stage) + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid editor path.' }
Remove-Item -LiteralPath $editorTarget -Recurse -Force
Copy-Item -LiteralPath (Join-Path $repo 'Mica\Assets\Editor') -Destination $editorTarget -Recurse
$zip = Join-Path $dist "Mica-$version-x64.zip"
Compress-Archive -LiteralPath $stage -DestinationPath $zip -Force
Copy-Item -LiteralPath $zip -Destination (Join-Path $dist 'Mica.zip') -Force
Write-Host "ZIP: $zip"

if ($Installer) {
    if (-not $IsccPath) {
        $candidates = @((Join-Path $PSScriptRoot 'tools\InnoSetup\ISCC.exe'), "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe", "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe")
        $IsccPath = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (-not $IsccPath) { throw 'Install Inno Setup 6.7+ or pass -IsccPath. ZIP was created successfully.' }
    $bootstrapper = Join-Path $PSScriptRoot 'tools\MicrosoftEdgeWebview2Setup.exe'
    if (-not (Test-Path -LiteralPath $bootstrapper)) {
        New-Item -ItemType Directory -Force -Path (Split-Path $bootstrapper) | Out-Null
        Invoke-WebRequest 'https://go.microsoft.com/fwlink/p/?LinkId=2124703' -OutFile $bootstrapper -UseBasicParsing
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $bootstrapper
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw 'Invalid Microsoft WebView2 bootstrapper signature.' }
    & $IsccPath "/DAppVersion=$version" "/DSourceDir=$stage" "/DOutputDir=$dist" "/DBootstrapper=$bootstrapper" (Join-Path $PSScriptRoot 'Mica.iss')
    if ($LASTEXITCODE -ne 0) { throw 'Installer compilation failed.' }
}
$assets = @($zip)
$setup = Join-Path $dist "Mica-Setup-$version-x64.exe"
if ($Installer -and (Test-Path -LiteralPath $setup)) { $assets += $setup }
if ($Installer -and (Test-Path -LiteralPath $setup)) {
    @{ version = $version; sha256 = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLowerInvariant(); size = (Get-Item -LiteralPath $setup).Length } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $dist 'update.json') -Encoding ascii
    $assets += (Join-Path $dist 'update.json')
}
$assets | ForEach-Object { $hash = Get-FileHash -LiteralPath $_ -Algorithm SHA256; "$($hash.Hash.ToLowerInvariant())  $([IO.Path]::GetFileName($_))" } |
    Set-Content -LiteralPath (Join-Path $dist 'SHA256SUMS.txt') -Encoding ascii
# Keep each release's metadata beside its binaries so a later build cannot mix versions.
$releaseFolder = Join-Path $dist "v$version"
New-Item -ItemType Directory -Force -Path $releaseFolder | Out-Null
foreach ($asset in ($assets + (Join-Path $dist 'SHA256SUMS.txt'))) {
    Copy-Item -LiteralPath $asset -Destination $releaseFolder -Force
}
Write-Host "Release bundle: $releaseFolder"
Write-Host 'Publish versioned ZIP, Setup, update.json, and SHA256SUMS.txt to the matching vX.Y.Z GitHub Release.'
