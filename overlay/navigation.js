(() => {
    'use strict';

    const POI_FILTER_KEY = 'ets-nav-poi-filters-v1';
    const AUTO_CARGO_KEY = 'ets-nav-auto-cargo-v1';
    const DEFAULT_POI_FILTERS = {
        city: false,
        company: true,
        fuel: true,
        rest: false,
        service: true,
        garage: true,
        ferry: true,
        train: true
    };

    let map, marker, icon, trail, selected, meta, projector, poiIndex;
    let routeRoadSource, routeFerrySource, poiSource, pinSource;
    let tracking = true;
    let resumeAt = 0;
    let manualZoomUntil = 0;
    let lastAutoZoomAt = 0;
    let autoZoomBand = null;
    let lastHeadingEnabled = null;
    let lastPosition;
    let segments = [[]];
    let reportedVersion = '';
    let lastSpeed = 0;
    let lastSignedSpeed = 0;
    let lastGear = 0;
    let lastParkingBrake = false;
    let lastLocalScale = 0;
    let lastClockMinutes = 0;
    let lastPaused = false;
    let prevValidPos = null;
    let prevValidPosAtMs = 0;
    let loadSequence = 0;
    let routeRequestSeq = 0;
    let nextPoint = 0;
    let trailDirty = true;
    let trailVisible;
    let online = false;
    let mapMissing = false;

    let poiFilters = loadPoiFilters();
    let clickCandidate = null;
    let waypoints = [];      // [{ x, z, label, kind }]
    let destination = null;  // { x, z, label, kind, source: 'cargo' | 'manual' }
    let activeRoute = null;  // response from /api/nav/route
    let guidanceActive = false;
    let guidanceUserPaused = false;
    let tracker = null;
    let lastJob = null;
    let lastCargoKey = '';
    let appliedCargoKey = '';
    let lastCargoMatch = null;
    let noJobStreak = 0;
    let rerouting = false;
    let lastRerouteAtMs = -Infinity;
    let lastReroutePos = null;
    let lastRerouteRouteSig = '';
    let consecutiveSameReroutes = 0;
    let mapPollTimer = null;
    let arrivalNotified = false;
    let lastGuidanceDispatch = null;
    let lastLoggedManeuverKey = '';
    let lastLoggedOffRoute = false;
    let lastPassedWaypointCount = 0;
    let lastPassedWaypointIndices = [];
    let isCurrentFrameReplaying = false;

    let replayPlayer = null;
    let replaySession = null;
    let replayLabel = '';

    const $ = id => document.getElementById(id);
    const options = () => window.DashboardLayout.options('nav');

    function loadPoiFilters() {
        try {
            const raw = JSON.parse(localStorage.getItem(POI_FILTER_KEY));
            if (raw && typeof raw === 'object') return Object.assign({}, DEFAULT_POI_FILTERS, raw);
        } catch { }
        return Object.assign({}, DEFAULT_POI_FILTERS);
    }

    function savePoiFilters() {
        try { localStorage.setItem(POI_FILTER_KEY, JSON.stringify(poiFilters)); } catch { }
    }

    function isReplaying() {
        return Boolean(replayPlayer && replayPlayer.isActive());
    }

    function sendNavLogEvent(type, details) {
        if (isCurrentFrameReplaying || isReplaying()) return;
        try {
            const payload = Object.assign({
                type,
                game: selected || ''
            }, details || {});
            if (lastPosition && Number.isFinite(lastPosition.x) && Number.isFinite(lastPosition.z)) {
                payload.pos = {
                    x: lastPosition.x,
                    z: lastPosition.z,
                    heading: Number.isFinite(lastPosition.heading) ? lastPosition.heading : 0
                };
            }
            fetch('/api/nav/logs/event', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                keepalive: true
            }).catch(() => { });
        } catch { }
    }

    function formatVersionBadge(game, m) {
        if (!m) return game ? `${game}` : '';
        if (m.source === 'generated') {
            const date = typeof m.generatedAtUtc === 'string' && m.generatedAtUtc.length >= 10 ? ` (${m.generatedAtUtc.slice(0, 10)})` : '';
            return `${game} · 생성됨 ${m.gameVersion || '?'}${date}`;
        }
        const v = typeof m.gameVersion === 'string' ? m.gameVersion : '타일 버전 미기록';
        return `${game} · 내장 ${v}`;
    }

    function fallbackMetadata(game) {
        if (game === 'ETS2') {
            return {
                source: 'builtin', game: 'ETS2', gameVersion: '1.48', hasRoadGraph: false,
                tiles: { tileSize: 512, minZoom: 0, maxZoom: 8, width: 131072, height: 131072, format: '{z}/{x}/{y}.png', sample: '0/0/0.png', projection: 'builtin-ets2' }
            };
        }
        if (game === 'ATS') {
            return {
                source: 'builtin', game: 'ATS', gameVersion: '타일 버전 미기록', hasRoadGraph: false,
                tiles: { tileSize: 512, minZoom: 0, maxZoom: 7, width: 135168, height: 128512, format: '{z}/{x}_{y}.png', sample: '0/0_0.png', projection: 'builtin-ats' }
            };
        }
        return null;
    }

    function clampZoom(z) {
        if (!projector) return z;
        const minZ = Number.isInteger(projector.minZoom) ? projector.minZoom : 0;
        const maxZ = Number.isInteger(projector.maxZoom) ? projector.maxZoom : 5;
        return Math.max(minZ, Math.min(maxZ, z));
    }

    function isAutoCargoEnabled() {
        const el = $('nav-auto-cargo');
        if (el) return Boolean(el.checked);
        try { return localStorage.getItem(AUTO_CARGO_KEY) !== '0'; } catch { return true; }
    }

    function isPositionReady(pos, localScale) {
        if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return false;
        const sc = Number.isFinite(Number(localScale)) ? Number(localScale) : 0;
        if (pos.x === 0 && pos.z === 0 && sc === 0) return false;
        return true;
    }

    function makeCargoKey(job) {
        if (!job || !job.onJob || !job.destination) return '';
        const d = job.destination;
        return [d.cityId || '', d.city || '', d.companyId || '', d.company || ''].join('|');
    }

    function getEffectiveRerouteCooldownMs() {
        if (consecutiveSameReroutes >= 2) return 45000;
        if (consecutiveSameReroutes === 1) return 25000;
        return 10000;
    }

    function createGuidanceTracker(route) {
        return window.NavGuidance.createTracker(route, {
            waypoints,
            rerouteCooldownMs: getEffectiveRerouteCooldownMs(),
            sameSpotRadiusM: 35,
            initialLastRerouteAt: lastRerouteAtMs,
            initialLastReroutePos: lastReroutePos
        });
    }

    function updateTrackButtonLabel() {
        const btn = $('map-track-btn');
        if (!btn) return;
        if (!tracking) {
            btn.textContent = '따라가기 해제';
            btn.setAttribute('aria-pressed', 'false');
        } else if (Date.now() < resumeAt) {
            btn.textContent = '따라가기 일시정지';
            btn.setAttribute('aria-pressed', 'false');
        } else {
            btn.textContent = '차량 따라가기';
            btn.setAttribute('aria-pressed', 'true');
        }
    }

    function updateGuideButtonLabel() {
        const btn = $('nav-guide-toggle');
        if (!btn) return;
        if (!activeRoute) {
            btn.disabled = true;
            btn.textContent = '안내 대기';
            return;
        }
        btn.disabled = false;
        if (guidanceActive) {
            btn.textContent = '안내 중지';
        } else if (arrivalNotified) {
            btn.textContent = '안내 재개';
        } else if (guidanceUserPaused) {
            btn.textContent = '안내 재개';
        } else {
            btn.textContent = '안내 시작';
        }
    }

    function updateNavStatusBar(guidanceStatus) {
        const badge = $('nav-dest-badge');
        const summary = $('nav-dest-summary');
        const returnBtn = $('nav-cargo-return');
        if (returnBtn) {
            returnBtn.hidden = !(destination && destination.source === 'manual' && lastCargoMatch && lastJob?.onJob);
        }
        if (!badge || !summary) return;

        badge.className = 'nav-dest-badge';
        if (!destination) {
            badge.textContent = '대기';
            summary.textContent = lastJob?.onJob
                ? (poiIndex ? '화물 목적지 준비 중' : '지도·POI 로딩 대기')
                : '목적지 미설정';
            return;
        }

        const srcLabel = destination.source === 'cargo' ? '화물 자동' : '수동';
        const srcClass = destination.source === 'cargo' ? 'cargo' : 'manual';
        const st = guidanceStatus || (arrivalNotified ? 'arrived' : guidanceActive ? 'guiding' : guidanceUserPaused ? 'paused' : 'ready');
        if (st === 'arrived') {
            badge.classList.add('arrived');
            badge.textContent = `${srcLabel} · 도착`;
        } else if (st === 'off_route') {
            badge.classList.add('off-route');
            badge.textContent = `${srcLabel} · 이탈`;
        } else if (st === 'paused' || guidanceUserPaused) {
            badge.classList.add('paused');
            badge.textContent = `${srcLabel} · 중지`;
        } else {
            badge.classList.add(srcClass);
            badge.textContent = st === 'guiding' ? `${srcLabel} · 안내 중` : srcLabel;
        }
        summary.textContent = destination.label || '목적지';
        summary.title = destination.label || '';
    }

    function setMapAvailabilityText(text) {
        const box = $('map-availability');
        if (!box) return;
        box.hidden = false;
        box.replaceChildren();
        box.textContent = text;
    }

    function renderMapGenerationGuide(game) {
        const box = $('map-availability');
        if (!box) return;
        box.hidden = false;
        box.replaceChildren();
        const wrap = document.createElement('div');
        wrap.className = 'map-guide-box';
        const title = document.createElement('strong');
        title.className = 'map-guide-title';
        title.textContent = `${game} 지도 데이터가 없습니다`;
        const desc = document.createElement('p');
        desc.className = 'map-guide-desc';
        desc.textContent = '생성된 사용자 지도와 내장 지도가 모두 없습니다. 설정 → 지도 관리 또는 서버 설정에서 최신 지도를 생성하세요.';
        const actions = document.createElement('div');
        actions.className = 'map-guide-actions';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.id = 'map-guide-open-manage';
        openBtn.className = 'btn-settings';
        openBtn.textContent = '지도 관리 열기';
        openBtn.addEventListener('click', () => {
            if (window.DashboardLayout?.openSettings) window.DashboardLayout.openSettings('maps');
            else $('layout-open')?.click();
        });
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.id = 'map-guide-retry';
        retryBtn.className = 'btn-settings';
        retryBtn.textContent = '다시 확인';
        retryBtn.addEventListener('click', () => {
            if (selected) select(selected);
        });
        actions.append(openBtn, retryBtn);
        wrap.append(title, desc, actions);
        box.append(wrap);
    }

    function select(game) {
        const gameChanged = selected && game && selected !== game;
        selected = game;
        reportedVersion = '';
        lastPosition = undefined;
        meta = null;
        projector = null;
        poiIndex = null;
        mapMissing = false;
        clearRoute(gameChanged);
        const sequence = ++loadSequence;
        if (map) { map.setTarget(null); map = null; }
        segments = [[]];
        trailDirty = true;
        autoZoomBand = null;
        lastAutoZoomAt = 0;
        lastHeadingEnabled = null;
        lastCargoKey = '';
        appliedCargoKey = '';
        lastCargoMatch = null;
        updateNavStatusBar();
        $('map-version').textContent = '';
        if (!game) {
            setMapAvailabilityText('게임 연결 대기');
            renderPoiNotice();
            return;
        }
        if (typeof ol === 'undefined') {
            setMapAvailabilityText(`${game} 지도 라이브러리를 불러올 수 없습니다.`);
            renderPoiNotice();
            return;
        }
        setMapAvailabilityText(`${game} 타일 확인 중…`);
        const gameKey = game.toLowerCase();
        const apiBase = `/api/maps/${gameKey}`;

        fetch(`${apiBase}/metadata`)
            .then(r => r.ok ? r.json() : null)
            .catch(() => null)
            .then(loadedMeta => {
                if (loadSequence !== sequence) return null;
                if (loadedMeta && loadedMeta.source === 'builtin' && loadedMeta.available === false) {
                    return { unavailable: true, effective: loadedMeta };
                }
                const effective = loadedMeta || fallbackMetadata(game);
                if (!effective) return { unavailable: true, effective: null };
                const p = window.NavPoi.createProjector(effective);
                const tileUrlBase = loadedMeta ? `${apiBase}/tiles` : `/map/maps/${gameKey}/tiles`;
                return fetch(`${tileUrlBase}/${p.sample}`, { method: 'HEAD' })
                    .then(res => {
                        if (!res.ok || !res.headers.get('Content-Type')?.startsWith('image/')) {
                            return { unavailable: true, effective };
                        }
                        return { unavailable: false, effective, p, tileUrlBase, usedApi: Boolean(loadedMeta) };
                    })
                    .catch(() => ({ unavailable: true, effective }));
            })
            .then(bundle => {
                if (!bundle || loadSequence !== sequence) return;
                if (bundle.unavailable) {
                    mapMissing = true;
                    meta = bundle.effective || null;
                    $('map-version').textContent = `${game} · 지도 미생성`;
                    renderMapGenerationGuide(game);
                    renderPoiNotice();
                    return;
                }
                mapMissing = false;
                meta = bundle.effective;
                projector = bundle.p;
                reportedVersion = formatVersionBadge(game, meta);
                buildMap(bundle.tileUrlBase);
                $('map-availability').hidden = online;
                $('map-version').textContent = reportedVersion;
                loadPoiAndCities(gameKey, sequence, bundle.usedApi);
                render();
            })
            .catch(() => {
                if (loadSequence === sequence) {
                    mapMissing = true;
                    $('map-version').textContent = `${game} · 지도 미생성`;
                    renderMapGenerationGuide(game);
                    renderPoiNotice();
                }
            });
    }

    function loadPoiAndCities(gameKey, sequence, usedApi) {
        if (!usedApi) {
            poiIndex = window.NavPoi.buildIndex({ source: 'builtin', cities: [] }, { source: 'builtin', companies: [], facilities: [] });
            renderPoiNotice();
            return;
        }
        Promise.all([
            fetch(`/api/maps/${gameKey}/cities`).then(r => r.ok ? r.json() : null).catch(() => null),
            fetch(`/api/maps/${gameKey}/pois`).then(r => r.ok ? r.json() : null).catch(() => null)
        ]).then(([citiesDoc, poisDoc]) => {
            if (loadSequence !== sequence) return;
            poiIndex = window.NavPoi.buildIndex(citiesDoc, poisDoc);
            renderPoiNotice();
            refreshPoiLayer();
            refreshSearchResults();
            updateCargoCard(lastJob);
            syncCargoState();
            updateNavStatusBar();
        });
    }

    function renderPoiNotice() {
        const notice = $('nav-poi-notice');
        if (!notice) return;
        if (mapMissing) {
            notice.hidden = false;
            notice.textContent = '생성된 지도와 내장 지도가 모두 없습니다. 설정 → 지도 관리에서 최신 지도를 생성하세요.';
            return;
        }
        if (!poiIndex) {
            notice.hidden = true;
            return;
        }
        if (!poiIndex.hasPoiData) {
            notice.hidden = false;
            notice.textContent = meta?.source === 'generated'
                ? '생성된 지도에 시설 POI 데이터가 없습니다.'
                : '현재 내장 지도에는 회사·시설 POI 및 도로 그래프가 없습니다. 설정 → 지도 관리에서 최신 지도를 생성하세요.';
        } else if (!meta?.hasRoadGraph) {
            notice.hidden = false;
            notice.textContent = '도로 그래프가 없어 자체 경로 탐색을 사용할 수 없습니다.';
        } else {
            notice.hidden = true;
        }
    }

    function buildMap(tileUrlBase) {
        const extent = [0, 0, projector.width, projector.height];
        const projection = new ol.proj.Projection({ code: `dashboard-${selected.toLowerCase()}`, units: 'pixels', extent });
        const resolutions = Array.from({ length: projector.maxZoom + 1 }, (_, i) => 2 ** (projector.maxZoom - i));
        const grid = new ol.tilegrid.TileGrid({
            extent, origin: [0, projector.height], tileSize: [projector.tileSize, projector.tileSize], resolutions
        });

        icon = new ol.style.Icon({
            anchor: [0.5, 39], anchorXUnits: 'fraction', anchorYUnits: 'pixels',
            rotateWithView: true, src: '/map/img/player_proportions.png'
        });
        marker = new ol.Feature();
        marker.setStyle(new ol.style.Style({ image: icon }));
        trail = new ol.Feature({ geometry: new ol.geom.MultiLineString([]) });
        trail.setStyle(new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#38bdf8', width: 3 }) }));

        routeRoadSource = new ol.source.Vector({ wrapX: false });
        routeFerrySource = new ol.source.Vector({ wrapX: false });
        poiSource = new ol.source.Vector({ wrapX: false });
        pinSource = new ol.source.Vector({ wrapX: false });

        const tileLayer = new ol.layer.Tile({
            extent,
            source: new ol.source.XYZ({ projection, tileGrid: grid, wrapX: false, url: `${tileUrlBase}/${projector.format}` })
        });
        const routeRoadLayer = new ol.layer.Vector({
            source: routeRoadSource,
            style: new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#a855f7', width: 5 }) })
        });
        const routeFerryLayer = new ol.layer.Vector({
            source: routeFerrySource,
            style: new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#2dd4bf', width: 4, lineDash: [10, 8] }) })
        });
        const poiLayer = new ol.layer.Vector({
            source: poiSource,
            style: feature => {
                const kind = feature.get('kind');
                const cat = window.NavPoi.CATEGORIES[kind] || { color: '#94a3b8' };
                const zoom = map ? map.getView().getZoom() : 0;
                if (zoom < 2 && kind !== 'city' && kind !== 'ferry' && kind !== 'train') return null;
                return new ol.style.Style({
                    image: new ol.style.Circle({
                        radius: kind === 'city' ? 5 : 4,
                        fill: new ol.style.Fill({ color: cat.color }),
                        stroke: new ol.style.Stroke({ color: '#0f172a', width: 1.5 })
                    }),
                    text: (zoom >= 3 || kind === 'city') ? new ol.style.Text({
                        text: feature.get('label') || '',
                        font: '11px sans-serif',
                        offsetY: -10,
                        fill: new ol.style.Fill({ color: '#f8fafc' }),
                        stroke: new ol.style.Stroke({ color: '#0f172a', width: 2.5 })
                    }) : undefined
                });
            }
        });
        const pinLayer = new ol.layer.Vector({ source: pinSource });
        const vectors = new ol.layer.Vector({ source: new ol.source.Vector({ features: [trail, marker], wrapX: false }) });

        const initialZoom = clampZoom(Math.max(1, projector.maxZoom - 2));
        map = new ol.Map({
            target: 'ets2map',
            controls: [],
            interactions: ol.interaction.defaults({ altShiftDragRotate: false, pinchRotate: false }),
            layers: [tileLayer, routeFerryLayer, routeRoadLayer, poiLayer, pinLayer, vectors],
            view: new ol.View({
                projection, extent,
                center: [projector.width / 2, projector.height / 2],
                resolutions, minZoom: projector.minZoom || 0, maxZoom: projector.maxZoom, zoom: initialZoom
            })
        });

        map.on('pointerdrag', () => {
            if (tracking) {
                resumeAt = Date.now() + 6000;
                updateTrackButtonLabel();
            }
        });
        map.getViewport().addEventListener('wheel', () => {
            manualZoomUntil = Date.now() + 12000;
            if (tracking) {
                resumeAt = Date.now() + 6000;
                updateTrackButtonLabel();
            }
        }, { passive: true });
        map.on('singleclick', handleMapClick);
        map.getView().on('change:resolution', () => { if (poiSource) poiSource.changed(); });
        drawPins();
        drawRoutePolyline(activeRoute?.polyline || []);
        updateTrackButtonLabel();
    }

    function handleMapClick(evt) {
        if (!map || !projector) return;
        const coord = evt.coordinate;
        const world = projector.unproject(coord[0], coord[1]);
        let label = `좌표 (${Math.round(world.x)}, ${Math.round(world.z)})`;
        let picked = { x: world.x, z: world.z, label, kind: 'point' };

        const hit = map.forEachFeatureAtPixel(evt.pixel, feat => feat.get('poiItem') || null);
        if (hit) {
            picked = { x: hit.x, z: hit.z, label: hit.city && hit.kind !== 'city' ? `${hit.name} (${hit.city})` : hit.name, kind: hit.kind };
        }
        clickCandidate = picked;
        $('nav-click-label').textContent = picked.label;
        $('nav-click-bar').hidden = false;
    }

    function refreshPoiLayer() {
        if (!poiSource || !projector || !poiIndex) return;
        poiSource.clear();
        const feats = [];
        for (const item of poiIndex.items) {
            if (!poiFilters[item.kind]) continue;
            const pt = projector.project(item.x, item.z);
            const f = new ol.Feature({
                geometry: new ol.geom.Point(pt),
                kind: item.kind,
                label: item.kind === 'city' ? item.name : (item.name || ''),
                poiItem: item
            });
            feats.push(f);
        }
        poiSource.addFeatures(feats);
    }

    function drawPins() {
        if (!pinSource || !projector) return;
        pinSource.clear();
        const addPin = (pt, color, text) => {
            const p = projector.project(pt.x, pt.z);
            const f = new ol.Feature({ geometry: new ol.geom.Point(p) });
            f.setStyle(new ol.style.Style({
                image: new ol.style.Circle({
                    radius: 7,
                    fill: new ol.style.Fill({ color }),
                    stroke: new ol.style.Stroke({ color: '#0f172a', width: 2 })
                }),
                text: new ol.style.Text({
                    text, font: 'bold 11px sans-serif', offsetY: -13,
                    fill: new ol.style.Fill({ color: '#ffffff' }),
                    stroke: new ol.style.Stroke({ color: '#0f172a', width: 3 })
                })
            }));
            pinSource.addFeature(f);
        };
        waypoints.forEach((wp, i) => addPin(wp, '#f59e0b', `경유 ${i + 1}`));
        if (destination) addPin(destination, '#ef4444', destination.label || '목적지');
    }

    function drawRoutePolyline(poly) {
        if (!routeRoadSource || !routeFerrySource || !projector) return;
        routeRoadSource.clear();
        routeFerrySource.clear();
        if (!Array.isArray(poly) || poly.length < 2) return;

        let curCoords = [];
        let curIsFerry = (poly[0][2] || 0) > 0;
        const flush = () => {
            if (curCoords.length < 2) return;
            const feat = new ol.Feature({ geometry: new ol.geom.LineString(curCoords) });
            if (curIsFerry) routeFerrySource.addFeature(feat);
            else routeRoadSource.addFeature(feat);
        };
        for (let i = 0; i < poly.length; i++) {
            const p = projector.project(poly[i][0], poly[i][1]);
            const isFerry = (poly[i][2] || 0) > 0;
            if (i > 0 && isFerry !== curIsFerry) {
                curCoords.push(p);
                flush();
                curCoords = [p];
                curIsFerry = isFerry;
            } else {
                curCoords.push(p);
            }
        }
        flush();
    }

    function renderLaneStrip(laneGuidance) {
        const strip = $('nav-lane-strip');
        if (!strip) return;
        strip.replaceChildren();
        if (!laneGuidance) {
            strip.hidden = true;
            return;
        }
        const recSet = new Set(laneGuidance.recommended);
        for (let i = 0; i < laneGuidance.total; i++) {
            const cell = document.createElement('span');
            cell.className = 'nav-lane-cell' + (recSet.has(i) ? ' recommended' : '');
            cell.textContent = recSet.has(i) ? '↑' : '·';
            strip.append(cell);
        }
        strip.hidden = false;
    }

    function renderWaypointsList() {
        const list = $('nav-waypoints-list');
        if (!list) return;
        list.replaceChildren();
        waypoints.forEach((wp, i) => {
            const row = document.createElement('div');
            row.className = 'nav-wp-item';
            const span = document.createElement('span');
            span.textContent = `경유 ${i + 1}: ${wp.label}`;
            const del = document.createElement('button');
            del.type = 'button';
            del.className = 'btn-settings';
            del.textContent = '삭제';
            del.addEventListener('click', () => { waypoints.splice(i, 1); drawPins(); renderWaypointsList(); if (destination) requestRoute(); });
            row.append(span, del);
            list.append(row);
        });
        if (destination) {
            const row = document.createElement('div');
            row.className = 'nav-wp-item';
            const span = document.createElement('span');
            span.textContent = `목적지: ${destination.label}`;
            row.append(span);
            list.append(row);
        }
    }

    function updateSelfReadouts(distM, timeSec) {
        const distEl = $('nav-self-distance');
        const timeEl = $('nav-self-time');
        if (distEl) distEl.textContent = Number.isFinite(distM) ? window.NavGuidance.formatDist(distM) : '—';
        if (timeEl) timeEl.textContent = Number.isFinite(timeSec) ? window.NavGuidance.formatDuration(timeSec) : '—';
    }

    function formatRouteStatusText(res) {
        const modeLabel = res.mode === 'shortest' ? '최단거리' : '고속도로 우선';
        const scaleLabel = res.scaleLabel ? `축척 ${res.scaleLabel} · ` : '';
        const distText = window.NavGuidance.formatDist(res.totalDistanceM);
        const gameTimeText = window.NavGuidance.formatDuration(res.totalTimeSec);
        const realTimeText = Number.isFinite(res.realTimeSec) && res.realTimeSec > 0
            ? ` (실주행 약 ${window.NavGuidance.formatDuration(res.realTimeSec)})`
            : '';
        const transfers = (res.ferryCount || res.trainCount) ? ` · 페리 ${res.ferryCount || 0} / 열차 ${res.trainCount || 0}` : '';
        return `${scaleLabel}${modeLabel} · ${distText} · 게임 ${gameTimeText}${realTimeText}${transfers}`;
    }

    function dispatchGuidance(payload) {
        lastGuidanceDispatch = payload;
        document.dispatchEvent(new CustomEvent('dashboardguidance', { detail: payload }));
    }

    function clearRoute(resetDestination = true, clearReason = '') {
        const wasGuiding = guidanceActive;
        const prevDestLabel = destination?.label || '';
        routeRequestSeq++;
        activeRoute = null;
        tracker = null;
        guidanceActive = false;
        guidanceUserPaused = false;
        arrivalNotified = false;
        lastLoggedManeuverKey = '';
        lastLoggedOffRoute = false;
        lastPassedWaypointCount = 0;
        lastPassedWaypointIndices = [];
        lastReroutePos = null;
        lastRerouteRouteSig = '';
        consecutiveSameReroutes = 0;
        if (resetDestination) {
            waypoints = [];
            destination = null;
            if (clearReason === 'manual_clear' || clearReason === 'cargo_ended') {
                // Keep appliedCargoKey cleared when cargo ends so a new job starts cleanly.
                if (clearReason === 'cargo_ended') appliedCargoKey = '';
            }
        }
        if (wasGuiding && clearReason) {
            sendNavLogEvent('guidance', { status: 'stopped', reason: clearReason, destination: prevDestLabel });
        }
        if (routeRoadSource) routeRoadSource.clear();
        if (routeFerrySource) routeFerrySource.clear();
        drawPins();
        renderWaypointsList();
        renderLaneStrip(null);
        updateSelfReadouts(null, null);
        updateGuideButtonLabel();
        const banner = $('nav-turn-banner');
        if (banner) banner.hidden = true;
        const st = $('nav-route-status');
        if (st) st.textContent = clearReason === 'cargo_ended' ? '운송 종료 · 경로 정리됨' : '경로 미설정';
        updateNavStatusBar('idle');
        dispatchGuidance({ status: 'idle' });
    }

    function requestRoute(isReroute = false, cause = '', opts = null) {
        const autoStartGuidance = opts?.autoStartGuidance !== false;
        if (!selected || !destination) return Promise.resolve(null);
        if (!isPositionReady(lastPosition, lastLocalScale)) {
            $('nav-route-status').textContent = '트럭 현재 위치 수신 후 경로를 계산합니다.';
            return Promise.resolve(null);
        }
        if (meta && !meta.hasRoadGraph) {
            $('nav-route-status').textContent = '도로 그래프 데이터가 없어 자체 경로를 계산할 수 없습니다.';
            updateSelfReadouts(null, null);
            return Promise.resolve(null);
        }

        // Before rerouting, remove already passed waypoints so the truck isn't routed backwards.
        if (isReroute && lastPassedWaypointIndices.length > 0 && waypoints.length > 0) {
            const passedSet = new Set(lastPassedWaypointIndices);
            waypoints = waypoints.filter((_, idx) => !passedSet.has(idx));
            lastPassedWaypointIndices = [];
            lastPassedWaypointCount = 0;
            drawPins();
            renderWaypointsList();
        }

        const seq = ++routeRequestSeq;
        const mode = $('nav-route-mode')?.value || 'highway';
        const from = `${lastPosition.x},${lastPosition.z}`;
        const to = `${destination.x},${destination.z}`;
        const wpParam = waypoints.length ? `&wp=${encodeURIComponent(waypoints.map(w => `${w.x},${w.z}`).join(';'))}` : '';
        const headingParam = Number.isFinite(lastPosition.heading) ? `&heading=${lastPosition.heading}` : '';
        const rerouteParam = isReroute ? `&reroute=1&cause=${encodeURIComponent(cause || 'off_route')}` : '';
        const url = `/api/nav/route?game=${encodeURIComponent(selected)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${wpParam}&mode=${encodeURIComponent(mode)}${headingParam}${rerouteParam}`;

        const prevReroutePos = lastReroutePos ? { x: lastReroutePos.x, z: lastReroutePos.z } : null;
        if (isReroute) {
            lastRerouteAtMs = Date.now();
            lastReroutePos = { x: lastPosition.x, z: lastPosition.z };
            $('nav-route-status').textContent = '경로 재탐색 중…';
            sendNavLogEvent('reroute', { cause: cause || 'off_route', destination: destination.label || '', mode, status: 'started' });
        } else {
            $('nav-route-status').textContent = '경로 계산 중…';
        }

        return fetch(url)
            .then(r => r.json())
            .then(res => {
                if (seq !== routeRequestSeq) return null;
                if (!res || !res.ok) {
                    if (isReroute && activeRoute && tracker) {
                        // Preserve existing route & tracker so cooldown/retry keeps working without looping.
                        $('nav-route-status').textContent = (res?.message || '재탐색 실패') + ' · 기존 경로 유지 후 재시도';
                        sendNavLogEvent('reroute', { cause: cause || 'off_route', status: 'failed', reason: res?.reason || 'unknown', message: res?.message || '' });
                        return null;
                    }
                    activeRoute = null;
                    tracker = null;
                    guidanceActive = false;
                    if (routeRoadSource) routeRoadSource.clear();
                    if (routeFerrySource) routeFerrySource.clear();
                    renderLaneStrip(null);
                    updateSelfReadouts(null, null);
                    $('nav-route-status').textContent = res?.message || '경로를 찾을 수 없습니다.';
                    updateGuideButtonLabel();
                    updateNavStatusBar('ready');
                    sendNavLogEvent('error', { context: 'route_request', reason: res?.reason || 'unknown', message: res?.message || '' });
                    return null;
                }

                const sig = window.NavGuidance.computeRouteSignature(res);
                if (isReroute) {
                    const movedDist = prevReroutePos
                        ? Math.hypot(lastPosition.x - prevReroutePos.x, lastPosition.z - prevReroutePos.z)
                        : Infinity;
                    if (sig && sig === lastRerouteRouteSig && movedDist < 60) {
                        consecutiveSameReroutes++;
                    } else {
                        consecutiveSameReroutes = 0;
                    }
                } else {
                    consecutiveSameReroutes = 0;
                }
                lastRerouteRouteSig = sig;

                const wasGuiding = guidanceActive;
                activeRoute = res;
                arrivalNotified = false;
                lastLoggedManeuverKey = '';
                lastLoggedOffRoute = false;
                lastPassedWaypointCount = 0;
                lastPassedWaypointIndices = [];
                tracker = createGuidanceTracker(res);
                drawRoutePolyline(res.polyline);
                updateSelfReadouts(res.totalDistanceM, res.totalTimeSec);
                $('nav-route-status').textContent = formatRouteStatusText(res);

                if (autoStartGuidance && !guidanceUserPaused) {
                    guidanceActive = true;
                    if (!wasGuiding && !isReroute) {
                        sendNavLogEvent('guidance', {
                            status: 'started',
                            destination: destination?.label || '',
                            destinationSource: destination?.source || 'manual',
                            scaleLabel: res.scaleLabel || '',
                            mapScale: res.mapScale || 0,
                            startSnapErrorM: res.startSnapErrorM ?? 0,
                            endSnapErrorM: res.endSnapErrorM ?? 0
                        });
                    }
                }
                updateGuideButtonLabel();

                if (isReroute) {
                    if (typeof showToast === 'function') showToast('경로를 자동으로 재탐색했습니다.', '#3b82f6');
                    sendNavLogEvent('reroute', {
                        cause: cause || 'off_route', status: 'completed', ok: true,
                        distanceM: res.totalDistanceM, computeMs: res.computeMs, mode: res.mode,
                        destination: destination?.label || '',
                        scaleLabel: res.scaleLabel || '',
                        startSnapErrorM: res.startSnapErrorM ?? 0,
                        endSnapErrorM: res.endSnapErrorM ?? 0
                    });
                }

                updateNavStatusBar(guidanceActive ? 'guiding' : guidanceUserPaused ? 'paused' : 'ready');
                dispatchGuidance({
                    status: guidanceActive ? 'guiding' : 'ready',
                    pausedByUser: guidanceUserPaused,
                    destinationSource: destination?.source || 'manual',
                    remainingM: res.totalDistanceM,
                    remainingSec: res.totalTimeSec,
                    remainingRealSec: res.realTimeSec || 0,
                    scaleLabel: res.scaleLabel || '',
                    ferryCount: res.ferryCount || 0,
                    trainCount: res.trainCount || 0,
                    destinationLabel: destination.label,
                    nextManeuver: res.maneuvers?.[0] || null,
                    nextManeuverDistM: res.maneuvers?.[0]?.atDistanceM ?? null,
                    laneGuidance: window.NavGuidance.validateLaneGuidance(res.maneuvers?.[0])
                });
                return res;
            })
            .catch(() => {
                if (seq !== routeRequestSeq) return null;
                if (isReroute && activeRoute && tracker) {
                    $('nav-route-status').textContent = '재탐색 요청 실패 · 기존 경로 유지 후 재시도';
                } else {
                    $('nav-route-status').textContent = '경로 탐색 요청에 실패했습니다.';
                }
                sendNavLogEvent('error', { context: isReroute ? 'reroute_fetch' : 'route_fetch', message: '경로 탐색 요청 실패' });
                return null;
            });
    }

    function stepGuidance() {
        if (!guidanceActive || !tracker || !lastPosition) return;
        const g = tracker.update({
            x: lastPosition.x,
            z: lastPosition.z,
            heading: lastPosition.heading,
            speedKph: lastSpeed,
            signedSpeedKph: lastSignedSpeed,
            gear: lastGear,
            parkingBrake: lastParkingBrake,
            paused: lastPaused
        }, Date.now());
        if (!g) return;

        if (typeof tracker.getRerouteState === 'function') {
            const rs = tracker.getRerouteState();
            if (Number.isFinite(rs.lastRerouteAt) && rs.lastRerouteAt > lastRerouteAtMs) lastRerouteAtMs = rs.lastRerouteAt;
            if (rs.lastReroutePos) lastReroutePos = rs.lastReroutePos;
        }
        if (g.status === 'guiding') {
            consecutiveSameReroutes = 0;
        }

        if (g.remainingPolyline && g.remainingPolyline.length >= 2) {
            drawRoutePolyline(g.remainingPolyline);
        }
        updateSelfReadouts(g.remainingM, g.remainingSec);
        renderLaneStrip(g.laneGuidance);
        updateNavStatusBar(g.status);

        const banner = $('nav-turn-banner');
        if (banner) {
            banner.hidden = false;
            const iconEl = $('nav-turn-icon');
            const textEl = $('nav-turn-text');
            const distEl = $('nav-turn-dist');
            if (g.status === 'arrived') {
                iconEl.textContent = window.NavGuidance.TURN_ICONS.arrive;
                textEl.textContent = '목적지 도착';
                distEl.textContent = '0 m';
            } else if (g.status === 'off_route') {
                iconEl.textContent = '!';
                textEl.textContent = g.offRouteReason === 'wrong_direction' ? '역방향 이탈' : '경로 이탈';
                distEl.textContent = `${Math.round(g.lateralErrorM)} m`;
            } else if (g.nextManeuver) {
                iconEl.textContent = window.NavGuidance.TURN_ICONS[g.nextManeuver.type] || '↑';
                textEl.textContent = g.nextManeuver.label;
                distEl.textContent = window.NavGuidance.formatDist(g.nextManeuverDistM);
            } else {
                iconEl.textContent = '↑';
                textEl.textContent = destination?.label || '목적지로 이동';
                distEl.textContent = window.NavGuidance.formatDist(g.remainingM);
            }
        }

        // Diagnostic logging on transitions only (avoids flooding).
        if (g.status === 'off_route' && !lastLoggedOffRoute) {
            lastLoggedOffRoute = true;
            sendNavLogEvent('off_route', {
                cause: g.offRouteReason || 'lateral_deviation',
                lateralErrorM: Math.round(g.lateralErrorM * 10) / 10,
                offRouteSec: Math.round(g.offRouteSec * 10) / 10,
                suppressionReason: g.suppressionReason || '',
                speedKph: Math.round(lastSignedSpeed * 10) / 10,
                gear: lastGear,
                parkingBrake: lastParkingBrake,
                status: 'entered'
            });
        } else if (g.status === 'guiding' && lastLoggedOffRoute) {
            lastLoggedOffRoute = false;
            sendNavLogEvent('off_route', { status: 'recovered', lateralErrorM: Math.round(g.lateralErrorM * 10) / 10 });
        }

        if (g.nextManeuver) {
            const mKey = `${g.nextManeuver.type}|${g.nextManeuver.atDistanceM}|${g.nextManeuver.x}|${g.nextManeuver.z}`;
            if (mKey !== lastLoggedManeuverKey) {
                lastLoggedManeuverKey = mKey;
                sendNavLogEvent('maneuver', {
                    maneuverType: g.nextManeuver.type,
                    label: g.nextManeuver.label,
                    angleDeg: g.nextManeuver.angleDeg,
                    distanceM: Math.round(g.nextManeuverDistM || 0),
                    worldDistanceM: Math.round(g.nextManeuverWorldDistM || 0),
                    junctionType: g.nextManeuver.junctionType || '',
                    branchCount: g.nextManeuver.branchCount || 0
                });
            }
        }

        if (Array.isArray(g.passedWaypoints)) {
            lastPassedWaypointIndices = g.passedWaypoints.slice();
            if (g.passedWaypoints.length > lastPassedWaypointCount) {
                const newest = g.passedWaypoints[g.passedWaypoints.length - 1];
                lastPassedWaypointCount = g.passedWaypoints.length;
                sendNavLogEvent('waypoint', { waypointIndex: newest, destination: destination?.label || '' });
            }
        }

        if (g.status === 'arrived' && !arrivalNotified) {
            arrivalNotified = true;
            guidanceActive = false;
            guidanceUserPaused = false;
            updateGuideButtonLabel();
            updateNavStatusBar('arrived');
            if (typeof showToast === 'function') showToast(`목적지에 도착했습니다: ${destination?.label || ''}`, '#10b981');
            sendNavLogEvent('arrived', { destination: destination?.label || '', destinationSource: destination?.source || 'manual' });
        }

        dispatchGuidance({
            status: g.status,
            pausedByUser: guidanceUserPaused,
            destinationSource: destination?.source || 'manual',
            remainingM: g.remainingM,
            remainingSec: g.remainingSec,
            remainingRealSec: g.remainingRealSec || 0,
            lateralErrorM: g.lateralErrorM,
            offRouteReason: g.offRouteReason,
            scaleLabel: activeRoute?.scaleLabel || '',
            ferryCount: activeRoute?.ferryCount || 0,
            trainCount: activeRoute?.trainCount || 0,
            destinationLabel: destination?.label || '',
            nextManeuver: g.nextManeuver,
            nextManeuverDistM: g.nextManeuverDistM,
            laneGuidance: g.laneGuidance
        });

        if (g.shouldReroute && !rerouting && destination) {
            rerouting = true;
            requestRoute(true, g.offRouteReason || 'lateral_deviation').finally(() => { rerouting = false; });
        }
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

    function pickAutoZoomBand(speed, prevBand) {
        // Hysteresis prevents zoom oscillation near thresholds.
        if (prevBand === 2) {
            if (speed <= 38) return 0;
            if (speed <= 78) return 1;
            return 2;
        }
        if (prevBand === 1) {
            if (speed >= 88) return 2;
            if (speed <= 38) return 0;
            return 1;
        }
        if (speed >= 88) return 2;
        if (speed >= 48) return 1;
        return 0;
    }

    function render() {
        if (!map || !projector || !lastPosition) return;
        const { x, z, heading } = lastPosition;
        const point = projector.project(x, z);
        if (point[0] < 0 || point[0] > projector.width || point[1] < 0 || point[1] > projector.height) {
            $('map-version').textContent = `${selected} · 지도 범위 밖`;
            marker.setGeometry(undefined);
            return;
        }
        const opts = options();
        $('map-version').textContent = isCurrentFrameReplaying ? `${reportedVersion} · 재현` : reportedVersion;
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
        const now = Date.now();
        updateTrackButtonLabel();

        if (!opts.heading && lastHeadingEnabled !== false) {
            view.setRotation(0);
        }
        lastHeadingEnabled = Boolean(opts.heading);

        if (tracking && now >= resumeAt) {
            if (opts.autoZoom && now >= manualZoomUntil) {
                const band = pickAutoZoomBand(lastSpeed, autoZoomBand);
                if (band !== autoZoomBand && (autoZoomBand === null || now - lastAutoZoomAt >= 3000)) {
                    const zBase = clampZoom(Math.max(2, projector.maxZoom - 2));
                    const targetZ = band === 2 ? clampZoom(zBase - 1) : band === 1 ? zBase : clampZoom(zBase + 1);
                    view.setZoom(targetZ);
                    autoZoomBand = band;
                    lastAutoZoomAt = now;
                }
            }
            const res = view.getResolution();
            const mapSize = map.getSize();
            const heightPx = mapSize && Number.isFinite(mapSize[1]) && mapSize[1] > 0 ? mapSize[1] : 300;
            const validRes = Number.isFinite(res) && res > 0 ? res : 1;
            const ahead = opts.heading ? Math.min(lastSpeed * 0.25, heightPx * validRes / 3) : 0;
            view.setCenter([point[0] + Math.sin(-rad) * ahead, point[1] + Math.cos(-rad) * ahead]);
            view.setRotation(opts.heading ? rad : 0);
        }
    }

    function updateCargoCard(job) {
        const card = $('nav-cargo-card');
        if (!card) return;
        if (!lastCargoMatch) {
            if (!job || !job.onJob) { card.hidden = true; return; }
            card.hidden = false;
            $('nav-cargo-label').textContent = `화물 목적지: ${job.destination?.city || ''} ${job.destination?.company || ''} (지도 매칭 없음)`;
            $('nav-cargo-go').disabled = true;
            return;
        }
        card.hidden = false;
        const tag = lastCargoMatch.matchType === 'exact' ? '정확 일치' : lastCargoMatch.matchType === 'company' ? '회사 일치' : '도시 중심';
        $('nav-cargo-label').textContent = `화물 목적지 [${tag}]: ${lastCargoMatch.label}`;
        $('nav-cargo-go').disabled = false;
    }

    function applyCargoDestination(match, cargoKey) {
        if (!match || !match.target) return;
        const t = match.target;
        destination = { x: t.x, z: t.z, label: match.label, kind: t.kind, source: 'cargo' };
        waypoints = [];
        guidanceUserPaused = false;
        appliedCargoKey = cargoKey || lastCargoKey;
        drawPins();
        renderWaypointsList();
        updateNavStatusBar('ready');
        requestRoute(false, '', { autoStartGuidance: true });
    }

    function handleCargoEnded() {
        const hadCargo = Boolean(lastCargoKey || lastCargoMatch || appliedCargoKey);
        lastCargoKey = '';
        lastCargoMatch = null;
        appliedCargoKey = '';
        updateCargoCard({ onJob: false });
        if (destination?.source === 'cargo') {
            clearRoute(true, 'cargo_ended');
        } else if (hadCargo) {
            updateNavStatusBar();
        }
    }

    function syncCargoState() {
        if (isCurrentFrameReplaying) return;
        if (!lastJob || !lastJob.onJob) {
            return;
        }
        if (!poiIndex || !meta || mapMissing || !isPositionReady(lastPosition, lastLocalScale)) {
            updateCargoCard(lastJob);
            updateNavStatusBar();
            return;
        }
        const key = makeCargoKey(lastJob);
        if (key !== lastCargoKey) {
            lastCargoKey = key;
            lastCargoMatch = window.NavPoi.matchCargoDestination(poiIndex, lastJob, lastPosition);
            updateCargoCard(lastJob);
            sendNavLogEvent('cargo_match', {
                matchType: lastCargoMatch?.matchType || 'none',
                city: lastCargoMatch?.city || lastJob.destination?.city || '',
                company: lastCargoMatch?.company || lastJob.destination?.company || '',
                destination: lastCargoMatch?.label || `${lastJob.destination?.city || ''} ${lastJob.destination?.company || ''}`.trim()
            });
        }
        if (lastCargoMatch && isAutoCargoEnabled() && destination?.source !== 'manual' && appliedCargoKey !== key) {
            applyCargoDestination(lastCargoMatch, key);
        } else {
            updateNavStatusBar();
        }
    }

    function update(data) {
        isCurrentFrameReplaying = Boolean(data?.system?.replaying);
        if (!data) {
            if (online) {
                segments.push([]);
                if (segments.length > 5) segments.shift();
                if (tracker) tracker.resetTransient();
                prevValidPos = null;
            }
            online = false;
            setMapAvailabilityText('서버 재연결 대기 중…');
            return;
        }

        const game = data?.system.sdkActive ? data.system.game : null;
        if (!game) {
            if (online) {
                segments.push([]);
                if (segments.length > 5) segments.shift();
                if (tracker) tracker.resetTransient();
                prevValidPos = null;
            }
            online = false;
            setMapAvailabilityText('게임 연결 대기');
            return;
        }

        const wasOffline = !online;
        const wasPaused = lastPaused;
        online = true;
        lastPaused = Boolean(data.system.gamePaused);
        if ((wasOffline || (wasPaused && !lastPaused)) && tracker) {
            tracker.resetTransient();
        }

        if (game !== selected) select(game);
        else if (wasOffline && !map) select(game);
        if (map) $('map-availability').hidden = true;

        const nowMs = Date.now();
        const curLocalScale = Number.isFinite(Number(data.clock?.localScale)) ? Number(data.clock.localScale) : 0;
        const curClockMin = Number.isFinite(Number(data.clock?.minutes)) ? Number(data.clock.minutes) : 0;
        lastLocalScale = curLocalScale;

        let jumped = false;
        let jumpDist = 0;
        if (data.truck?.position) {
            const pos = data.truck.position;
            const posReady = isPositionReady(pos, curLocalScale);
            if (posReady && prevValidPos) {
                jumpDist = Math.hypot(pos.x - prevValidPos.x, pos.z - prevValidPos.z);
                const dtSec = prevValidPosAtMs > 0 ? Math.max(0.05, (nowMs - prevValidPosAtMs) / 1000) : 999;
                const clockRewound = curClockMin > 0 && lastClockMinutes > 0 && (curClockMin + 5 < lastClockMinutes);
                if ((jumpDist > 250 && dtSec < 5) || jumpDist > 500 || clockRewound) {
                    jumped = true;
                    segments.push([]);
                    if (segments.length > 5) segments.shift();
                    if (tracker) tracker.resetTransient();
                    lastReroutePos = null;
                    consecutiveSameReroutes = 0;
                }
            }
            lastPosition = pos;
            lastSignedSpeed = Number.isFinite(Number(data.truck.speed?.kph)) ? Number(data.truck.speed.kph) : 0;
            lastSpeed = Math.abs(lastSignedSpeed);
            lastGear = Number.isFinite(Number(data.truck.gear?.displayed))
                ? Number(data.truck.gear.displayed)
                : (Number.isFinite(Number(data.truck.gear?.selected)) ? Number(data.truck.gear.selected) : 0);
            lastParkingBrake = Boolean(data.truck.brake?.parkingBrake);
            if (posReady) {
                prevValidPos = { x: pos.x, z: pos.z };
                prevValidPosAtMs = nowMs;
            }
            if (curClockMin > 0) lastClockMinutes = curClockMin;
        }

        // Handle job lifecycle first so completed/cancelled cargo routes are cleaned before any reroute.
        if (data.job && !isCurrentFrameReplaying) {
            lastJob = data.job;
            const evEnded = Boolean(data.events?.jobDelivered || data.events?.jobCancelled || data.events?.jobFinished);
            if (data.job.onJob && !evEnded) {
                noJobStreak = 0;
                syncCargoState();
            } else {
                noJobStreak = evEnded ? 2 : noJobStreak + 1;
                if (noJobStreak >= 2) {
                    handleCargoEnded();
                }
            }
        }

        if (data.truck?.position) {
            if (options().visible) render();
            if (wasOffline && destination && !activeRoute && !rerouting && !isCurrentFrameReplaying) {
                requestRoute(false, '', { autoStartGuidance: true });
            } else if (jumped && destination && !rerouting && !isCurrentFrameReplaying) {
                let farFromRoute = true;
                if (tracker && activeRoute) {
                    const probe = tracker.update({
                        x: lastPosition.x, z: lastPosition.z,
                        heading: lastPosition.heading, speedKph: 0,
                        signedSpeedKph: 0, gear: 0, parkingBrake: true, paused: true
                    }, nowMs);
                    if (probe && probe.lateralErrorM <= 150) farFromRoute = false;
                }
                if (farFromRoute) {
                    requestRoute(true, 'position_jump', { autoStartGuidance: true });
                }
            }
            stepGuidance();
        }
    }

    function renderResultList(items) {
        const container = $('nav-search-results');
        if (!container) return;
        container.replaceChildren();
        if (!items || items.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'nav-poi-notice';
            empty.textContent = '검색 결과가 없습니다.';
            container.append(empty);
            return;
        }
        for (const item of items) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'nav-result-item';
            const cat = window.NavPoi.CATEGORIES[item.kind] || { short: item.kind, color: '#94a3b8' };
            const badge = document.createElement('span');
            badge.className = 'nav-result-badge';
            badge.style.background = cat.color;
            badge.textContent = cat.short;
            const title = document.createElement('span');
            title.textContent = item.city && item.kind !== 'city' ? `${item.name} · ${item.city}` : `${item.name}${item.country ? ' · ' + item.country : ''}`;
            const dist = document.createElement('span');
            dist.className = 'nav-result-dist';
            dist.textContent = item.distanceM != null ? window.NavGuidance.formatDist(item.distanceM) : '';
            btn.append(badge, title, dist);
            btn.addEventListener('click', () => {
                clickCandidate = { x: item.x, z: item.z, label: item.city && item.kind !== 'city' ? `${item.name} (${item.city})` : item.name, kind: item.kind };
                $('nav-click-label').textContent = clickCandidate.label;
                $('nav-click-bar').hidden = false;
                if (map && projector) {
                    tracking = false;
                    resumeAt = 0;
                    updateTrackButtonLabel();
                    map.getView().setCenter(projector.project(item.x, item.z));
                }
            });
            container.append(btn);
        }
    }

    function refreshSearchResults() {
        const input = $('nav-search-input');
        if (!input || !poiIndex) return;
        const q = input.value.trim();
        if (!q) {
            $('nav-search-results').replaceChildren();
            return;
        }
        renderResultList(window.NavPoi.search(poiIndex, q, { origin: lastPosition, limit: 20 }));
    }

    function buildPoiFilterChips() {
        const host = $('nav-poi-filters');
        if (!host) return;
        host.replaceChildren();
        for (const kind of ['city', 'company', 'fuel', 'rest', 'service', 'garage', 'ferry', 'train']) {
            const cat = window.NavPoi.CATEGORIES[kind];
            const label = document.createElement('label');
            label.className = 'nav-poi-chip';
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.checked = Boolean(poiFilters[kind]);
            input.addEventListener('change', () => {
                poiFilters[kind] = input.checked;
                savePoiFilters();
                refreshPoiLayer();
            });
            const dot = document.createElement('span');
            dot.style.cssText = `width:8px;height:8px;border-radius:50%;background:${cat.color};display:inline-block;`;
            label.append(input, dot, document.createTextNode(cat.label));
            host.append(label);
        }
    }

    function refreshMapManagement() {
        const box = $('map-manage-status');
        if (!box) return;
        fetch('/api/maps/status')
            .then(r => r.ok ? r.json() : null)
            .then(data => {
                if (!data) { box.textContent = '지도 상태 API를 사용할 수 없습니다.'; return; }
                const job = data.job || {};
                const running = job.state === 'running';
                $('map-manage-progress').value = job.percent || 0;
                $('map-manage-job-text').textContent = job.state === 'idle'
                    ? '대기 중'
                    : `${job.state.toUpperCase()} · ${job.percent || 0}% · ${job.message || ''}${job.error ? ' (' + job.error + ')' : ''}`;
                $('map-manage-cancel').disabled = !running;

                const isLoopback = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
                box.replaceChildren();
                for (const g of data.games || []) {
                    const card = document.createElement('div');
                    card.className = 'map-manage-card';
                    const title = document.createElement('strong');
                    title.textContent = `${g.game} · ${g.installed ? '설치됨 ' + (g.gameVersion || '') + ' (DLC ' + g.dlcCount + '개)' : '미설치'}`;
                    const info = document.createElement('div');
                    if (g.hasGenerated) {
                        const dt = (g.generated.generatedAtUtc || '').slice(0, 10);
                        const st = g.generated.stats || {};
                        info.textContent = `생성 지도: ${g.generated.gameVersion || '?'} (${dt}) · 도시 ${st.cities || 0} / 회사 ${st.companies || 0} / 시설 ${st.pois || 0}${g.needsUpdate ? ' · 업데이트 권장' : ''}`;
                    } else if (g.builtin?.available === false) {
                        info.textContent = '지도 없음 (내장 지도 미포함) · 아래 버튼으로 최신 지도를 생성하세요.';
                    } else {
                        info.textContent = `내장 지도 폴백: ${g.builtin?.gameVersion || '미기록'}`;
                    }
                    const actions = document.createElement('div');
                    actions.className = 'settings-actions';
                    const genBtn = document.createElement('button');
                    genBtn.type = 'button'; genBtn.className = 'btn-settings';
                    genBtn.textContent = g.hasGenerated ? '지도 업데이트' : '최신 지도 생성';
                    genBtn.disabled = !isLoopback || !g.installed || !data.generatorAvailable || running;
                    genBtn.addEventListener('click', () => {
                        fetch(`/api/maps/generate?game=${g.game}&maxZoom=5`, { method: 'POST' })
                            .then(() => refreshMapManagement());
                    });
                    const resBtn = document.createElement('button');
                    resBtn.type = 'button'; resBtn.className = 'btn-settings';
                    resBtn.textContent = '이전 지도 복구';
                    resBtn.disabled = !isLoopback || !g.hasBackup || running;
                    resBtn.addEventListener('click', () => {
                        if (!confirm(`${g.game} 백업 지도로 복구할까요?`)) return;
                        fetch(`/api/maps/restore?game=${g.game}`, { method: 'POST' })
                            .then(() => { refreshMapManagement(); if (selected === g.game) select(g.game); });
                    });
                    actions.append(genBtn, resBtn);
                    card.append(title, info, actions);
                    box.append(card);
                }
                if (running && !mapPollTimer) {
                    mapPollTimer = setTimeout(() => { mapPollTimer = null; refreshMapManagement(); }, 1000);
                } else if (!running && job.state === 'completed' && selected === job.game) {
                    select(selected);
                }
            })
            .catch(() => { box.textContent = '지도 상태를 불러오지 못했습니다.'; });
    }

    // ── NAV Diagnostic Logs & Offline Replay ─────────────────────────
    function refreshDiagStatus() {
        const statusEl = $('nav-diag-status');
        const listEl = $('nav-diag-sessions');
        const toggleEl = $('nav-diag-enabled');
        if (!statusEl) return;
        const isLoopback = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
        if (toggleEl) toggleEl.disabled = !isLoopback;
        const openBtn = $('nav-diag-open-folder');
        if (openBtn) openBtn.disabled = !isLoopback;

        fetch('/api/nav/logs/status')
            .then(r => r.ok ? r.json() : null)
            .then(st => {
                if (!st) { statusEl.textContent = '진단 로그 API를 사용할 수 없습니다.'; return; }
                if (toggleEl) toggleEl.checked = Boolean(st.enabled);
                const mb = (Number(st.totalBytes || 0) / (1024 * 1024)).toFixed(2);
                const maxMb = Math.round(Number(st.maxTotalBytes || 104857600) / (1024 * 1024));
                statusEl.textContent = `파일 ${st.fileCount || 0}개 · ${mb} MB / ${maxMb} MB · 최근 ${st.retentionDays || 14}일 보관 · 드롭 ${st.droppedCount || 0}건`;
                if (listEl) {
                    listEl.replaceChildren();
                    for (const s of st.sessions || []) {
                        const kb = (Number(s.sizeBytes || 0) / 1024).toFixed(1);
                        listEl.append(new Option(`${s.date} · ${s.fileName} (${kb} KB)`, s.relativePath));
                    }
                    const loadBtn = $('nav-diag-load-session');
                    if (loadBtn) loadBtn.disabled = !listEl.options.length;
                }
            })
            .catch(() => { statusEl.textContent = '진단 로그 상태를 불러오지 못했습니다.'; });
    }

    function formatReplayClock(offsetMs) {
        const totalSec = Math.max(0, Math.floor(offsetMs / 1000));
        const m = Math.floor(totalSec / 60);
        const s = totalSec % 60;
        return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }

    function updateReplayBar(st) {
        const bar = $('nav-replay-bar');
        if (!bar) return;
        if (!st || !st.active) {
            bar.hidden = true;
            return;
        }
        bar.hidden = false;
        const lbl = $('nav-replay-label');
        if (lbl) lbl.textContent = `재현 · ${replayLabel || st.sessionId || st.game} (${st.index + 1}/${st.total})`;
        const playBtn = $('nav-replay-play');
        if (playBtn) playBtn.textContent = st.playing ? '일시정지' : '재생';
        const seek = $('nav-replay-seek');
        if (seek) {
            seek.max = String(Math.max(0, st.total - 1));
            seek.value = String(st.index);
        }
        const timeEl = $('nav-replay-time');
        if (timeEl) {
            timeEl.textContent = `${formatReplayClock(st.currentMs - st.startMs)} / ${formatReplayClock(st.durationMs)}`;
        }
    }

    function renderReplayEvents(parsed) {
        const box = $('nav-diag-events');
        if (!box) return;
        box.replaceChildren();
        if (!parsed || !parsed.events.length) {
            box.textContent = '기록된 주요 이벤트가 없습니다.';
            return;
        }
        for (const ev of parsed.events.slice(0, 100)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'nav-diag-event-item';
            const off = Number.isFinite(ev.ms) ? formatReplayClock(ev.ms - parsed.startMs) : '--:--';
            const detail = ev.label || ev.state || ev.cause || ev.reason || ev.message || (ev.ok === true ? '성공' : ev.ok === false ? '실패' : '');
            btn.textContent = `[${off}] ${ev.type}${detail ? ' · ' + detail : ''}`;
            btn.addEventListener('click', () => {
                if (replayPlayer && Number.isFinite(ev.ms)) {
                    replayPlayer.seekToMs(ev.ms);
                }
            });
            box.append(btn);
        }
    }

    function loadReplayText(text, label) {
        if (!window.NavReplay) return false;
        const parsed = window.NavReplay.parseJsonl(text);
        if (!parsed.driveFrames.length) {
            const statusEl = $('nav-diag-status');
            if (statusEl) statusEl.textContent = `재현 가능한 주행(drive) 프레임이 없습니다. (손상 라인 ${parsed.malformedLines}개)`;
            return false;
        }
        if (replayPlayer) replayPlayer.stop();
        replaySession = parsed;
        replayLabel = label || parsed.sessionId || parsed.game;
        renderReplayEvents(parsed);

        replayPlayer = window.NavReplay.createPlayer(parsed, {
            onFrame: frame => {
                if (typeof window.updateUI === 'function') window.updateUI(frame);
            },
            onEvent: ev => {
                if (typeof showToast === 'function' && (ev.type === 'off_route' || ev.type === 'reroute' || ev.type === 'arrived' || ev.type === 'error')) {
                    const msg = ev.label || ev.cause || ev.message || ev.type;
                    showToast(`[재현 ${ev.type}] ${msg}`, ev.type === 'error' ? '#ef4444' : '#3b82f6');
                }
            },
            onStateChange: st => updateReplayBar(st),
            onStop: () => {
                replayPlayer = null;
                isCurrentFrameReplaying = false;
                updateReplayBar(null);
                if (typeof window.restoreLiveUI === 'function') window.restoreLiveUI();
            }
        });
        replayPlayer.seek(0);
        updateReplayBar(replayPlayer.getState());
        return true;
    }

    function init() {
        $('map-track-btn').addEventListener('click', () => {
            if (tracking && Date.now() < resumeAt) {
                resumeAt = 0;
            } else {
                tracking = !tracking;
                resumeAt = 0;
            }
            sendNavLogEvent('tracking', { tracking });
            updateTrackButtonLabel();
            render();
        });
        for (const [id, delta] of [['map-zoom-in', 1], ['map-zoom-out', -1]]) {
            $(id).addEventListener('click', () => {
                if (!map || !projector) return;
                manualZoomUntil = Date.now() + 12000;
                const view = map.getView();
                view.setZoom(clampZoom(Math.round(view.getZoom()) + delta));
            });
        }
        $('map-clear-trail').addEventListener('click', () => { segments = [[]]; nextPoint = 0; trailDirty = true; render(); });

        // NAV 3: Drawer, search, nearest, filters, click bar
        $('nav-drawer-toggle').addEventListener('click', () => {
            const drawer = $('nav-drawer');
            const open = drawer.hidden;
            drawer.hidden = !open;
            $('nav-drawer-toggle').setAttribute('aria-expanded', String(open));
            if (map) map.updateSize();
        });
        $('nav-search-input').addEventListener('input', refreshSearchResults);
        $('nav-search-clear').addEventListener('click', () => { $('nav-search-input').value = ''; $('nav-search-results').replaceChildren(); });
        document.querySelectorAll('.nav-near-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                if (!poiIndex || !lastPosition) {
                    $('nav-search-results').textContent = '트럭 현재 위치 수신 후 가까운 시설을 검색할 수 있습니다.';
                    return;
                }
                renderResultList(window.NavPoi.nearest(poiIndex, btn.dataset.near, lastPosition, 8));
            });
        });
        buildPoiFilterChips();

        $('nav-click-dest').addEventListener('click', () => {
            if (!clickCandidate) return;
            destination = { ...clickCandidate, source: 'manual' };
            guidanceUserPaused = false;
            $('nav-click-bar').hidden = true;
            drawPins();
            renderWaypointsList();
            updateNavStatusBar('ready');
            requestRoute(false, '', { autoStartGuidance: true });
        });
        $('nav-click-wp').addEventListener('click', () => {
            if (!clickCandidate) return;
            waypoints.push({ ...clickCandidate });
            $('nav-click-bar').hidden = true;
            drawPins();
            renderWaypointsList();
            if (destination) requestRoute();
        });
        $('nav-click-pan').addEventListener('click', () => {
            if (!clickCandidate || !map || !projector) return;
            tracking = false;
            resumeAt = 0;
            updateTrackButtonLabel();
            map.getView().setCenter(projector.project(clickCandidate.x, clickCandidate.z));
        });
        $('nav-click-close').addEventListener('click', () => { $('nav-click-bar').hidden = true; });

        const returnToCargo = () => {
            if (!lastCargoMatch) return;
            applyCargoDestination(lastCargoMatch, lastCargoKey || makeCargoKey(lastJob));
        };
        $('nav-cargo-go').addEventListener('click', returnToCargo);
        const cargoReturnBtn = $('nav-cargo-return');
        if (cargoReturnBtn) cargoReturnBtn.addEventListener('click', returnToCargo);
        const autoCargo = $('nav-auto-cargo');
        if (autoCargo) {
            try { autoCargo.checked = localStorage.getItem(AUTO_CARGO_KEY) !== '0'; } catch { autoCargo.checked = true; }
            autoCargo.addEventListener('change', () => {
                try { localStorage.setItem(AUTO_CARGO_KEY, autoCargo.checked ? '1' : '0'); } catch { }
                if (autoCargo.checked) syncCargoState();
            });
        }

        // NAV 4 & 5: Route mode, clear, guidance pause/resume toggle
        $('nav-route-mode').addEventListener('change', () => { if (destination) requestRoute(); });
        $('nav-route-clear').addEventListener('click', () => clearRoute(true, 'manual_clear'));
        $('nav-guide-toggle').addEventListener('click', () => {
            if (!activeRoute) return;
            if (guidanceActive) {
                guidanceActive = false;
                guidanceUserPaused = true;
                updateGuideButtonLabel();
                updateNavStatusBar('paused');
                sendNavLogEvent('guidance', { status: 'stopped', reason: 'user_pause', destination: destination?.label || '' });
                $('nav-turn-banner').hidden = true;
                renderLaneStrip(null);
                drawRoutePolyline(activeRoute.polyline);
                dispatchGuidance({
                    status: 'ready',
                    pausedByUser: true,
                    destinationSource: destination?.source || 'manual',
                    remainingM: activeRoute.totalDistanceM,
                    remainingSec: activeRoute.totalTimeSec,
                    remainingRealSec: activeRoute.realTimeSec || 0,
                    scaleLabel: activeRoute.scaleLabel || '',
                    ferryCount: activeRoute.ferryCount || 0,
                    trainCount: activeRoute.trainCount || 0,
                    destinationLabel: destination?.label || ''
                });
            } else {
                guidanceActive = true;
                guidanceUserPaused = false;
                arrivalNotified = false;
                lastLoggedManeuverKey = '';
                lastLoggedOffRoute = false;
                lastPassedWaypointCount = 0;
                lastPassedWaypointIndices = [];
                tracker = createGuidanceTracker(activeRoute);
                updateGuideButtonLabel();
                updateNavStatusBar('guiding');
                sendNavLogEvent('guidance', { status: 'started', reason: 'user_resume', destination: destination?.label || '' });
                stepGuidance();
            }
        });

        // NAV 2: Map management inside settings dialog
        $('map-manage-details').addEventListener('toggle', ev => { if (ev.target.open) refreshMapManagement(); });
        $('map-manage-cancel').addEventListener('click', () => fetch('/api/maps/cancel', { method: 'POST' }).then(() => refreshMapManagement()));

        // NAV Diagnostic logs & offline replay inside settings dialog
        const diagDetails = $('nav-diag-details');
        if (diagDetails) {
            diagDetails.addEventListener('toggle', ev => { if (ev.target.open) refreshDiagStatus(); });
        }
        const diagToggle = $('nav-diag-enabled');
        if (diagToggle) {
            diagToggle.addEventListener('change', () => {
                fetch('/api/nav/logs/config', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ enabled: diagToggle.checked })
                }).then(() => refreshDiagStatus()).catch(() => refreshDiagStatus());
            });
        }
        const openFolderBtn = $('nav-diag-open-folder');
        if (openFolderBtn) {
            openFolderBtn.addEventListener('click', () => {
                fetch('/api/nav/logs/open-folder', { method: 'POST' }).catch(() => { });
            });
        }
        const exportZipBtn = $('nav-diag-export-zip');
        if (exportZipBtn) {
            exportZipBtn.addEventListener('click', () => {
                window.location.href = '/api/nav/logs/export.zip';
            });
        }
        const loadSessionBtn = $('nav-diag-load-session');
        if (loadSessionBtn) {
            loadSessionBtn.addEventListener('click', () => {
                const file = $('nav-diag-sessions')?.value;
                if (!file) return;
                fetch(`/api/nav/logs/session?file=${encodeURIComponent(file)}`)
                    .then(r => r.ok ? r.text() : null)
                    .then(text => {
                        if (text && loadReplayText(text, file)) {
                            const dlg = $('settings-modal');
                            if (dlg && dlg.open) dlg.close();
                        }
                    });
            });
        }
        const fileInput = $('nav-diag-file');
        if (fileInput) {
            fileInput.addEventListener('change', async () => {
                const file = fileInput.files && fileInput.files[0];
                fileInput.value = '';
                if (!file) return;
                const text = await file.text();
                if (loadReplayText(text, file.name)) {
                    const dlg = $('settings-modal');
                    if (dlg && dlg.open) dlg.close();
                }
            });
        }
        const replayPlayBtn = $('nav-replay-play');
        if (replayPlayBtn) {
            replayPlayBtn.addEventListener('click', () => {
                if (!replayPlayer) return;
                if (replayPlayer.getState().playing) replayPlayer.pause();
                else replayPlayer.play();
            });
        }
        const replayStopBtn = $('nav-replay-stop');
        if (replayStopBtn) {
            replayStopBtn.addEventListener('click', () => { if (replayPlayer) replayPlayer.stop(); });
        }
        const replaySpeedSel = $('nav-replay-speed');
        if (replaySpeedSel) {
            replaySpeedSel.addEventListener('change', () => {
                if (replayPlayer) replayPlayer.setSpeed(Number(replaySpeedSel.value));
            });
        }
        const replaySeek = $('nav-replay-seek');
        if (replaySeek) {
            replaySeek.addEventListener('input', () => {
                if (replayPlayer) replayPlayer.seek(Number(replaySeek.value));
            });
        }

        const resize = () => { if (options().visible && map) { map.updateSize(); render(); } };
        new ResizeObserver(resize).observe($('ets2map'));
        document.addEventListener('dashboardlayout', () => { autoZoomBand = null; resize(); });
        select(null);
    }

    window.DashboardNavigation = {
        init, update, select, requestRoute, clearRoute,
        isReplaying, loadReplayText,
        getState: () => ({
            selected, meta, poiIndex, destination, waypoints, activeRoute,
            guidanceActive, guidanceUserPaused, tracking, resumeAt,
            lastCargoMatch, appliedCargoKey,
            lastRerouteAtMs, lastReroutePos, consecutiveSameReroutes,
            lastGuidance: lastGuidanceDispatch,
            replay: replayPlayer ? replayPlayer.getState() : null
        })
    };
})();
