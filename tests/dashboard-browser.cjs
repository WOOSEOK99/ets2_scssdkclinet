'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const isNomap = args.includes('--nomap');
const [base, temporary] = args.filter(a => a !== '--nomap');
const chrome = [process.env.ETSDASH_CHROME,
    path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft/Edge/Application/msedge.exe')].find(file => file && existsSync(file));
if (!chrome || !base || !temporary) throw Error('Pass a dashboard URL and a temporary folder. Chrome or Edge is required.');

const profile = path.join(temporary, 'browser');
const browser = spawn(chrome, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function wait(test, message) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (await test()) return;
        await delay(100);
    }
    throw Error(message);
}

async function test() {
    let port;
    await wait(async () => {
        try {
            port = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
            return Boolean(port);
        } catch { return false; }
    }, 'Chromium did not start');
    const pages = await fetch('http://127.0.0.1:' + port + '/json/list').then(response => response.json());
    const page = pages.find(target => target.type === 'page');
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, { once: true });
        socket.addEventListener('error', reject, { once: true });
    });
    let nextId = 0;
    const pending = new Map();
    const exceptions = [];
    const diagnostics = [];
    socket.addEventListener('message', event => {
        const data = JSON.parse(event.data);
        if (data.method === 'Runtime.exceptionThrown') exceptions.push(data.params.exceptionDetails.exception?.description || data.params.exceptionDetails.text);
        if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error') diagnostics.push(...data.params.args.map(arg => arg.description || arg.value));
        if (data.method === 'Log.entryAdded' && data.params.entry.level === 'error') diagnostics.push(data.params.entry.text + (data.params.entry.url ? ' [' + data.params.entry.url + ']' : ''));
        if (data.method === 'Network.webSocketHandshakeResponseReceived') diagnostics.push('WebSocket HTTP ' + data.params.response.status);
        if (!data.id) return;
        const { resolve, reject } = pending.get(data.id);
        pending.delete(data.id);
        if (data.error) reject(Error(data.error.message));
        else resolve(data.result);
    });
    function call(method, params = {}) {
        return new Promise((resolve, reject) => {
            const id = ++nextId;
            pending.set(id, { resolve, reject });
            socket.send(JSON.stringify({ id, method, params }));
        });
    }
    async function evaluate(expression) {
        const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        return result.result.value;
    }

    await call('Page.enable');
    await call('Runtime.enable');
    await call('Log.enable');
    await call('Network.enable');
    await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await call('Page.addScriptToEvaluateOnNewDocument', {
        source: 'window.WebSocket = class extends WebSocket { constructor(...args) { super(...args); ' +
            "this.addEventListener('message', event => { const frame = JSON.parse(event.data); frame.system.simulated = true; " +
            "window.testFrame = frame; Object.defineProperty(event, 'data', { value: JSON.stringify(frame) }); }); } };"
    });
    await call('Page.navigate', { url: base });
    try {
        await wait(() => evaluate("window.testFrame && document.getElementById('truck-speed').textContent === '72'"), 'Original speed gauge did not receive telemetry');
    } catch (error) {
        console.error(await evaluate("({ title:document.title, ws:document.getElementById('ws-status')?.textContent, speed:document.getElementById('truck-speed')?.textContent, frame:window.testFrame?.truck.speed })"), diagnostics, exceptions);
        throw error;
    }
    assert.equal(await evaluate("document.getElementById('game-title').textContent.includes('모의 데이터')"), true);
    assert.equal(await evaluate("['cluster','damage','nav','job','lights','warnings'].every(id => !document.getElementById('panel-' + id).classList.contains('hidden'))"), true);
    if (isNomap) {
        await wait(() => evaluate("document.getElementById('map-version').textContent === 'ETS2 · 지도 미생성'"), 'ETS2 nomap version text did not render');
        assert.match(await evaluate("document.getElementById('map-availability').textContent"), /최신 지도를 생성하세요/);
        assert.ok(await evaluate("!!document.getElementById('map-guide-open-manage')"), 'Map management guide button missing');
        await evaluate("document.getElementById('map-guide-open-manage').click();");
        await wait(() => evaluate("document.getElementById('settings-modal').open && document.getElementById('settings-tab-maps').getAttribute('aria-selected') === 'true'"), 'Guide button did not open maps settings tab');
        await wait(() => evaluate("document.getElementById('map-manage-status').textContent.includes('내장 지도 미포함')"), 'Map management status did not show missing builtin map');
        await evaluate("document.getElementById('layout-close').click();");
    } else {
        await wait(() => evaluate("document.getElementById('map-version').textContent.startsWith('ETS2')"), 'ETS2 map failed');
        assert.match(await evaluate("document.getElementById('map-version').textContent"), /1\.48/);
    }
    assert.equal(await evaluate("document.getElementById('truck-rpm').textContent"), '13.5');
    assert.equal(await evaluate("document.getElementById('job-route').textContent"), 'Berlin → Hamburg');
    assert.equal(await evaluate("document.getElementById('fuel-text').textContent"), '200L (600km)');
    assert.equal(await evaluate("document.getElementById('dmg-engine-txt').textContent"), '12.0%');
    assert.equal(await evaluate("document.getElementById('bar-throttle').style.width"), '50%');
    assert.equal(await evaluate("document.getElementById('svg-beamLow-l').classList.contains('beam-low')"), true);
    assert.equal(await evaluate("(() => { const frame = structuredClone(testFrame); frame.truck.speed.kph = 83; updateUI(frame); updateUI(frame); return [...document.querySelectorAll('.toast')].filter(t => t.textContent.includes('제한속도')).length; })()"), 1);
    await evaluate('updateUI(testFrame)');

    await evaluate("document.getElementById('layout-open').click();" +
        "[...document.querySelectorAll('.widget-setting')].find(row => row.querySelector('strong').textContent === '속도계').querySelector('button').click();" +
        "document.getElementById('layout-edit').click(); document.querySelector('#panel-cluster .widget-move').focus();");
    assert.match(await evaluate("document.querySelector('#panel-speed .widget-reading').textContent"), /72/);
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
    assert.equal(await evaluate("DashboardLayout.options('cluster').x"), 1);
    await evaluate("document.querySelector('#panel-cluster .widget-resize').focus()");
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
    assert.equal(await evaluate("DashboardLayout.options('cluster').h"), 7);
    assert.equal(await evaluate("(() => { const items = [...document.querySelectorAll('.widget:not(.hidden)')].map(p => DashboardLayout.options(p.id.slice(6)));" +
        "return items.every((a, i) => items.slice(i + 1).every(b => !(a.x < b.x+b.w && a.x+a.w > b.x && a.y < b.y+b.h && a.y+a.h > b.y))); })()"), true);
    const firstLoad = await evaluate('performance.timeOrigin');
    await call('Page.reload');
    await wait(() => evaluate("performance.timeOrigin !== " + firstLoad + " && window.testFrame && DashboardLayout.options('cluster').x === 1 && DashboardLayout.options('speed').visible"), 'Layout did not persist');
    assert.equal(await evaluate("document.querySelector('#panel-cluster .widget-move').getBoundingClientRect().width"), 0);
    await evaluate("document.getElementById('layout-open').click(); window.prompt = () => 'Mock profile'; window.confirm = () => true; document.getElementById('layout-copy').click();");
    assert.equal(await evaluate("document.getElementById('layout-profile').selectedOptions[0].textContent"), 'Mock profile');
    const exported = await evaluate("(async () => { const save = URL.createObjectURL; const click = HTMLAnchorElement.prototype.click; URL.createObjectURL = blob => { window.profileBlob = blob; return 'blob:mock'; }; HTMLAnchorElement.prototype.click = () => {}; document.getElementById('layout-export').click(); URL.createObjectURL = save; HTMLAnchorElement.prototype.click = click; return JSON.parse(await window.profileBlob.text()); })()");
    assert.equal(exported.profile.name, 'Mock profile');
    await evaluate("(() => { const input = document.getElementById('layout-import'); const transfer = new DataTransfer(); transfer.items.add(new File([window.profileBlob], 'mock.json')); input.files = transfer.files; input.dispatchEvent(new Event('change')); })()");
    await wait(() => evaluate("document.getElementById('layout-profile').options.length === 5"), 'JSON import failed');
    assert.equal(await evaluate("DashboardLayout.options('cluster').h"), 7);
    await evaluate("document.getElementById('layout-delete').click()");
    await evaluate("document.getElementById('layout-delete').click(); const profiles = document.getElementById('layout-profile'); profiles.value = '0'; profiles.dispatchEvent(new Event('change')); document.getElementById('layout-close').click();");

    await evaluate("const atsFixture = structuredClone(testFrame); atsFixture.system.game = 'ATS'; atsFixture.truck.position.x = -50000; updateUI(atsFixture);");
    if (isNomap) {
        await wait(() => evaluate("document.getElementById('map-version').textContent === 'ATS · 지도 미생성'"), 'ATS nomap version text did not render');
        assert.match(await evaluate("document.getElementById('map-availability').textContent"), /ATS 지도 데이터가 없습니다/);
        await evaluate("document.getElementById('nav-drawer-toggle').click();");
        assert.equal(await evaluate("document.getElementById('nav-drawer').hidden"), false);
        assert.match(await evaluate("document.getElementById('nav-poi-notice').textContent"), /지도 관리/);
        // Verify disconnect/reconnect restores the map generation guide cleanly
        await evaluate("DashboardNavigation.update(null);");
        assert.match(await evaluate("document.getElementById('map-availability').textContent"), /재연결/);
        await evaluate("updateUI(testFrame);");
        await wait(() => evaluate("document.getElementById('map-version').textContent === 'ETS2 · 지도 미생성' && document.getElementById('map-availability').textContent.includes('ETS2 지도 데이터가 없습니다')"), 'ETS2 nomap guide did not restore after reconnect');
        // Verify diagnostic log settings section & offline replay bar
        await evaluate("document.getElementById('layout-open').click(); const d = document.getElementById('nav-diag-details'); d.open = true; d.dispatchEvent(new Event('toggle'));");
        await wait(() => evaluate("document.getElementById('nav-diag-status').textContent.includes('MB')"), 'Diagnostic log status did not load');
        const replayOk = await evaluate("DashboardNavigation.loadReplayText([" +
            "JSON.stringify({ sessionId:'r1', ms:1000, type:'drive', game:'ETS2', x:100, y:0, z:100, heading:0.5, speedKph:55, speedLimitKph:80, gpsDistanceM:9000, gpsTimeSec:600, onJob:false, clockMinutes:1200 })," +
            "JSON.stringify({ sessionId:'r1', ms:2000, type:'off_route', game:'ETS2', cause:'lateral_deviation', lateralErrorM:99 })," +
            "JSON.stringify({ sessionId:'r1', ms:3000, type:'drive', game:'ETS2', x:200, y:0, z:100, heading:0.5, speedKph:66, speedLimitKph:80, gpsDistanceM:8500, gpsTimeSec:560, onJob:false, clockMinutes:1201 })" +
            "].join('\\n'), 'smoke.jsonl')");
        assert.equal(replayOk, true);
        assert.equal(await evaluate("document.getElementById('nav-replay-bar').hidden"), false);
        assert.equal(await evaluate("document.getElementById('truck-speed').textContent"), '55');
        await evaluate("document.getElementById('nav-replay-seek').value = '1'; document.getElementById('nav-replay-seek').dispatchEvent(new Event('input'));");
        assert.equal(await evaluate("document.getElementById('truck-speed').textContent"), '66');
        await evaluate("document.getElementById('nav-replay-stop').click();");
        assert.equal(await evaluate("document.getElementById('nav-replay-bar').hidden"), true);
        await evaluate("document.getElementById('layout-close').click();");
        await evaluate("document.getElementById('nav-drawer-toggle').click();");
    } else {
        await wait(() => evaluate("document.getElementById('map-version').textContent.startsWith('ATS')"), 'ATS map failed');

        // Verify NAV 3-5 drawer, search, builtin honesty notice, GPS vs self route fields, and independent widgets
        await evaluate("document.getElementById('nav-drawer-toggle').click();");
        assert.equal(await evaluate("document.getElementById('nav-drawer').hidden"), false);
        assert.match(await evaluate("document.getElementById('nav-poi-notice').textContent"), /내장 지도/);
        await evaluate("const s = document.getElementById('nav-search-input'); s.value = 'bakersfield'; s.dispatchEvent(new Event('input'));");
        await wait(() => evaluate("document.getElementById('nav-search-results').textContent.includes('Bakersfield')"), 'City search failed');
        assert.ok(await evaluate("!!document.getElementById('nav-self-distance') && !!document.getElementById('nav-distance')"));
        await evaluate("document.getElementById('layout-open').click(); for (const t of ['다음 방향 안내','자체 경로 도착 예정','경로 정보']) { const r = [...document.querySelectorAll('.widget-setting')].find(el => el.querySelector('strong').textContent === t); if (r && r.querySelector('button')?.textContent === '추가') r.querySelector('button').click(); } document.getElementById('layout-close').click();");
        await evaluate("document.dispatchEvent(new CustomEvent('dashboardguidance', { detail: { status: 'guiding', remainingM: 12500, remainingSec: 900, ferryCount: 1, trainCount: 0, destinationLabel: 'Hamburg', nextManeuver: { type: 'right', label: '우회전' }, nextManeuverDistM: 350 } }));");
        assert.match(await evaluate("document.querySelector('#panel-nav-turn .widget-reading').textContent"), /우회전/);
        assert.match(await evaluate("document.getElementById('panel-nav-route').textContent"), /Hamburg/);
        // Verify lane strip stays hidden when no reliable lane data exists
        assert.equal(await evaluate("document.getElementById('nav-lane-strip').hidden"), true);
        // Verify HEAD's design reset button & design panel remain intact
        assert.ok(await evaluate("!!document.getElementById('layout-reset-design')"));
        // Verify zoom clamping & tracking toggle labels
        await evaluate("document.getElementById('map-zoom-in').click(); document.getElementById('map-track-btn').click();");
        assert.equal(await evaluate("document.getElementById('map-track-btn').textContent"), '추적 해제');
        await evaluate("document.getElementById('map-track-btn').click();");
        assert.equal(await evaluate("document.getElementById('map-track-btn').textContent"), '추적 중');
        // Verify disconnect/reconnect preserves UI cleanly
        await evaluate("DashboardNavigation.update(null);");
        assert.match(await evaluate("document.getElementById('map-availability').textContent"), /재연결/);
        await evaluate("updateUI(testFrame);");
        await wait(() => evaluate("document.getElementById('map-availability').hidden && document.getElementById('map-version').textContent.startsWith('ETS2')"), 'ETS2 map did not restore after reconnect');
        // Mock driving simulation: scaled route distance/ETA, GPS vs self separation, lane strip hidden, off-route auto-reroute, disconnect/reconnect route preservation
        const driveResult = await evaluate(`(async () => {
            const origFetch = window.fetch.bind(window);
            const origNow = Date.now;
            let fakeNow = origNow();
            Date.now = () => fakeNow;
            const routeCalls = [];
            const synthRoute = {
                ok: true, source: 'self', distanceBasis: 'scaled_game_m', timeBasis: 'scaled_game_sec',
                mapScale: 19, scaleLabel: '1:19', mode: 'highway', game: 'ETS2',
                totalDistanceM: 38000, worldDistanceM: 2000, totalTimeSec: 1900, realTimeSec: 100,
                computeMs: 2.5, ferryCount: 0, trainCount: 0, legs: [{ index: 0, distanceM: 38000, timeSec: 1900 }],
                polyline: [[0, 0, 0, 0, 0, 0], [1000, 0, 0, 19000, 950, 50], [2000, 0, 0, 38000, 1900, 100]],
                maneuvers: [
                    { type: 'right', label: '우회전', angleDeg: 90, x: 1000, z: 0, atDistanceM: 19000, atWorldDistanceM: 1000, branchCount: 3, junctionType: 'prefab' },
                    { type: 'arrive', label: '목적지 도착', x: 2000, z: 0, atDistanceM: 38000, atWorldDistanceM: 2000, branchCount: 0, junctionType: 'arrive' }
                ]
            };
            window.fetch = (url, opts) => {
                if (typeof url === 'string' && url.startsWith('/api/nav/route')) {
                    routeCalls.push(url);
                    return Promise.resolve(new Response(JSON.stringify(synthRoute), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                }
                if (typeof url === 'string' && url.startsWith('/api/nav/logs/event')) {
                    return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
                }
                return origFetch(url, opts);
            };
            try {
                const makeFrame = (x, z, heading, speedKph) => {
                    const f = structuredClone(testFrame);
                    f.system.game = 'ETS2';
                    f.system.sdkActive = true;
                    f.system.gamePaused = false;
                    f.truck.position.x = x; f.truck.position.z = z; f.truck.position.heading = heading;
                    f.truck.speed.kph = speedKph;
                    f.navigation.distanceM = 82000;
                    f.navigation.timeRemainingSec = 3700;
                    return f;
                };
                // Ensure ETS2 map is active and pick a destination via search/click bar
                updateUI(makeFrame(100, 0, 0.75, 60));
                for (let i = 0; i < 40 && DashboardNavigation.getState().selected !== 'ETS2'; i++) await new Promise(r => setTimeout(r, 50));
                await new Promise(r => setTimeout(r, 150));
                document.getElementById('nav-search-input').value = 'berlin';
                document.getElementById('nav-search-input').dispatchEvent(new Event('input'));
                // Use click-bar candidate flow via setting destination on ETS2 map metadata
                const stBefore = DashboardNavigation.getState();
                const map = document.getElementById('ets2map');
                // Trigger click-bar destination directly through existing map UI: search result or map state
                const searchRes = document.getElementById('nav-search-results').querySelector('button');
                if (searchRes) { searchRes.click(); document.getElementById('nav-click-dest').click(); }
                await new Promise(r => setTimeout(r, 120));
                // Start guidance
                const guideBtn = document.getElementById('nav-guide-toggle');
                if (!guideBtn.disabled) guideBtn.click();
                updateUI(makeFrame(100, 0, 0.75, 60));
                const selfAt100 = document.getElementById('nav-self-distance').textContent;
                const gpsAt100 = document.getElementById('nav-distance').textContent;
                const bannerText = document.getElementById('nav-turn-text').textContent;
                const laneHidden = document.getElementById('nav-lane-strip').hidden;
                updateUI(makeFrame(500, 0, 0.75, 60));
                const selfAt500 = document.getElementById('nav-self-distance').textContent;

                // Simulate off-route (>75m lateral error) for >3.5s -> triggers auto-reroute
                updateUI(makeFrame(500, 120, 0.75, 60));
                fakeNow += 3600;
                updateUI(makeFrame(500, 120, 0.75, 60));
                await new Promise(r => setTimeout(r, 120));
                const rerouteCalls = routeCalls.filter(u => u.includes('reroute=1') && u.includes('cause=lateral_deviation'));

                // Simulate disconnect & reconnect -> active route & guidance preserved without extra reroute
                const countBeforeDisc = routeCalls.length;
                DashboardNavigation.update(null);
                updateUI(makeFrame(520, 0, 0.75, 60));
                await new Promise(r => setTimeout(r, 80));
                const preserved = Boolean(DashboardNavigation.getState().activeRoute) && DashboardNavigation.getState().guidanceActive;
                const countAfterRec = routeCalls.length;

                DashboardNavigation.clearRoute(true);
                updateUI(testFrame);
                return { hasRoute: Boolean(stBefore), selfAt100, selfAt500, gpsAt100, bannerText, laneHidden, rerouteCount: rerouteCalls.length, preserved, extraCallsOnReconnect: countAfterRec - countBeforeDisc, totalRouteCalls: routeCalls.length };
            } finally {
                window.fetch = origFetch;
                Date.now = origNow;
            }
        })()`);
        // Note: if builtin metadata has hasRoadGraph=false, switch to direct ETS2 route test with generated metadata stub!
        console.log('Drive check (builtin):', JSON.stringify(driveResult));
        if (driveResult.totalRouteCalls === 0) {
            const driveWithGraph = await evaluate(`(async () => {
                const origFetch = window.fetch.bind(window);
                const origNow = Date.now;
                let fakeNow = origNow();
                Date.now = () => fakeNow;
                const routeCalls = [];
                const synthRoute = {
                    ok: true, source: 'self', distanceBasis: 'scaled_game_m', timeBasis: 'scaled_game_sec',
                    mapScale: 19, scaleLabel: '1:19', mode: 'highway', game: 'ETS2',
                    totalDistanceM: 38000, worldDistanceM: 2000, totalTimeSec: 1900, realTimeSec: 100,
                    computeMs: 2.5, ferryCount: 0, trainCount: 0, legs: [{ index: 0, distanceM: 38000, timeSec: 1900 }],
                    polyline: [[0, 0, 0, 0, 0, 0], [1000, 0, 0, 19000, 950, 50], [2000, 0, 0, 38000, 1900, 100]],
                    maneuvers: [
                        { type: 'right', label: '우회전', angleDeg: 90, x: 1000, z: 0, atDistanceM: 19000, atWorldDistanceM: 1000, branchCount: 3, junctionType: 'prefab' },
                        { type: 'arrive', label: '목적지 도착', x: 2000, z: 0, atDistanceM: 38000, atWorldDistanceM: 2000, branchCount: 0, junctionType: 'arrive' }
                    ]
                };
                window.fetch = (url, opts) => {
                    if (typeof url === 'string' && url === '/api/maps/ets2/metadata') {
                        return Promise.resolve(new Response(JSON.stringify({
                            source: 'builtin', game: 'ETS2', gameVersion: '1.48-sim', hasRoadGraph: true,
                            tiles: { tileSize: 512, minZoom: 0, maxZoom: 8, width: 131072, height: 131072, format: '{z}/{x}/{y}.png', sample: '0/0/0.png', projection: 'builtin-ets2' }
                        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                    }
                    if (typeof url === 'string' && url.startsWith('/api/nav/route')) {
                        routeCalls.push(url);
                        return Promise.resolve(new Response(JSON.stringify(synthRoute), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                    }
                    if (typeof url === 'string' && url.startsWith('/api/nav/logs/event')) {
                        return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
                    }
                    return origFetch(url, opts);
                };
                try {
                    DashboardNavigation.select('ETS2');
                    await new Promise(r => setTimeout(r, 250));
                    const makeFrame = (x, z, heading, speedKph) => {
                        const f = structuredClone(testFrame);
                        f.system.game = 'ETS2'; f.system.sdkActive = true; f.system.gamePaused = false;
                        f.truck.position.x = x; f.truck.position.z = z; f.truck.position.heading = heading;
                        f.truck.speed.kph = speedKph;
                        f.navigation.distanceM = 82000; f.navigation.timeRemainingSec = 3700;
                        return f;
                    };
                    updateUI(makeFrame(100, 0, 0.75, 60));
                    await new Promise(r => setTimeout(r, 150));
                    document.getElementById('nav-search-input').value = 'berlin';
                    document.getElementById('nav-search-input').dispatchEvent(new Event('input'));
                    const btn = document.getElementById('nav-search-results').querySelector('button');
                    if (btn) { btn.click(); document.getElementById('nav-click-dest').click(); }
                    await new Promise(r => setTimeout(r, 150));
                    document.getElementById('nav-guide-toggle').click();
                    updateUI(makeFrame(100, 0, 0.75, 60));
                    const selfAt100 = document.getElementById('nav-self-distance').textContent;
                    const gpsAt100 = document.getElementById('nav-distance').textContent;
                    const bannerText = document.getElementById('nav-turn-text').textContent;
                    const laneHidden = document.getElementById('nav-lane-strip').hidden;
                    updateUI(makeFrame(500, 0, 0.75, 60));
                    const selfAt500 = document.getElementById('nav-self-distance').textContent;
                    updateUI(makeFrame(500, 120, 0.75, 60));
                    fakeNow += 3600;
                    updateUI(makeFrame(500, 120, 0.75, 60));
                    await new Promise(r => setTimeout(r, 150));
                    const rerouteCalls = routeCalls.filter(u => u.includes('reroute=1') && u.includes('cause=lateral_deviation'));
                    const countBeforeDisc = routeCalls.length;
                    DashboardNavigation.update(null);
                    updateUI(makeFrame(520, 0, 0.75, 60));
                    await new Promise(r => setTimeout(r, 80));
                    const preserved = Boolean(DashboardNavigation.getState().activeRoute) && DashboardNavigation.getState().guidanceActive;
                    const countAfterRec = routeCalls.length;
                    DashboardNavigation.clearRoute(true);
                    return { selfAt100, selfAt500, gpsAt100, bannerText, laneHidden, rerouteCount: rerouteCalls.length, preserved, extraCallsOnReconnect: countAfterRec - countBeforeDisc, totalRouteCalls: routeCalls.length };
                } finally {
                    window.fetch = origFetch;
                    Date.now = origNow;
                    DashboardNavigation.select('ETS2');
                    await new Promise(r => setTimeout(r, 150));
                    updateUI(testFrame);
                }
            })()`);
            console.log('Drive check (graph stub):', JSON.stringify(driveWithGraph));
            assert.equal(driveWithGraph.selfAt100, '36.1 km');
            assert.equal(driveWithGraph.selfAt500, '28.5 km');
            assert.equal(driveWithGraph.gpsAt100, '82.0 km');
            assert.equal(driveWithGraph.bannerText, '우회전');
            assert.equal(driveWithGraph.laneHidden, true);
            assert.equal(driveWithGraph.rerouteCount, 1);
            assert.equal(driveWithGraph.preserved, true);
            assert.equal(driveWithGraph.extraCallsOnReconnect, 0);
        }
        // Verify stubbed missing-map guidance UI when neither generated nor builtin maps are available
        const nomapStubOk = await evaluate(`(async () => {
            const origFetch = window.fetch.bind(window);
            window.fetch = (url, opts) => {
                if (typeof url === 'string' && url === '/api/maps/ets2/metadata') {
                    return Promise.resolve(new Response(JSON.stringify({
                        schemaVersion: 1, source: 'builtin', game: 'ETS2', gameVersion: '1.48', available: false, hasRoadGraph: false
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                }
                if (typeof url === 'string' && url === '/api/maps/status') {
                    return Promise.resolve(new Response(JSON.stringify({
                        generatorAvailable: true,
                        job: { state: 'idle', percent: 0 },
                        games: [{ game: 'ETS2', installed: false, dlcCount: 0, hasGenerated: false, hasBackup: false, builtin: { available: false } }]
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
                }
                return origFetch(url, opts);
            };
            try {
                DashboardNavigation.select('ETS2');
                for (let i = 0; i < 40 && !document.getElementById('map-guide-open-manage'); i++) await new Promise(r => setTimeout(r, 50));
                const guideText = document.getElementById('map-availability').textContent;
                const versionText = document.getElementById('map-version').textContent;
                const hasBtn = Boolean(document.getElementById('map-guide-open-manage'));
                if (hasBtn) document.getElementById('map-guide-open-manage').click();
                for (let i = 0; i < 40 && !document.getElementById('map-manage-status').textContent.includes('내장 지도 미포함'); i++) await new Promise(r => setTimeout(r, 50));
                const tabSelected = document.getElementById('settings-tab-maps').getAttribute('aria-selected') === 'true';
                const manageText = document.getElementById('map-manage-status').textContent;
                document.getElementById('layout-close').click();
                DashboardNavigation.update(null);
                updateUI(testFrame);
                for (let i = 0; i < 40 && !document.getElementById('map-availability').textContent.includes('ETS2 지도 데이터가 없습니다'); i++) await new Promise(r => setTimeout(r, 50));
                const restored = document.getElementById('map-availability').textContent.includes('최신 지도를 생성하세요');
                return { guideText, versionText, hasBtn, tabSelected, manageText, restored };
            } finally {
                window.fetch = origFetch;
                DashboardNavigation.select('ETS2');
                for (let i = 0; i < 40 && !document.getElementById('map-version').textContent.includes('1.48'); i++) await new Promise(r => setTimeout(r, 50));
                updateUI(testFrame);
            }
        })()`);
        assert.match(nomapStubOk.guideText, /최신 지도를 생성하세요/);
        assert.match(nomapStubOk.versionText, /지도 미생성/);
        assert.equal(nomapStubOk.hasBtn, true);
        assert.equal(nomapStubOk.tabSelected, true);
        assert.match(nomapStubOk.manageText, /내장 지도 미포함/);
        assert.equal(nomapStubOk.restored, true);
        // Verify diagnostic log settings section & offline replay bar
        await evaluate("document.getElementById('layout-open').click(); const d = document.getElementById('nav-diag-details'); d.open = true; d.dispatchEvent(new Event('toggle'));");
        await wait(() => evaluate("document.getElementById('nav-diag-status').textContent.includes('MB')"), 'Diagnostic log status did not load');
        const replayOk = await evaluate("DashboardNavigation.loadReplayText([" +
            "JSON.stringify({ sessionId:'r1', ms:1000, type:'drive', game:'ETS2', x:100, y:0, z:100, heading:0.5, speedKph:55, speedLimitKph:80, gpsDistanceM:9000, gpsTimeSec:600, onJob:false, clockMinutes:1200 })," +
            "JSON.stringify({ sessionId:'r1', ms:2000, type:'off_route', game:'ETS2', cause:'lateral_deviation', lateralErrorM:99 })," +
            "JSON.stringify({ sessionId:'r1', ms:3000, type:'drive', game:'ETS2', x:200, y:0, z:100, heading:0.5, speedKph:66, speedLimitKph:80, gpsDistanceM:8500, gpsTimeSec:560, onJob:false, clockMinutes:1201 })" +
            "].join('\\n'), 'smoke.jsonl')");
        assert.equal(replayOk, true);
        assert.equal(await evaluate("document.getElementById('nav-replay-bar').hidden"), false);
        assert.equal(await evaluate("document.getElementById('truck-speed').textContent"), '55');
        await evaluate("document.getElementById('nav-replay-seek').value = '1'; document.getElementById('nav-replay-seek').dispatchEvent(new Event('input'));");
        assert.equal(await evaluate("document.getElementById('truck-speed').textContent"), '66');
        await evaluate("document.getElementById('nav-replay-stop').click();");
        assert.equal(await evaluate("document.getElementById('nav-replay-bar').hidden"), true);
        await evaluate("document.getElementById('layout-close').click();");
        await evaluate("document.getElementById('nav-drawer-toggle').click();");
    }

    await call('Emulation.setDeviceMetricsOverride', { width: 412, height: 860, deviceScaleFactor: 1, mobile: true,
        screenOrientation: { angle: 0, type: 'portraitPrimary' } });
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    await wait(() => evaluate("DashboardLayout.options('cluster').w === 4 && DashboardLayout.options('speed').visible !== true"), 'Separate portrait layout did not apply');
    const bounds = await evaluate("document.getElementById('layout-open').click(); document.getElementById('layout-edit').click();" +
        "(() => { const r = document.querySelector('#panel-cluster .widget-move').getBoundingClientRect(); return {x: Math.round(r.x+r.width/2), y: Math.round(r.y+r.height/2)}; })();");
    await call('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [bounds] });
    await call('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: bounds.x, y: bounds.y + 72 }] });
    await call('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    assert.ok(await evaluate("DashboardLayout.options('cluster').y > 0"), 'Touch drag did not move the widget');
    await evaluate("document.getElementById('layout-drive').click(); document.getElementById('layout-open').click(); document.getElementById('dashboard-journal').click();");
    await wait(() => evaluate("document.querySelector('.journal-dialog').textContent.includes('Hamburg')"), 'Journal did not render trips');
    await evaluate("[...document.querySelectorAll('.journal-dialog button')].find(b => b.textContent === '상세').click();");
    await wait(() => evaluate("document.querySelector('.journal-dialog').textContent.includes('관측 거리')"), 'Journal detail did not load');
    await call('Page.addScriptToEvaluateOnNewDocument', { source: "const netFetch = window.fetch; window.fetch = (url, ...args) => url === '/api/access' ? Promise.resolve(Response.json({urls:['http://192.168.1.23:25555/'],warnings:[]})) : netFetch(url, ...args);" });
    await call('Page.navigate', { url: base + '/connect.html' });
    await wait(() => evaluate("!!document.querySelector('.qr canvas')"), 'QR image did not render');
    assert.equal(await evaluate("document.querySelector('#mobile-addresses a').textContent"), 'http://192.168.1.23:25555/');
    assert.deepEqual(exceptions, []);
    if (isNomap) {
        assert.deepEqual(diagnostics.filter(d => d.includes('404') && !d.includes('/favicon.ico')), [], 'Unexpected 404 console/network error in nomap mode');
    }
    socket.send(JSON.stringify({ id: 2147483647, method: 'Browser.close' }));
    socket.close();
    console.log(isNomap
        ? 'PASS: Chromium nomap guide, legacy widgets, warnings, grid, profiles, portrait touch, journal, and simulated LAN QR.'
        : 'PASS: Chromium legacy widgets, warnings, maps, grid, profiles, portrait touch, journal, and simulated LAN QR.');
}

test().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => browser.kill());
