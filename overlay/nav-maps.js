(() => {
    'use strict';

    const $ = id => document.getElementById(id);
    const overview = 'nav';
    const driving = 'nav-drive';
    const target = id => id === overview ? 'ets2map' : 'drive-map';
    const options = id => DashboardLayout.options(id);

    function pointStyle(color, label, size, radius) {
        return new ol.style.Style({
            image: new ol.style.Circle({
                radius, fill: new ol.style.Fill({ color }),
                stroke: new ol.style.Stroke({ color: '#0f172a', width: 2 })
            }),
            text: label ? new ol.style.Text({
                text: label, font: 'bold ' + size + 'px sans-serif', offsetY: -radius - size,
                fill: new ol.style.Fill({ color: '#fff' }),
                stroke: new ol.style.Stroke({ color: '#0f172a', width: 3 })
            }) : undefined
        });
    }

    function routeStyle(color, width, transfer) {
        const stroke = new ol.style.Stroke({ color, width, lineDash: transfer ? [10, 8] : undefined });
        const casing = new ol.style.Stroke({ color: '#152034', width: width + 3, lineDash: transfer ? [10, 8] : undefined });
        return [new ol.style.Style({ stroke: casing }), new ol.style.Style({ stroke })];
    }

    // The arrival vertex carries the segment's transfer flag, including at a split.
    function routeLines(points, poly, start, end, split, passed) {
        const lines = [[], []];
        let previous = passed ? points[start] : split;
        let line;
        for (let i = start + 1; i <= end; i++) {
            const type = poly[i][2] > 0 ? 1 : 0;
            if (!line || type !== (poly[i - 1][2] > 0 ? 1 : 0)) {
                line = [previous];
                lines[type].push(line);
            }
            previous = passed && i === end ? split : points[i];
            line.push(previous);
        }
        return lines;
    }

    function speedBand(speed, previous) {
        if (speed >= 88 || (previous === 2 && speed > 78)) return 2;
        if (speed >= 48 || (previous > 0 && speed > 38)) return 1;
        return 0;
    }

    function create({ game, projector, tileUrlBase, onClick, onTracking }) {
        const { width, height, maxZoom, minZoom, tileSize, format, project } = projector;
        const extent = [0, 0, width, height];
        const projection = new ol.proj.Projection({ code: 'dashboard-' + game, units: 'pixels', extent });
        const resolutions = Array.from({ length: maxZoom + 1 }, (_, i) => 2 ** (maxZoom - i));
        const grid = new ol.tilegrid.TileGrid({
            extent, origin: [0, height], tileSize: [tileSize, tileSize], resolutions
        });
        const tiles = new ol.source.XYZ({ projection, tileGrid: grid, wrapX: false, url: tileUrlBase + '/' + format });
        const sources = {};
        for (const key of ['route', 'pins', 'poi', 'vehicle', 'trail']) {
            sources[key] = new ol.source.Vector({ wrapX: false });
        }
        const marker = new ol.Feature();
        const trail = new ol.Feature({ geometry: new ol.geom.MultiLineString([]) });
        sources.vehicle.addFeature(marker);
        sources.trail.addFeature(trail);
        const paths = ['passed', 'passedTransfer', 'remaining', 'transfer'].map(kind =>
            new ol.Feature({ kind, geometry: new ol.geom.MultiLineString([]) }));
        sources.route.addFeatures(paths);

        const views = new Map();
        let poly, points, progress, fitGeometry, position, heading, speed;
        let drawnProgress;
        let origin, destination, waypoints, poiIndex, filters;

        function updatePins() {
            sources.pins.clear();
            const coordinates = points ? points.slice() : [];
            function pin(point, label, color) {
                if (!point) return;
                const coord = project(point.x, point.z);
                coordinates.push(coord);
                sources.pins.addFeature(new ol.Feature({ geometry: new ol.geom.Point(coord), label, color }));
            }
            pin(origin, '출발', '#10b981');
            waypoints?.forEach((wp, i) => pin(wp, '경유 ' + (i + 1), '#f59e0b'));
            pin(destination, destination?.label || '목적지', '#ef4444');
            fitGeometry = coordinates.length > 1 ? new ol.geom.LineString(coordinates) : null;
            for (const state of views.values()) state.fitKey = null;
        }

        function updateRoute(route, guidance) {
            if (poly !== route?.polyline) {
                poly = route?.polyline;
                points = poly?.map(v => project(v[0], v[1]));
                drawnProgress = undefined;
                updatePins();
            }
            progress = guidance;
            drawProgress();
        }

        function drawProgress() {
            if (!views.size || drawnProgress === progress) return;
            drawnProgress = progress;
            const guidance = progress;
            const end = points?.length - 1;
            const index = guidance?.status === 'arrived' ? end : guidance?.segmentIndex ?? 0;
            const split = guidance?.projectedPoint && index < end ? project(...guidance.projectedPoint) : points?.[index];
            const passed = index > 0 || guidance?.projectedPoint ? routeLines(points, poly, 0, Math.min(end, index + 1), split, true) : [[], []];
            const remaining = index < end ? routeLines(points, poly, index, end, split, false) : [[], []];
            [...passed, ...remaining].forEach((lines, i) => paths[i].getGeometry().setCoordinates(lines));
        }

        function updatePoi() {
            sources.poi.clear();
            if (!poiIndex || !views.size) return;
            sources.poi.addFeatures(poiIndex.items.filter(item => filters[item.kind]).map(item =>
                new ol.Feature({ geometry: new ol.geom.Point(project(item.x, item.z)), poiItem: item })));
        }

        function makeView(id) {
            const state = { id, tracking: true, resumeAt: 0, manualUntil: 0, band: null, zoomAt: 0 };
            const view = new ol.View({
                projection, extent, center: [width / 2, height / 2],
                resolutions: [...resolutions, 0.5, 0.25], minZoom, zoom: Math.max(minZoom, maxZoom - 2)
            });
            const layer = (key, style) => new ol.layer.Vector({ source: sources[key], style });
            const styles = new WeakMap();
            const poi = layer('poi', feature => {
                const item = feature.get('poiItem');
                const city = item.kind === 'city';
                if (city ? !state.opts.cities : !state.opts.facilities) return null;
                const zoom = maxZoom - Math.log2(view.getResolution());
                if (zoom < 2 && !city && item.kind !== 'ferry' && item.kind !== 'train') return null;
                const showLabel = city || zoom >= 3;
                const cached = styles.get(feature);
                if (cached?.showLabel === showLabel && cached.size === state.opts.guideSize) return cached.style;
                const color = NavPoi.CATEGORIES[item.kind]?.color || '#94a3b8';
                const style = pointStyle(color, showLabel ? item.name : '', state.opts.guideSize, city ? 5 : 4);
                styles.set(feature, { showLabel, size: state.opts.guideSize, style });
                return style;
            });
            const pins = layer('pins', feature => {
                const cached = styles.get(feature);
                if (cached?.size === state.opts.guideSize) return cached.style;
                const style = pointStyle(feature.get('color'), feature.get('label'), state.opts.guideSize, 7);
                styles.set(feature, { size: state.opts.guideSize, style });
                return style;
            });
            const route = layer('route', feature => state.routeStyles[feature.get('kind')]);
            const trace = layer('trail', new ol.style.Style({ stroke: new ol.style.Stroke({ color: '#38bdf8', width: 3 }) }));
            const icon = new ol.style.Icon({
                anchor: [0.5, 39], anchorXUnits: 'fraction', anchorYUnits: 'pixels',
                rotateWithView: true, src: '/map/img/player_proportions.png'
            });
            const vehicle = layer('vehicle', new ol.style.Style({ image: icon }));
            const map = new ol.Map({
                controls: [], view,
                interactions: ol.interaction.defaults({ altShiftDragRotate: false, pinchRotate: false, mouseWheelZoom: false }),
                layers: [new ol.layer.Tile({ extent, source: tiles }), trace, route, poi, pins, vehicle]
            });
            Object.assign(state, { map, view, icon, trace, route, pins, poi, vehicle });
            const viewport = map.getViewport();
            map.on('pointerdrag', () => {
                state.dragging = true;
                pause(state);
            });
            map.on('pointerup', () => {
                if (!state.dragging) return;
                state.dragging = false;
                pause(state);
            });
            viewport.addEventListener('wheel', event => {
                if (!event.deltaY) return;
                event.preventDefault();
                pause(state, true);
                // The bundled OpenLayers version listens for the legacy mousewheel event.
                if (Date.now() - state.wheelAt < 80) return;
                state.wheelAt = Date.now();
                const pixel = map.getEventPixel(event);
                const anchor = map.getCoordinateFromPixel(pixel);
                setZoom(state, Math.round(maxZoom - Math.log2(view.getResolution())) - Math.sign(event.deltaY));
                if (anchor) view.centerOn(anchor, map.getSize(), pixel);
            }, { passive: false });
            viewport.addEventListener('touchstart', event => {
                if (event.touches.length < 2) return;
                state.pinching = true;
                pause(state, true);
            }, { passive: true });
            const finishPinch = event => {
                if (!state.pinching || event.touches.length >= 2) return;
                state.pinching = false;
                pause(state, true);
            };
            viewport.addEventListener('touchend', finishPinch);
            viewport.addEventListener('touchcancel', finishPinch);
            map.on('singleclick', evt => {
                const item = map.forEachFeatureAtPixel(evt.pixel, feature => feature.get('poiItem') || null);
                onClick(id, item || projector.unproject(...evt.coordinate));
            });
            view.on('change:resolution', () => poi.changed());
            return state;
        }

        function pause(state, zoom = false) {
            const now = Date.now();
            if (state.tracking) state.resumeAt = now + 6000;
            if (zoom) {
                state.manualUntil = now + 12000;
                state.forceFit = false;
            }
            state.fitKey = null;
            updateTrackLabel(state);
            scheduleResume(state);
        }

        function scheduleResume(state) {
            clearTimeout(state.timer);
            if (!state.tracking || state.dragging || state.pinching) return;
            const now = Date.now();
            const next = [state.resumeAt, state.manualUntil].find(time => time > now);
            if (!next) return;
            state.timer = setTimeout(() => {
                follow(state);
                scheduleResume(state);
            }, next - now);
        }

        function updateTrackLabel(state) {
            const prefix = state.id === overview ? 'map' : 'drive';
            const button = $(prefix + '-track-btn');
            const paused = state.dragging || state.pinching || Date.now() < state.resumeAt;
            const route = state.id === overview && (state.opts.autoZoom || state.forceFit) && fitGeometry;
            const resume = $(prefix + '-resume');
            resume.hidden = Boolean(state.tracking && !paused && !state.vehicleOnly &&
                (!state.opts.autoZoom || Date.now() >= state.manualUntil));
            const title = route ? '전체 경로 복귀' : '차량 위치 복귀';
            if (resume.title !== title) {
                resume.title = title;
                resume.setAttribute('aria-label', title);
            }
            const label = !state.tracking ? '따라가기 해제' : paused ? '따라가기 일시정지' : '차량 따라가기';
            if (button.textContent !== label) {
                button.textContent = label;
                button.setAttribute('aria-pressed', String(state.tracking && !paused));
            }
        }

        function applySettings(state) {
            const settings = options(state.id);
            const panel = $('panel-' + state.id);
            const size = Math.min(panel.clientWidth, panel.clientHeight);
            const opts = {
                ...settings,
                guideSize: Math.min(settings.guideSize, Math.max(10, Math.round(size / 16))),
                markerSize: Math.min(settings.markerSize, Math.max(18, Math.round(size / 7))),
                routeWidth: Math.min(settings.routeWidth, Math.max(2, Math.round(size / 40)))
            };
            const prev = state.opts;
            state.opts = opts;
            if (prev?.trail !== opts.trail) state.trace.setVisible(state.id === overview && opts.trail);
            if (prev?.routeColor !== opts.routeColor || prev?.routeWidth !== opts.routeWidth) {
                const w = opts.routeWidth;
                state.routeStyles = {
                    passed: routeStyle('#8793a5', w, false), passedTransfer: routeStyle('#8793a5', w, true),
                    remaining: routeStyle(opts.routeColor, w, false), transfer: routeStyle('#2dd4bf', w, true)
                };
                state.route.changed();
            }
            if (prev?.markerSize !== opts.markerSize) {
                state.icon.setScale(opts.markerSize / 78);
                state.vehicle.changed();
            }
            if (prev?.cities !== opts.cities || prev?.facilities !== opts.facilities || prev?.guideSize !== opts.guideSize) {
                state.poi.changed();
                state.pins.changed();
            }
            if (prev?.mapZoom !== opts.mapZoom || prev?.autoZoom !== opts.autoZoom) {
                if (prev?.autoZoom !== opts.autoZoom) {
                    state.manualUntil = 0;
                    state.forceFit = state.vehicleOnly = false;
                } else if (state.id === overview) {
                    state.manualUntil = Date.now() + 12000;
                }
                state.band = null;
                setZoom(state, baseZoom(state) + opts.mapZoom);
                scheduleResume(state);
            }
            if (prev?.heading !== opts.heading) {
                state.view.setRotation(opts.heading ? heading || 0 : 0);
                state.fitKey = null;
            }
        }

        function baseZoom(state) {
            return state.id === overview ? maxZoom - 2 : maxZoom;
        }

        function setZoom(state, zoom) {
            state.view.setZoom(Math.max(minZoom, Math.min(maxZoom + 2, zoom)));
        }

        function fit(state, size) {
            if (!fitGeometry || !size || size[0] < 50 || size[1] < 50) return;
            const key = size.join('/') + '/' + state.view.getRotation();
            if (state.fitKey === key) return;
            state.fitKey = key;
            const pad = Math.min(44, size[0] / 5, size[1] / 5);
            state.view.fit(fitGeometry, size, { padding: [pad, pad, pad, pad], maxZoom: maxZoom + 2 });
        }

        function follow(state) {
            const { view, map, opts } = state;
            const now = Date.now();
            updateTrackLabel(state);
            if (!position || !state.tracking || state.dragging || state.pinching || now < state.resumeAt) return;
            const size = map.getSize();
            if (!size || !size[0] || !size[1]) return;
            const auto = opts.autoZoom && now >= state.manualUntil;
            if (opts.heading) view.setRotation(heading);
            if (state.id === overview && fitGeometry && !state.vehicleOnly && (auto || state.forceFit)) {
                fit(state, size);
                return;
            }
            if (state.id === driving && auto) {
                const distance = progress?.nextManeuverWorldDistM;
                const near = progress?.nextManeuver && !['arrive', 'waypoint', 'ferry', 'train'].includes(progress.nextManeuver.type)
                    && Number.isFinite(distance) && distance < (state.near ? 105 : 75);
                const band = speedBand(speed, state.band);
                const highway = progress?.roadClass === 2;
                if (state.band === null || Boolean(near) !== state.near ||
                    (state.highway !== highway && !state.hasProgress && progress) ||
                    (now - state.zoomAt >= 3000 && (state.band !== band || state.highway !== highway))) {
                    state.band = band;
                    state.near = Boolean(near);
                    state.highway = highway;
                    state.zoomAt = now;
                    setZoom(state, maxZoom + opts.mapZoom + (near ? 2 : highway || band === 2 ? 0 : 1));
                }
                state.hasProgress = Boolean(progress);
            }
            if (state.id === driving) view.centerOn(position, size, [size[0] / 2, size[1] * 0.74]);
            else view.setCenter(position);
        }

        function detach(state) {
            clearTimeout(state.timer);
            state.map.setTarget(null);
            // OpenLayers 3 keeps source change listeners even after a layer is removed.
            state.map.getLayers().forEach(layer => layer.setSource(null));
            state.map.getLayers().clear();
            state.map.getInteractions().clear();
            views.delete(state.id);
        }

        function syncLayout() {
            const wasEmpty = !views.size;
            for (const id of [overview, driving]) {
                let state = views.get(id);
                if (!options(id).visible) {
                    if (state) detach(state);
                    continue;
                }
                if (!state) {
                    state = makeView(id);
                    views.set(id, state);
                    applySettings(state);
                    state.map.setTarget(target(id));
                } else applySettings(state);
                state.map.updateSize();
                follow(state);
            }
            if (wasEmpty && views.size) {
                updatePoi();
                drawProgress();
            }
            if (!views.size) sources.poi.clear();
        }

        function render(pos, speedKph) {
            position = pos ? project(pos.x, pos.z) : null;
            heading = (pos?.heading || 0) * Math.PI * 2;
            speed = speedKph;
            if (!views.size) return;
            if (!position) marker.setGeometry(undefined);
            else if (marker.getGeometry()) marker.getGeometry().setCoordinates(position);
            else marker.setGeometry(new ol.geom.Point(position));
            for (const state of views.values()) {
                state.icon.setRotation(-heading);
                follow(state);
            }
        }

        function pan(id, point) {
            const state = views.get(id);
            if (!state) return;
            state.tracking = false;
            state.resumeAt = 0;
            state.forceFit = false;
            clearTimeout(state.timer);
            state.view.setCenter(project(point.x, point.z));
            updateTrackLabel(state);
        }

        function track(id, enable = false) {
            const state = views.get(id);
            if (!state) return;
            const route = id === overview && state.opts.autoZoom && fitGeometry;
            const paused = Date.now() < state.resumeAt;
            state.vehicleOnly = !enable && route && state.tracking && !paused && !state.vehicleOnly;
            state.tracking = enable || !state.tracking || paused || state.vehicleOnly;
            state.forceFit = false;
            clearTimeout(state.timer);
            state.resumeAt = 0;
            state.manualUntil = 0;
            state.band = null;
            state.fitKey = null;
            if (!enable) onTracking(id, state.tracking);
            follow(state);
        }

        function zoom(id, delta) {
            const state = views.get(id);
            if (!state) return;
            const level = Math.max(minZoom, Math.min(maxZoom + 2,
                Math.round(maxZoom - Math.log2(state.view.getResolution())) + delta));
            state.forceFit = false;
            state.manualUntil = Date.now() + 12000;
            state.band = null;
            DashboardLayout.setMapZoom(id, Math.round(level - baseZoom(state)));
            setZoom(state, level);
            follow(state);
            scheduleResume(state);
        }

        return {
            syncLayout, render, track, pan, zoom, updateRoute,
            setPins(start, stops, end) {
                origin = start;
                waypoints = stops;
                destination = end;
                updatePins();
            },
            setPoi(index, enabled) {
                poiIndex = index;
                filters = enabled;
                updatePoi();
            },
            setTrail(segments) { trail.getGeometry().setCoordinates(segments); },
            fit() {
                const state = views.get(overview);
                if (!state || !fitGeometry) return;
                state.tracking = true;
                state.vehicleOnly = false;
                state.forceFit = !state.opts.autoZoom;
                clearTimeout(state.timer);
                state.resumeAt = 0;
                state.manualUntil = 0;
                state.fitKey = null;
                fit(state, state.map.getSize());
                updateTrackLabel(state);
            },
            resize(id) {
                const state = views.get(id);
                if (!state) return;
                applySettings(state);
                state.map.updateSize();
                follow(state);
            },
            dispose() {
                for (const state of views.values()) detach(state);
            },
            getState(id) {
                const state = views.get(id);
                if (!state) return null;
                const { view, map, tracking, resumeAt } = state;
                return { tracking, resumeAt, zoom: view.getZoom(), rotation: view.getRotation(),
                    center: view.getCenter(), size: map.getSize(), pixel: position && map.getPixelFromCoordinate(position) };
            }
        };
    }

    window.NavMaps = { create };
})();
