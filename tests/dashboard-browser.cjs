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

async function resize(call, evaluate, width, height) {
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await wait(() => evaluate(`innerWidth === ${width} && innerHeight === ${height} &&
        document.getElementById('layout-viewport').textContent === '${width}x${height}'`), 'Viewport did not update');
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))');
}

async function checkViewports(evaluate, call) {
    for (const [width, height] of [[1920, 1080], [1600, 900], [1366, 768], [1440, 900]]) {
        await resize(call, evaluate, width, height);
        const result = await evaluate(`(() => {
            const grid = document.querySelector('.dashboard-grid');
            const area = grid.getBoundingClientRect();
            const panels = [...grid.querySelectorAll('.widget:not(.hidden)')];
            const boxes = panels.map(panel => panel.getBoundingClientRect());
            const issues = panels.filter((panel, i) => {
                const a = boxes[i];
                return a.left < area.left || a.right > area.right + 1 || a.top < area.top ||
                    a.bottom > area.bottom + 1 || panel.scrollHeight > panel.clientHeight + 1 ||
                    boxes.slice(i+1).some(b => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom);
            }).map(panel => panel.id);
            const state = DashboardNavigation.getState();
            return { issues, overflow: grid.scrollHeight - grid.clientHeight, maps: grid.querySelectorAll('.ol-viewport').length,
                tracking: state.guidanceActive && state.driving?.tracking && state.tracking,
                calls: dualFixture.routeCalls.length,
                controls: [...grid.querySelectorAll('.panel-title .map-actions button:not([hidden])')].map(btn => btn.id) };
        })()`);
        assert.deepEqual(result.issues, [], JSON.stringify(result));
        assert.ok(result.overflow <= 1, JSON.stringify(result));
        assert.equal(result.maps, 2);
        assert.equal(result.tracking, true);
        assert.equal(result.calls, 1);
        assert.deepEqual(result.controls, ['nav-drawer-toggle', 'map-more', 'drive-search', 'drive-more']);
    }
}

async function checkProfileMigration(evaluate, call) {
    await call('Emulation.setTouchEmulationEnabled', { enabled: false });
    await resize(call, evaluate, 1920, 1080);
    const reload = async () => {
        const time = await evaluate('performance.timeOrigin');
        await call('Page.reload');
        await wait(() => evaluate(`performance.timeOrigin !== ${time} && window.testFrame &&
            DashboardLayout.options('nav-drive').visible`), 'Shared profile did not restore');
    };
    await evaluate(`(() => {
        const profile = { name: 'Legacy', kind: 'navigation', disabled: ['speed'], layouts: {
            wide: [
                { id: 'nav', x: 0, y: 0, w: 6, h: 10, color: '#abcdef', navGpsSize: 17 },
                { id: 'nav-drive', x: 6, y: 0, w: 6, h: 10, routeWidth: 8, mapZoom: -1, heading: false },
                { id: 'limit', x: 0, y: 10, w: 2, h: 2, visible: false }
            ],
            landscape: [
                { id: 'nav', x: 0, y: 0, w: 4, h: 8, color: '#ffffff' },
                { id: 'speed', x: 4, y: 0, w: 2, h: 2 }
            ]
        }};
        localStorage.setItem('ets-dashboard-layout-v1', JSON.stringify({version: 1, active: 0, profiles: [profile]}));
    })()`);
    await reload();
    await resize(call, evaluate, 1366, 768);
    const get = id => evaluate(`DashboardLayout.options('${id}')`);
    assert.equal((await get('nav')).w, 4);
    assert.equal((await get('nav')).color, '#abcdef');
    assert.equal((await get('nav-drive')).routeWidth, 8);
    assert.equal((await get('nav-drive')).heading, false);
    assert.equal((await get('limit')).visible, false);
    assert.deepEqual(await get('speed'), {});
    await evaluate(`(() => {
        DashboardLayout.openSettings('widgets');
        const row = id => document.querySelector('[data-widget-id="' + id + '"]');
        row('limit').querySelector('input[type=checkbox]').click();
        row('speed').querySelector('button').click();
        document.getElementById('layout-edit').click();
        document.querySelector('#panel-nav .widget-resize').dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowRight' }));
        document.getElementById('layout-drive').click();
        DashboardLayout.setMapZoom('nav-drive', 1);
    })()`);
    assert.equal((await get('nav')).w, 5);
    await resize(call, evaluate, 1920, 1080);
    assert.equal((await get('nav')).w, 6);
    assert.equal((await get('nav-drive')).mapZoom, 1);
    assert.equal((await get('speed')).visible, true);
    assert.equal((await get('limit')).visible, true);
    await evaluate(`(() => {
        DashboardLayout.openSettings('widgets');
        document.querySelector('[data-widget-id="speed"] .widget-setting button:last-of-type').click();
        document.getElementById('layout-close').click();
    })()`);
    await reload();
    await resize(call, evaluate, 1366, 768);
    assert.equal((await get('nav')).w, 5);
    assert.equal((await get('nav-drive')).mapZoom, 1);
    assert.deepEqual(await get('speed'), {});
    assert.equal(await evaluate("DashboardLayout.warningEnabled('speed')"), false);
    await evaluate(`(() => {
        window.confirm = () => true;
        DashboardLayout.openSettings('profile');
        document.getElementById('layout-reset').click();
    })()`);
    assert.equal((await get('nav')).w, 5);
    assert.equal((await get('nav-drive')).mapZoom, 1);
    assert.deepEqual(await get('speed'), {});
    await evaluate("document.getElementById('layout-reset-design').click()");
    assert.equal((await get('nav-drive')).mapZoom, 0);
    assert.equal((await get('nav-drive')).heading, true);
    await resize(call, evaluate, 1920, 1080);
    assert.equal((await get('nav')).w, 6);
    assert.equal((await get('nav-drive')).mapZoom, 0);
    console.log('PASS: legacy profiles, shared settings and membership, per-resolution geometry, reload.');
}

async function checkMapWidgets(evaluate, call) {
    await evaluate(`(() => {
        const $ = id => document.getElementById(id);
        const profile = $('layout-profile');
        profile.value = '2';
        profile.dispatchEvent(new Event('change'));
        window.liveFetch = window.fetch;
        window.fetch = dualFixture.fetch;
        dualFixture.routeCalls.length = 0;
        DashboardNavigation.select('ETS2');
        const frame = dualFixture.makeFrame(100, 0, 0.75, 60);
        frame.job.onJob = true;
        frame.job.cargoLoaded = false;
        frame.job.source = { city: 'Berlin', cityId: 'berlin' };
        frame.job.destination = { city: 'Hamburg', cityId: 'hamburg' };
        window.mapFrame = frame;
        updateUI(frame);
    })()`);
    await wait(() => evaluate("DashboardNavigation.getState().guidanceActive && !!DashboardNavigation.getState().driving?.pixel"), 'Dual map pickup guidance failed');
    const pickup = await evaluate(`(() => {
        const state = DashboardNavigation.getState();
        return { name: state.destination.label, zoom: state.zoom, heading: state.rotation,
            drive: state.driving, calls: dualFixture.routeCalls.length,
            turn: document.getElementById('drive-turn').textContent,
            overflow: ['panel-nav', 'panel-nav-drive'].map(id => {
                const panel = document.getElementById(id);
                return panel.scrollHeight - panel.clientHeight;
            }) };
    })()`);
    assert.match(pickup.name, /Berlin/);
    assert.equal(pickup.calls, 1);
    assert.equal(pickup.heading, 0);
    assert.ok(Math.abs(pickup.drive.rotation - 1.5 * Math.PI) < 0.001);
    assert.ok(Math.abs(pickup.drive.pixel[1] / pickup.drive.size[1] - 0.74) < 0.02);
    assert.match(pickup.turn, /우회전/);
    assert.ok(pickup.overflow.every(value => value <= 1), JSON.stringify(pickup.overflow));
    await checkViewports(evaluate, call);
    const point = await evaluate(`(() => {
        const r = document.getElementById('ets2map').getBoundingClientRect();
        return {x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2)};
    })()`);
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point, x: point.x + 50, buttons: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, x: point.x + 50, button: 'left', clickCount: 1 });
    await wait(() => evaluate("!document.getElementById('map-resume').hidden"), 'Overview pan did not expose return');
    assert.equal(await evaluate("document.getElementById('map-resume').title"), '전체 경로 복귀');
    await evaluate(`(() => {
        const now = Date.now;
        try {
            Date.now = () => now() + 6100;
            updateUI(mapFrame);
        } finally { Date.now = now; }
    })()`);
    assert.equal(await evaluate("DashboardNavigation.getState().zoom"), pickup.zoom);
    await call('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    const pinch = (type, distance) => call('Input.dispatchTouchEvent', {
        type, touchPoints: type === 'touchEnd' ? [] : [-1, 1].map((dir, id) => ({ x: point.x + dir * distance, y: point.y, id }))
    });
    await pinch('touchStart', 24);
    await pinch('touchMove', 48);
    await pinch('touchMove', 96);
    await pinch('touchEnd');
    await wait(() => evaluate("DashboardNavigation.getState().zoom > " + pickup.zoom), 'Pinch zoom failed');
    await call('Emulation.setTouchEmulationEnabled', { enabled: false });
    await evaluate("document.getElementById('map-resume').click()");
    assert.equal(await evaluate("DashboardNavigation.getState().zoom"), pickup.zoom);
    const { windowId } = await call('Browser.getWindowForTarget');
    await call('Emulation.clearDeviceMetricsOverride');
    await call('Browser.setWindowBounds', { windowId, bounds: { windowState: 'fullscreen' } });
    await wait(async () => (await call('Browser.getWindowBounds', { windowId })).bounds.windowState === 'fullscreen', 'Fullscreen failed');
    assert.equal(await evaluate("DashboardNavigation.getState().guidanceActive"), true);
    await call('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await resize(call, evaluate, 1440, 900);
    assert.equal(await evaluate("document.querySelectorAll('.ol-viewport').length"), 2);
    assert.equal(await evaluate("dualFixture.routeCalls.length"), 1);
    await evaluate("document.getElementById('map-more').click(); document.getElementById('map-track-btn').click()");
    assert.equal(await evaluate("document.getElementById('map-resume').hidden"), false);
    await evaluate("document.getElementById('map-more').click(); document.getElementById('map-fit-btn').click()");
    assert.equal(await evaluate("document.getElementById('map-resume').hidden"), true);
    assert.equal(await evaluate("DashboardNavigation.getState().zoom"), pickup.zoom);
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    await wait(() => evaluate("!document.getElementById('nav-click-bar').hidden"), 'Map click did not offer a destination');
    await evaluate("document.getElementById('nav-click-close').click()");
    assert.equal(await evaluate("document.getElementById('map-resume').hidden"), true);
    await call('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaY: -120, deltaX: 0 });
    await wait(() => evaluate("DashboardNavigation.getState().zoom > " + pickup.zoom), 'Wheel zoom failed');
    await evaluate("document.getElementById('map-resume').click()");
    assert.equal(await evaluate("DashboardNavigation.getState().zoom"), pickup.zoom);
    await evaluate("mapFrame.truck.position.x = 940; updateUI(mapFrame)");
    assert.equal(await evaluate("DashboardNavigation.getState().driving.zoom"), pickup.drive.zoom + 2);
    await evaluate("mapFrame.truck.position.x = 100; updateUI(mapFrame)");
    await evaluate("document.getElementById('drive-more').click()");
    assert.equal(await evaluate("document.getElementById('drive-menu').hidden"), false);
    await evaluate("document.getElementById('drive-zoom-in').click()");
    assert.equal(await evaluate("document.getElementById('drive-menu').hidden"), true);
    assert.equal(await evaluate("DashboardNavigation.getState().zoom"), pickup.zoom);
    await evaluate("mapFrame.job.cargoLoaded = true; updateUI(mapFrame)");
    await wait(() => evaluate("DashboardNavigation.getState().guidanceActive && DashboardNavigation.getState().destination.label.includes('Hamburg')"), 'Delivery guidance failed');
    assert.equal(await evaluate("dualFixture.routeCalls.length"), 2);
    assert.equal(await evaluate("DashboardNavigation.getState().driving.zoom"), pickup.drive.zoom + 1);
    await evaluate("mapFrame.job.destination = {city:'Hamburg',company:'Missing depot'}; updateUI(mapFrame)");
    assert.equal(await evaluate("DashboardNavigation.getState().destination"), null);
    assert.equal(await evaluate("dualFixture.routeCalls.length"), 2);
    await evaluate(`(() => {
        mapFrame.job.destination = { city: 'Berlin' };
        updateUI(mapFrame);
        document.getElementById('layout-open').click();
        document.getElementById('settings-tab-widgets').click();
        window.widgetSetting = id => document.querySelector('[data-widget-id="' + id + '"]');
        widgetSetting('nav').querySelector('input[type=checkbox]').click();
    })()`);
    await wait(() => evaluate("DashboardNavigation.getState().guidanceActive && !!DashboardNavigation.getState().driving"), 'Driving map alone failed');
    assert.equal(await evaluate("document.querySelectorAll('#ets2map .ol-viewport').length"), 0);
    await evaluate(`(() => {
        const $ = id => document.getElementById(id);
        $('layout-close').click();
        $('drive-search').click();
        const input = $('nav-search-input');
        input.value = 'hamburg';
        input.dispatchEvent(new Event('input'));
        $('nav-search-results').querySelector('button').click();
        $('nav-click-wp').click();
        $('nav-search-results').querySelector('button').click();
        $('nav-click-dest').click();
    })()`);
    await wait(() => evaluate("DashboardNavigation.getState().guidanceActive && DashboardNavigation.getState().destination.source === 'manual'"), 'Manual waypoint route failed');
    assert.match(await evaluate("dualFixture.routeCalls.at(-1)"), /&wp=/);
    await evaluate(`(() => {
        const $ = id => document.getElementById(id);
        $('layout-open').click();
        $('settings-tab-widgets').click();
        widgetSetting('nav').querySelector('input[type=checkbox]').click();
        widgetSetting('nav-drive').querySelector('.widget-design-toggle').click();
        const panel = widgetSetting('nav-drive');
        const width = panel.querySelector('[aria-label="경로선 굵기"]');
        width.value = '9';
        width.dispatchEvent(new Event('input'));
        panel.querySelector('.widget-design-sub input[type=checkbox]').click();
        $('layout-close').click();
    })()`);
    assert.equal(await evaluate("DashboardLayout.options('nav-drive').routeWidth"), 9);
    assert.equal(await evaluate("DashboardNavigation.getState().driving.rotation"), 0);
    assert.equal(await evaluate("DashboardLayout.options('nav').routeWidth"), 5);
    await evaluate("document.getElementById('layout-open').click(); document.getElementById('layout-edit').click(); document.querySelector('#panel-nav-drive .widget-resize').focus()");
    await call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    const original = await evaluate("DashboardNavigation.getState().driving.size");
    for (const key of ['ArrowRight', 'ArrowDown']) {
        await call('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: key === 'ArrowRight' ? 39 : 40 });
        await call('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: key === 'ArrowRight' ? 39 : 40 });
    }
    await evaluate("document.getElementById('layout-drive').click()");
    await wait(() => evaluate("DashboardNavigation.getState().driving.size[0] > " + original[0]), 'Driving widget width failed');
    assert.ok(await evaluate("DashboardNavigation.getState().driving.size[1] > " + original[1]), JSON.stringify(await evaluate(`({
        original: ${JSON.stringify(original)}, current: DashboardNavigation.getState().driving.size,
        panels: [...document.querySelectorAll('.widget:not(.hidden)')].map(panel => [panel.id, panel.style.gridRow, panel.clientHeight, panel.scrollHeight])
    })`)));
    assert.equal(await evaluate("DashboardLayout.options('nav-drive').mapZoom"), 1);
    assert.equal(await evaluate("DashboardLayout.options('nav').mapZoom"), 0);
    await call('Performance.enable');
    const measure = async label => {
        await call('HeapProfiler.collectGarbage');
        const heap = await call('Runtime.getHeapUsage');
        const metrics = await call('Performance.getMetrics');
        const duration = metrics.metrics.find(m => m.name === 'TaskDuration').value;
        const start = Date.now();
        await evaluate(`(async () => {
            for (let i = 0; i < 60; i++) {
                mapFrame.truck.position.x = 100 + i;
                updateUI(mapFrame);
                await new Promise(requestAnimationFrame);
            }
        })()`);
        const after = await call('Performance.getMetrics');
        const task = after.metrics.find(m => m.name === 'TaskDuration').value - duration;
        console.log(label, '60 frames', Date.now() - start, 'ms, main thread', Math.round(task * 1000),
            'ms, JS heap', Math.round(heap.usedSize / 1024), 'KiB');
    };
    await measure('Dual maps');
    const calls = await evaluate("dualFixture.routeCalls.length");
    const collect = async () => {
        await delay(300);
        await call('HeapProfiler.collectGarbage');
        const { usedSize } = await call('Runtime.getHeapUsage');
        const { nodes } = await call('Memory.getDOMCounters');
        return { nodes, KiB: Math.round(usedSize / 1024) };
    };
    await evaluate(`(() => {
        document.getElementById('layout-open').click();
        document.getElementById('settings-tab-widgets').click();
        const profile = document.getElementById('layout-profile');
        for (const value of ['0', '2']) {
            profile.value = value;
            profile.dispatchEvent(new Event('change'));
        }
        if (DashboardLayout.options('nav-drive').routeWidth !== 9) throw Error('Map settings did not restore');
        window.removeMap = () => widgetSetting('nav-drive').querySelector('.widget-setting button:last-of-type').click();
        removeMap();
    })()`);
    const before = await collect();
    await evaluate(`(() => {
        for (let i = 0; i < 10; i++) {
            widgetSetting('nav-drive').querySelector('button').click();
            removeMap();
        }
    })()`);
    const after = await collect();
    console.log('Widget lifecycle, 10 cycles', before, after);
    await evaluate("document.getElementById('layout-close').click()");
    assert.equal(await evaluate("document.querySelectorAll('.ol-viewport').length"), 1);
    assert.equal(await evaluate("DashboardNavigation.getState().driving"), null);
    await measure('Overview only');
    assert.equal(await evaluate("dualFixture.routeCalls.length"), calls);
    assert.equal(await evaluate("DashboardNavigation.getState().guidanceActive"), true);
    await evaluate(`(() => {
        const profile = document.getElementById('layout-profile');
        profile.value = '0';
        profile.dispatchEvent(new Event('change'));
        window.fetch = liveFetch;
        DashboardNavigation.clearRoute();
    })()`);
    console.log('PASS: map widgets, independent settings, pickup/delivery, missing company, manual waypoints, visibility and repeated removal.');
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

    // Verify rendered gauge geometry (height & width), clamping (0~100%), and colors across all linear gauges
    const GREEN = 'rgb(16, 185, 129)';
    const BLUE = 'rgb(59, 130, 246)';
    const ORANGE = 'rgb(245, 158, 11)';
    const RED = 'rgb(239, 68, 68)';
    async function measureBar(id) {
        return evaluate(`(() => {
            const inner = document.getElementById(${JSON.stringify(id)});
            const outer = inner.parentElement;
            const iRect = inner.getBoundingClientRect();
            const oRect = outer.getBoundingClientRect();
            return {
                styleLeft: inner.style.left,
                styleWidth: inner.style.width,
                offsetLeft: iRect.left - oRect.left,
                innerW: iRect.width,
                innerH: iRect.height,
                outerW: oRect.width,
                outerH: oRect.height,
                bg: getComputedStyle(inner).backgroundColor
            };
        })()`);
    }
    async function assertSteeringRendered(expectedLeftPct, expectedWidthPct, label) {
        let m;
        await wait(async () => {
            m = await measureBar('bar-steering');
            if (!(m.outerW > 0 && m.outerH > 0)) return false;
            const targetLeft = m.outerW * (expectedLeftPct / 100);
            const targetW = m.outerW * (expectedWidthPct / 100);
            const leftOk = Math.abs(m.offsetLeft - targetLeft) <= 1.5;
            const widthOk = expectedWidthPct === 0 ? Math.abs(m.innerW) <= 0.5 : Math.abs(m.innerW - targetW) <= 1.5;
            return leftOk && widthOk && Math.abs(m.innerH - m.outerH) < 0.5 && m.bg === BLUE;
        }, `${label} did not render left=${expectedLeftPct}% width=${expectedWidthPct}% (last: ${JSON.stringify(await measureBar('bar-steering'))})`);
        assert.equal(m.styleLeft, `${expectedLeftPct}%`, `${label} style.left`);
        assert.equal(m.styleWidth, `${expectedWidthPct}%`, `${label} style.width`);
        assert.ok(m.outerH > 0 && Math.abs(m.innerH - m.outerH) < 0.5, `${label} height (${m.innerH} vs ${m.outerH})`);
        assert.ok(Math.abs(m.offsetLeft - m.outerW * (expectedLeftPct / 100)) <= 1.5, `${label} offsetLeft (${m.offsetLeft} vs ${m.outerW * (expectedLeftPct / 100)})`);
        if (expectedWidthPct === 0) assert.ok(Math.abs(m.innerW) <= 0.5, `${label} width at 0%`);
        else assert.ok(Math.abs(m.innerW - m.outerW * (expectedWidthPct / 100)) <= 1.5, `${label} width (${m.innerW} vs ${m.outerW * (expectedWidthPct / 100)})`);
        assert.equal(m.bg, BLUE, `${label} background color`);
    }
    async function assertBarRendered(id, expectedPct, expectedBg, label = id) {
        const expectedRatio = expectedPct / 100;
        let m;
        await wait(async () => {
            m = await measureBar(id);
            if (!(m.outerW > 0 && m.outerH > 0)) return false;
            const targetW = m.outerW * expectedRatio;
            const widthOk = expectedPct === 0 ? Math.abs(m.innerW) <= 0.5 : Math.abs(m.innerW - targetW) <= 1.5;
            return widthOk && Math.abs(m.innerH - m.outerH) < 0.5 && m.bg === expectedBg;
        }, `${label} did not render ${expectedPct}% with ${expectedBg} (last: ${JSON.stringify(await measureBar(id))})`);
        assert.equal(m.styleWidth, `${expectedPct}%`, `${label} style.width`);
        assert.ok(m.outerH > 0 && Math.abs(m.innerH - m.outerH) < 0.5, `${label} height (${m.innerH} vs ${m.outerH})`);
        assert.ok(m.outerW > 0, `${label} outer width > 0`);
        if (expectedPct === 0) assert.ok(Math.abs(m.innerW) <= 0.5, `${label} width at 0%`);
        else assert.ok(Math.abs(m.innerW - m.outerW * expectedRatio) <= 1.5, `${label} width (${m.innerW} vs ${m.outerW * expectedRatio})`);
        assert.equal(m.bg, expectedBg, `${label} background color`);
    }

    // 1. Diesel & AdBlue at 0%, 25%, 50%, 75%, 100%
    for (const pct of [0, 25, 50, 75, 100]) {
        const fuelAmt = 400 * (pct / 100);
        const adblueAmt = 80 * (pct / 100);
        await evaluate(`(() => {
            const f = structuredClone(testFrame);
            f.truck.fuel.capacity = 400; f.truck.fuel.amount = ${fuelAmt}; f.truck.fuel.range = ${Math.round(pct * 10)}; f.truck.fuel.warning = false;
            f.truck.adblue.capacity = 80; f.truck.adblue.amount = ${adblueAmt}; f.truck.adblue.warning = false;
            updateUI(f);
        })()`);
        assert.equal(await evaluate("document.getElementById('fuel-text').textContent"), `${Math.round(fuelAmt)}L (${Math.round(pct * 10)}km)`);
        assert.equal(await evaluate("document.getElementById('adblue-text').textContent"), `${Math.round(adblueAmt)}L`);
        await assertBarRendered('fuel-bar', pct, GREEN, `fuel-bar@${pct}%`);
        await assertBarRendered('adblue-bar', pct, BLUE, `adblue-bar@${pct}%`);
    }

    // 2. Clamping: negative, zero capacity, and overflow
    await evaluate(`(() => {
        const f = structuredClone(testFrame);
        f.truck.fuel.capacity = 400; f.truck.fuel.amount = -40; f.truck.fuel.warning = false;
        f.truck.adblue.capacity = 0; f.truck.adblue.amount = 20; f.truck.adblue.warning = false;
        updateUI(f);
    })()`);
    assert.equal(await evaluate("document.getElementById('adblue-text').textContent"), '—');
    await assertBarRendered('fuel-bar', 0, GREEN, 'fuel-bar@negative');
    await assertBarRendered('adblue-bar', 0, BLUE, 'adblue-bar@zero-cap');

    await evaluate(`(() => {
        const f = structuredClone(testFrame);
        f.truck.fuel.capacity = 400; f.truck.fuel.amount = 600; f.truck.fuel.warning = false;
        f.truck.adblue.capacity = 80; f.truck.adblue.amount = 120; f.truck.adblue.warning = false;
        updateUI(f);
    })()`);
    await assertBarRendered('fuel-bar', 100, GREEN, 'fuel-bar@overflow');
    await assertBarRendered('adblue-bar', 100, BLUE, 'adblue-bar@overflow');

    // 3. Warning color toggles (red when warning=true, back to green/blue when cleared)
    await evaluate(`(() => {
        const f = structuredClone(testFrame);
        f.truck.fuel.capacity = 400; f.truck.fuel.amount = 40; f.truck.fuel.warning = true;
        f.truck.adblue.capacity = 80; f.truck.adblue.amount = 8; f.truck.adblue.warning = true;
        updateUI(f);
    })()`);
    await assertBarRendered('fuel-bar', 10, RED, 'fuel-bar@warning');
    await assertBarRendered('adblue-bar', 10, RED, 'adblue-bar@warning');

    await evaluate(`(() => {
        const f = structuredClone(testFrame);
        f.truck.fuel.capacity = 400; f.truck.fuel.amount = 200; f.truck.fuel.warning = false;
        f.truck.adblue.capacity = 80; f.truck.adblue.amount = 40; f.truck.adblue.warning = false;
        updateUI(f);
    })()`);
    await assertBarRendered('fuel-bar', 50, GREEN, 'fuel-bar@warning-cleared');
    await assertBarRendered('adblue-bar', 50, BLUE, 'adblue-bar@warning-cleared');

    // 4. All other linear gauges (damage + pedals + steering) across ratios including clamping
    await evaluate(`(() => {
        const f = structuredClone(testFrame);
        f.truck.damage = { engine: 0.05, transmission: 0.25, chassis: 0.5, cabin: 0.75, wheelsAvg: 1.0 };
        f.trailers = [{ attached: true, name: 'Mock Trailer', damage: { chassis: 1.25, body: 0, wheels: 0 } }];
        f.controls.game = { steering: -0.5, throttle: 0.75, brake: 0.25, clutch: 1.0 };
        updateUI(f);
    })()`);
    await assertBarRendered('dmg-engine', 5, ORANGE, 'dmg-engine@5%');
    await assertBarRendered('dmg-trans', 25, RED, 'dmg-trans@25%');
    await assertBarRendered('dmg-chassis', 50, RED, 'dmg-chassis@50%');
    await assertBarRendered('dmg-cabin', 75, RED, 'dmg-cabin@75%');
    await assertBarRendered('dmg-wheels', 100, RED, 'dmg-wheels@100%');
    await assertBarRendered('dmg-trl-chassis', 100, RED, 'dmg-trl-chassis@overflow');
    await assertSteeringRendered(25, 25, 'bar-steering@-0.5');
    await assertBarRendered('bar-throttle', 75, GREEN, 'bar-throttle@75%');
    await assertBarRendered('bar-brake', 25, RED, 'bar-brake@25%');
    await assertBarRendered('bar-clutch', 100, ORANGE, 'bar-clutch@100%');

    // 5. Steering direction/center & 운전 입력 widget (%) consistency check
    await evaluate("document.getElementById('layout-open').click();" +
        "[...document.querySelectorAll('.widget-setting')].find(row => row.querySelector('strong').textContent === '운전 입력').querySelector('button').click();" +
        "document.getElementById('layout-close').click();");
    await wait(() => evaluate("DashboardLayout.options('controls').visible"), '운전 입력 widget did not appear');

    for (const sample of [
        { s: -0.5, t: 0.75, b: 0.25, c: 1.0, steerL: 25, steerW: 25, texts: ['-50.0%', '75.0%', '25.0%', '100.0%'], label: 'controls@left' },
        { s: 0.5, t: 0, b: 0.5, c: 0.25, steerL: 50, steerW: 25, texts: ['50.0%', '0.0%', '50.0%', '25.0%'], label: 'controls@right' },
        { s: 0, t: 0.5, b: 0, c: 0, steerL: 50, steerW: 0, texts: ['0.0%', '50.0%', '0.0%', '0.0%'], label: 'controls@center' }
    ]) {
        await evaluate(`(() => {
            const f = structuredClone(testFrame);
            f.controls.game = { steering: ${sample.s}, throttle: ${sample.t}, brake: ${sample.b}, clutch: ${sample.c} };
            updateUI(f);
        })()`);
        const widgetTexts = await evaluate("[...document.querySelectorAll('#panel-controls .info-row > span:last-child')].map(el => el.textContent)");
        assert.deepEqual(widgetTexts, sample.texts, `${sample.label} widget % text mismatch`);
        await assertSteeringRendered(sample.steerL, sample.steerW, `${sample.label} bar-steering`);
        await assertBarRendered('bar-throttle', sample.t * 100, GREEN, `${sample.label} bar-throttle`);
        await assertBarRendered('bar-brake', sample.b * 100, RED, `${sample.label} bar-brake`);
        await assertBarRendered('bar-clutch', sample.c * 100, ORANGE, `${sample.label} bar-clutch`);
    }

    await evaluate("document.getElementById('layout-open').click();" +
        "[...document.querySelectorAll('#widget-settings .widget-setting')].find(row => row.querySelector('strong').textContent === '운전 입력').querySelectorAll('button')[1].click();" +
        "document.getElementById('layout-close').click();");
    await wait(() => evaluate("!DashboardLayout.options('controls').visible"), '운전 입력 widget was not removed');

    await evaluate(`(() => {
        const f = structuredClone(testFrame);
        f.truck.damage = { engine: -0.2, transmission: 0, chassis: 0, cabin: 0, wheelsAvg: 0 };
        f.trailers = [];
        f.controls.game = { steering: 2.0, throttle: -0.1, brake: 1.5, clutch: 0.5 };
        updateUI(f);
    })()`);
    await assertBarRendered('dmg-engine', 0, ORANGE, 'dmg-engine@negative');
    await assertBarRendered('dmg-trl-chassis', 0, ORANGE, 'dmg-trl-chassis@detached');
    await assertSteeringRendered(50, 50, 'bar-steering@overflow-right');
    await assertBarRendered('bar-throttle', 0, GREEN, 'bar-throttle@negative');
    await assertBarRendered('bar-brake', 100, RED, 'bar-brake@overflow');
    await assertBarRendered('bar-clutch', 50, ORANGE, 'bar-clutch@50%');

    await evaluate(`(() => {
        const f = structuredClone(testFrame);
        f.controls.game = { steering: -2.0, throttle: 0.5, brake: 0, clutch: 0 };
        updateUI(f);
    })()`);
    await assertSteeringRendered(0, 50, 'bar-steering@overflow-left');

    await evaluate('updateUI(testFrame)');
    await delay(150);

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
        assert.equal(await evaluate("document.getElementById('nav-drawer-toggle').title"), '목적지 검색');
        assert.equal(await evaluate("document.getElementById('map-track-btn').textContent"), '차량 따라가기');
        assert.equal(await evaluate("document.getElementById('nav-auto-cargo').checked"), true);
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
        assert.equal(await evaluate("document.getElementById('nav-drawer-toggle').title"), '목적지 검색');
        assert.equal(await evaluate("document.getElementById('nav-auto-cargo').checked"), true);
        await evaluate("document.getElementById('map-zoom-in').click(); document.getElementById('map-track-btn').click();");
        assert.equal(await evaluate("document.getElementById('map-track-btn').textContent"), '따라가기 해제');
        await evaluate("document.getElementById('map-track-btn').click();");
        assert.equal(await evaluate("document.getElementById('map-track-btn').textContent"), '차량 따라가기');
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
                // Guidance starts automatically; verify pause/resume toggle
                const guideBtn = document.getElementById('nav-guide-toggle');
                if (!guideBtn.disabled && guideBtn.textContent === '안내 중지') { guideBtn.click(); guideBtn.click(); }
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
                    polyline: [[0, 0, 0, 0, 0, 0, 2], [1000, 0, 0, 19000, 950, 50, 2], [2000, 0, 0, 38000, 1900, 100, 1]],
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
                    // Guidance should auto-start; test manual pause -> resume
                    const guideBtn = document.getElementById('nav-guide-toggle');
                    const autoStarted = guideBtn.textContent === '안내 중지';
                    guideBtn.click();
                    const pausedLabel = guideBtn.textContent;
                    guideBtn.click();
                    const resumedLabel = guideBtn.textContent;
                    // Manual route protection: cargo change must NOT overwrite manual destination
                    const manualDestBefore = DashboardNavigation.getState().destination?.label;
                    const cargoFrame = makeFrame(100, 0, 0.75, 60);
                    cargoFrame.job.onJob = true;
                    cargoFrame.job.cargoLoaded = true;
                    cargoFrame.job.destination = { city: 'Berlin', cityId: 'berlin', company: '', companyId: '' };
                    updateUI(cargoFrame);
                    const manualPreserved = DashboardNavigation.getState().destination?.source === 'manual' && DashboardNavigation.getState().destination?.label === manualDestBefore;
                    const returnBtnVisible = !document.getElementById('nav-cargo-return').hidden;
                    updateUI(makeFrame(100, 0, 0.75, 60));
                    const selfAt100 = document.getElementById('nav-self-distance').textContent;
                    const gpsAt100 = document.getElementById('nav-distance').textContent;
                    const bannerText = document.getElementById('nav-turn-text').textContent;
                    const laneHidden = document.getElementById('nav-lane-strip').hidden;
                    updateUI(makeFrame(500, 0, 0.75, 60));
                    const selfAt500 = document.getElementById('nav-self-distance').textContent;
                    // Advance past initial 10s cooldown (from earlier test position_jump) before testing lateral_deviation reroute
                    fakeNow += 11000;
                    updateUI(makeFrame(500, 120, 0.75, 60));
                    fakeNow += 3600;
                    updateUI(makeFrame(500, 120, 0.75, 60));
                    await new Promise(r => setTimeout(r, 150));
                    const rerouteCalls = routeCalls.filter(u => u.includes('reroute=1') && u.includes('cause=lateral_deviation'));
                    // Verify persistent cooldown across tracker recreation blocks immediate duplicate reroute
                    fakeNow += 3600;
                    updateUI(makeFrame(500, 120, 0.75, 60));
                    await new Promise(r => setTimeout(r, 80));
                    const rerouteCallsAfterCooldownCheck = routeCalls.filter(u => u.includes('reroute=1') && u.includes('cause=lateral_deviation'));
                    const countBeforeDisc = routeCalls.length;
                    DashboardNavigation.update(null);
                    updateUI(makeFrame(520, 0, 0.75, 60));
                    await new Promise(r => setTimeout(r, 80));
                    const preserved = Boolean(DashboardNavigation.getState().activeRoute) && DashboardNavigation.getState().guidanceActive;
                    const countAfterRec = routeCalls.length;
                    // Test cargo return -> cargo end auto cleanup
                    const fJob = makeFrame(520, 0, 0.75, 60);
                    fJob.job.cargoLoaded = true;
                    fJob.job.onJob = true; fJob.job.destination = { city: 'Berlin', cityId: 'berlin', company: '', companyId: '' };
                    updateUI(fJob);
                    document.getElementById('nav-cargo-return').click();
                    await new Promise(r => setTimeout(r, 100));
                    const cargoActiveAfterReturn = DashboardNavigation.getState().destination?.source === 'cargo';
                    const fEnd = makeFrame(520, 0, 0.75, 60);
                    fEnd.job.onJob = false; fEnd.events.jobDelivered = true;
                    updateUI(fEnd);
                    const cargoClearedAfterEnd = !DashboardNavigation.getState().destination && !DashboardNavigation.getState().activeRoute;
                    DashboardNavigation.clearRoute(true);
                    window.dualFixture = { makeFrame, routeCalls, synthRoute, fetch: window.fetch };
                    return { autoStarted, pausedLabel, resumedLabel, manualPreserved, returnBtnVisible, cargoActiveAfterReturn, cargoClearedAfterEnd, selfAt100, selfAt500, gpsAt100, bannerText, laneHidden, rerouteCount: rerouteCalls.length, rerouteAfterCooldownCheck: rerouteCallsAfterCooldownCheck.length, preserved, extraCallsOnReconnect: countAfterRec - countBeforeDisc, totalRouteCalls: routeCalls.length };
                } finally {
                    window.fetch = origFetch;
                    Date.now = origNow;
                    DashboardNavigation.select('ETS2');
                    await new Promise(r => setTimeout(r, 150));
                    updateUI(testFrame);
                }
            })()`);
            console.log('Drive check (graph stub):', JSON.stringify(driveWithGraph));
            assert.equal(driveWithGraph.autoStarted, true);
            assert.equal(driveWithGraph.pausedLabel, '안내 재개');
            assert.equal(driveWithGraph.resumedLabel, '안내 중지');
            assert.equal(driveWithGraph.manualPreserved, true);
            assert.equal(driveWithGraph.returnBtnVisible, true);
            assert.equal(driveWithGraph.cargoActiveAfterReturn, true);
            assert.equal(driveWithGraph.cargoClearedAfterEnd, true);
            assert.equal(driveWithGraph.selfAt100, '36.1 km');
            assert.equal(driveWithGraph.selfAt500, '28.5 km');
            assert.equal(driveWithGraph.gpsAt100, '82.0 km');
            assert.equal(driveWithGraph.bannerText, '우회전');
            assert.equal(driveWithGraph.laneHidden, true);
            assert.equal(driveWithGraph.rerouteCount, 1);
            assert.equal(driveWithGraph.rerouteAfterCooldownCheck, 1);
            assert.equal(driveWithGraph.preserved, true);
            assert.equal(driveWithGraph.extraCallsOnReconnect, 0);
        }
        await checkMapWidgets(evaluate, call);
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
    await wait(() => evaluate("DashboardLayout.options('cluster').w === 4 && DashboardLayout.options('speed').visible"), 'Portrait layout lost shared widgets');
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
    await checkProfileMigration(evaluate, call);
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
