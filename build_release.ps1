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
    $install = & $vswhere -latest -products '*' -requires Microsoft.Component.MSBuild Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if (!$install) { throw 'Visual Studio with MSBuild and the x86/x64 C++ workload was not found.' }
    $msbuild = Join-Path $install 'MSBuild/Current/Bin/MSBuild.exe'
    if (!(Test-Path -LiteralPath $msbuild)) { throw "MSBuild not found: $msbuild" }

    # Use the selected installation's default C++ toolset (v143 on VS 2022, v145 on VS 2026).
    $version = (Get-Content -LiteralPath (Join-Path $install 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt') -TotalCount 1).Trim()
    if ($version -notmatch '^14\.([0-9])[0-9]\.') { throw "Unrecognized VC tools version: $version" }
    $toolset = 'v14' + $Matches[1]
    $plugins = Join-Path $stage 'plugins'
    New-Item -ItemType Directory -Path $plugins -Force | Out-Null
    Write-Host '[1/4] Building the Release x64 plugin...'
    Invoke-Build (Join-Path $root 'scs-telemetry/vs2012/scs-telemetry.vcxproj') @('/t:Rebuild', '/p:Configuration=Release', '/p:Platform=x64', "/p:PlatformToolset=$toolset", "/p:OutDir=$plugins/", "/p:IntDir=$build/native/")
    $plugin = Join-Path $plugins 'scs-telemetry.dll'
    Assert-X64Dll $plugin
    Get-ChildItem -LiteralPath $plugins -File | Where-Object Name -ne 'scs-telemetry.dll' | Remove-Item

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
    Invoke-Build (Join-Path $root 'scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/SCSSdkClient.Demo.csproj') @('/t:Rebuild', '/p:Configuration=Release', '/p:Platform=AnyCPU', '/p:ResolveNuGetPackages=false', "/p:OutDir=$stage/")
    foreach ($required in 'ETS2_Telemetry_Server.exe', 'SCSSdkClient.dll', 'Newtonsoft.Json.dll') {
        if (!(Test-Path -LiteralPath (Join-Path $stage $required) -PathType Leaf)) { throw "Server build output missing: $required" }
    }

    Write-Host '[3/4] Copying the dashboard and game maps...'
    $overlay = Join-Path $root 'overlay'
    if (!(Test-Path -LiteralPath (Join-Path $overlay 'dashboard.html'))) { throw 'overlay/dashboard.html is missing.' }
    foreach ($game in 'ets2', 'ats') {
        if (!(Test-Path -LiteralPath (Join-Path $overlay "map/maps/$game/tiles"))) { throw "$game map tiles are missing." }
    }
    & robocopy.exe $overlay (Join-Path $stage 'overlay') /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
    if ($LASTEXITCODE -ge 8) { throw "Dashboard copy failed ($LASTEXITCODE)." }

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
