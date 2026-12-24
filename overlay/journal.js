(() => {
    'use strict';

    const states = { active: '운송 중', delivered: '배달 완료', cancelled: '취소', interrupted: '중단' };
    const eventNames = { fine: '벌금', toll: '통행료', ferry: '페리', train: '열차', refuel: '주유' };
    const date = value => value ? new Date(value).toLocaleString('ko-KR') : '—';
    const num = (value, suffix = '') => Number.isFinite(value) ? value.toLocaleString('ko-KR', { maximumFractionDigits: 2 }) + suffix : '—';
    let dialog, period, summary, history, events, detail, message, snapshot;
    let requestGeneration = 0;
    let detailGeneration = 0;

    function create(tag, text = '', cls = '') {
        const node = document.createElement(tag);
        node.textContent = text;
        if (cls) node.className = cls;
        return node;
    }

    function button(text, action) {
        const node = create('button', text, 'btn-settings');
        node.type = 'button';
        node.addEventListener('click', action);
        return node;
    }

    function link(text, href) {
        const node = create('a', text, 'btn-settings');
        node.href = href;
        return node;
    }

    function table(headers, rows) {
        if (!rows.length) return create('p', '기록 없음');
        const wrapper = create('div', '', 'journal-table-wrap');
        const node = create('table', '', 'journal-table');
        const header = node.createTHead().insertRow();
        for (const title of headers) {
            const cell = create('th', title);
            cell.scope = 'col';
            header.append(cell);
        }
        const body = node.createTBody();
        for (const record of rows) {
            const row = body.insertRow();
            for (const value of record) {
                const cell = row.insertCell();
                if (value instanceof Node) cell.append(value);
                else cell.textContent = value;
            }
        }
        wrapper.append(node);
        return wrapper;
    }

    async function get(path) {
        const response = await fetch(path, { cache: 'no-store' });
        if (!response.ok) throw new Error(response.status === 503 ? '서버에서 운송 일지를 열 수 없습니다.' : '운송 기록을 읽을 수 없습니다.');
        return response.json();
    }

    function recentEvents(list) {
        return table(['기록 시각', '항목', '상세', '확인된 비용', '주유량'], list.map(event => [
            date(event.observedAt), event.game + ' ' + (eventNames[event.kind] || event.kind), event.details || '—', num(event.cost), num(event.liters, ' L')
        ]));
    }

    function renderSummary() {
        if (!snapshot) return;
        summary.replaceChildren(table(['게임', '완료', '취소', '중단', '실제 거리', '수익', '확인된 비용', '누적 벌금', 'SDK 연비 평균'],
            (snapshot.periods[period.value] || []).map(row => [row.game, row.completed, row.cancelled, row.interrupted,
                num(row.distanceKm, ' km'), num(row.revenue), num(row.costs), num(row.fines), num(row.averageConsumption, ' L/100 km')])));
    }

    async function loadDetail(id) {
        const generation = ++detailGeneration;
        detail.replaceChildren(create('h3', '운송 상세'), create('p', '기록을 불러오는 중…'));
        try {
            const data = await get('/api/journal/trip/' + encodeURIComponent(id));
            if (generation !== detailGeneration) return;
            const t = data.trip;
            const fields = [
                ['상태', states[t.status] || t.status], ['수집 시작', date(t.observedAt)], ['종료 감지', date(t.finishedAt)],
                ['게임 시작 (누적 분)', num(t.gameStartMinutes)], ['게임 종료 (누적 분)', num(t.gameFinishMinutes)],
                ['출발지', [t.sourceCity, t.sourceCompany].filter(Boolean).join(' · ') || '—'],
                ['목적지', [t.destinationCity, t.destinationCompany].filter(Boolean).join(' · ') || '—'],
                ['화물', t.cargo || '—'], ['화물 무게', num(t.cargoMassKg, ' kg')], ['운송 종류', t.market || '—'],
                ['계획 거리', num(t.plannedKm, ' km')], ['실제 주행 거리 (SDK)', num(t.distanceKm, ' km')],
                ['관측 거리 (주행계 추정)', num(t.observedOdometerKm, ' km')], ['화물 손상', num(t.cargoDamage == null ? null : t.cargoDamage * 100, '%')],
                ['예상 수익', num(t.expectedIncome)], ['실제 수익', num(t.revenue)], ['취소 비용', num(t.cancellationCost)],
                ['획득 경험치', num(t.experience, ' XP')], ['SDK 연비', num(t.averageConsumption, ' L/100 km')]
            ];
            detail.replaceChildren(create('h3', '운송 상세'), table(['항목', '값'], fields), create('h3', '운송별 이벤트'), recentEvents(data.events));
            detail.scrollIntoView({ block: 'nearest' });
        } catch (error) {
            if (generation === detailGeneration) detail.replaceChildren(create('p', error.message));
        }
    }

    async function refresh() {
        const generation = ++requestGeneration;
        message.textContent = '기록을 불러오는 중…';
        try {
            const result = await get('/api/journal');
            if (generation !== requestGeneration) return;
            snapshot = result;
            message.textContent = '';
            renderSummary();
            history.replaceChildren(table(['게임', '경로', '화물', '상태', '기록 시각', ''], snapshot.trips.map(trip => [
                trip.game, [trip.sourceCity, trip.destinationCity].map(city => city || '—').join(' → '),
                trip.cargo || '—', states[trip.status] || trip.status, date(trip.finishedAt || trip.observedAt),
                button('상세', () => loadDetail(trip.id))
            ])));
            events.replaceChildren(recentEvents(snapshot.events));
        } catch (error) {
            if (generation === requestGeneration) message.textContent = error.message;
        }
    }

    function init() {
        if (dialog) return;
        dialog = create('dialog', '', 'dashboard-dialog journal-dialog');
        dialog.setAttribute('aria-label', '운송 일지 및 통계');
        message = create('p', '', 'journal-message');
        message.setAttribute('role', 'status');
        period = create('select');
        period.setAttribute('aria-label', '통계 기간');
        for (const [value, name] of [['day', '오늘'], ['week', '이번 주'], ['month', '이번 달'], ['all', '전체']]) period.add(new Option(name, value));
        period.value = 'week';
        period.addEventListener('change', renderSummary);
        summary = create('section');
        history = create('section');
        events = create('section');
        detail = create('section');
        const actions = create('div', '', 'settings-actions');
        actions.append(period, button('새로고침', refresh), link('운송 CSV', '/api/journal/trips.csv'),
            link('이벤트 CSV', '/api/journal/events.csv'), button('닫기', () => dialog.close()));
        dialog.append(create('h2', '운송 일지 및 통계'), actions, message, summary,
            create('p', '수익과 비용은 게임별 SDK 통화로 표시합니다. SDK 연비는 완료한 운송에서 수집한 차량 평균값입니다.', 'journal-note'),
            create('h3', '최근 운송'), history, detail, create('h3', '최근 이벤트'), events);
        document.body.append(dialog);
    }

    function open() {
        init();
        document.getElementById('settings-modal')?.close();
        if (!dialog.open) dialog.showModal();
        refresh();
    }

    function register(add) {
        const widget = add('journal', '운송 일지', { minH: 2, minW: 2 });
        widget.append(button('운송 기록 열기', open));
        document.getElementById('dashboard-journal').addEventListener('click', open);
    }

    window.DashboardJournal = { register };
})();
