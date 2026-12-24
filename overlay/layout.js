(() => {
    'use strict';

    const storageKey = 'ets-dashboard-layout-v1';
    const sizes = { wide: 12, landscape: 12, compact: 6, tabletPortrait: 8, portrait: 4 };
    const desktopProfiles = {
        instruments: { cluster: [0, 0, 8, 7], fuel: [8, 0, 4, 4], controls: [8, 4, 4, 3], warnings: [0, 7, 12, 3] },
        navigation: { nav: [0, 0, 9, 10], speed: [9, 0, 3, 2], limit: [9, 2, 3, 2], 'nav-turn': [9, 4, 3, 2], 'nav-eta': [9, 6, 3, 2], 'nav-route': [9, 8, 3, 2] }
    };
    const legacy = [
        ['cluster', '주행 클러스터', [0, 0, 5, 6], 4, 5],
        ['damage', '파손도 및 운전 입력', [0, 6, 5, 4], 3, 4],
        ['nav', '지도', [5, 0, 4, 7], 3, 5],
        ['job', '운송 작업', [5, 7, 4, 3], 3, 3],
        ['lights', '자동차 조명', [9, 0, 3, 6], 3, 4],
        ['warnings', '시스템 경고', [9, 6, 3, 4], 3, 3]
    ];
    const widgets = new Map();
    const $ = id => document.getElementById(id);
    const grid = document.querySelector('.dashboard-grid');
    const modal = $('settings-modal');
    let state;
    let editing = false;
    let viewport;
    let drag;
    let rendered;
    let rowStep, rowGap;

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
        const move = element('button', '이동', 'widget-move');
        const resize = element('button', '↘', 'widget-resize');
        move.type = resize.type = 'button';
        move.setAttribute('aria-label', title + ' 이동');
        resize.setAttribute('aria-label', title + ' 크기 변경');
        tools.append(move);
        heading.prepend(tools);
        panel.append(resize);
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
        const int = (value, lo, hi) => Math.max(lo, Math.min(hi, Number.isInteger(value) ? value : lo));
        const w = int(raw.w, Math.min(cols, widget.minW), cols);
        return {
            id: raw.id, x: int(raw.x, 0, cols - w), y: int(raw.y, 0, 600), w,
            h: int(raw.h, widget.minH, 24), visible: raw.visible !== false,
            color: /^#[\da-f]{6}$/i.test(raw.color) ? raw.color : '',
            large: raw.large === true, mph: raw.mph === true,
            heading: raw.heading !== false, autoZoom: raw.autoZoom === true, trail: raw.trail !== false
        };
    }

    function overlaps(a, b) {
        return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    }

    function fit(items, first) {
        const settled = [];
        const sorted = items.filter(item => item.visible).sort((a, b) => a.y - b.y || a.x - b.x);
        if (first) settled.push(first);
        for (const item of sorted) {
            if (first && item.id === first.id) continue;
            let collision;
            while ((collision = settled.find(other => overlaps(item, other)))) item.y = collision.y + collision.h;
            settled.push(item);
        }
        const positioned = new Map(settled.map(item => [item.id, item]));
        return items.map(item => positioned.get(item.id) || item);
    }

    function defaultLayout(kind, columns) {
        const ids = kind === 'instruments' ? ['cluster', 'fuel', 'controls', 'warnings']
            : kind === 'navigation' ? ['nav', 'speed', 'limit', 'nav-turn', 'nav-eta', 'nav-route'] : legacy.map(([id]) => id);
        let y = 0;
        return ids.map(id => {
            const original = legacy.find(([key]) => key === id);
            const desktop = kind === 'default' ? original?.[2] : desktopProfiles[kind][id];
            const [x, row, w, h] = columns === 12 ? desktop : [0, y, columns, original ? original[2][3] : 2];
            const item = bounds({ id, x, y: row, w, h }, widgets.get(id), columns);
            y += item.h;
            return item;
        });
    }

    function sanitizeProfile(raw) {
        if (!raw || typeof raw.name !== 'string' || !raw.name.trim() || !raw.layouts || typeof raw.layouts !== 'object' || Array.isArray(raw.layouts)) return null;
        const kind = ['default', 'instruments', 'navigation'].includes(raw.kind) ? raw.kind : 'default';
        const layouts = {};
        for (const [key, cols] of Object.entries(sizes)) {
            if (!Array.isArray(raw.layouts?.[key])) continue;
            const ids = new Set();
            const items = [];
            for (const item of raw.layouts[key].slice(0, widgets.size * 2)) {
                if (!item || !widgets.has(item.id) || ids.has(item.id)) continue;
                ids.add(item.id);
                items.push(bounds(item, widgets.get(item.id), cols));
            }
            layouts[key] = fit(items);
        }
        const disabled = Array.isArray(raw.disabled) ? raw.disabled.filter(v => typeof v === 'string').slice(0, 30) : [];
        return { name: raw.name.trim().slice(0, 60), kind, layouts, disabled };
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
            return { version: 1, active, profiles };
        }
        const migrated = readStorage('dashboard_pro_settings');
        const first = { name: '기본 대시보드', kind: 'default', layouts: {}, disabled: [] };
        if (migrated) for (const [key, cols] of Object.entries(sizes)) {
            first.layouts[key] = defaultLayout('default', cols);
            for (const item of first.layouts[key]) item.visible = migrated['panel-' + item.id] !== false;
        }
        return { version: 1, active: 0, profiles: [first,
            { name: '계기판', kind: 'instruments', layouts: {}, disabled: [] },
            { name: '내비게이션', kind: 'navigation', layouts: {}, disabled: [] }] };
    }

    function save() {
        try { localStorage.setItem(storageKey, JSON.stringify(state)); }
        catch { $('layout-message').textContent = '브라우저에 레이아웃을 저장할 수 없습니다. JSON으로 내보낼 수 있습니다.'; }
    }

    const profile = () => state.profiles[state.active];
    function items() {
        const current = profile();
        return current.layouts[viewport] ||= defaultLayout(current.kind, sizes[viewport]);
    }

    // Keep temporary space for long readings out of saved profiles.
    function positionWidgets() {
        const expanded = rendered.some(item => widgets.get(item.id).extraRows);
        const layout = expanded ? fit(rendered.map(item => ({
            ...item, h: item.h + widgets.get(item.id).extraRows
        }))) : rendered;
        for (const item of layout) {
            widgets.get(item.id).panel.style.gridRow = (item.y + 1) + ' / span ' + item.h;
        }
    }

    function fitText(widget) {
        const { panel, content, heading, rows } = widget;
        if (!panel.clientWidth) return;
        const style = getComputedStyle(panel);
        const available = rows * rowStep - rowGap - heading.offsetHeight
            - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - parseFloat(style.rowGap);
        content.style.removeProperty('--fit-size');
        const text = content.querySelector('.widget-reading') || content;
        const textStyle = getComputedStyle(text);
        let size = parseFloat(textStyle.fontSize);
        const minimum = parseFloat(textStyle.getPropertyValue('--min-font'));
        while (content.offsetHeight > available && size > minimum) {
            size = Math.max(minimum, Math.floor(size * available / content.offsetHeight));
            content.style.setProperty('--fit-size', size + 'px');
        }
        const extraRows = Math.max(0, Math.ceil((content.offsetHeight - available) / rowStep));
        if (widget.extraRows === extraRows) return;
        widget.extraRows = extraRows;
        positionWidgets();
    }

    function paint(layout = items()) {
        rendered = layout;
        const byId = new Map(layout.map(item => [item.id, item]));
        grid.style.setProperty('--widget-columns', sizes[viewport]);
        grid.style.setProperty('--widget-row', Math.max(37, Math.min(75, Math.floor((window.innerHeight - 166) / 10))) + 'px');
        const style = getComputedStyle(grid);
        rowGap = parseFloat(style.rowGap);
        rowStep = parseFloat(style.gridAutoRows) + rowGap;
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
        }
        positionWidgets();
        document.dispatchEvent(new Event('dashboardlayout'));
    }

    function commitLayout(layout) {
        profile().layouts[viewport] = layout;
        paint();
        save();
    }

    function refreshViewport() {
        const width = document.documentElement.clientWidth;
        const portrait = matchMedia('(orientation: portrait)').matches;
        const bucket = portrait ? (width >= 700 ? 'tabletPortrait' : 'portrait')
            : width >= 1600 ? 'wide' : width >= 1000 ? 'landscape' : 'compact';
        if (bucket !== viewport) {
            drag = null;
            viewport = bucket;
            renderSettings();
        }
        paint();
    }

    function changePosition(layout, id, dx, dy, resize) {
        const changed = layout.map(item => ({ ...item }));
        const index = changed.findIndex(item => item.id === id);
        const item = changed[index];
        const cols = sizes[viewport];
        if (resize) {
            item.w = Math.min(cols - item.x, item.w + dx);
            item.h += dy;
        } else {
            item.x += dx;
            item.y += dy;
        }
        changed[index] = bounds(item, widgets.get(id), cols);
        return fit(changed, changed[index]);
    }

    function startDrag(event, id, resize) {
        if (!editing || drag || event.button !== 0) return;
        const cols = sizes[viewport];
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
        commitLayout(fit(list));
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

    function renderSettings() {
        const profiles = $('layout-profile');
        profiles.replaceChildren(...state.profiles.map((entry, i) => new Option(entry.name, i)));
        profiles.value = state.active;
        const names = { wide: '대형 화면', landscape: '데스크톱 가로', compact: '태블릿·휴대폰 가로', tabletPortrait: '대형 세로', portrait: '소형 세로' };
        $('layout-viewport').textContent = names[viewport];
        const current = items();
        const list = $('widget-settings');
        list.replaceChildren();
        for (const [id, widget] of widgets) {
            const item = current.find(entry => entry.id === id);
            const row = element('div', '', 'widget-setting');
            row.append(element('strong', widget.title));
            if (!item) {
                row.append(action('추가', () => {
                    const cols = sizes[viewport];
                    const y = Math.max(0, ...items().filter(entry => entry.visible).map(entry => entry.y + entry.h));
                    commitLayout([...items(), bounds({ id, x: 0, y, w: widget.minW, h: widget.minH }, widget, cols)]);
                    renderSettings();
                }));
            } else {
                const color = element('input');
                color.type = 'color';
                color.value = item.color || '#3b82f6';
                color.setAttribute('aria-label', widget.title + ' 강조색');
                color.addEventListener('input', () => changeWidget(id, { color: color.value }));
                row.append(toggleControl('표시', item.visible, visible => changeWidget(id, { visible })), color,
                    action('제거', () => { commitLayout(items().filter(entry => entry.id !== id)); renderSettings(); }));
                if (widget.large) row.append(toggleControl('큰 글씨', item.large, large => changeWidget(id, { large })));
                if (id === 'speed' || id === 'limit') row.append(toggleControl('mph', item.mph, mph => changeWidget(id, { mph })));
                if (id === 'nav') row.append(
                    toggleControl('주행 방향 고정', item.heading, heading => changeWidget(id, { heading })),
                    toggleControl('속도 연동 확대', item.autoZoom, autoZoom => changeWidget(id, { autoZoom })),
                    toggleControl('지나온 경로', item.trail, trail => changeWidget(id, { trail })));
            }
            list.append(row);
        }
        const warnings = $('smart-warning-settings');
        warnings.replaceChildren(...Object.entries(window.DashboardMetrics.warningLabels).map(([id, text]) => {
            return toggleControl(text, !profile().disabled.includes(id), enabled => {
                profile().disabled = profile().disabled.filter(value => value !== id);
                if (!enabled) profile().disabled.push(id);
                save();
            });
        }));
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
        const entry = copy ? sanitizeProfile({ ...profile(), name }) : { name: name.slice(0, 60), kind: 'default', layouts: {}, disabled: [] };
        state.profiles.push(entry);
        selectProfile(state.profiles.length - 1);
    }

    function selectProfile(index) {
        drag = null;
        state.active = index;
        paint();
        renderSettings();
        save();
    }

    function download() {
        const url = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, profile: profile() }, null, 2)], { type: 'application/json' }));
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
        for (const [id, title, , minW, minH] of legacy) register(id, title, { panel: $('panel-' + id), minW, minH });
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
        state = load();
        refreshViewport();
        window.addEventListener('resize', refreshViewport);
        $('layout-open').addEventListener('click', () => { renderSettings(); modal.showModal(); });
        $('layout-close').addEventListener('click', () => modal.close());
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
            if (confirm('현재 화면 크기의 기본 배치를 복원할까요?')) {
                commitLayout(defaultLayout(profile().kind, sizes[viewport]));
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

    window.DashboardLayout = { init, options: id => items().find(item => item.id === id) || {},
        warningEnabled: id => !profile().disabled.includes(id) };
})();
