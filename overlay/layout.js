(() => {
    'use strict';

    const storageKey = 'ets-dashboard-layout-v1';
    const sizes = { wide: 12, landscape: 12, compact: 6, tabletPortrait: 8, portrait: 4 };
    const FONT_LIMITS = {
        title: { min: 10, max: 36, def: 14 },
        label: { min: 10, max: 32, def: 13 },
        value: { min: 10, max: 72, def: 15, largeDef: 28 },
        navGps: { min: 10, max: 32, def: 14 }
    };
    const desktopProfiles = {
        instruments: { cluster: [0, 0, 8, 7], fuel: [8, 0, 4, 4], controls: [8, 4, 4, 3], warnings: [0, 7, 12, 3] },
        navigation: { nav: [0, 0, 5, 10], 'nav-drive': [5, 0, 4, 10], speed: [9, 0, 3, 2], limit: [9, 2, 3, 2], 'nav-turn': [9, 4, 3, 2], 'nav-eta': [9, 6, 3, 2], 'nav-route': [9, 8, 3, 2] }
    };
    const legacy = [
        ['cluster', '주행 클러스터', [0, 0, 5, 6], 4, 5],
        ['damage', '파손도 및 운전 입력', [0, 6, 5, 4], 3, 4],
        ['nav', '전체 경로 지도', [5, 0, 4, 7], 3, 5],
        ['job', '운송 작업', [5, 7, 4, 3], 3, 3],
        ['lights', '자동차 조명', [9, 0, 3, 6], 3, 4],
        ['warnings', '시스템 경고', [9, 6, 3, 4], 3, 3]
    ];
    const WIDGET_CATEGORIES = [
        { key: 'driving', label: '주행 정보', ids: ['cluster', 'speed', 'rpm', 'gear', 'cruise', 'controls', 'retarder', 'clock'] },
        { key: 'navigation', label: '내비게이션', ids: ['nav', 'nav-drive', 'limit', 'remaining', 'eta', 'nav-turn', 'nav-eta', 'nav-route'] },
        { key: 'job', label: '운송 정보', ids: ['job', 'cargo', 'deadline', 'trailer-count', 'trailers', 'journal'] },
        { key: 'vehicle', label: '차량 상태', ids: ['damage', 'fuel', 'adblue', 'power', 'coolant', 'oil', 'battery', 'brakes', 'axles', 'truck'] },
        { key: 'alerts', label: '조명 및 경고', ids: ['lights', 'warnings', 'smart'] },
        { key: 'etc', label: '기타 위젯', ids: [] }
    ];
    const WIDGET_CATEGORY_MAP = new Map();
    for (const category of WIDGET_CATEGORIES) {
        for (const id of category.ids) WIDGET_CATEGORY_MAP.set(id, category.key);
    }
    const widgets = new Map();
    const $ = id => document.getElementById(id);
    const grid = document.querySelector('.dashboard-grid');
    const modal = $('settings-modal');
    let state;
    let editing = false;
    let viewport, columns, currentItems;
    let drag;
    let rendered;
    let rowStep, rowGap;
    let openDesignId = null;
    let activePreviewUpdater = null;
    let activeTab = 'profile';
    let widgetFilter = 'all';
    let settingsBody = null;
    let tabButtons = [];
    let tabPanels = [];
    let filterButtons = [];

    function defaultValueSize(widget) {
        return widget?.large ? FONT_LIMITS.value.largeDef : FONT_LIMITS.value.def;
    }

    const mapLimits = {
        mapZoom: { min: -5, max: 2, def: 0 },
        routeWidth: { min: 2, max: 12, def: 5 },
        markerSize: { min: 18, max: 64, def: 36 },
        guideSize: { min: 10, max: 28, def: 14 }
    };

    function defaultDesign(id, widget) {
        const base = {
            color: '',
            large: false,
            fontMode: 'auto',
            titleSize: FONT_LIMITS.title.def,
            labelSize: FONT_LIMITS.label.def,
            valueSize: defaultValueSize(widget)
        };
        if (widget.map) {
            Object.assign(base, {
                heading: id === 'nav-drive', autoZoom: true, trail: true,
                mapZoom: 0, routeColor: id === 'nav' ? '#a855f7' : '#38bdf8',
                routeWidth: 5, markerSize: 36, guideSize: 14,
                cities: true, facilities: true, showSpeed: true, showLimit: true
            });
        }
        if (id === 'nav') {
            base.navGpsVisible = true;
            base.navGpsMode = 'auto';
            base.navGpsSize = FONT_LIMITS.navGps.def;
        }
        return base;
    }

    function element(tag, text, className) {
        const node = document.createElement(tag);
        if (text) node.textContent = text;
        if (className) node.className = className;
        return node;
    }

    function register(id, title, options = {}) {
        const panel = options.panel || element('section', '', 'panel');
        if (!panel.id) panel.id = 'panel-' + id;
        let heading = panel.querySelector('.panel-title');
        if (!heading) {
            heading = element('h2', title, 'panel-title');
            panel.append(heading);
        }
        panel.classList.add('widget');
        const tools = element('div', '', 'widget-tools');
        const designBtn = element('button', '디자인', 'widget-design-btn');
        const move = element('button', '이동', 'widget-move');
        const resize = element('button', '↘', 'widget-resize');
        designBtn.type = move.type = resize.type = 'button';
        designBtn.setAttribute('aria-label', title + ' 디자인 설정');
        move.setAttribute('aria-label', title + ' 이동');
        resize.setAttribute('aria-label', title + ' 크기 변경');
        tools.append(designBtn, move);
        heading.prepend(tools);
        panel.append(resize);
        designBtn.addEventListener('click', () => openWidgetDesign(id));
        move.addEventListener('pointerdown', e => startDrag(e, id, false));
        resize.addEventListener('pointerdown', e => startDrag(e, id, true));
        move.addEventListener('keydown', e => moveByKey(e, id, false));
        resize.addEventListener('keydown', e => moveByKey(e, id, true));
        for (const handle of [move, resize]) {
            handle.addEventListener('pointermove', updateDrag);
            handle.addEventListener('pointerup', e => finishDrag(e, true));
            handle.addEventListener('pointercancel', e => finishDrag(e, false));
            handle.addEventListener('lostpointercapture', e => finishDrag(e, false));
        }
        widgets.set(id, { title, panel, heading, minW: 2, minH: 2, ...options });
        grid.append(panel);
        return panel;
    }

    function bounds(raw, widget, cols) {
        const int = (value, lo, hi, fallback = lo) => {
            const n = Number.isFinite(value) ? Math.round(value) : fallback;
            return Math.max(lo, Math.min(hi, n));
        };
        const w = int(raw.w, Math.min(cols, widget.minW), cols);
        const item = {
            id: raw.id, x: int(raw.x, 0, cols - w), y: int(raw.y, 0, 600), w,
            h: int(raw.h, widget.minH, 24), visible: raw.visible !== false,
            color: /^#[\da-f]{6}$/i.test(raw.color) ? raw.color : '',
            large: raw.large === true, mph: raw.mph === true,
            heading: raw.heading !== false, autoZoom: raw.autoZoom === true, trail: raw.trail !== false,
            fontMode: raw.fontMode === 'custom' ? 'custom' : 'auto',
            titleSize: int(raw.titleSize, FONT_LIMITS.title.min, FONT_LIMITS.title.max, FONT_LIMITS.title.def),
            labelSize: int(raw.labelSize, FONT_LIMITS.label.min, FONT_LIMITS.label.max, FONT_LIMITS.label.def),
            valueSize: int(raw.valueSize, FONT_LIMITS.value.min, FONT_LIMITS.value.max, defaultValueSize(widget))
        };
        if (widget.map) {
            const defaults = defaultDesign(raw.id, widget);
            for (const key of ['heading', 'autoZoom', 'cities', 'facilities', 'showSpeed', 'showLimit']) {
                item[key] = typeof raw[key] === 'boolean' ? raw[key] : defaults[key];
            }
            for (const [key, limits] of Object.entries(mapLimits)) {
                item[key] = int(raw[key], limits.min, limits.max, limits.def);
            }
            item.routeColor = /^#[\da-f]{6}$/i.test(raw.routeColor) ? raw.routeColor : defaults.routeColor;
        }
        if (raw.id === 'nav') {
            item.navGpsVisible = raw.navGpsVisible !== false;
            item.navGpsMode = raw.navGpsMode === 'custom' ? 'custom' : 'auto';
            item.navGpsSize = int(raw.navGpsSize, FONT_LIMITS.navGps.min, FONT_LIMITS.navGps.max, FONT_LIMITS.navGps.def);
        }
        return item;
    }

    function overlaps(a, b) {
        return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    }

    function fit(items, cols, first, unplaced) {
        const settled = [];
        const sorted = items.filter(item => item.visible).sort((a, b) => a.y - b.y || a.x - b.x);
        const displaced = [];
        if (first) settled.push(first);
        for (const item of sorted) {
            if (first && item.id === first.id) continue;
            if (unplaced?.has(item.id) || settled.some(other => overlaps(item, other))) displaced.push(item);
            else settled.push(item);
        }
        for (const item of displaced) {
            // Keep unaffected panels in place. Use narrower slots before extending the grid.
            let best, distance = Infinity;
            const bottom = Math.max(0, ...settled.map(other => other.y + other.h));
            const minWidth = Math.min(item.w, widgets.get(item.id).minW);
            for (let w = item.w; w >= minWidth; w--) {
                for (let y = 0; y <= bottom; y++) {
                    const overflow = Math.max(0, y + item.h - bottom);
                    const costY = Math.abs(y - item.y) + overflow * cols + (item.w - w) * 2;
                    if (costY >= distance) continue;
                    for (let x = 0; x <= cols - w; x++) {
                        const cost = Math.abs(x - item.x) + costY;
                        if (cost >= distance) continue;
                        const candidate = { ...item, x, y, w };
                        if (settled.some(other => overlaps(candidate, other))) continue;
                        best = candidate;
                        distance = cost;
                    }
                }
            }
            Object.assign(item, best);
            settled.push(item);
        }
        const positioned = new Map(settled.map(item => [item.id, item]));
        return items.map(item => positioned.get(item.id) || item);
    }

    function defaultLayout(kind, columns) {
        const ids = kind === 'instruments' ? ['cluster', 'fuel', 'controls', 'warnings']
            : kind === 'navigation' ? ['nav', 'nav-drive', 'speed', 'limit', 'nav-turn', 'nav-eta', 'nav-route'] : legacy.map(([id]) => id);
        let y = 0;
        return ids.map(id => {
            const original = legacy.find(([key]) => key === id);
            const desktop = kind === 'default' ? original?.[2] : desktopProfiles[kind][id];
            const [x, row, w, h] = columns === 12 ? desktop : [0, y, columns, original ? original[2][3] : id === 'nav-drive' ? 7 : 2];
            const item = bounds({ id, x, y: row, w, h }, widgets.get(id), columns);
            y += item.h;
            return item;
        });
    }

    function bucket(width, height) {
        if (height >= width) return width >= 700 ? 'tabletPortrait' : 'portrait';
        return width >= 1600 ? 'wide' : width >= 1000 ? 'landscape' : 'compact';
    }

    function layoutBucket(key) {
        if (Object.hasOwn(sizes, key)) return key;
        const match = /^(\d{1,5})x(\d{1,5})$/.exec(key);
        if (match && +match[1] && +match[2]) return bucket(+match[1], +match[2]);
    }

    function sharedSettings({ x, y, w, h, ...settings }) {
        return settings;
    }

    function geometry({ id, x, y, w, h }) {
        return { id, x, y, w, h };
    }

    function sourceLayout(layouts, requested = viewport) {
        const target = layoutBucket(requested);
        if (layouts[requested]) return requested;
        if (layouts[target]) return target;
        const keys = Object.keys(layouts);
        const [width, height] = requested.split('x').map(Number);
        const distance = key => {
            const [w, h] = key.split('x').map(Number);
            if (!height || !h) return sizes[layoutBucket(key)] === sizes[target] ? 2 : 4;
            return Math.abs(Math.log(w / width)) + Math.abs(Math.log(h / height))
                + (layoutBucket(key) === target ? 0 : 2);
        };
        return keys.sort((a, b) => distance(a) - distance(b))[0];
    }

    function sanitizeProfile(raw) {
        if (!raw || typeof raw.name !== 'string' || !raw.name.trim() || !raw.layouts || typeof raw.layouts !== 'object' || Array.isArray(raw.layouts)) return null;
        const kind = ['default', 'instruments', 'navigation'].includes(raw.kind) ? raw.kind : 'default';
        const layouts = {};
        for (const [key, list] of Object.entries(raw.layouts)) {
            const cols = sizes[layoutBucket(key)];
            if (!cols || !Array.isArray(list)) continue;
            const ids = new Set();
            const items = [];
            for (const item of list.slice(0, widgets.size * 2)) {
                if (!item || !widgets.has(item.id) || ids.has(item.id)) continue;
                ids.add(item.id);
                items.push(bounds(item, widgets.get(item.id), cols));
            }
            layouts[key] = items;
        }
        const disabled = Array.isArray(raw.disabled) ? raw.disabled.filter(v => typeof v === 'string').slice(0, 30) : [];
        // An empty saved layout is intentional. Never merge membership across old buckets.
        const settings = Array.isArray(raw.widgets) ? raw.widgets
            : layouts[sourceLayout(layouts)] ?? defaultLayout(kind, columns);
        const shared = new Map();
        for (const item of settings.slice(0, widgets.size * 2)) {
            if (!item || !widgets.has(item.id) || shared.has(item.id)) continue;
            shared.set(item.id, sharedSettings(bounds(item, widgets.get(item.id), columns)));
        }
        for (const key of Object.keys(layouts)) {
            layouts[key] = layouts[key].filter(item => shared.has(item.id)).map(geometry);
        }
        return { name: raw.name.trim().slice(0, 60), kind, layouts, disabled, widgets: [...shared.values()] };
    }

    function readStorage(key) {
        try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
    }

    function load() {
        const saved = readStorage(storageKey);
        const profiles = saved?.version === 1 && Array.isArray(saved.profiles)
            ? saved.profiles.slice(0, 30).map(sanitizeProfile).filter(Boolean) : [];
        if (profiles.length) {
            const active = Number.isInteger(saved.active) && saved.active >= 0 && saved.active < profiles.length ? saved.active : 0;
            const result = { version: 1, active, profiles };
            if (profiles.length === saved.profiles.length && saved.profiles.some(entry => !entry.widgets)) save(result);
            return result;
        }
        const migrated = readStorage('dashboard_pro_settings');
        const first = { name: '기본 대시보드', kind: 'default', layouts: {}, disabled: [] };
        if (migrated) for (const [key, cols] of Object.entries(sizes)) {
            first.layouts[key] = defaultLayout('default', cols);
            for (const item of first.layouts[key]) item.visible = migrated['panel-' + item.id] !== false;
        }
        return { version: 1, active: 0, profiles: [first,
            { name: '계기판', kind: 'instruments', layouts: {}, disabled: [] },
            { name: '내비게이션', kind: 'navigation', layouts: {}, disabled: [] }].map(sanitizeProfile) };
    }

    function save(value = state) {
        try { localStorage.setItem(storageKey, JSON.stringify(value)); }
        catch { $('layout-message').textContent = '브라우저에 레이아웃을 저장할 수 없습니다. JSON으로 내보낼 수 있습니다.'; }
    }

    const profile = () => state.profiles[state.active];
    const items = () => currentItems;

    function arrange(current, key, cols) {
        const source = sourceLayout(current.layouts, key);
        const from = sizes[layoutBucket(source)];
        const saved = new Map((current.layouts[source] || []).map(item => [item.id, item]));
        const defaults = new Map(defaultLayout(current.kind, cols).map(item => [item.id, geometry(item)]));
        const layout = [];
        const unplaced = new Set();
        let bottom = 0;
        for (const settings of current.widgets) {
            const { id } = settings;
            let rect = saved.get(id);
            if (rect && from !== cols) {
                const x = Math.round(rect.x * cols / from);
                const w = Math.round((rect.x + rect.w) * cols / from) - x;
                rect = { ...rect, x, w };
            }
            if (!rect && (source || !defaults.has(id))) unplaced.add(id);
            rect ||= defaults.get(id) || { x: 0, y: bottom };
            const item = bounds({ ...settings, ...rect }, widgets.get(id), cols);
            if (item.visible) bottom = Math.max(bottom, item.y + item.h);
            layout.push(item);
        }
        return fit(layout, cols, null, unplaced);
    }

    // Keep temporary space for long readings out of saved profiles.
    function positionWidgets() {
        const expanded = rendered.some(item => widgets.get(item.id).extraRows);
        const layout = expanded ? fit(rendered.map(item => ({
            ...item, h: item.h + widgets.get(item.id).extraRows
        })), columns) : rendered;
        const rows = Math.max(1, ...layout.filter(item => item.visible).map(item => item.y + item.h));
        rowGap = Math.max(3, Math.min(10, Math.round(grid.clientHeight / rows / 10)));
        grid.style.rowGap = rowGap + 'px';
        const height = Math.max(30, (grid.clientHeight + rowGap) / rows - rowGap);
        grid.style.setProperty('--widget-row', height + 'px');
        const baseRows = Math.max(1, ...rendered.filter(item => item.visible).map(item => item.y + item.h));
        rowStep = Math.max(30 + rowGap, (grid.clientHeight + rowGap) / baseRows);
        for (const item of layout) {
            widgets.get(item.id).panel.style.gridRow = (item.y + 1) + ' / span ' + item.h;
        }
    }

    function fitText(widget) {
        const { panel, content, heading, rows } = widget;
        if (panel.classList.contains('hidden') || !panel.clientWidth) return;
        const style = getComputedStyle(panel);
        const available = rows * rowStep - rowGap - heading.offsetHeight
            - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - parseFloat(style.rowGap);
        content.style.removeProperty('--fit-size');
        if (!panel.classList.contains('widget-custom-font')) {
            const text = content.querySelector('.widget-reading') || content;
            const textStyle = getComputedStyle(text);
            let size = parseFloat(textStyle.fontSize);
            const minimum = parseFloat(textStyle.getPropertyValue('--min-font'));
            while (available > 0 && content.offsetHeight > available && size > minimum) {
                size = Math.max(minimum, Math.floor(size * available / content.offsetHeight));
                content.style.setProperty('--fit-size', size + 'px');
            }
        }
        const extraRows = Math.max(0, Math.ceil((content.offsetHeight - available) / (30 + rowGap)));
        if (widget.extraRows === extraRows) return;
        widget.extraRows = extraRows;
        positionWidgets();
    }

    function paint(layout = items()) {
        rendered = layout;
        const byId = new Map(layout.map(item => [item.id, item]));
        grid.style.setProperty('--widget-columns', columns);
        for (const [id, widget] of widgets) {
            const item = byId.get(id);
            const panel = widget.panel;
            panel.classList.toggle('hidden', !item?.visible);
            panel.classList.toggle('widget-large', Boolean(item?.large));
            if (!item) continue;
            panel.style.gridColumn = (item.x + 1) + ' / span ' + item.w;
            widget.rows = item.h;
            widget.extraRows = 0;
            widget.content?.style.removeProperty('--fit-size');
            panel.style.setProperty('--widget-accent', item.color || 'var(--accent-blue)');
            const isCustom = item.fontMode === 'custom';
            panel.classList.toggle('widget-custom-font', isCustom);
            if (isCustom) {
                const labelScale = item.labelSize / FONT_LIMITS.label.def;
                const valueScale = item.valueSize / defaultValueSize(widget);
                panel.style.setProperty('--widget-title-size', item.titleSize + 'px');
                panel.style.setProperty('--widget-label-size', item.labelSize + 'px');
                panel.style.setProperty('--widget-value-size', item.valueSize + 'px');
                panel.style.setProperty('--widget-label-scale', labelScale.toFixed(3));
                panel.style.setProperty('--widget-value-scale', valueScale.toFixed(3));
            } else {
                panel.style.removeProperty('--widget-title-size');
                panel.style.removeProperty('--widget-label-size');
                panel.style.removeProperty('--widget-value-size');
                panel.style.removeProperty('--widget-label-scale');
                panel.style.removeProperty('--widget-value-scale');
            }
            if (id === 'nav') {
                panel.classList.toggle('nav-gps-hidden', item.navGpsVisible === false);
                const gpsCustom = item.navGpsMode === 'custom';
                panel.classList.toggle('nav-gps-custom', gpsCustom);
                if (gpsCustom) panel.style.setProperty('--nav-gps-size', item.navGpsSize + 'px');
                else panel.style.removeProperty('--nav-gps-size');
            }
        }
        positionWidgets();
        for (const widget of widgets.values()) if (widget.content) fitText(widget);
        document.dispatchEvent(new Event('dashboardlayout'));
    }

    function commitLayout(layout) {
        const current = profile();
        currentItems = layout;
        current.widgets = layout.map(sharedSettings);
        const ids = new Set(layout.map(item => item.id));
        for (const key of Object.keys(current.layouts)) {
            current.layouts[key] = current.layouts[key].filter(item => ids.has(item.id));
        }
        current.layouts[viewport] = layout.map(geometry);
        paint();
        save();
    }

    function refreshViewport() {
        const width = document.documentElement.clientWidth;
        const height = document.documentElement.clientHeight;
        const key = width + 'x' + height;
        if (key !== viewport) {
            drag = null;
            viewport = key;
            columns = sizes[bucket(width, height)];
            if (!state) state = load();
            currentItems = arrange(profile(), viewport, columns);
            $('layout-viewport').textContent = viewport;
        }
        paint();
    }

    function changePosition(layout, id, dx, dy, resize) {
        const changed = layout.map(item => ({ ...item }));
        const index = changed.findIndex(item => item.id === id);
        const item = changed[index];
        const cols = columns;
        if (resize) {
            item.w = Math.min(cols - item.x, item.w + dx);
            item.h += dy;
        } else {
            item.x += dx;
            item.y += dy;
        }
        changed[index] = bounds(item, widgets.get(id), cols);
        return fit(changed, cols, changed[index]);
    }

    function startDrag(event, id, resize) {
        if (!editing || drag || event.button !== 0) return;
        const cols = columns;
        const style = getComputedStyle(grid);
        const gap = parseFloat(style.columnGap);
        drag = { id, resize, pointer: event.pointerId, x: event.clientX, y: event.clientY, scroll: grid.scrollTop,
            stepX: (grid.clientWidth + gap) / cols, stepY: parseFloat(style.gridAutoRows) + parseFloat(style.rowGap), original: items() };
        event.currentTarget.setPointerCapture(event.pointerId);
        event.preventDefault();
    }

    function updateDrag(event) {
        if (!drag || drag.pointer !== event.pointerId) return;
        const dx = Math.round((event.clientX - drag.x) / drag.stepX);
        const dy = Math.round((event.clientY - drag.y + grid.scrollTop - drag.scroll) / drag.stepY);
        if (drag.dx === dx && drag.dy === dy) return;
        Object.assign(drag, { dx, dy, preview: dx || dy ? changePosition(drag.original, drag.id, dx, dy, drag.resize) : drag.original });
        paint(drag.preview);
    }

    function finishDrag(event, keep) {
        if (!drag || drag.pointer !== event.pointerId) return;
        const result = drag.preview;
        drag = null;
        if (keep && result) commitLayout(result);
        else paint();
    }

    function moveByKey(event, id, resize) {
        const change = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
        if (!editing || !change) return;
        event.preventDefault();
        commitLayout(changePosition(items(), id, ...change, resize));
    }

    function action(label, handler) {
        const button = element('button', label, 'btn-settings');
        button.type = 'button';
        button.addEventListener('click', handler);
        return button;
    }

    function changeWidget(id, change) {
        const list = items().map(item => item.id === id ? { ...item, ...change } : item);
        commitLayout(fit(list, columns));
    }

    function toggleControl(label, checked, handler) {
        const wrap = element('label', label);
        const input = element('input');
        input.type = 'checkbox';
        input.checked = checked;
        input.addEventListener('change', () => handler(input.checked));
        wrap.prepend(input);
        return wrap;
    }

    function syncFullscreenButton() {
        const btn = $('dashboard-fullscreen');
        if (btn) btn.textContent = document.fullscreenElement ? '전체 화면 종료' : '전체 화면';
    }

    function syncCompatibilitySection(id, open) {
        const section = $(id);
        if (!section) return;
        section.open = open;
        if (open) section.dispatchEvent(new Event('toggle'));
    }

    function setActiveTab(tabId, { preserveScroll = false, triggerHooks = true } = {}) {
        const valid = tabButtons.some(btn => btn.dataset.tab === tabId) ? tabId : 'profile';
        activeTab = valid;
        for (const btn of tabButtons) {
            const selected = btn.dataset.tab === valid;
            btn.setAttribute('aria-selected', String(selected));
            btn.tabIndex = selected ? 0 : -1;
        }
        for (const panel of tabPanels) {
            panel.hidden = panel.dataset.tabPanel !== valid;
        }
        if (!preserveScroll && settingsBody) settingsBody.scrollTop = 0;
        if (modal.open && triggerHooks) {
            syncCompatibilitySection('map-manage-details', valid === 'maps');
            syncCompatibilitySection('nav-diag-details', valid === 'other');
        }
        syncDesignDock();
    }

    function isWidgetUsed(item) {
        return Boolean(item && item.visible);
    }

    function updateWidgetFilterCounts() {
        const byId = new Map(items().map(item => [item.id, item]));
        let all = 0;
        let used = 0;
        for (const id of widgets.keys()) {
            all++;
            if (isWidgetUsed(byId.get(id))) used++;
        }
        const counts = { all, used, unused: all - used };
        for (const btn of filterButtons) {
            const key = btn.dataset.widgetFilter;
            btn.setAttribute('aria-pressed', String(key === widgetFilter));
            const badge = btn.querySelector('[data-filter-count]');
            if (badge && key in counts) badge.textContent = String(counts[key]);
        }
    }

    function applyWidgetFilter() {
        const list = $('widget-settings');
        if (!list) return;
        const byId = new Map(items().map(item => [item.id, item]));
        let totalVisible = 0;
        for (const group of list.querySelectorAll('.widget-category-group')) {
            const wraps = [...group.querySelectorAll('.widget-setting-wrap')];
            let visibleInGroup = 0;
            let usedInGroup = 0;
            for (const wrap of wraps) {
                const used = isWidgetUsed(byId.get(wrap.dataset.widgetId));
                if (used) usedInGroup++;
                const match = widgetFilter === 'all' ? true : widgetFilter === 'used' ? used : !used;
                wrap.hidden = !match;
                if (match) visibleInGroup++;
            }
            group.hidden = visibleInGroup === 0;
            totalVisible += visibleInGroup;
            const countEl = group.querySelector('.widget-category-count');
            if (countEl) {
                countEl.textContent = widgetFilter === 'all'
                    ? `${usedInGroup}/${wraps.length} 사용 중`
                    : `${visibleInGroup}개`;
            }
        }
        const empty = list.querySelector('.widget-empty-state');
        if (empty) empty.hidden = totalVisible > 0;
    }

    function syncDesignDock() {
        for (const widget of widgets.values()) widget.panel.classList.remove('widget-design-active');
        modal.classList.remove('dock-left', 'dock-right');
        if (!modal.open || activeTab !== 'widgets' || !openDesignId || !widgets.has(openDesignId)) return;
        const panel = widgets.get(openDesignId).panel;
        panel.classList.add('widget-design-active');
        const rect = panel.getBoundingClientRect();
        if (rect.width > 0) {
            const centerX = rect.left + rect.width / 2;
            modal.classList.add(centerX > window.innerWidth / 2 ? 'dock-left' : 'dock-right');
        } else {
            modal.classList.add('dock-right');
        }
    }

    function openWidgetDesign(id) {
        if (drag) { drag = null; paint(); }
        openDesignId = id;
        if (widgetFilter === 'unused') widgetFilter = 'all';
        renderSettings();
        if (!modal.open) modal.showModal();
        setActiveTab('widgets', { preserveScroll: true });
        syncDesignDock();
        const designPanel = $('widget-settings').querySelector('.widget-design-panel');
        designPanel?.scrollIntoView({ block: 'nearest' });
    }

    function radioOption(name, value, label, checked, handler) {
        const wrap = element('label', label);
        const input = element('input');
        input.type = 'radio';
        input.name = name;
        input.value = value;
        input.checked = checked;
        input.addEventListener('change', () => { if (input.checked) handler(value); });
        wrap.prepend(input);
        return { wrap, input };
    }

    function rangeControl(label, value, limits, onInput, unit = 'px') {
        const row = element('div', '', 'widget-design-row');
        const caption = element('span', label);
        const input = element('input');
        input.type = 'range';
        input.min = String(limits.min);
        input.max = String(limits.max);
        input.step = '1';
        input.value = String(value);
        input.setAttribute('aria-label', label);
        const out = element('output', value + unit);
        input.addEventListener('input', () => {
            const next = Number(input.value);
            out.textContent = next + unit;
            onInput(next);
        });
        row.append(caption, input, out);
        return { row, input, out };
    }

    function mapDesignControls(id, initial) {
        const sub = element('div', '', 'widget-design-sub');
        const flags = element('div', '', 'widget-design-modes');
        const toggle = (label, key) => toggleControl(label, initial[key], value => changeWidget(id, { [key]: value }));
        flags.append(toggle('주행 방향 위쪽', 'heading'), toggle(id === 'nav' ? '전체 경로 자동 맞춤' : '자동 줌', 'autoZoom'),
            toggle('도시명', 'cities'), toggle('시설·회사 POI', 'facilities'));
        if (id === 'nav') flags.append(toggle('주행 궤적', 'trail'));
        else flags.append(toggle('현재 속도', 'showSpeed'), toggle('제한속도', 'showLimit'));
        const color = element('input');
        color.type = 'color';
        color.value = initial.routeColor;
        color.addEventListener('input', () => changeWidget(id, { routeColor: color.value }));
        const label = element('label', '경로선 색상 ');
        label.append(color);
        sub.append(flags, label);
        for (const [key, caption] of [['mapZoom', '지도 확대 단계'], ['routeWidth', '경로선 굵기'],
            ['markerSize', '차량 마커 크기'], ['guideSize', '안내 글자 크기']]) {
            const control = rangeControl(caption, initial[key], mapLimits[key],
                value => changeWidget(id, { [key]: value }), key === 'mapZoom' ? '' : 'px');
            sub.append(control.row);
        }
        return sub;
    }

    function buildDesignPanel(id, widget) {
        const getLatest = () => items().find(entry => entry.id === id);
        const initial = getLatest();
        const panel = element('div', '', 'widget-design-panel');

        const modes = element('div', '', 'widget-design-modes');
        const modeName = 'font-mode-' + id;
        const hint = element('span', '자동 모드는 위젯 크기에 비례(상한 적용)', 'widget-design-hint');

        const autoRadio = radioOption(modeName, 'auto', '자동 비례', initial.fontMode !== 'custom', () => {
            changeWidget(id, { fontMode: 'auto' });
            updatePreview();
        });
        const customRadio = radioOption(modeName, 'custom', '사용자 지정', initial.fontMode === 'custom', () => {
            changeWidget(id, { fontMode: 'custom' });
            updatePreview();
        });
        modes.append(element('strong', '글자 크기'), autoRadio.wrap, customRadio.wrap, hint);

        const applyFontSlider = (key, val) => {
            if (!customRadio.input.checked) customRadio.input.checked = true;
            changeWidget(id, { fontMode: 'custom', [key]: val });
            updatePreview();
        };

        const titleCtrl = rangeControl('제목 글자 크기', initial.titleSize, FONT_LIMITS.title, val => applyFontSlider('titleSize', val));
        const labelCtrl = rangeControl('항목명 글자 크기', initial.labelSize, FONT_LIMITS.label, val => applyFontSlider('labelSize', val));
        const valueCtrl = rangeControl('수치 글자 크기', initial.valueSize, FONT_LIMITS.value, val => applyFontSlider('valueSize', val));

        if (widget.map) panel.append(mapDesignControls(id, initial));
        panel.append(modes, titleCtrl.row, labelCtrl.row, valueCtrl.row);

        let gpsControls = null;
        if (id === 'nav') {
            const sub = element('div', '', 'widget-design-sub');
            sub.append(element('strong', '하단 GPS 정보'));
            const gpsModeName = 'nav-gps-mode-' + id;
            const gpsModes = element('div', '', 'widget-design-modes');
            const gpsAuto = radioOption(gpsModeName, 'auto', '자동', initial.navGpsMode !== 'custom', () => {
                changeWidget('nav', { navGpsMode: 'auto' });
                updatePreview();
            });
            const gpsCustom = radioOption(gpsModeName, 'custom', '사용자 지정', initial.navGpsMode === 'custom', () => {
                changeWidget('nav', { navGpsMode: 'custom' });
                updatePreview();
            });
            const gpsSlider = rangeControl('하단 GPS 글자 크기', initial.navGpsSize, FONT_LIMITS.navGps, val => {
                if (!gpsCustom.input.checked) gpsCustom.input.checked = true;
                changeWidget('nav', { navGpsMode: 'custom', navGpsSize: val });
                updatePreview();
            });
            const syncGpsDisabled = visible => {
                gpsAuto.input.disabled = !visible;
                gpsCustom.input.disabled = !visible;
                gpsSlider.input.disabled = !visible;
            };
            const gpsToggle = toggleControl('하단 GPS 정보 표시', initial.navGpsVisible !== false, visible => {
                syncGpsDisabled(visible);
                changeWidget('nav', { navGpsVisible: visible });
                updatePreview();
            });
            syncGpsDisabled(initial.navGpsVisible !== false);
            gpsModes.append(gpsAuto.wrap, gpsCustom.wrap);
            sub.append(gpsToggle, gpsModes, gpsSlider.row);
            panel.append(sub);
            gpsControls = { gpsAuto, gpsCustom, gpsSlider };
        }

        const preview = element('div', '', 'widget-design-preview');
        const pvTitle = element('div', widget.title, 'widget-design-preview-title');
        const pvBody = element('div', '', 'widget-design-preview-row');
        const pvLabel = element('span', '', 'widget-design-preview-label');
        const pvValue = element('span', '', 'widget-design-preview-value');
        const pvNote = element('div', '', 'widget-design-preview-note');
        if (id === 'nav') {
            pvLabel.textContent = '게임 GPS 거리';
            pvValue.textContent = '128.4 km';
            pvBody.append(pvLabel, pvValue);
            preview.append(pvTitle, pvBody, pvNote);
        } else if (id === 'warnings') {
            pvLabel.textContent = '연료 부족';
            pvValue.textContent = '정상';
            pvBody.append(pvLabel, pvValue);
            preview.append(pvTitle, pvBody, pvNote);
        } else if (id === 'lights') {
            pvLabel.textContent = '하향등 / 비상등';
            pvValue.textContent = 'ON';
            pvBody.append(pvLabel, pvValue);
            preview.append(pvTitle, pvBody, pvNote);
        } else if (widget.large) {
            pvValue.textContent = '82 km/h';
            pvValue.style.marginInline = 'auto';
            pvBody.append(pvValue);
            preview.append(pvTitle, pvBody, pvNote);
        } else {
            pvLabel.textContent = '항목 예시';
            pvValue.textContent = '84.5 km/h';
            pvBody.append(pvLabel, pvValue);
            preview.append(pvTitle, pvBody, pvNote);
        }

        function updatePreview() {
            const cur = getLatest();
            if (!cur) return;
            const custom = cur.fontMode === 'custom';
            preview.style.setProperty('--widget-accent', cur.color || 'var(--accent-blue)');
            pvTitle.style.fontSize = custom ? cur.titleSize + 'px' : '';
            pvLabel.style.fontSize = custom ? cur.labelSize + 'px' : '';
            pvValue.style.fontSize = custom ? Math.min(cur.valueSize, 40) + 'px' : '';
            if (id === 'nav') {
                const gpsText = cur.navGpsVisible === false
                    ? '하단 GPS 숨김'
                    : (cur.navGpsMode === 'custom' ? `하단 GPS ${cur.navGpsSize}px` : '하단 GPS 자동 크기');
                pvNote.textContent = (custom ? `사용자 지정 (${cur.titleSize}/${cur.labelSize}/${cur.valueSize}px)` : '자동 비례 모드') + ' · ' + gpsText;
                if (gpsControls && cur.navGpsVisible !== false && cur.navGpsMode === 'custom') {
                    pvLabel.style.fontSize = cur.navGpsSize + 'px';
                    pvValue.style.fontSize = cur.navGpsSize + 'px';
                }
            } else {
                pvNote.textContent = custom
                    ? `사용자 지정 (제목 ${cur.titleSize}px / 항목 ${cur.labelSize}px / 수치 ${cur.valueSize}px)`
                    : '자동 비례 모드 (슬라이더 조절 시 사용자 지정 전환)';
            }
        }
        updatePreview();
        activePreviewUpdater = updatePreview;

        const actions = element('div', '', 'widget-design-actions');
        actions.append(action('기본값 복원', () => {
            changeWidget(id, defaultDesign(id, widget));
            renderSettings();
        }));
        panel.append(preview, actions);
        return panel;
    }

    function renderSettings() {
        activePreviewUpdater = null;
        const profiles = $('layout-profile');
        profiles.replaceChildren(...state.profiles.map((entry, i) => new Option(entry.name, i)));
        profiles.value = state.active;
        $('layout-viewport').textContent = viewport;
        const current = items();
        const byId = new Map(current.map(entry => [entry.id, entry]));
        if (openDesignId && !byId.has(openDesignId)) openDesignId = null;
        const list = $('widget-settings');
        list.replaceChildren();
        const buckets = new Map(WIDGET_CATEGORIES.map(category => [category.key, []]));
        for (const [id, widget] of widgets) {
            const key = WIDGET_CATEGORY_MAP.get(id) || 'etc';
            buckets.get(key).push([id, widget]);
        }
        for (const category of WIDGET_CATEGORIES) {
            const entries = buckets.get(category.key);
            if (!entries.length) continue;
            const group = element('section', '', 'widget-category-group');
            group.dataset.category = category.key;
            const header = element('div', '', 'widget-category-header');
            header.append(element('h3', category.label), element('span', '', 'widget-category-count'));
            const groupList = element('div', '', 'widget-category-list');
            for (const [id, widget] of entries) {
                const item = byId.get(id);
                const wrap = element('div', '', 'widget-setting-wrap');
                wrap.dataset.widgetId = id;
                const row = element('div', '', 'widget-setting');
                row.append(element('strong', widget.title));
                if (!item) {
                    row.append(action('추가', () => {
                        const cols = columns;
                        const y = Math.max(0, ...items().filter(entry => entry.visible).map(entry => entry.y + entry.h));
                        const added = bounds({ id, x: 0, y, w: widget.minW, h: widget.minH }, widget, cols);
                        commitLayout(fit([...items(), added], cols, null, new Set([id])));
                        renderSettings();
                    }));
                    wrap.append(row);
                } else {
                    const color = element('input');
                    color.type = 'color';
                    color.value = item.color || '#3b82f6';
                    color.setAttribute('aria-label', widget.title + ' 강조색');
                    color.addEventListener('input', () => {
                        changeWidget(id, { color: color.value });
                        if (openDesignId === id && activePreviewUpdater) activePreviewUpdater();
                    });
                    const designToggle = action('디자인', () => {
                        openDesignId = openDesignId === id ? null : id;
                        renderSettings();
                    });
                    designToggle.classList.add('widget-design-toggle');
                    designToggle.setAttribute('aria-expanded', String(openDesignId === id));
                    row.append(toggleControl('표시', item.visible, visible => {
                        changeWidget(id, { visible });
                        updateWidgetFilterCounts();
                    }), color, designToggle,
                        action('제거', () => {
                            if (openDesignId === id) openDesignId = null;
                            commitLayout(items().filter(entry => entry.id !== id));
                            renderSettings();
                        }));
                    if (widget.large) row.append(toggleControl('큰 글씨', item.large, large => changeWidget(id, { large })));
                    if (id === 'speed' || id === 'limit') row.append(toggleControl('mph', item.mph, mph => changeWidget(id, { mph })));
                    wrap.append(row);
                    if (openDesignId === id) wrap.append(buildDesignPanel(id, widget));
                }
                groupList.append(wrap);
            }
            group.append(header, groupList);
            list.append(group);
        }
        const empty = element('p', '조건에 맞는 위젯이 없습니다.', 'widget-empty-state');
        empty.hidden = true;
        list.append(empty);
        updateWidgetFilterCounts();
        applyWidgetFilter();
        const warnings = $('smart-warning-settings');
        warnings.replaceChildren(...Object.entries(window.DashboardMetrics.warningLabels).map(([id, text]) => {
            return toggleControl(text, !profile().disabled.includes(id), enabled => {
                profile().disabled = profile().disabled.filter(value => value !== id);
                if (!enabled) profile().disabled.push(id);
                save();
            });
        }));
        syncFullscreenButton();
        syncDesignDock();
    }

    function setEditing(value) {
        editing = value;
        document.body.classList.toggle('layout-editing', value);
        $('layout-edit').textContent = value ? '편집 종료' : '레이아웃 편집';
        $('layout-drive').hidden = !value;
        if (!value && drag) { drag = null; paint(); }
    }

    function addProfile(copy) {
        if (state.profiles.length >= 30) { $('layout-message').textContent = '프로필은 최대 30개까지 저장할 수 있습니다.'; return; }
        const name = prompt('프로필 이름', copy ? profile().name + ' 복사' : '새 레이아웃')?.trim();
        if (!name) return;
        const entry = sanitizeProfile(copy ? { ...profile(), name } : { name, kind: 'default', layouts: {}, disabled: [] });
        state.profiles.push(entry);
        selectProfile(state.profiles.length - 1);
    }

    function selectProfile(index) {
        drag = null;
        state.active = index;
        currentItems = arrange(profile(), viewport, columns);
        paint();
        renderSettings();
        save();
    }

    function download() {
        const current = profile();
        const layouts = {};
        // Keep the full widget entries expected by version 1 readers.
        for (const key of new Set([...Object.keys(current.layouts), viewport, ...Object.keys(sizes)])) {
            layouts[key] = key === viewport ? items() : arrange(current, key, sizes[layoutBucket(key)]);
        }
        const data = { version: 1, profile: { ...current, layouts } };
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        const link = element('a');
        link.href = url;
        link.download = 'ets-dashboard-layout.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function upload(event) {
        const file = event.target.files[0];
        event.target.value = '';
        if (!file) return;
        try {
            if (file.size > 300000 || state.profiles.length >= 30) throw Error();
            const raw = JSON.parse(await file.text());
            const entry = raw.version === 1 && sanitizeProfile(raw.profile);
            if (!entry) throw Error();
            state.profiles.push(entry);
            selectProfile(state.profiles.length - 1);
            $('layout-message').textContent = '프로필을 가져왔습니다.';
        } catch { $('layout-message').textContent = '레이아웃을 가져올 수 없습니다. 파일 형식 및 프로필 수를 확인하세요.'; }
    }

    function init() {
        for (const [id, title, , minW, minH] of legacy) register(id, title, { panel: $('panel-' + id), minW, minH, map: id === 'nav' });
        register('nav-drive', '주행 안내 지도', { panel: $('panel-nav-drive'), minW: 3, minH: 5, map: true });
        grid.querySelectorAll('.col').forEach(column => column.remove());
        window.DashboardMetrics.register(register);
        for (const widget of widgets.values()) {
            widget.content = widget.panel.querySelector('.widget-contents');
            if (!widget.content) continue;
            const observer = new ResizeObserver(() => fitText(widget));
            observer.observe(widget.panel);
            observer.observe(widget.content);
            observer.observe(widget.heading);
        }
        settingsBody = modal.querySelector('.settings-body');
        tabButtons = [...modal.querySelectorAll('.settings-tab')];
        tabPanels = [...modal.querySelectorAll('[data-tab-panel]')];
        filterButtons = [...modal.querySelectorAll('.widget-filter-btn')];
        for (const btn of tabButtons) {
            btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
        }
        const tablist = modal.querySelector('.settings-tabs');
        if (tablist) {
            tablist.addEventListener('keydown', event => {
                const idx = tabButtons.indexOf(document.activeElement);
                if (idx < 0) return;
                let nextIdx = -1;
                if (event.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
                else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
                else if (event.key === 'Home') nextIdx = 0;
                else if (event.key === 'End') nextIdx = tabButtons.length - 1;
                if (nextIdx >= 0) {
                    event.preventDefault();
                    const nextBtn = tabButtons[nextIdx];
                    nextBtn.focus();
                    setActiveTab(nextBtn.dataset.tab);
                }
            });
        }
        for (const btn of filterButtons) {
            btn.addEventListener('click', () => {
                widgetFilter = btn.dataset.widgetFilter;
                updateWidgetFilterCounts();
                applyWidgetFilter();
            });
        }
        document.addEventListener('fullscreenchange', syncFullscreenButton);
        refreshViewport();
        window.addEventListener('resize', refreshViewport);
        new ResizeObserver(() => positionWidgets()).observe(grid);
        $('layout-open').addEventListener('click', () => openSettings(activeTab));
        $('layout-close').addEventListener('click', () => modal.close());
        modal.addEventListener('close', () => {
            openDesignId = null;
            const mapDetails = $('map-manage-details');
            if (mapDetails) mapDetails.open = false;
            const diagDetails = $('nav-diag-details');
            if (diagDetails) diagDetails.open = false;
            syncDesignDock();
        });
        $('layout-profile').addEventListener('change', event => selectProfile(Number(event.target.value)));
        $('layout-edit').addEventListener('click', () => { setEditing(!editing); modal.close(); });
        $('layout-drive').addEventListener('click', () => setEditing(false));
        $('layout-new').addEventListener('click', () => addProfile(false));
        $('layout-copy').addEventListener('click', () => addProfile(true));
        $('layout-rename').addEventListener('click', () => {
            const name = prompt('프로필 이름', profile().name)?.trim();
            if (name) { profile().name = name.slice(0, 60); save(); renderSettings(); }
        });
        $('layout-delete').addEventListener('click', () => {
            if (state.profiles.length > 1 && confirm('현재 프로필을 삭제할까요?')) {
                state.profiles.splice(state.active, 1);
                selectProfile(Math.max(0, state.active - 1));
            }
        });
        $('layout-reset').addEventListener('click', () => {
            if (confirm('현재 해상도의 위젯 위치와 크기를 기본값으로 복원할까요?')) {
                commitLayout(arrange({ ...profile(), layouts: {} }, viewport, columns));
                renderSettings();
            }
        });
        $('layout-reset-design').addEventListener('click', () => {
            if (confirm('현재 프로필의 모든 위젯 디자인을 기본값으로 복원할까요? (배치와 크기는 유지됩니다)')) {
                const reset = items().map(item => ({ ...item, ...defaultDesign(item.id, widgets.get(item.id)) }));
                commitLayout(reset);
                renderSettings();
            }
        });
        $('layout-export').addEventListener('click', download);
        $('layout-import').addEventListener('change', upload);
        $('dashboard-fullscreen').addEventListener('click', async () => {
            try {
                if (document.fullscreenElement) await document.exitFullscreen();
                else await document.documentElement.requestFullscreen();
                modal.close();
            } catch { $('layout-message').textContent = '이 브라우저에서 전체 화면을 열 수 없습니다.'; }
        });
    }

    function openSettings(tabId = activeTab) {
        renderSettings();
        if (!modal.open) modal.showModal();
        setActiveTab(tabId, { preserveScroll: false, triggerHooks: true });
    }

    window.DashboardLayout = { init, openSettings, options: id => items().find(item => item.id === id) || {},
        setMapZoom: (id, zoom) => changeWidget(id, { mapZoom: Math.max(-5, Math.min(2, zoom)) }),
        warningEnabled: id => !profile().disabled.includes(id) };
})();
