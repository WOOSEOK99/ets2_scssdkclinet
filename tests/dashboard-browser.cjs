'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');

const [base, temporary] = process.argv.slice(2);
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
        if (data.method === 'Log.entryAdded' && data.params.entry.level === 'error') diagnostics.push(data.params.entry.text);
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
    await wait(() => evaluate("document.getElementById('map-version').textContent.startsWith('ETS2')"), 'ETS2 map failed');
    assert.match(await evaluate("document.getElementById('map-version').textContent"), /1\.48/);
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
    await evaluate("document.getElementById('nav-drawer-toggle').click();");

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
    socket.send(JSON.stringify({ id: 2147483647, method: 'Browser.close' }));
    socket.close();
    console.log('PASS: Chromium legacy widgets, warnings, maps, grid, profiles, portrait touch, journal, and simulated LAN QR.');
}

test().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => browser.kill());
