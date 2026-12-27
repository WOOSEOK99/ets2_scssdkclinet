param(
    [ValidateSet('Full', 'Fast', 'Overlay')]
    [string]$Mode = 'Full',
    [switch]$DebugServer,
    [switch]$ExcludeBuiltinMaps
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$release = Join-Path $root 'release'
$overlaySource = Join-Path $root 'overlay'
$stateDir = Join-Path $root 'build/state'
$buildManifestPath = Join-Path $stateDir 'build-manifest.json'
$overlayManifestPath = Join-Path $stateDir 'managed-overlay-manifest.json'
$previousRelease = Join-Path $root 'build/previous-release'
$rollbackDir = Join-Path $root 'build/fast-rollback'
$stage = $null
$build = $null

function Get-StringHash([string]$text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($text)
        return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '')
    } finally { $sha.Dispose() }
}

function Get-FileSha256([string]$path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
        return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '')
    } finally {
        $stream.Dispose()
        $sha.Dispose()
    }
}

function Get-RelativePath([string]$basePath, [string]$fullPath) {
    $base = [IO.Path]::GetFullPath($basePath).TrimEnd('\', '/') + '\'
    $full = [IO.Path]::GetFullPath($fullPath)
    if ($full.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) {
        return $full.Substring($base.Length).Replace('\', '/')
    }
    throw "Path is outside base directory: $fullPath"
}

function Is-TilePath([string]$relPath) {
    $norm = $relPath.Replace('\', '/').ToLowerInvariant()
    return $norm.StartsWith('map/maps/ets2/tiles/') -or $norm.StartsWith('map/maps/ats/tiles/')
}

function Get-ManagedOverlayFiles([string]$dir) {
    $result = @{}
    if (!(Test-Path -LiteralPath $dir -PathType Container)) { return $result }
    $prefixLen = [IO.Path]::GetFullPath($dir).TrimEnd('\', '/').Length + 1
    $stack = [Collections.Generic.Stack[string]]::new()
    $stack.Push([IO.Path]::GetFullPath($dir))
    while ($stack.Count -gt 0) {
        $current = $stack.Pop()
        foreach ($sub in [IO.Directory]::GetDirectories($current)) {
            $relDir = $sub.Substring($prefixLen).Replace('\', '/').ToLowerInvariant() + '/'
            if ($relDir -eq 'map/maps/ets2/tiles/' -or $relDir -eq 'map/maps/ats/tiles/') { continue }
            $stack.Push($sub)
        }
        foreach ($file in [IO.Directory]::GetFiles($current)) {
            $rel = $file.Substring($prefixLen).Replace('\', '/')
            if (Is-TilePath $rel) { continue }
            $result[$rel] = Get-FileSha256 $file
        }
    }
    return $result
}

function Get-InputsHash([string[]]$entries, [string[]]$excludeSegments, [string]$extra = '') {
    $lines = [Collections.Generic.List[string]]::new()
    if ($extra) { $lines.Add("EXTRA:$extra") }
    $allFiles = [Collections.Generic.List[string]]::new()
    foreach ($entry in $entries) {
        $full = Join-Path $root $entry
        if (!(Test-Path -LiteralPath $full)) { continue }
        if (Test-Path -LiteralPath $full -PathType Leaf) {
            $allFiles.Add([IO.Path]::GetFullPath($full))
        } else {
            Get-ChildItem -LiteralPath $full -Recurse -File | ForEach-Object {
                $rel = Get-RelativePath $root $_.FullName
                $skip = $false
                foreach ($seg in $excludeSegments) {
                    if ($rel -match $seg) { $skip = $true; break }
                }
                if (!$skip) { $allFiles.Add($_.FullName) }
            }
        }
    }
    $sorted = $allFiles | Sort-Object -Unique
    foreach ($file in $sorted) {
        $rel = Get-RelativePath $root $file
        $hash = Get-FileSha256 $file
        $lines.Add("$rel|$hash")
    }
    return Get-StringHash ($lines -join "`n")
}

function Load-JsonFile([string]$path) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    try { return Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { return $null }
}

function Save-JsonFile([string]$path, $object) {
    $dir = Split-Path -Parent $path
    if (!(Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $tmp = "$path.tmp"
    $json = $object | ConvertTo-Json -Depth 6
    [IO.File]::WriteAllText($tmp, $json, [Text.UTF8Encoding]::new($false))
    if (Test-Path -LiteralPath $path) {
        [IO.File]::Replace($tmp, $path, [NullString]::Value)
    } else {
        [IO.File]::Move($tmp, $path)
    }
}

function Invoke-Build([string]$msbuild, [string]$project, [string[]]$properties) {
    & $msbuild $project /nologo /m /verbosity:minimal @properties
    if ($LASTEXITCODE -ne 0) { throw "MSBuild failed ($LASTEXITCODE): $project" }
}

function Get-VsInfo([bool]$requireCpp) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (!(Test-Path -LiteralPath $vswhere)) { throw 'Install Visual Studio or Build Tools with MSBuild and Desktop development with C++.' }
    $components = @('Microsoft.Component.MSBuild')
    if ($requireCpp) { $components += 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64' }
    $install = & $vswhere -latest -products '*' -requires @components -property installationPath
    if (!$install) { throw "Visual Studio installation missing required components: $components" }
    $msbuild = Join-Path $install 'MSBuild/Current/Bin/MSBuild.exe'
    if (!(Test-Path -LiteralPath $msbuild)) { throw "MSBuild not found: $msbuild" }
    $toolset = $null
    if ($requireCpp) {
        $vcVersionFile = Join-Path $install 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt'
        if (Test-Path -LiteralPath $vcVersionFile) {
            $version = (Get-Content -LiteralPath $vcVersionFile -TotalCount 1).Trim()
            if ($version -match '^14\.[34][0-9]\.') { $toolset = 'v143' }
            elseif ($version -match '^14\.5[0-9]\.') { $toolset = 'v145' }
            else { throw "Unrecognized VC tools version: $version" }
        }
    }
    return @{ Install = $install; MsBuild = $msbuild; Toolset = $toolset }
}

function Assert-X64Dll([string]$path) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "Plugin DLL missing: $path" }
    $reader = [IO.BinaryReader]::new([IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite))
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

function Get-CoreOverlayAssets([bool]$includeBuiltinMaps = $true) {
    $assets = @('dashboard.html', 'layout.css', 'layout.js', 'metrics.js', 'navigation.js',
        'nav-poi.js', 'nav-guidance.js', 'nav-replay.js', 'nav-maps.js', 'journal.js',
        'connect.html', 'connect.js', 'vendor/qrcode.min.js', 'vendor/qrcode.LICENSE.txt',
        'map/img/player_proportions.png', 'map/maps/ets2/js/ol.js', 'map/maps/ets2/config.json')
    if (Test-Path -LiteralPath (Join-Path $overlaySource 'map/maps/ats/config.json') -PathType Leaf) {
        $assets += 'map/maps/ats/config.json'
    }
    if ($includeBuiltinMaps) {
        $assets += 'map/maps/ets2/tiles/0/0/0.png'
        if (Test-Path -LiteralPath (Join-Path $overlaySource 'map/maps/ats/tiles')) {
            $assets += 'map/maps/ats/tiles/0/0_0.png'
        } else {
            Write-Warning 'ATS tiles are unavailable. The dashboard will show a map unavailable message for ATS.'
        }
    }
    return $assets
}

function Assert-NoBuiltinMapTiles([string]$overlayRoot) {
    $found = [Collections.Generic.List[string]]::new()
    foreach ($tileRel in @('map/maps/ets2/tiles', 'map/maps/ats/tiles')) {
        $tilePath = Join-Path $overlayRoot $tileRel
        if (Test-Path -LiteralPath $tilePath) {
            $found.Add($tileRel)
        }
    }
    $mapsDir = Join-Path $overlayRoot 'map/maps'
    if (Test-Path -LiteralPath $mapsDir -PathType Container) {
        Get-ChildItem -LiteralPath $mapsDir -Directory -Recurse -Filter 'tiles' -ErrorAction SilentlyContinue | ForEach-Object {
            $rel = Get-RelativePath $overlayRoot $_.FullName
            if (!$found.Contains($rel)) { $found.Add($rel) }
        }
    }
    if ($found.Count -gt 0) {
        throw ("내장 지도 타일 제외 검증 실패. 발견된 타일 경로: " + ($found -join ', '))
    }
}

function Resolve-ReleaseIncludesBuiltinMaps($manifest) {
    if ($ExcludeBuiltinMaps) { return $false }
    if ($manifest -and ($null -ne $manifest.PSObject.Properties['includeBuiltinMaps'])) {
        return [bool]$manifest.includeBuiltinMaps
    }
    return (Test-Path -LiteralPath (Join-Path $release 'overlay/map/maps/ets2/tiles') -PathType Container)
}

function Assert-RequiredReleaseArtifacts([bool]$requireBuiltinMaps = $true) {
    $required = @(
        'ETS2_Telemetry_Server.exe',
        'SCSSdkClient.dll',
        'Newtonsoft.Json.dll',
        'plugins/scs-telemetry.dll',
        'overlay/dashboard.html',
        'overlay/map/img/player_proportions.png',
        'overlay/map/maps/ets2/js/ol.js',
        'overlay/map/maps/ets2/config.json'
    )
    if ($requireBuiltinMaps) {
        $required += 'overlay/map/maps/ets2/tiles/0/0/0.png'
    }
    $missing = @()
    foreach ($item in $required) {
        if (!(Test-Path -LiteralPath (Join-Path $release $item) -PathType Leaf)) {
            $missing += $item
        }
    }
    if ($missing.Count -gt 0) {
        throw ("최초 전체 빌드가 필요합니다. build_release.bat 또는 build_release_nomap.bat을 먼저 실행하세요. 누락된 산출물: " + ($missing -join ', '))
    }
}

function Test-FileLocked([string]$path) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
    try {
        $s = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        $s.Dispose()
        return $false
    } catch [IO.IOException] {
        return $true
    }
}

function Assert-ServerNotRunning([string[]]$filesToCheck) {
    $releaseExe = [IO.Path]::GetFullPath((Join-Path $release 'ETS2_Telemetry_Server.exe'))
    $procs = Get-Process -Name 'ETS2_Telemetry_Server' -ErrorAction SilentlyContinue
    foreach ($proc in $procs) {
        try {
            if ($proc.Path -and ([IO.Path]::GetFullPath($proc.Path) -ieq $releaseExe)) {
                throw "release\ETS2_Telemetry_Server.exe가 실행 중입니다 (PID $($proc.Id)). 서버를 종료한 뒤 다시 시도하세요."
            }
        } catch [ComponentModel.Win32Exception] {
            if (Test-FileLocked $releaseExe) {
                throw "release\ETS2_Telemetry_Server.exe가 실행 중이거나 잠겨 있습니다. 서버를 종료한 뒤 다시 시도하세요."
            }
        }
    }
    foreach ($file in $filesToCheck) {
        if (Test-FileLocked $file) {
            throw "배포 파일이 다른 프로세스에 의해 점유되어 있습니다: $file. 실행 중인 서버를 종료한 뒤 다시 시도하세요."
        }
    }
}

function Ensure-NewtonsoftPackage {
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
}

function Clear-Directory([string]$path) {
    if (Test-Path -LiteralPath $path) {
        Remove-Item -LiteralPath $path -Recurse -Force
    }
}

function Copy-WithRollback([string]$src, [string]$dst, [Collections.Generic.List[hashtable]]$actions, [string]$backupRoot) {
    $dstDir = Split-Path -Parent $dst
    if (!(Test-Path -LiteralPath $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
    if (Test-Path -LiteralPath $dst -PathType Leaf) {
        $backupPath = Join-Path $backupRoot ([Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
        [IO.File]::Copy($dst, $backupPath, $true)
        $actions.Add(@{ Type = 'replace'; Target = $dst; Backup = $backupPath })
    } else {
        $actions.Add(@{ Type = 'create'; Target = $dst; Backup = $null })
    }
    [IO.File]::Copy($src, $dst, $true)
}

function Delete-WithRollback([string]$dst, [Collections.Generic.List[hashtable]]$actions, [string]$backupRoot) {
    if (!(Test-Path -LiteralPath $dst -PathType Leaf)) { return }
    $backupPath = Join-Path $backupRoot ([Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $backupRoot -Force | Out-Null
    [IO.File]::Copy($dst, $backupPath, $true)
    $actions.Add(@{ Type = 'delete'; Target = $dst; Backup = $backupPath })
    [IO.File]::Delete($dst)
}

function Undo-Rollback([Collections.Generic.List[hashtable]]$actions) {
    for ($i = $actions.Count - 1; $i -ge 0; $i--) {
        $act = $actions[$i]
        try {
            if ($act.Type -eq 'create') {
                if (Test-Path -LiteralPath $act.Target -PathType Leaf) { [IO.File]::Delete($act.Target) }
            } else {
                $dir = Split-Path -Parent $act.Target
                if (!(Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
                if ($act.Backup -and (Test-Path -LiteralPath $act.Backup -PathType Leaf)) {
                    [IO.File]::Copy($act.Backup, $act.Target, $true)
                }
            }
        } catch {
            Write-Warning "롤백 실패: $($act.Target) - $($_.Exception.Message)"
        }
    }
}

function Remove-EmptyNonTileDirs([string]$rootDir) {
    if (!(Test-Path -LiteralPath $rootDir -PathType Container)) { return }
    $prefixLen = [IO.Path]::GetFullPath($rootDir).TrimEnd('\', '/').Length + 1
    $dirs = Get-ChildItem -LiteralPath $rootDir -Recurse -Directory | Sort-Object { $_.FullName.Length } -Descending
    foreach ($d in $dirs) {
        $rel = $d.FullName.Substring($prefixLen).Replace('\', '/').ToLowerInvariant()
        if ($rel -eq 'map/maps/ets2/tiles' -or $rel -eq 'map/maps/ats/tiles' -or
            $rel.StartsWith('map/maps/ets2/tiles/') -or $rel.StartsWith('map/maps/ats/tiles/')) {
            continue
        }
        if ([IO.Directory]::GetFileSystemEntries($d.FullName).Length -eq 0) {
            [IO.Directory]::Delete($d.FullName)
        }
    }
}

function Sync-ManagedOverlay([string]$srcRoot, [string]$dstRoot, [Collections.Generic.List[hashtable]]$actions, [string]$backupRoot) {
    $sourceFiles = Get-ManagedOverlayFiles $srcRoot
    $prevManifestObj = Load-JsonFile $overlayManifestPath
    $knownPrevious = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    if ($prevManifestObj -and $prevManifestObj.files) {
        foreach ($prop in $prevManifestObj.files.PSObject.Properties) {
            [void]$knownPrevious.Add($prop.Name)
        }
    }
    # Also scan existing non-tile files in target so renames/deletions from older builds are detected.
    $existingTarget = Get-ManagedOverlayFiles $dstRoot
    foreach ($key in $existingTarget.Keys) {
        [void]$knownPrevious.Add($key)
    }

    $copied = 0
    $deleted = 0
    $unchanged = 0
    $targetFilesToCopy = [Collections.Generic.List[string]]::new()

    foreach ($rel in ($sourceFiles.Keys | Sort-Object)) {
        $srcHash = $sourceFiles[$rel]
        $dstHash = if ($existingTarget.ContainsKey($rel)) { $existingTarget[$rel] } else { $null }
        if ($dstHash -ne $srcHash) {
            $targetFilesToCopy.Add($rel)
        } else {
            $unchanged++
        }
    }

    foreach ($rel in $targetFilesToCopy) {
        $src = Join-Path $srcRoot $rel
        $dst = Join-Path $dstRoot $rel
        Copy-WithRollback $src $dst $actions $backupRoot
        $copied++
    }

    foreach ($rel in ($knownPrevious | Sort-Object)) {
        if (!$sourceFiles.ContainsKey($rel) -and $existingTarget.ContainsKey($rel)) {
            $dst = Join-Path $dstRoot $rel
            Delete-WithRollback $dst $actions $backupRoot
            $deleted++
        }
    }

    return @{
        Manifest = $sourceFiles
        Copied = $copied
        Deleted = $deleted
        Unchanged = $unchanged
    }
}

function Build-MapGenerator([string]$vsInstall, [string]$msbuild, [string]$outDir, [string]$target) {
    $csproj = Join-Path $root 'tools/MapGenerator/MapGenerator.csproj'
    if (!(Test-Path -LiteralPath $csproj -PathType Leaf)) { return $false }
    New-Item -ItemType Directory -Path $outDir -Force | Out-Null
    Invoke-Build $msbuild $csproj @("/t:$target", '/p:Configuration=Release', '/p:Platform=x64', "/p:OutDir=$outDir/")
    $exe = Join-Path $outDir 'MapGenerator.exe'
    if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw "MapGenerator build output missing: $exe" }

    # Build MIT libdeflate.dll (x64) out-of-tree under build/obj/libdeflate/ so tools/libdeflate stays clean.
    $libdeflateSrc = Join-Path $root 'tools/libdeflate'
    if (Test-Path -LiteralPath (Join-Path $libdeflateSrc 'Makefile.msc') -PathType Leaf) {
        $libWork = Join-Path $root 'build/obj/libdeflate'
        if ($target -eq 'Rebuild' -or !(Test-Path -LiteralPath (Join-Path $libWork 'libdeflate.dll') -PathType Leaf)) {
            Clear-Directory $libWork
            New-Item -ItemType Directory -Path $libWork -Force | Out-Null
            Copy-Item -Path (Join-Path $libdeflateSrc '*') -Destination $libWork -Recurse -Force
            $vcvars = Join-Path $vsInstall 'VC/Auxiliary/Build/vcvars64.bat'
            if (!(Test-Path -LiteralPath $vcvars -PathType Leaf)) { throw "vcvars64.bat not found: $vcvars" }
            & cmd.exe /c "call `"$vcvars`" >nul && cd /d `"$libWork`" && nmake /nologo /f Makefile.msc libdeflate.dll"
            if ($LASTEXITCODE -ne 0) { throw "libdeflate.dll build failed ($LASTEXITCODE)." }
        }
        $builtDll = Join-Path $libWork 'libdeflate.dll'
        Assert-X64Dll $builtDll
        Copy-Item -LiteralPath $builtDll -Destination (Join-Path $outDir 'libdeflate.dll') -Force
    }
    return $true
}

$sw = [Diagnostics.Stopwatch]::StartNew()
$rollbackActions = [Collections.Generic.List[hashtable]]::new()
$appliedRollback = $false

try {
    if ($DebugServer) {
        $vs = Get-VsInfo $false
        $stage = Join-Path $root 'scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/bin/Debug'
        Write-Host '[1/2] Building the Debug .NET Framework 4.8 server...'
        Ensure-NewtonsoftPackage
        Invoke-Build $vs.MsBuild (Join-Path $root 'scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/SCSSdkClient.Demo.csproj') @('/t:Rebuild', '/p:Configuration=Debug', '/p:Platform=AnyCPU', '/p:ResolveNuGetPackages=false')
        foreach ($required in 'ETS2_Telemetry_Server.exe', 'SCSSdkClient.dll', 'Newtonsoft.Json.dll') {
            if (!(Test-Path -LiteralPath (Join-Path $stage $required) -PathType Leaf)) { throw "Server build output missing: $required" }
        }
        $includeBuiltinMaps = !$ExcludeBuiltinMaps
        Write-Host $(if ($includeBuiltinMaps) { '[2/2] Copying the dashboard and game maps...' } else { '[2/2] Copying the dashboard (excluding built-in map tiles)...' })
        $assets = Get-CoreOverlayAssets $includeBuiltinMaps
        foreach ($asset in $assets) {
            if (!(Test-Path -LiteralPath (Join-Path $overlaySource $asset) -PathType Leaf)) { throw "Missing dashboard asset: $asset" }
        }
        $robocopyArgs = @($overlaySource, (Join-Path $stage 'overlay'), '/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
        if (!$includeBuiltinMaps) {
            $robocopyArgs += '/XD', (Join-Path $overlaySource 'map\maps\ets2\tiles'), (Join-Path $overlaySource 'map\maps\ats\tiles')
        }
        & robocopy.exe @robocopyArgs
        if ($LASTEXITCODE -ge 8) { throw "Dashboard copy failed ($LASTEXITCODE)." }
        foreach ($asset in $assets) {
            if (!(Test-Path -LiteralPath (Join-Path $stage "overlay/$asset") -PathType Leaf)) { throw "Missing copied asset: $asset" }
        }
        if (!$includeBuiltinMaps) {
            Assert-NoBuiltinMapTiles (Join-Path $stage 'overlay')
        }
        Write-Host "Debug server ready: $stage ($($sw.Elapsed.TotalSeconds.ToString('F1'))s)"
        exit 0
    }

    if ($Mode -eq 'Overlay') {
        Write-Host '[Overlay] Checking release artifacts and updating web resources (no compile)...'
        $prevManifest = Load-JsonFile $buildManifestPath
        $includeBuiltinMaps = Resolve-ReleaseIncludesBuiltinMaps $prevManifest
        Assert-RequiredReleaseArtifacts $includeBuiltinMaps
        $assets = Get-CoreOverlayAssets $includeBuiltinMaps
        foreach ($asset in $assets) {
            if (!(Test-Path -LiteralPath (Join-Path $overlaySource $asset) -PathType Leaf)) { throw "Missing dashboard asset: $asset" }
        }
        if ($includeBuiltinMaps) {
            # Verify tile samples exist in release (do NOT copy 110k tiles).
            foreach ($sample in 'map/maps/ets2/tiles/0/0/0.png') {
                if (!(Test-Path -LiteralPath (Join-Path $release "overlay/$sample") -PathType Leaf)) {
                    throw "최초 전체 빌드가 필요합니다. release/overlay/$sample 누락."
                }
            }
        }
        Clear-Directory $rollbackDir
        $sync = Sync-ManagedOverlay $overlaySource (Join-Path $release 'overlay') $rollbackActions $rollbackDir
        Remove-EmptyNonTileDirs (Join-Path $release 'overlay')
        if (!$includeBuiltinMaps) {
            Assert-NoBuiltinMapTiles (Join-Path $release 'overlay')
        }
        Save-JsonFile $overlayManifestPath @{ updatedAtUtc = [DateTime]::UtcNow.ToString('o'); files = $sync.Manifest }
        Clear-Directory $rollbackDir
        $tileNote = if ($includeBuiltinMaps) { '지도 타일 복사 생략' } else { '내장 지도 미포함 배포본' }
        Write-Host ("[Overlay] 완료: 복사 {0}개, 삭제 {1}개, 변경 없음 {2}개 ({3}, {4:F1}s)" -f $sync.Copied, $sync.Deleted, $sync.Unchanged, $tileNote, $sw.Elapsed.TotalSeconds)
        exit 0
    }

    if ($Mode -eq 'Fast') {
        Write-Host '[Fast] Checking release artifacts and changed components...'
        $prevManifest = Load-JsonFile $buildManifestPath
        $includeBuiltinMaps = Resolve-ReleaseIncludesBuiltinMaps $prevManifest
        Assert-RequiredReleaseArtifacts $includeBuiltinMaps
        $vs = Get-VsInfo $true

        $cppEntries = @('scs-telemetry/inc', 'scs-telemetry/src', 'scs-telemetry/vs2012/scs-telemetry.vcxproj',
            'scs-telemetry/vs2012/scs-telemetry.def', 'scs-telemetry/vs2012/scs-telemetry.rc', 'scs_sdk/include')
        $cppHash = Get-InputsHash $cppEntries @('/Release/', '/Debug/', '/x64/') "toolset=$($vs.Toolset)"

        $csEntries = @('scs-client/C#/SCSSdkClient', 'scs-client/C#/SCSSdkClient.Demo')
        $csHash = Get-InputsHash $csEntries @('/bin/', '/obj/', '/packages/', '\.user$', '\.suo$')

        $hasMapGen = Test-Path -LiteralPath (Join-Path $root 'tools/MapGenerator/MapGenerator.csproj') -PathType Leaf
        $mapGenHash = if ($hasMapGen) {
            Get-InputsHash @('tools/TsMap', 'tools/MapGenerator', 'tools/libdeflate') @('/bin/', '/obj/', '/packages/') "toolset=$($vs.Toolset)"
        } else { '' }

        $cppOk = $prevManifest -and ($prevManifest.cppHash -eq $cppHash) -and (Test-Path -LiteralPath (Join-Path $release 'plugins/scs-telemetry.dll') -PathType Leaf)
        if ($cppOk) {
            try { Assert-X64Dll (Join-Path $release 'plugins/scs-telemetry.dll') } catch { $cppOk = $false }
        }
        $csOk = $prevManifest -and ($prevManifest.csHash -eq $csHash) -and
            (Test-Path -LiteralPath (Join-Path $release 'ETS2_Telemetry_Server.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $release 'SCSSdkClient.dll') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $release 'Newtonsoft.Json.dll') -PathType Leaf)
        $mapGenOk = !$hasMapGen -or ($prevManifest -and ($prevManifest.mapGenHash -eq $mapGenHash) -and
            (Test-Path -LiteralPath (Join-Path $release 'tools/MapGenerator.exe') -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $release 'tools/libdeflate.dll') -PathType Leaf))

        $needCpp = !$cppOk
        $needCs = !$csOk
        $needMapGen = $hasMapGen -and !$mapGenOk

        $lockTargets = @()
        if ($needCpp) { $lockTargets += Join-Path $release 'plugins/scs-telemetry.dll' }
        if ($needCs) {
            $lockTargets += Join-Path $release 'ETS2_Telemetry_Server.exe'
            $lockTargets += Join-Path $release 'SCSSdkClient.dll'
            $lockTargets += Join-Path $release 'Newtonsoft.Json.dll'
        }
        if ($needMapGen) { $lockTargets += Join-Path $release 'tools/MapGenerator.exe' }
        if ($lockTargets.Count -gt 0) { Assert-ServerNotRunning $lockTargets }

        $build = Join-Path $root 'build/stage-fast'
        Clear-Directory $build
        New-Item -ItemType Directory -Path $build -Force | Out-Null

        if ($needCpp) {
            Write-Host '[1/4] C++ 변경 감지: scs-telemetry.dll 증분 빌드 중...'
            $pluginsStage = Join-Path $build 'plugins'
            $nativeInt = Join-Path $root 'build/obj/native'
            New-Item -ItemType Directory -Path $pluginsStage -Force | Out-Null
            New-Item -ItemType Directory -Path $nativeInt -Force | Out-Null
            Invoke-Build $vs.MsBuild (Join-Path $root 'scs-telemetry/vs2012/scs-telemetry.vcxproj') @('/t:Build', '/p:Configuration=Release', '/p:Platform=x64', "/p:PlatformToolset=$($vs.Toolset)", "/p:OutDir=$pluginsStage/", "/p:IntDir=$nativeInt/")
            Assert-X64Dll (Join-Path $pluginsStage 'scs-telemetry.dll')
            Get-ChildItem -LiteralPath $pluginsStage -File | Where-Object Name -ne 'scs-telemetry.dll' | Remove-Item
        } else {
            Write-Host '[1/4] C++ 변경 없음: 기존 scs-telemetry.dll 재사용.'
        }

        if ($needCs) {
            Write-Host '[2/4] C# 변경 감지: 서버 증분 빌드 중...'
            Ensure-NewtonsoftPackage
            $serverStage = Join-Path $build 'server'
            New-Item -ItemType Directory -Path $serverStage -Force | Out-Null
            Invoke-Build $vs.MsBuild (Join-Path $root 'scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/SCSSdkClient.Demo.csproj') @('/t:Build', '/p:Configuration=Release', '/p:Platform=AnyCPU', '/p:ResolveNuGetPackages=false', "/p:OutDir=$serverStage/")
            foreach ($required in 'ETS2_Telemetry_Server.exe', 'SCSSdkClient.dll', 'Newtonsoft.Json.dll') {
                if (!(Test-Path -LiteralPath (Join-Path $serverStage $required) -PathType Leaf)) { throw "Server build output missing: $required" }
            }
        } else {
            Write-Host '[2/4] C# 변경 없음: 기존 서버 바이너리 재사용.'
        }

        if ($needMapGen) {
            Write-Host '[2.5/4] MapGenerator 변경 감지: 증분 빌드 중...'
            $mapGenStage = Join-Path $build 'tools'
            Build-MapGenerator $vs.Install $vs.MsBuild $mapGenStage 'Build' | Out-Null
        } elseif ($hasMapGen) {
            Write-Host '[2.5/4] MapGenerator 변경 없음: 기존 도구 재사용.'
        }

        Write-Host $(if ($includeBuiltinMaps) { '[3/4] 변경된 웹 리소스 확인 중 (지도 타일 복사 생략)...' } else { '[3/4] 변경된 웹 리소스 확인 중 (내장 지도 미포함 배포본)...' })
        $assets = Get-CoreOverlayAssets $includeBuiltinMaps
        foreach ($asset in $assets) {
            if (!(Test-Path -LiteralPath (Join-Path $overlaySource $asset) -PathType Leaf)) { throw "Missing dashboard asset: $asset" }
        }

        Write-Host '[4/4] Release 배포본 증분 갱신 중...'
        Clear-Directory $rollbackDir
        try {
            if ($needCpp) {
                Copy-WithRollback (Join-Path $build 'plugins/scs-telemetry.dll') (Join-Path $release 'plugins/scs-telemetry.dll') $rollbackActions $rollbackDir
            }
            if ($needCs) {
                foreach ($file in Get-ChildItem -LiteralPath (Join-Path $build 'server') -File) {
                    Copy-WithRollback $file.FullName (Join-Path $release $file.Name) $rollbackActions $rollbackDir
                }
            }
            if ($needMapGen) {
                $toolsSource = Join-Path $build 'tools'
                foreach ($file in Get-ChildItem -LiteralPath $toolsSource -Recurse -File) {
                    $rel = Get-RelativePath $toolsSource $file.FullName
                    Copy-WithRollback $file.FullName (Join-Path $release "tools/$rel") $rollbackActions $rollbackDir
                }
            }
            $sync = Sync-ManagedOverlay $overlaySource (Join-Path $release 'overlay') $rollbackActions $rollbackDir
            Remove-EmptyNonTileDirs (Join-Path $release 'overlay')
            if (!$includeBuiltinMaps) {
                Assert-NoBuiltinMapTiles (Join-Path $release 'overlay')
            }
        } catch {
            $appliedRollback = $true
            Undo-Rollback $rollbackActions
            throw
        }

        Save-JsonFile $buildManifestPath @{
            updatedAtUtc = [DateTime]::UtcNow.ToString('o')
            toolset = $vs.Toolset
            cppHash = $cppHash
            csHash = $csHash
            mapGenHash = $mapGenHash
            includeBuiltinMaps = $includeBuiltinMaps
        }
        Save-JsonFile $overlayManifestPath @{ updatedAtUtc = [DateTime]::UtcNow.ToString('o'); files = $sync.Manifest }
        Clear-Directory $rollbackDir
        Clear-Directory $build
        Write-Host ("[Fast] 완료: C++ {0}, C# {1}, MapGen {2}, 웹 복사 {3}/삭제 {4}/유지 {5} ({6:F1}s)" -f `
            $(if ($needCpp) { '재빌드' } else { '스킵' }),
            $(if ($needCs) { '재빌드' } else { '스킵' }),
            $(if (!$hasMapGen) { '없음' } elseif ($needMapGen) { '재빌드' } else { '스킵' }),
            $sync.Copied, $sync.Deleted, $sync.Unchanged, $sw.Elapsed.TotalSeconds)
        exit 0
    }

    # Mode = Full
    $includeBuiltinMaps = !$ExcludeBuiltinMaps
    Assert-ServerNotRunning @(
        (Join-Path $release 'ETS2_Telemetry_Server.exe'),
        (Join-Path $release 'plugins/scs-telemetry.dll')
    )
    $vs = Get-VsInfo $true
    $build = Join-Path $root 'build/stage-full'
    $stage = Join-Path $build 'distribution'
    Clear-Directory $build
    New-Item -ItemType Directory -Path $stage -Force | Out-Null

    $cppEntries = @('scs-telemetry/inc', 'scs-telemetry/src', 'scs-telemetry/vs2012/scs-telemetry.vcxproj',
        'scs-telemetry/vs2012/scs-telemetry.def', 'scs-telemetry/vs2012/scs-telemetry.rc', 'scs_sdk/include')
    $cppHash = Get-InputsHash $cppEntries @('/Release/', '/Debug/', '/x64/') "toolset=$($vs.Toolset)"
    $csEntries = @('scs-client/C#/SCSSdkClient', 'scs-client/C#/SCSSdkClient.Demo')
    $csHash = Get-InputsHash $csEntries @('/bin/', '/obj/', '/packages/', '\.user$', '\.suo$')
    $hasMapGen = Test-Path -LiteralPath (Join-Path $root 'tools/MapGenerator/MapGenerator.csproj') -PathType Leaf
    $mapGenHash = if ($hasMapGen) {
        Get-InputsHash @('tools/TsMap', 'tools/MapGenerator', 'tools/libdeflate') @('/bin/', '/obj/', '/packages/') "toolset=$($vs.Toolset)"
    } else { '' }

    $plugins = Join-Path $stage 'plugins'
    New-Item -ItemType Directory -Path $plugins -Force | Out-Null
    Write-Host '[1/4] Building the Release x64 plugin...'
    $nativeInt = Join-Path $root 'build/obj/native'
    New-Item -ItemType Directory -Path $nativeInt -Force | Out-Null
    Invoke-Build $vs.MsBuild (Join-Path $root 'scs-telemetry/vs2012/scs-telemetry.vcxproj') @('/t:Rebuild', '/p:Configuration=Release', '/p:Platform=x64', "/p:PlatformToolset=$($vs.Toolset)", "/p:OutDir=$plugins/", "/p:IntDir=$nativeInt/")
    Assert-X64Dll (Join-Path $plugins 'scs-telemetry.dll')
    Get-ChildItem -LiteralPath $plugins -File | Where-Object Name -ne 'scs-telemetry.dll' | Remove-Item

    Write-Host '[2/4] Building the .NET Framework 4.8 server...'
    Ensure-NewtonsoftPackage
    Invoke-Build $vs.MsBuild (Join-Path $root 'scs-client/C#/SCSSdkClient.Demo/SCSSdkClient.Demo/SCSSdkClient.Demo.csproj') @('/t:Rebuild', '/p:Configuration=Release', '/p:Platform=AnyCPU', '/p:ResolveNuGetPackages=false', "/p:OutDir=$stage/")
    foreach ($required in 'ETS2_Telemetry_Server.exe', 'SCSSdkClient.dll', 'Newtonsoft.Json.dll') {
        if (!(Test-Path -LiteralPath (Join-Path $stage $required) -PathType Leaf)) { throw "Server build output missing: $required" }
    }

    if ($hasMapGen) {
        Write-Host '[2.5/4] Building MapGenerator (x64)...'
        Build-MapGenerator $vs.Install $vs.MsBuild (Join-Path $stage 'tools') 'Rebuild' | Out-Null
    }

    Write-Host $(if ($includeBuiltinMaps) { '[3/4] Copying the dashboard and game maps...' } else { '[3/4] Copying the dashboard (excluding built-in map tiles)...' })
    $assets = Get-CoreOverlayAssets $includeBuiltinMaps
    foreach ($asset in $assets) {
        if (!(Test-Path -LiteralPath (Join-Path $overlaySource $asset) -PathType Leaf)) { throw "Missing dashboard asset: $asset" }
    }
    $robocopyArgs = @($overlaySource, (Join-Path $stage 'overlay'), '/E', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
    if (!$includeBuiltinMaps) {
        $robocopyArgs += '/XD', (Join-Path $overlaySource 'map\maps\ets2\tiles'), (Join-Path $overlaySource 'map\maps\ats\tiles')
    }
    & robocopy.exe @robocopyArgs
    if ($LASTEXITCODE -ge 8) { throw "Dashboard copy failed ($LASTEXITCODE)." }
    foreach ($asset in $assets) {
        if (!(Test-Path -LiteralPath (Join-Path $stage "overlay/$asset") -PathType Leaf)) { throw "Missing copied asset: $asset" }
    }
    if (!$includeBuiltinMaps) {
        Assert-NoBuiltinMapTiles (Join-Path $stage 'overlay')
    }

    Write-Host '[4/4] Publishing the verified distribution (single previous-release backup slot)...'
    $backupTemp = $null
    if (Test-Path -LiteralPath $release) {
        if (Test-Path -LiteralPath $previousRelease) {
            $backupTemp = Join-Path $root 'build/previous-release-old'
            Clear-Directory $backupTemp
            [IO.Directory]::Move($previousRelease, $backupTemp)
        }
        [IO.Directory]::Move($release, $previousRelease)
    }
    try {
        [IO.Directory]::Move($stage, $release)
        if ($backupTemp) { Clear-Directory $backupTemp }
    } catch {
        if (Test-Path -LiteralPath $previousRelease) { [IO.Directory]::Move($previousRelease, $release) }
        if ($backupTemp -and (Test-Path -LiteralPath $backupTemp)) { [IO.Directory]::Move($backupTemp, $previousRelease) }
        throw
    }

    $overlayManifest = Get-ManagedOverlayFiles (Join-Path $release 'overlay')
    Save-JsonFile $buildManifestPath @{
        updatedAtUtc = [DateTime]::UtcNow.ToString('o')
        toolset = $vs.Toolset
        cppHash = $cppHash
        csHash = $csHash
        mapGenHash = $mapGenHash
        includeBuiltinMaps = $includeBuiltinMaps
    }
    Save-JsonFile $overlayManifestPath @{ updatedAtUtc = [DateTime]::UtcNow.ToString('o'); files = $overlayManifest }
    Clear-Directory $build

    if (Test-Path -LiteralPath $previousRelease) { Write-Host "Previous distribution (single slot): $previousRelease" }
    Write-Host "Release ready: $release ($($sw.Elapsed.TotalSeconds.ToString('F1'))s)"
    exit 0
} catch {
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    if ($appliedRollback) { Write-Host "변경 전 배포본으로 복구를 시도했습니다." -ForegroundColor Yellow }
    if ($build) { Write-Host "Build files: $build" }
    exit 1
}
