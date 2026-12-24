(() => {
    'use strict';

    const packs = {
        ETS2: { path: 'ets2', width: 131072, height: 131072, maxZoom: 8, tile: '{z}/{x}/{y}.png', sample: '0/0/0.png',
            project: (x, z) => [(x + 94621.8047) * 131072 / 173991.9347, 131072 - (z + 80209.1641) * 131072 / 173991.9341] },
        ATS: { path: 'ats', width: 135168, height: 128512, maxZoom: 7, tile: '{z}/{x}_{y}.png', sample: '0/0_0.png',
            project: (x, z) => [x / 0.78125 + 166400, 128512 - (z / 0.78125 + 76800)] }
    };
    let map, marker, icon, trail, selected, pack;
    let tracking = true;
    let resumeAt = 0;
    let lastPosition;
    let segments = [[]];
    let reportedVersion;
    let lastSpeed;
    let zoomSpeed;
    let loadSequence = 0;
    let nextPoint = 0;
    let trailDirty = true;
    let trailVisible;
    let online = false;

    const $ = id => document.getElementById(id);
    const options = () => window.DashboardLayout.options('nav');

    function select(game) {
        selected = game;
        reportedVersion = '';
        lastPosition = undefined;
        pack = undefined;
        const sequence = ++loadSequence;
        if (map) { map.setTarget(null); map = null; }
        segments = [[]];
        trailDirty = true;
        zoomSpeed = undefined;
        $('map-version').textContent = '';
        $('map-availability').hidden = false;
        const requested = packs[game];
        if (!requested || typeof ol === 'undefined') {
            $('map-availability').textContent = game ? `${game} 지도 데이터 없음` : '게임 연결 대기';
            return;
        }
        $('map-availability').textContent = `${game} 타일 확인 중…`;
        const base = `/map/maps/${requested.path}`;
        Promise.all([fetch(`${base}/config.json`).then(response => response.ok ? response.json() : null),
            fetch(`${base}/tiles/${requested.sample}`, { method: 'HEAD' }).then(response => response.ok && response.headers.get('Content-Type')?.startsWith('image/'))])
            .then(([config, tile]) => {
                if (loadSequence !== sequence) return;
                if (!config || !tile) throw new Error('지도 데이터 없음');
                pack = requested;
                reportedVersion = typeof config.version === 'string' ? config.version : '타일 버전 미기록';
                buildMap(base);
                $('map-availability').hidden = online;
                $('map-version').textContent = `${game} · ${reportedVersion}`;
                render();
            })
            .catch(() => {
                if (loadSequence === sequence) $('map-availability').textContent = `${game} 지도 데이터 없음`;
            });
    }

    function buildMap(base) {
        const extent = [0, 0, pack.width, pack.height];
        const projection = new ol.proj.Projection({ code: `dashboard-${pack.path}`, units: 'pixels', extent });
        const grid = new ol.tilegrid.TileGrid({ extent, origin: [0, pack.height], tileSize: [512, 512],
            resolutions: Array.from({ length: pack.maxZoom + 1 }, (_, i) => 2 ** (8 - i)) });
        icon = new ol.style.Icon({ anchor: [0.5, 39], anchorXUnits: 'fraction', anchorYUnits: 'pixels',
            rotateWithView: true, src: '/map/img/player_proportions.png' });
        marker = new ol.Feature();
        marker.setStyle(new ol.style.Style({ image: icon }));
        trail = new ol.Feature({ geometry: new ol.geom.MultiLineString([]) });
        trail.setStyle(new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#38bdf8', width: 3 }) }));
        const tileLayer = new ol.layer.Tile({ extent, source: new ol.source.XYZ({ projection, tileGrid: grid,
            wrapX: false, url: `${base}/tiles/${pack.tile}` }) });
        const vectors = new ol.layer.Vector({ source: new ol.source.Vector({ features: [trail, marker], wrapX: false }) });
        map = new ol.Map({ target: 'ets2map', controls: [], interactions: ol.interaction.defaults({ altShiftDragRotate: false, pinchRotate: false }),
            layers: [tileLayer, vectors], view: new ol.View({ projection, extent, center: [pack.width / 2, pack.height / 2],
                resolutions: Array.from({ length: pack.maxZoom + 1 }, (_, i) => 2 ** (8 - i)), minZoom: 2, maxZoom: pack.maxZoom, zoom: 5 }) });
        map.on('pointerdrag', () => { if (tracking) resumeAt = Date.now() + 5000; });
        map.getViewport().addEventListener('wheel', () => { if (tracking) resumeAt = Date.now() + 5000; }, { passive: true });
    }

    function record(point) {
        if (Date.now() < nextPoint) return;
        const segment = segments[segments.length - 1];
        const previous = segment[segment.length - 1];
        const distance = previous ? Math.hypot(previous[0] - point[0], previous[1] - point[1]) : 0;
        if (previous && distance < 3) return;
        if (distance > 1000 || segment.length >= 1500) {
            segments.push(distance > 1000 ? [point] : [previous, point]);
            if (segments.length > 5) segments.shift();
        } else segment.push(point);
        trailDirty = true;
        nextPoint = Date.now() + 600;
    }

    function render() {
        if (!map || !lastPosition) return;
        const { x, z, heading } = lastPosition;
        const point = pack.project(x, z);
        if (point[0] < 0 || point[0] > pack.width || point[1] < 0 || point[1] > pack.height) {
            $('map-version').textContent = `${selected} · 지도 범위 밖`;
            marker.setGeometry(undefined);
            return;
        }
        const opts = options();
        $('map-version').textContent = `${selected} · ${reportedVersion}`;
        const rad = heading * Math.PI * 2;
        const geometry = marker.getGeometry();
        if (geometry) geometry.setCoordinates(point);
        else marker.setGeometry(new ol.geom.Point(point));
        icon.setRotation(-rad);
        if (opts.trail) record(point);
        if (trailDirty || opts.trail !== trailVisible) {
            trail.getGeometry().setCoordinates(opts.trail ? segments : []);
            trailVisible = opts.trail;
            trailDirty = false;
        }
        const view = map.getView();
        if (tracking && Date.now() >= resumeAt) {
            if (opts.autoZoom && (zoomSpeed == null || Math.abs(zoomSpeed - lastSpeed) >= 5)) {
                view.setZoom(lastSpeed >= 85 ? 4 : lastSpeed >= 45 ? 5 : 6);
                zoomSpeed = lastSpeed;
            }
            const ahead = opts.heading ? Math.min(lastSpeed * 0.25, (map.getSize()?.[1] || 300) * view.getResolution() / 3) : 0;
            view.setCenter([point[0] + Math.sin(-rad) * ahead, point[1] + Math.cos(-rad) * ahead]);
        }
        view.setRotation(opts.heading ? rad : 0);
    }

    function update(data) {
        const game = data?.system.sdkActive ? data.system.game : null;
        if (!game) {
            if (online) {
                segments.push([]);
                if (segments.length > 5) segments.shift();
            }
            online = false;
            $('map-availability').hidden = false;
            $('map-availability').textContent = '게임 연결 대기';
            return;
        }
        online = true;
        if (game !== selected) select(game);
        if (map) $('map-availability').hidden = true;
        if (!data.truck.position) return;
        lastPosition = data.truck.position;
        lastSpeed = Math.abs(data.truck.speed.kph);
        if (options().visible) render();
    }

    function init() {
        $('map-track-btn').addEventListener('click', () => {
            tracking = !tracking;
            resumeAt = 0;
            $('map-track-btn').textContent = tracking ? '추적 중' : '추적 해제';
            $('map-track-btn').setAttribute('aria-pressed', tracking);
            render();
        });
        for (const [id, delta] of [['map-zoom-in', 1], ['map-zoom-out', -1]]) {
            $(id).addEventListener('click', () => {
                if (!map) return;
                resumeAt = Date.now() + 5000;
                const view = map.getView();
                view.setZoom(view.getZoom() + delta);
            });
        }
        $('map-clear-trail').addEventListener('click', () => { segments = [[]]; nextPoint = 0; trailDirty = true; render(); });
        const resize = () => { if (options().visible && map) { map.updateSize(); render(); } };
        new ResizeObserver(resize).observe($('ets2map'));
        document.addEventListener('dashboardlayout', () => { zoomSpeed = undefined; resize(); });
        select(null);
    }

    window.DashboardNavigation = { init, update };
})();
