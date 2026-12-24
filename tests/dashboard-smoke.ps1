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
    Assert ($rShort.ok -and $rShort.totalDistanceM -eq 2000) 'shortest picks direct local road'
    Assert ($rHw.ok -and $rHw.totalDistanceM -eq 2400) 'highway prefers faster motorway'
    # One-way check (reverse 2 -> 0 must be unreachable)
    $ptsRev = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsRev.Add([ValueTuple[double, double]]::new(2000, 0))
    $ptsRev.Add([ValueTuple[double, double]]::new(0, 0))
    Assert (($router.Route('ETS2', $ptsRev, 'shortest', $null) | ConvertFrom-Json).reason -eq 'unreachable') 'one-way enforced'
    # Ferry transfer check (0 -> 4)
    $ptsFerry = [Collections.Generic.List[ValueTuple[double, double]]]::new()
    $ptsFerry.Add([ValueTuple[double, double]]::new(0, 0))
    $ptsFerry.Add([ValueTuple[double, double]]::new(3000, 0))
    $rFerry = $router.Route('ETS2', $ptsFerry, 'highway', $null) | ConvertFrom-Json
    Assert ($rFerry.ok -and $rFerry.ferryCount -eq 1) 'ferry transfer included'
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

    # Clean up temp maps for browser test so existing builtin ETS2 1.48 fallback is exercised
    $browserMapsRoot = Join-Path $temp 'browser-maps'
    $browserMapMgr = $mapCtor.Invoke([object[]]@($null, $browserMapsRoot.PSObject.BaseObject, $Overlay.PSObject.BaseObject, 'missing-generator.exe'))
    $browserRouter = $routerCtor.Invoke([object[]]@($browserMapMgr))

    $serverType = $app.GetType('SCSSdkClient.Demo.TelemetryWebSocketServer', $true)
    $server = [Activator]::CreateInstance($serverType, [object[]]@($TestPort, $Overlay.PSObject.BaseObject))
    $serverType.GetProperty('Journal', $privateMethods).SetValue($server, $journal.PSObject.BaseObject, $null)
    $serverType.GetProperty('Maps', $privateMethods).SetValue($server, $browserMapMgr.PSObject.BaseObject, $null)
    $serverType.GetProperty('Router', $privateMethods).SetValue($server, $browserRouter.PSObject.BaseObject, $null)
    $server.Start($false)
    $url = "http://127.0.0.1:$TestPort"
    $api = Invoke-RestMethod -Uri "$url/api/journal" -TimeoutSec 5
    Assert ($api.trips.Count -eq 3) 'HTTP journal'
    $metaApi = Invoke-RestMethod -Uri "$url/api/maps/ets2/metadata" -TimeoutSec 5
    Assert ($metaApi.source -eq 'builtin' -and $metaApi.gameVersion -eq '1.48') 'HTTP builtin map metadata'
    $citiesApi = Invoke-RestMethod -Uri "$url/api/maps/ets2/cities" -TimeoutSec 5
    Assert ($citiesApi.cities.Count -gt 50) 'HTTP builtin cities'
    $poisApi = Invoke-RestMethod -Uri "$url/api/maps/ets2/pois" -TimeoutSec 5
    Assert ($poisApi.source -eq 'builtin' -and $poisApi.facilities.Count -eq 0) 'HTTP builtin POI honesty'
    $routeApi = Invoke-RestMethod -Uri "$url/api/nav/route?game=ETS2&from=0,0&to=100,100" -TimeoutSec 5
    Assert (!$routeApi.ok -and $routeApi.reason -eq 'no_graph') 'HTTP no_graph refusal'
    Write-Host 'PASS: MapManager backup/restore, builtin fallback API, and synthetic A* routing checks.'
    $page = Invoke-WebRequest -UseBasicParsing "$url/" -TimeoutSec 5
    Assert ($page.Content.Contains('layout-open')) 'HTTP dashboard'
    $tile = Invoke-WebRequest -UseBasicParsing "$url/map/maps/ats/tiles/0/0_0.png" -Method Head -TimeoutSec 5
    Assert ($tile.Headers['Content-Type'] -eq 'image/png') 'ATS tile HEAD'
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
        & node.exe (Join-Path $PSScriptRoot 'dashboard-browser.cjs') $url $temp
        if ($LASTEXITCODE -ne 0) { throw 'Browser smoke test failed.' }
    }
} finally {
    foreach ($ws in $clients) { $ws.Dispose() }
    if ($server) { $server.Stop() }
    if ($journal) { $journal.Dispose() }
    $timeout.Dispose()
}
