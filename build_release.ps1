param([switch]$DebugServer)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$release = Join-Path $root 'release'
$build = Join-Path $root ('build/release-' + [Guid]::NewGuid().ToString('N'))
$stage = Join-Path $build 'distribution'
$backup = Join-Path $build 'previous'

function Invoke-Build([string]$project, [string[]]$properties) {
    & $msbuild $project /nologo /m /verbosity:minimal @properties
    if ($LASTEXITCODE -ne 0) { throw "MSBuild failed ($LASTEXITCODE): $project" }
}

function Assert-X64Dll([string]$path) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Plugin DLL missing: $path" }
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($path))
    try {
        if ($reader.ReadUInt16() -ne 0x5A4D) { throw "Missing DOS header: $path" }
        $reader.BaseStream.Position = 0x3C
        $reader.BaseStream.Position = $reader.ReadUInt32()
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) {
            throw "Plugin is not a Windows x64 PE image: $path"
        }
        $reader.BaseStream.Position += 16
        if (($reader.ReadUInt16() -band 0x2000) -eq 0 -or $reader.ReadUInt16() -ne 0x20B) {
            throw "Plugin is not a PE32+ DLL: $path"
        }
    } finally { $reader.Dispose() }
}

try {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (!(Test-Path -LiteralPath $vswhere)) { throw 'Install Visual Studio or Build Tools with MSBuild and Desktop development with C++.' }
    $components = @('Microsoft.Component.MSBuild')
    if (!$DebugServer) { $components += 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64' }
    $install = & $vswhere -latest -products '*' -requires @components -property installationPath
    if (!$install) { throw "Visual Studio installation missing required components: $components" }
    $msbuild = Join-Path $install 'MSBuild/Current/Bin/MSBuild.exe'
    if (!(Test-Path -LiteralPath $msbuild)) { throw "MSBuild not found: $msbuild" }

    $configuration = 'Release'
    if ($DebugServer) {
        $configuration = 'Debug'
        $stage = Join-Path $root 'scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/bin/Debug'
    } else {
        # Use the selected installation's default C++ toolset (v143 on VS 2022, v145 on VS 2026).
        $version = (Get-Content -LiteralPath (Join-Path $install 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt') -TotalCount 1).Trim()
        if ($version -match '^14\.[34][0-9]\.') { $toolset = 'v143' }
        elseif ($version -match '^14\.5[0-9]\.') { $toolset = 'v145' }
        else { throw "Unrecognized VC tools version: $version" }
        $plugins = Join-Path $stage 'plugins'
        New-Item -ItemType Directory -Path $plugins -Force | Out-Null
        Write-Host '[1/4] Building the Release x64 plugin...'
        Invoke-Build (Join-Path $root 'scs-telemetry/vs2012/scs-telemetry.vcxproj') @('/t:Rebuild', '/p:Configuration=Release', '/p:Platform=x64', "/p:PlatformToolset=$toolset", "/p:OutDir=$plugins/", "/p:IntDir=$build/native/")
        $plugin = Join-Path $plugins 'scs-telemetry.dll'
        Assert-X64Dll $plugin
        Get-ChildItem -LiteralPath $plugins -File | Where-Object Name -ne 'scs-telemetry.dll' | Remove-Item
    }

    Write-Host '[2/4] Building the .NET Framework 4.8 server...'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    foreach ($relative in 'scs-client/C#/SCSSdkClient.Demo', 'scs-client/C#/SCSSdkClient') {
        $package = Join-Path $root "$relative/packages/Newtonsoft.Json.11.0.2"
        $json = Join-Path $package 'lib/net45/Newtonsoft.Json.dll'
        if (!(Test-Path -LiteralPath $json)) {
            $archive = [IO.Compression.ZipFile]::OpenRead((Join-Path $package 'Newtonsoft.Json.11.0.2.nupkg'))
            try {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry('lib/net45/Newtonsoft.Json.dll'), $json, $true)
            } finally { $archive.Dispose() }
        }
    }
    $serverOptions = @('/t:Rebuild', "/p:Configuration=$configuration", '/p:Platform=AnyCPU', '/p:ResolveNuGetPackages=false')
    if (!$DebugServer) { $serverOptions += "/p:OutDir=$stage/" }
    Invoke-Build (Join-Path $root 'scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/SCSSdkClient.Demo.csproj') $serverOptions
    foreach ($required in 'ETS2_Telemetry_Server.exe', 'SCSSdkClient.dll', 'Newtonsoft.Json.dll') {
        if (!(Test-Path -LiteralPath (Join-Path $stage $required) -PathType Leaf)) { throw "Server build output missing: $required" }
    }

    Write-Host '[3/4] Copying the dashboard and game maps...'
    $overlay = Join-Path $root 'overlay'
    $assets = @('dashboard.html', 'layout.css', 'layout.js', 'metrics.js', 'navigation.js', 'journal.js',
        'connect.html', 'connect.js', 'vendor/qrcode.min.js', 'vendor/qrcode.LICENSE.txt',
        'map/img/player_proportions.png', 'map/maps/ets2/js/ol.js', 'map/maps/ets2/config.json', 'map/maps/ets2/tiles/0/0/0.png')
    if (Test-Path -LiteralPath (Join-Path $overlay 'map/maps/ats/tiles')) {
        $assets += 'map/maps/ats/config.json', 'map/maps/ats/tiles/0/0_0.png'
    } else {
        Write-Warning 'ATS tiles are unavailable. The dashboard will show a map unavailable message for ATS.'
    }
    foreach ($asset in $assets) {
        if (!(Test-Path -LiteralPath (Join-Path $overlay $asset) -PathType Leaf)) { throw "Missing dashboard asset: $asset" }
    }
    & robocopy.exe $overlay (Join-Path $stage 'overlay') /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
    if ($LASTEXITCODE -ge 8) { throw "Dashboard copy failed ($LASTEXITCODE)." }
    foreach ($asset in $assets) {
        if (!(Test-Path -LiteralPath (Join-Path $stage "overlay/$asset") -PathType Leaf)) { throw "Missing copied asset: $asset" }
    }
    if ($DebugServer) {
        Write-Host "Debug server ready: $stage"
        exit 0
    }

    Write-Host '[4/4] Publishing the verified distribution...'
    if (Test-Path -LiteralPath $release) { [IO.Directory]::Move($release, $backup) }
    try { [IO.Directory]::Move($stage, $release) }
    catch {
        if (Test-Path -LiteralPath $backup) { [IO.Directory]::Move($backup, $release) }
        throw
    }
    if (Test-Path -LiteralPath $backup) { Write-Host "Previous distribution: $backup" }
    Write-Host "Release ready: $release"
    exit 0
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Build files: $build"
    exit 1
}
