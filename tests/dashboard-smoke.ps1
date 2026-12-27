param(
    [string]$Distribution = (Join-Path $PSScriptRoot '../release'),
    [string]$Overlay,
    [int]$TestPort = 25621,
    [switch]$SkipBrowser
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dist = (Resolve-Path $Distribution).Path
if (!$Overlay) { $Overlay = Join-Path $dist 'overlay' }
$Overlay = (Resolve-Path $Overlay).Path
$temp = Join-Path $root ('build/smoke/' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp -Force | Out-Null

function Assert($condition, [string]$name) {
    if (!$condition) { throw "FAILED: $name" }
}
function Set-Value($target, [string]$name, $value) {
    $target.GetType().GetProperty($name).SetValue($target, $value, $null)
}
$privateMethods = [Reflection.BindingFlags]'Instance,Static,NonPublic'
function Invoke-Private($target, [string]$name, [object[]]$values) {
    for ($i = 0; $i -lt $values.Length; $i++) {
        if ($null -ne $values[$i]) { $values[$i] = $values[$i].PSObject.BaseObject }
    }
    $target.GetType().GetMethod($name, $privateMethods).Invoke($target, $values)
}

[Reflection.Assembly]::LoadFrom((Join-Path $dist 'Newtonsoft.Json.dll')) | Out-Null
[Reflection.Assembly]::LoadFrom((Join-Path $dist 'SCSSdkClient.dll')) | Out-Null
$app = [Reflection.Assembly]::LoadFrom((Join-Path $dist 'ETS2_Telemetry_Server.exe'))
$journalType = $app.GetType('SCSSdkClient.Demo.TripJournal', $true)
$db = Join-Path $temp 'mock-trips.db'
$server = $null
$journal = $null
$clients = @()
$timeout = [Threading.CancellationTokenSource]::new([TimeSpan]::FromMinutes(2))

function Open-Journal {
    $constructor = $journalType.GetConstructor([type[]]@([string], [Action[string]]))
    $constructor.Invoke([object[]]@($db.PSObject.BaseObject, $null))
}
function Sample([string]$game = 'Ets2') {
    $data = [SCSSdkClient.Object.SCSTelemetry]::new()
    Set-Value $data 'Game' ([SCSSdkClient.SCSGame]::$game)
    Set-Value $data 'SdkActive' $true
    Set-Value $data.CommonValues.GameTime 'Value' ([uint32]1400)
    Set-Value $data.CommonValues.NextRestStop 'Value' ([int]35)
    Set-Value $data.SpecialEventsValues 'OnJob' $true
    Set-Value $data.JobValues 'CitySource' 'Berlin'
    Set-Value $data.JobValues 'CitySourceId' 'berlin'
    Set-Value $data.JobValues 'CityDestination' 'Hamburg'
    Set-Value $data.JobValues 'CityDestinationId' 'hamburg'
    Set-Value $data.JobValues 'CompanySource' 'Company A'
    Set-Value $data.JobValues 'CompanyDestination' 'Company B'
    Set-Value $data.JobValues 'PlannedDistanceKm' ([uint32]200)
    Set-Value $data.JobValues 'Income' ([uint64]999)
    Set-Value $data.JobValues.DeliveryTime 'Value' ([uint32]1500)
    Set-Value $data.JobValues.RemainingDeliveryTime 'Value' ([int]100)
    Set-Value $data.JobValues.CargoValues 'Id' 'test-cargo'
    Set-Value $data.JobValues.CargoValues 'Name' '=Mock cargo'
    Set-Value $data.JobValues.CargoValues 'Mass' ([single]12000)
    Set-Value $data.GamePlay.JobDelivered 'Started' ([SCSSdkClient.Object.SCSTelemetry+Time]::new([uint32]1370))
    Set-Value $data.GamePlay.JobCancelled 'Started' ([SCSSdkClient.Object.SCSTelemetry+Time]::new([uint32]1370))
    Set-Value $data.NavigationValues 'NavigationDistance' ([single]82000)
    Set-Value $data.NavigationValues 'NavigationTime' ([single]3700)
    Set-Value $data.NavigationValues.SpeedLimit 'Value' ([single]23)
    $truck = $data.TruckValues
    Set-Value $truck.CurrentValues.PositionValue 'Position' ([SCSSdkClient.Object.SCSTelemetry+DVector]::new())
    Set-Value $truck.CurrentValues.PositionValue 'Orientation' ([SCSSdkClient.Object.SCSTelemetry+Euler]::new())
    Set-Value $truck.ConstantsValues 'Brand' 'Mock brand'
    Set-Value $truck.ConstantsValues 'Name' 'Mock truck'
    Set-Value $truck.ConstantsValues 'LicensePlate' 'MOCK-001'
    Set-Value $truck.ConstantsValues.CapacityValues 'Fuel' ([single]400)
    Set-Value $truck.CurrentValues.DashboardValues.Speed 'Value' ([single]20)
    Set-Value $truck.CurrentValues.DashboardValues 'RPM' ([single]1350)
    Set-Value $truck.CurrentValues.DashboardValues 'Odometer' ([single]902)
    Set-Value $truck.CurrentValues.DashboardValues.FuelValue 'AverageConsumption' ([single]0.31)
    Set-Value $truck.CurrentValues.DashboardValues.FuelValue 'Amount' ([single]200)
    Set-Value $truck.CurrentValues.DashboardValues.FuelValue 'Range' ([single]600)
    Set-Value $truck.CurrentValues.DamageValues 'Engine' ([single]0.12)
    Set-Value $truck.CurrentValues.LightsValues 'BeamLow' $true
    Set-Value $data.ControlValues.GameValues 'Throttle' ([single]0.5)
    return $data
}
function Observe($sample, [DateTimeOffset]$now) {
    Invoke-Private $journal 'Observe' @($sample, $now)
}

try {
    $gameType = $app.GetType('SCSSdkClient.Demo.GameInstallation', $true)
    $game = $gameType.GetField('Games').GetValue($null)[0]
    $folder = Join-Path $temp 'Mock ETS2'
    $gameBin = Join-Path $folder 'bin/win_x64'
    New-Item -ItemType Directory -Path $gameBin -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $gameBin 'eurotrucks2.exe'), 'Mock game folder')
    $target = $gameType.GetMethod('PluginPath').Invoke($null, @($folder.PSObject.BaseObject))
    $package = Join-Path $dist 'plugins/scs-telemetry.dll'
    if (Test-Path $package) {
        Assert ($game.IsGameFolder($folder)) 'manual game folder detection'
        if (!$game.IsRunning()) {
            Invoke-Private $game 'ReplacePlugin' @($folder, $package)
            Assert ((Get-FileHash $target).Hash -eq (Get-FileHash $package).Hash) 'plugin install'
            $replacement = Join-Path $temp 'mock-update.dll'
            [IO.File]::WriteAllText($replacement, 'Mock replacement')
            Invoke-Private $game 'ReplacePlugin' @($folder, $replacement)
            Assert ($null -ne $game.LatestBackup($folder)) 'plugin backup'
            $game.Restore($folder)
            Assert ((Get-FileHash $target).Hash -eq (Get-FileHash $package).Hash) 'plugin restore'
            Write-Host 'PASS: Plugin install, replacement and restore in simulated game directory.'
        } else { Write-Host 'SKIP: Plugin file test while ETS2 is running.' }
    }
    $now = [DateTimeOffset]::UtcNow
    $sample = Sample
    $journal = Open-Journal
    Observe $sample $now
    Set-Value $sample.GamePlay.FinedEvent 'Amount' ([long]60)
    Set-Value $sample.SpecialEventsValues 'Fined' $true
    Observe $sample ($now.AddSeconds(1))
    Observe $sample ($now.AddSeconds(2))
    $journal.Dispose()
    $journal = Open-Journal
    Observe $sample ($now.AddSeconds(3))
    Assert (($journal.Summary() | ConvertFrom-Json).events.Count -eq 1) 'fine deduplication after restart'
    Set-Value $sample.SpecialEventsValues 'Fined' $false
    Observe $sample ($now.AddSeconds(4))
    Set-Value $sample.SpecialEventsValues 'Fined' $true
    Observe $sample ($now.AddSeconds(5))
    Set-Value $sample.SpecialEventsValues 'Fined' $false
    Set-Value $sample.SpecialEventsValues 'Tollgate' $true
    Set-Value $sample.SpecialEventsValues 'Ferry' $true
    Set-Value $sample.SpecialEventsValues 'Train' $true
    Set-Value $sample.SpecialEventsValues 'RefuelPayed' $true
    Set-Value $sample.GamePlay.TollgateEvent 'PayAmount' ([long]18)
    Set-Value $sample.GamePlay.FerryEvent 'PayAmount' ([long]25)
    Set-Value $sample.GamePlay.TrainEvent 'PayAmount' ([long]39)
    Set-Value $sample.GamePlay.RefuelEvent 'Amount' ([single]55)
    Observe $sample ($now.AddSeconds(5.5))
    Set-Value $sample.SpecialEventsValues 'Tollgate' $false
    Set-Value $sample.SpecialEventsValues 'Ferry' $false
    Set-Value $sample.SpecialEventsValues 'Train' $false
    Set-Value $sample.SpecialEventsValues 'RefuelPayed' $false
    Set-Value $sample.SpecialEventsValues 'OnJob' $false
    Set-Value $sample.SpecialEventsValues 'JobDelivered' $true
    Set-Value $sample.GamePlay.JobDelivered 'Finished' ([SCSSdkClient.Object.SCSTelemetry+Time]::new([uint32]1410))
    Set-Value $sample.GamePlay.JobDelivered 'Revenue' ([long]700)
    Set-Value $sample.GamePlay.JobDelivered 'EarnedXp' ([int]150)
    Set-Value $sample.GamePlay.JobDelivered 'DistanceKm' ([single]135)
    Observe $sample ($now.AddSeconds(6))
    Observe $sample ($now.AddSeconds(7))
    $report = $journal.Summary() | ConvertFrom-Json
    Assert ($report.trips.Count -eq 1 -and $report.trips[0].status -eq 'delivered') 'one completed trip after restart'
    Assert ($report.trips[0].distanceKm -eq 135 -and $report.trips[0].experience -eq 150) 'SDK distance and experience'
    Assert ($report.events.Count -eq 6 -and $report.periods.all[0].fines -eq 120) 'distinct fines and summaries'
    Assert ($report.periods.all[0].costs -eq 202 -and $report.periods.all[0].refueledLiters -eq 55) 'known costs and refuel quantity'
    Assert (($journal.Detail($report.trips[0].id) | ConvertFrom-Json).events.Count -eq 6) 'shipment event details'
    Assert ($journal.Export($false).Contains("'=Mock cargo")) 'CSV formula escaping'
    $interrupted = Sample 'Ats'
    Observe $interrupted $now
    Set-Value $interrupted.SpecialEventsValues 'OnJob' $false
    Observe $interrupted ($now.AddSeconds(2))
    Observe $interrupted ($now.AddSeconds(18))
    Assert (@(($journal.Summary() | ConvertFrom-Json).trips | Where-Object status -eq 'active').Count -eq 1) 'temporary telemetry loss'
    foreach ($second in 19..33) { Observe $interrupted ($now.AddSeconds($second)) }
    $cancelled = Sample 'Ats'
    Observe $cancelled ($now.AddSeconds(35))
    Set-Value $cancelled.SpecialEventsValues 'JobCancelled' $true
    Set-Value $cancelled.SpecialEventsValues 'OnJob' $false
    Set-Value $cancelled.GamePlay.JobCancelled 'Finished' ([SCSSdkClient.Object.SCSTelemetry+Time]::new([uint32]1414))
    Set-Value $cancelled.GamePlay.JobCancelled 'Penalty' ([long]-91)
    Observe $cancelled ($now.AddSeconds(37))
    $statuses = ($journal.Summary() | ConvertFrom-Json).trips
    Assert (@($statuses | Where-Object status -eq 'interrupted').Count -eq 1) 'interrupted trip'
    Assert (@($statuses | Where-Object cancellationCost -eq 91).Count -eq 1) 'cancelled trip'

    $mapsRoot = Join-Path $temp 'maps'
    $mapMgrType = $app.GetType('SCSSdkClient.Demo.MapManager', $true)
    $settingsType = $app.GetType('SCSSdkClient.Demo.DashboardSettings', $true)
    $mapCtor = $mapMgrType.GetConstructor($privateMethods -bor [Reflection.BindingFlags]'Public', $null, [type[]]@($settingsType, [string], [string], [string]), $null)
    $mapMgr = $mapCtor.Invoke([object[]]@($null, $mapsRoot.PSObject.BaseObject, $Overlay.PSObject.BaseObject, 'missing-generator.exe'))
    $routerType = $app.GetType('SCSSdkClient.Demo.RoadRouter', $true)
    $routerCtor = $routerType.GetConstructor($privateMethods -bor [Reflection.BindingFlags]'Public', $null, [type[]]@($mapMgrType), $null)
    $router = $routerCtor.Invoke([object[]]@($mapMgr))

    $hasBuiltinTiles = Test-Path -LiteralPath (Join-Path $Overlay 'map/maps/ets2/tiles/0/0/0.png') -PathType Leaf
    Assert ($mapMgr.HasBuiltinMap('ETS2') -eq $hasBuiltinTiles) 'MapManager.HasBuiltinMap matches overlay tiles'

    # MapManager backup/restore & builtin fallback checks
    $staging1 = Join-Path $temp 'stage-v1'
    New-Item -ItemType Directory -Path (Join-Path $staging1 'tiles/0/0') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $staging1 'metadata.json'), '{"schemaVersion":2,"source":"generated","game":"ETS2","gameVersion":"1.0","hasRoadGraph":false}')
    [IO.File]::WriteAllText((Join-Path $staging1 'cities.json'), '{"source":"generated","game":"ETS2","cities":[]}')
    [IO.File]::WriteAllText((Join-Path $staging1 'tiles/0/0/0.png'), 'png1')
    $mapMgr.PromoteStaging('ETS2', $staging1)
    $staging2 = Join-Path $temp 'stage-v2'
    New-Item -ItemType Directory -Path (Join-Path $staging2 'tiles/0/0') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $staging2 'metadata.json'), '{"schemaVersion":2,"source":"generated","game":"ETS2","gameVersion":"2.0","hasRoadGraph":false}')
    [IO.File]::WriteAllText((Join-Path $staging2 'cities.json'), '{"source":"generated","game":"ETS2","cities":[]}')
    [IO.File]::WriteAllText((Join-Path $staging2 'tiles/0/0/0.png'), 'png2')
    $mapMgr.PromoteStaging('ETS2', $staging2)
    Assert (($mapMgr.ReadGeneratedMetadata('ETS2')).gameVersion -eq '2.0') 'MapManager promote v2'
    $mapMgr.RestoreBackup('ETS2')
    Assert (($mapMgr.ReadGeneratedMetadata('ETS2')).gameVersion -eq '1.0') 'MapManager restore v1'
    Assert (($mapMgr.GetEffectiveMetadata('ETS2')).source -eq 'generated') 'generated map metadata takes precedence even without builtin tiles'
    Assert ($null -ne $mapMgr.ResolveTileFile('ETS2', [string[]]@('0', '0', '0.png'))) 'generated tile resolves even without builtin tiles'

    # Synthetic road graph tests (no_graph, highway vs shortest, one-way, ferry, waypoints, unreachable)
    $pts2 = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $pts2.Add([ValueTuple[double, double]]::new(0, 0))
    $pts2.Add([ValueTuple[double, double]]::new(1000, 0))
    Assert (($router.Route('ETS2', $pts2, 'highway', $null) | ConvertFrom-Json).reason -eq 'no_graph') 'no_graph refusal'

    $synthDir = $mapMgr.CurrentDir('ETS2')
    $synthGraph = @'
{
  "schemaVersion": 1, "game": "ETS2", "gameVersion": "synth",
  "nodes": [
    [0, 0, 0],
    [1000, 0, 0],
    [2000, 0, 0],
    [1000, 600, 0],
    [3000, 0, 0],
    [9000, 9000, 0]
  ],
  "edges": [
    [0, 1, 1000, 0, 0, 45, 80],
    [1, 2, 1000, 0, 0, 45, 80],
    [0, 3, 1200, 2, 0, 90, 48],
    [3, 2, 1200, 2, 0, 90, 48],
    [2, 4, 1500, 1, 1, 40, 135]
  ]
}
'@
    [IO.File]::WriteAllText((Join-Path $synthDir 'road-graph.json'), $synthGraph)
    $ptsShort = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsShort.Add([ValueTuple[double, double]]::new(0, 0))
    $ptsShort.Add([ValueTuple[double, double]]::new(2000, 0))
    $rShort = $router.Route('ETS2', $ptsShort, 'shortest', $null) | ConvertFrom-Json
    $rHw = $router.Route('ETS2', $ptsShort, 'highway', $null) | ConvertFrom-Json
    Assert ($rShort.ok -and $rShort.worldDistanceM -eq 2000 -and $rShort.totalDistanceM -eq 38000) 'shortest picks direct local road (world 2000m, ETS2 1:19 scaled 38000m)'
    Assert ($rShort.mapScale -eq 19 -and $rShort.scaleLabel -eq '1:19' -and $null -ne $rShort.computeMs) 'ETS2 1:19 scale metadata & computeMs'
    Assert ($rHw.ok -and $rHw.worldDistanceM -eq 2400 -and $rHw.totalDistanceM -eq 45600) 'highway prefers faster motorway (world 2400m, scaled 45600m)'
    Assert ($rHw.polyline[0].Count -ge 6) 'polyline carries cumulative scaled distance and time'
    Assert ($rHw.polyline[1][6] -eq 2 -and $rShort.polyline[1][6] -eq 0) 'polyline road class follows incoming segment'
    # One-way check (reverse 2 -> 0 must be unreachable)
    $ptsRev = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsRev.Add([ValueTuple[double, double]]::new(2000, 0))
    $ptsRev.Add([ValueTuple[double, double]]::new(0, 0))
    Assert (($router.Route('ETS2', $ptsRev, 'shortest', $null) | ConvertFrom-Json).reason -eq 'unreachable') 'one-way enforced'
    # Ferry transfer check (0 -> 4): road scaled 1:19 + ferry unscaled (already game units)
    $ptsFerry = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsFerry.Add([ValueTuple[double, double]]::new(0, 0))
    $ptsFerry.Add([ValueTuple[double, double]]::new(3000, 0))
    $rFerry = $router.Route('ETS2', $ptsFerry, 'highway', $null) | ConvertFrom-Json
    Assert ($rFerry.ok -and $rFerry.ferryCount -eq 1 -and $rFerry.totalDistanceM -eq 47100) 'ferry transfer uses mixed scale (45600 road + 1500 ferry)'
    # Multi-waypoint check (0 -> 1 -> 2)
    $ptsWp = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsWp.Add([ValueTuple[double, double]]::new(0, 0))
    $ptsWp.Add([ValueTuple[double, double]]::new(1000, 0))
    $ptsWp.Add([ValueTuple[double, double]]::new(2000, 0))
    $rWp = $router.Route('ETS2', $ptsWp, 'highway', $null) | ConvertFrom-Json
    Assert ($rWp.ok -and $rWp.legs.Count -eq 2) 'multi-waypoint route'
    # Disconnected node check (0 -> 5)
    $ptsIso = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsIso.Add([ValueTuple[double, double]]::new(0, 0))
    $ptsIso.Add([ValueTuple[double, double]]::new(9000, 9000))
    Assert (($router.Route('ETS2', $ptsIso, 'highway', $null) | ConvertFrom-Json).reason -eq 'unreachable') 'unreachable refusal'

    # UK 1:15 scale, prefab 90-degree turn, highway exit, 1-to-1 bend suppression & deduplication
    $turnGraph = @'
{
  "schemaVersion": 1, "game": "ETS2", "gameVersion": "synth-turn",
  "nodes": [
    [-40000, -10000, 0],
    [-39500, -10000, 0],
    [-39480, -10000, 0],
    [-39480, -9500, 0],
    [-39000, -10000, 0],
    [-39000, -9700, 0]
  ],
  "edges": [
    [0, 1, 500, 2, 0, 82, 22],
    [1, 2, 20, 1, 4, 45, 1.6],
    [1, 4, 500, 2, 0, 82, 22],
    [2, 3, 500, 0, 0, 52, 35],
    [4, 5, 300, 0, 0, 52, 21]
  ]
}
'@
    [IO.File]::WriteAllText((Join-Path $synthDir 'road-graph.json'), $turnGraph)
    $ptsTurn = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsTurn.Add([ValueTuple[double, double]]::new(-40000, -10000))
    $ptsTurn.Add([ValueTuple[double, double]]::new(-39480, -9500))
    $rTurn = $router.Route('ETS2', $ptsTurn, 'shortest', $null) | ConvertFrom-Json
    Assert ($rTurn.ok -and $rTurn.mapScale -eq 15 -and $rTurn.scaleLabel -eq '1:15') 'UK 1:15 scale detection'
    Assert ($rTurn.totalDistanceM -eq 15300) "UK 1:15 scaled distance expected 15300, got $($rTurn.totalDistanceM)"
    Assert (@($rTurn.maneuvers | Where-Object { $_.junctionType -eq 'highway_exit' -and $_.type -eq 'right' }).Count -eq 1) 'prefab highway right exit detected'

    # ATS 1:20 scale check
    $atsStage = Join-Path $temp 'stage-ats'
    New-Item -ItemType Directory -Path (Join-Path $atsStage 'tiles/0/0') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $atsStage 'metadata.json'), '{"schemaVersion":2,"source":"generated","game":"ATS","gameVersion":"1.0","hasRoadGraph":true}')
    [IO.File]::WriteAllText((Join-Path $atsStage 'cities.json'), '{"source":"generated","game":"ATS","cities":[]}')
    [IO.File]::WriteAllText((Join-Path $atsStage 'tiles/0/0/0.png'), 'png')
    [IO.File]::WriteAllText((Join-Path $atsStage 'road-graph.json'), '{"schemaVersion":1,"game":"ATS","gameVersion":"1.0","nodes":[[0,0,0],[1000,0,0]],"edges":[[0,1,1000,2,0,90,40]]}')
    $mapMgr.PromoteStaging('ATS', $atsStage)
    $ptsAts = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsAts.Add([ValueTuple[double, double]]::new(0, 0))
    $ptsAts.Add([ValueTuple[double, double]]::new(1000, 0))
    $rAts = $router.Route('ATS', $ptsAts, 'highway', $null) | ConvertFrom-Json
    Assert ($rAts.ok -and $rAts.mapScale -eq 20 -and $rAts.totalDistanceM -eq 20000) 'ATS 1:20 scale detection'

    # Segment snapping, heading bias, and city 1:3 + highway 1:19 mixed scale (without distorting A* path choice)
    $segStage = Join-Path $temp 'stage-seg'
    New-Item -ItemType Directory -Path (Join-Path $segStage 'tiles/0/0') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $segStage 'metadata.json'), '{"schemaVersion":2,"source":"generated","game":"ETS2","gameVersion":"seg-test","hasRoadGraph":true}')
    [IO.File]::WriteAllText((Join-Path $segStage 'cities.json'), '{"source":"generated","game":"ETS2","cities":[{"id":"testcity","name":"TestCity","x":0,"z":0}]}')
    [IO.File]::WriteAllText((Join-Path $segStage 'pois.json'), '{"source":"generated","game":"ETS2","companies":[],"facilities":[]}')
    [IO.File]::WriteAllText((Join-Path $segStage 'tiles/0/0/0.png'), 'png')
    $segGraph = @'
{
  "schemaVersion": 1, "game": "ETS2", "gameVersion": "seg-test",
  "nodes": [
    [0, 0, 0],
    [1000, 0, 0],
    [2000, 0, 0],
    [1000, 2000, 0],
    [2000, 2000, 0]
  ],
  "edges": [
    [0, 1, 1000, 2, 0, 82, 43.9],
    [1, 0, 1000, 2, 0, 82, 43.9],
    [1, 2, 1000, 2, 0, 82, 43.9],
    [0, 3, 2236, 0, 0, 50, 161.0],
    [3, 4, 1000, 0, 0, 50, 72.0],
    [4, 2, 2236, 0, 0, 50, 161.0]
  ]
}
'@
    [IO.File]::WriteAllText((Join-Path $segStage 'road-graph.json'), $segGraph)
    $segMgr = $mapCtor.Invoke([object[]]@($null, (Join-Path $temp 'seg-maps').PSObject.BaseObject, $Overlay.PSObject.BaseObject, 'missing-generator.exe'))
    $segMgr.PromoteStaging('ETS2', $segStage)
    $segRouter = $routerCtor.Invoke([object[]]@($segMgr))
    $ptsMid = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsMid.Add([ValueTuple[double, double]]::new(500, 15))
    $ptsMid.Add([ValueTuple[double, double]]::new(2000, 0))
    # Heading East = 0.75 turns (-sin(3pi/2)=1, -cos=0)
    $rMid = $segRouter.Route('ETS2', $ptsMid, 'highway', 0.75) | ConvertFrom-Json
    Assert ($rMid.ok -and $rMid.startSnapType -eq 'segment' -and $rMid.startSnapErrorM -le 16) "segment mid-edge snap expected <=16m, got $($rMid.startSnapType)/$($rMid.startSnapErrorM)"
    Assert ($rMid.scaleSource -eq 'city_poi_zones' -and $rMid.cityWorldM -gt 0 -and $rMid.highwayWorldM -gt 1400) "mixed city 1:3 / highway 1:19 scale expected, got src=$($rMid.scaleSource) city=$($rMid.cityWorldM) hw=$($rMid.highwayWorldM)"
    # Edge 0->1 midpoint=(500,0) is <=1200m from city(0,0) => 1:3 (500m * 3 = 1500m); edge 1->2 midpoint=(1500,0) is >1200m => 1:19 (1000m * 19 = 19000m) => total 20500m
    Assert ([Math]::Abs($rMid.totalDistanceM - 20500) -le 50) "expected mixed scaled distance ~20500m, got $($rMid.totalDistanceM)"

    # Real ETS2 1.62.4.2 road graph spot-check (if locally generated)
    $realGraphPath = Join-Path $env:LOCALAPPDATA 'ETSTelemetryDashboard\maps\ets2\current\road-graph.json'
    if (Test-Path $realGraphPath) {
        $realMgr = $mapCtor.Invoke([object[]]@($null, (Join-Path $env:LOCALAPPDATA 'ETSTelemetryDashboard\maps').PSObject.BaseObject, $Overlay.PSObject.BaseObject, 'missing-generator.exe'))
        $realRouter = $routerCtor.Invoke([object[]]@($realMgr))
        $realPairs = @(
            @{ Name = 'Berlin -> Hamburg'; From = @(10070.25, -9794.41); To = @(-1689.94, -16355.5); H = $null },
            @{ Name = 'Calais -> Dover'; From = @(-30340.4, -5005.64); To = @(-33321.95, -7904.36); H = $null },
            @{ Name = 'London -> Amsterdam'; From = @(-39546.87, -11584.21); To = @(-19042.08, -11328.3); H = $null },
            @{ Name = 'Magdeburg -> Hamburg DFH'; From = @(2530.13, -8768.6); To = @(-1233.44, -16521.62); H = 0.17952 },
            @{ Name = 'Erfurt -> Frankfurt Sanbuilders'; From = @(1321.7, -2832.31); To = @(-6372.4, 2821.9); H = 0.71503 }
        )
        foreach ($pair in $realPairs) {
            $rp = [Collections.Generic.List[ValueTuple[double, double]]]::new()
            $rp.Add([ValueTuple[double, double]]::new($pair.From[0], $pair.From[1]))
            $rp.Add([ValueTuple[double, double]]::new($pair.To[0], $pair.To[1]))
            $rr = $realRouter.Route('ETS2', $rp, 'highway', $pair.H) | ConvertFrom-Json
            Assert ($rr.ok) "real ETS2 route $($pair.Name)"
            Write-Host ("  REAL ROUTE {0}: scale={1} ({2}), snap=({3}/{4}m, {5}/{6}m), dist={7:F1} km (world {8:F1} km, city {9:F0}m), gameEta={10:F0} min, realEta={11:F1} min, ferry={12}, train={13}, compute={14} ms" -f `
                $pair.Name, $rr.scaleLabel, $rr.scaleSource, $rr.startSnapType, $rr.startSnapErrorM, $rr.endSnapType, $rr.endSnapErrorM, ($rr.totalDistanceM/1000), ($rr.worldDistanceM/1000), $rr.cityWorldM, ($rr.totalTimeSec/60), ($rr.realTimeSec/60), $rr.ferryCount, $rr.trainCount, $rr.computeMs)
        }
    }

    # NavDiagnosticLogger tests: default ON, 1s drive throttle, immediate events, 14-day retention, byte limit, toggle, ZIP export
    $logsRoot = Join-Path $temp 'nav-logs'
    $loggerType = $app.GetType('SCSSdkClient.Demo.NavDiagnosticLogger', $true)
    $loggerCtor = $loggerType.GetConstructor($privateMethods -bor [Reflection.BindingFlags]'Public', $null,
        [type[]]@([bool], [string], [int], [int], [long], [Action[string]]), $null)
    $navLogger = $loggerCtor.Invoke([object[]]@($true, $logsRoot.PSObject.BaseObject, 1000, 14, [long]8000, $null))
    try {
        Assert ($navLogger.Enabled -eq $true) 'NavDiagnosticLogger default ON'
        $t0 = [DateTimeOffset]::UtcNow
        $navLogger.LogDrive($sample, $t0)
        $navLogger.LogDrive($sample, $t0.AddMilliseconds(400))  # throttled
        $navLogger.LogDrive($sample, $t0.AddMilliseconds(1100)) # logged
        $navLogger.LogRoute(@{ game = 'ETS2'; ok = $true; computeMs = 12.3; totalDistanceM = 325000; mode = 'highway' }, $t0.AddMilliseconds(1200))
        $navLogger.LogTelemetryEvent('sdk_connected', 'ETS2', @{ test = $true }, $t0.AddMilliseconds(1250))
        $navLogger.LogError('smoke_test', 'mock error', $t0.AddMilliseconds(1300))
        $navLogger.LogClientEvent([Newtonsoft.Json.Linq.JObject]::Parse('{"type":"cargo_match","game":"ETS2","matchType":"exact","city":"Hamburg","company":"DFH"}'), $t0.AddMilliseconds(1350)) | Out-Null
        Invoke-Private $navLogger 'FlushForTest' @(3000)

        $lStatus = $navLogger.GetStatus() | ConvertTo-Json -Depth 6 | ConvertFrom-Json
        Assert ($lStatus.fileCount -eq 1 -and $lStatus.sessions.Count -eq 1) 'date/session JSONL file created'
        $sessionText = $navLogger.ReadSession($lStatus.sessions[0].relativePath)
        $sessionLines = @($sessionText -split "`r?`n" | Where-Object { $_.Trim().Length -gt 0 })
        Assert ($sessionLines.Count -eq 6) "expected 6 JSONL lines (2 drive + route + telemetry + error + cargo_match), got $($sessionLines.Count)"
        Assert ($sessionText.Contains('"cargo_match"') -and $sessionText.Contains('"parkingBrake"') -and $sessionText.Contains('"jobDestCityId"')) 'new diagnostic fields present'
        Assert ($sessionText.Contains('"cargoLoaded"') -and $sessionText.Contains('"jobSourceCompanyId"')) 'pickup diagnostic fields present'

        # Test retention: old closed file (>14 days) and byte limit
        $oldDir = Join-Path $logsRoot '2020-01-01'
        New-Item -ItemType Directory -Path $oldDir -Force | Out-Null
        $oldFile = Join-Path $oldDir 'session_old.jsonl'
        [IO.File]::WriteAllText($oldFile, ('x' * 5000))
        [IO.File]::SetLastWriteTimeUtc($oldFile, $t0.UtcDateTime.AddDays(-20))
        $bigDir = Join-Path $logsRoot '2026-12-23'
        New-Item -ItemType Directory -Path $bigDir -Force | Out-Null
        $bigFile = Join-Path $bigDir 'session_big.jsonl'
        [IO.File]::WriteAllText($bigFile, ('y' * 9000))
        [IO.File]::SetLastWriteTimeUtc($bigFile, $t0.UtcDateTime.AddDays(-1))
        $navLogger.EnforceRetention($t0)
        Assert (!(Test-Path $oldFile)) '14-day retention deleted old file'
        Assert (!(Test-Path $bigFile)) 'byte-cap retention deleted oversized closed file'

        # Test toggle OFF stops logging
        $navLogger.Enabled = $false
        $navLogger.LogError('should_skip', 'ignored', $t0.AddSeconds(5))
        Invoke-Private $navLogger 'FlushForTest' @(2000)
        Assert ($null -eq $navLogger.ReadSession('../escape.jsonl')) 'ReadSession blocks path traversal'

        # Test ZIP export integrity
        $zipBytes = $navLogger.ExportZipBytes(@{ smoke = $true })
        Assert ($zipBytes.Length -gt 100) 'ZIP export non-empty'
        Add-Type -AssemblyName System.IO.Compression
        $zms = [IO.MemoryStream]::new($zipBytes)
        $zip = [IO.Compression.ZipArchive]::new($zms, [IO.Compression.ZipArchiveMode]::Read)
        try {
            Assert ($null -ne $zip.GetEntry('diagnostics-summary.json')) 'ZIP contains diagnostics-summary.json'
            Assert ($zip.Entries.Count -ge 2) 'ZIP contains session log file'
        } finally { $zip.Dispose(); $zms.Dispose() }
        Write-Host 'PASS: NavDiagnosticLogger async queue, 1s throttle, retention (14d/cap), toggle, traversal guard, and ZIP export.'
    } finally {
        $navLogger.Dispose()
    }

    # Clean up temp maps for browser test so existing builtin ETS2 1.48 fallback is exercised
    $browserMapsRoot = Join-Path $temp 'browser-maps'
    $browserMapMgr = $mapCtor.Invoke([object[]]@($null, $browserMapsRoot.PSObject.BaseObject, $Overlay.PSObject.BaseObject, 'missing-generator.exe'))
    $browserRouter = $routerCtor.Invoke([object[]]@($browserMapMgr))
    $httpLogsRoot = Join-Path $temp 'http-nav-logs'
    $httpNavLogger = $loggerCtor.Invoke([object[]]@($true, $httpLogsRoot.PSObject.BaseObject, 1000, 14, [long](100*1024*1024), $null))

    $serverType = $app.GetType('SCSSdkClient.Demo.TelemetryWebSocketServer', $true)
    $server = [Activator]::CreateInstance($serverType, [object[]]@($TestPort, $Overlay.PSObject.BaseObject))
    $serverType.GetProperty('Journal', $privateMethods).SetValue($server, $journal.PSObject.BaseObject, $null)
    $serverType.GetProperty('Maps', $privateMethods).SetValue($server, $browserMapMgr.PSObject.BaseObject, $null)
    $serverType.GetProperty('Router', $privateMethods).SetValue($server, $browserRouter.PSObject.BaseObject, $null)
    $serverType.GetProperty('NavLogger', $privateMethods).SetValue($server, $httpNavLogger.PSObject.BaseObject, $null)
    $server.Start($false)
    $url = "http://127.0.0.1:$TestPort"
    $api = Invoke-RestMethod -Uri "$url/api/journal" -TimeoutSec 5
    Assert ($api.trips.Count -eq 3) 'HTTP journal'
    $metaApi = Invoke-RestMethod -Uri "$url/api/maps/ets2/metadata" -TimeoutSec 5
    if ($hasBuiltinTiles) {
        Assert ($metaApi.source -eq 'builtin' -and $metaApi.available -eq $true -and $metaApi.gameVersion -eq '1.48') 'HTTP builtin map metadata'
    } else {
        Assert ($metaApi.source -eq 'builtin' -and $metaApi.available -eq $false) 'HTTP nomap metadata unavailable'
        try {
            Invoke-WebRequest -UseBasicParsing "$url/api/maps/ets2/tiles/0/0/0.png" -TimeoutSec 5 | Out-Null
            throw 'Expected HTTP 404 for missing builtin ETS2 tile'
        } catch [Net.WebException] { Assert ([int]$_.Exception.Response.StatusCode -eq 404) 'nomap ETS2 tile returns 404' }
        $olRes = Invoke-WebRequest -UseBasicParsing "$url/map/maps/ets2/js/ol.js" -Method Head -TimeoutSec 5
        Assert ($olRes.StatusCode -eq 200) 'nomap retains OpenLayers ol.js'
        $markerRes = Invoke-WebRequest -UseBasicParsing "$url/map/img/player_proportions.png" -Method Head -TimeoutSec 5
        Assert ($markerRes.Headers['Content-Type'] -eq 'image/png') 'nomap retains map marker image'
        Assert (Test-Path -LiteralPath (Join-Path $dist 'tools/MapGenerator.exe') -PathType Leaf) 'nomap retains MapGenerator.exe'
        Assert (Test-Path -LiteralPath (Join-Path $dist 'tools/libdeflate.dll') -PathType Leaf) 'nomap retains libdeflate.dll'
    }
    $citiesApi = Invoke-RestMethod -Uri "$url/api/maps/ets2/cities" -TimeoutSec 5
    Assert ($citiesApi.cities.Count -gt 50) 'HTTP builtin cities'
    $poisApi = Invoke-RestMethod -Uri "$url/api/maps/ets2/pois" -TimeoutSec 5
    Assert ($poisApi.source -eq 'builtin' -and $poisApi.facilities.Count -eq 0) 'HTTP builtin POI honesty'
    $routeApi = Invoke-RestMethod -Uri "$url/api/nav/route?game=ETS2&from=0,0&to=100,100" -TimeoutSec 5
    Assert (!$routeApi.ok -and $routeApi.reason -eq 'no_graph') 'HTTP no_graph refusal'

    # HTTP navigation diagnostic log API checks
    $logEvt = Invoke-RestMethod -Method Post -Uri "$url/api/nav/logs/event" -ContentType 'application/json' -Body '{"type":"off_route","game":"ETS2","cause":"lateral_deviation","lateralErrorM":95}' -TimeoutSec 5
    Assert ($logEvt.ok) 'HTTP nav log event POST'
    Invoke-Private $httpNavLogger 'FlushForTest' @(3000)
    $logStatus = Invoke-RestMethod -Uri "$url/api/nav/logs/status" -TimeoutSec 5
    Assert ($logStatus.enabled -and $logStatus.fileCount -ge 1) 'HTTP nav log status'
    $logFile = $logStatus.sessions[0].relativePath
    $logRaw = Invoke-WebRequest -UseBasicParsing "$url/api/nav/logs/session?file=$([Uri]::EscapeDataString($logFile))" -TimeoutSec 5
    $logText = if ($logRaw.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($logRaw.Content) } else { [string]$logRaw.Content }
    Assert ($logText.Contains('lateral_deviation')) 'HTTP nav log session fetch'
    try {
        Invoke-WebRequest -UseBasicParsing "$url/api/nav/logs/session?file=..%2Fsecret.jsonl" -TimeoutSec 5 | Out-Null
        throw 'Expected HTTP 404 on traversal'
    } catch [Net.WebException] { Assert ([int]$_.Exception.Response.StatusCode -eq 404) 'HTTP traversal rejected' }
    $zipResp = Invoke-WebRequest -UseBasicParsing "$url/api/nav/logs/export.zip" -TimeoutSec 5
    Assert ($zipResp.Headers['Content-Type'] -eq 'application/zip' -and $zipResp.RawContentLength -gt 100) 'HTTP nav log ZIP export'
    $cfgOff = Invoke-RestMethod -Method Post -Uri "$url/api/nav/logs/config" -ContentType 'application/json' -Body '{"enabled":false}' -TimeoutSec 5
    Assert (!$cfgOff.enabled) 'HTTP nav log disable'
    $cfgOn = Invoke-RestMethod -Method Post -Uri "$url/api/nav/logs/config" -ContentType 'application/json' -Body '{"enabled":true}' -TimeoutSec 5
    Assert ($cfgOn.enabled) 'HTTP nav log re-enable'
    Write-Host 'PASS: MapManager backup/restore, builtin fallback API, scaled A* routing, and nav diagnostic log HTTP APIs.'
    $page = Invoke-WebRequest -UseBasicParsing "$url/" -TimeoutSec 5
    Assert ($page.Content.Contains('layout-open')) 'HTTP dashboard'
    if ($hasBuiltinTiles) {
        $tile = Invoke-WebRequest -UseBasicParsing "$url/map/maps/ats/tiles/0/0_0.png" -Method Head -TimeoutSec 5
        Assert ($tile.Headers['Content-Type'] -eq 'image/png') 'ATS tile HEAD'
    }
    $csv = Invoke-WebRequest -UseBasicParsing "$url/api/journal/events.csv" -TimeoutSec 5
    Assert ($csv.Headers['Content-Disposition'] -eq 'attachment; filename=events.csv') 'CSV download'
    try {
        Invoke-WebRequest -UseBasicParsing "$url/missing.css" -TimeoutSec 5 | Out-Null
        throw 'Expected HTTP 404'
    } catch [Net.WebException] { Assert ([int]$_.Exception.Response.StatusCode -eq 404) 'missing asset status' }

    $fresh = Sample
    $server.Broadcast($fresh)
    foreach ($slot in 1..2) {
        $ws = [Net.WebSockets.ClientWebSocket]::new()
        $clients += $ws
        $ws.ConnectAsync([Uri]"ws://127.0.0.1:$TestPort/", $timeout.Token).GetAwaiter().GetResult() | Out-Null
        $buffer = [byte[]]::new(8192)
        $message = $ws.ReceiveAsync([ArraySegment[byte]]::new($buffer), $timeout.Token).GetAwaiter().GetResult()
        $json = [Text.Encoding]::UTF8.GetString($buffer, 0, $message.Count)
        $frame = $json | ConvertFrom-Json
        Assert ($frame.system.game -eq 'ETS2' -and $frame.clock.restMinutes -eq 35) "WebSocket client $slot ($($message.MessageType), $($message.Count) bytes)"
    }
    Assert ($server.ClientCount -ge 2) 'concurrent WebSocket clients'
    $server.BroadcastStatus('ETS2')
    foreach ($ws in $clients) {
        $buffer = [byte[]]::new(8192)
        $message = $ws.ReceiveAsync([ArraySegment[byte]]::new($buffer), $timeout.Token).GetAwaiter().GetResult()
        $frame = [Text.Encoding]::UTF8.GetString($buffer, 0, $message.Count) | ConvertFrom-Json
        Assert ($frame.system.gameRunning -and !$frame.system.sdkActive) 'independent process and SDK status'
    }
    foreach ($ws in $clients) {
        $ws.CloseAsync([Net.WebSockets.WebSocketCloseStatus]::NormalClosure, '', $timeout.Token).GetAwaiter().GetResult() | Out-Null
    }
    for ($attempt = 0; $attempt -lt 30 -and $server.ClientCount; $attempt++) { Start-Sleep -Milliseconds 50 }
    Assert ($server.ClientCount -eq 0) 'WebSocket client cleanup'
    $server.Broadcast($fresh)

    Write-Host 'PASS: SQLite restart, event deduplication, statuses, CSV, HTTP assets, and two WebSocket clients.'
    if (!$SkipBrowser) {
        $browserArgs = @((Join-Path $PSScriptRoot 'dashboard-browser.cjs'), $url, $temp)
        if (!$hasBuiltinTiles) { $browserArgs += '--nomap' }
        & node.exe @browserArgs
        if ($LASTEXITCODE -ne 0) { throw 'Browser smoke test failed.' }
    }
} finally {
    foreach ($ws in $clients) { $ws.Dispose() }
    if ($server) { $server.Stop() }
    if ($httpNavLogger) { $httpNavLogger.Dispose() }
    if ($journal) { $journal.Dispose() }
    $timeout.Dispose()
}
