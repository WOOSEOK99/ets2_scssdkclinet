(() => {
    'use strict';

    const labels = { speed: '제한속도 접근·초과', rest: '휴식 임박', late: '납품 지연 예상',
        fuel: '연료 부족 예상', damage: '차량·화물 손상 증가', air: '긴급 에어 압력' };
    const rows = new Map();
    const activeWarnings = new Set();
    let previousDamage;
    let previousGame;
    let damageUntil = 0;
    let lastData;
    let lastGuidance = null;

    const isNumber = Number.isFinite;
    const value = (n, unit = '', digits = 0) => isNumber(n) ? n.toFixed(digits) + unit : '—';
    const yes = flag => flag == null ? '—' : flag ? '켜짐' : '꺼짐';
    const percent = n => isNumber(n) ? value(n * 100, '%', 1) : '—';
    const gameTime = minutes => {
        if (!isNumber(minutes) || minutes < 0) return '—';
        const day = ['월', '화', '수', '목', '금', '토', '일'][Math.floor(minutes / 1440) % 7];
        const hours = Math.floor(minutes / 60) % 24;
        return `${day} ${String(hours).padStart(2, '0')}:${String(Math.floor(minutes) % 60).padStart(2, '0')}`;
    };
    const duration = minutes => {
        if (!isNumber(minutes)) return '—';
        const absolute = Math.abs(Math.floor(minutes));
        return (minutes < 0 ? '초과 ' : '') + (absolute >= 60 ? Math.floor(absolute / 60) + '시간 ' : '') + absolute % 60 + '분';
    };

    function fuelEnough(d) {
        const fuel = d.truck.fuel;
        const distance = d.navigation.distanceM;
        if (!d.job?.onJob || !(distance > 0) || !(fuel.capacity > 0) || !(fuel.avgConsumption > 0 || fuel.range > 0)) return null;
        return fuel.range >= distance / 1000;
    }

    function register(add) {
        function metric(id, title, fields, getters, options = {}) {
            const panel = add(id, title, { minW: fields.length > 2 ? 3 : 2, minH: Math.max(2, Math.ceil(fields.length / 2)), large: fields.length === 1, ...options });
            const container = document.createElement('div');
            container.className = 'widget-contents';
            container.style.setProperty('--rows', fields.length);
            panel.append(container);
            rows.set(id, {
                getters,
                readings: fields.map(field => {
                    const row = document.createElement('div');
                    const reading = document.createElement('span');
                    if (field) {
                        row.className = 'info-row';
                        const name = document.createElement('span');
                        name.textContent = field;
                        row.append(name);
                    } else reading.className = 'widget-reading';
                    reading.textContent = '—';
                    row.append(reading);
                    container.append(row);
                    return reading;
                })
            });
        }

        metric('speed', '속도계', [''], (d, o) => [value(Math.abs(d.truck.speed.kph) * (o.mph ? 0.621371 : 1), o.mph ? ' mph' : ' km/h')]);
        metric('rpm', '엔진 회전수', [''], d => [value(d.truck.rpm, ' RPM')]);
        metric('gear', '기어', [''], d => {
            const gear = d.truck.gear.displayed;
            return [!isNumber(gear) ? '—' : gear === 0 ? 'N' : (gear < 0 ? 'R' : 'D') + Math.abs(gear)];
        });
        metric('cruise', '크루즈 컨트롤', [''], d => [d.truck.cruiseControl.active ? value(d.truck.cruiseControl.speedKph, ' km/h') : '꺼짐']);
        metric('power', '전원 및 시동', ['전원', '엔진'], d => [yes(d.truck.electricEnabled), yes(d.truck.engineEnabled)]);
        metric('coolant', '냉각수 온도', [''], d => [value(d.truck.engine.waterTemperature, ' °C', 1)]);
        metric('oil', '엔진 오일', ['온도', '압력'], d => [value(d.truck.engine.oilTemperature, ' °C', 1), value(d.truck.engine.oilPressure, ' psi', 1)]);
        metric('battery', '배터리 전압', [''], d => [value(d.truck.engine.batteryVoltage, ' V', 1)]);
        metric('brakes', '제동 상태', ['브레이크 온도', '에어 압력'], d => [value(d.truck.brake.brakeTemperature, ' °C', 1), value(d.truck.brake.airPressure, ' psi', 1)]);
        metric('axles', '차동 잠금 및 액슬', ['차동 잠금', '트럭 리프트 액슬', '트레일러 리프트 액슬'], d => [yes(d.truck.differentialLock), yes(d.truck.liftAxle), yes(d.truck.trailerLiftAxle)]);
        metric('retarder', '리타더 단계', [''], d => [d.truck.config.retarderSteps > 0 ? `${d.truck.brake.retarderLevel} / ${d.truck.config.retarderSteps}` : '—']);
        metric('truck', '트럭 정보', ['제조사', '모델', '번호판', '총 주행거리'], d => [d.truck.config.truckBrand, d.truck.config.truckModel, d.truck.config.licensePlate, value(d.truck.odometer, ' km', 1)]);
        metric('fuel', '연료 관리', ['잔량 / 용량', '예상 주행거리', '평균 연비', '목적지까지 연료'], d => {
            const f = d.truck.fuel;
            const enough = fuelEnough(d);
            return [f.capacity > 0 ? `${value(f.amount)} / ${value(f.capacity, ' L')}` : '—', f.capacity > 0 && (f.range > 0 || f.avgConsumption > 0) ? value(f.range, ' km') : '—',
                f.avgConsumption > 0 ? value(f.avgConsumption * 100, ' L/100 km', 1) : '—', enough == null ? '—' : enough ? '충분 추정' : '부족 예상'];
        });
        metric('adblue', '요소수', ['잔량 / 용량', '경고'], d => [d.truck.adblue.capacity > 0 ? `${value(d.truck.adblue.amount)} / ${value(d.truck.adblue.capacity, ' L')}` : '—', yes(d.truck.adblue.warning)]);
        metric('controls', '운전 입력', ['조향', '엑셀', '브레이크', '클러치'], d => {
            const controls = d.controls.game;
            return [percent(controls.steering), percent(controls.throttle), percent(controls.brake), percent(controls.clutch)];
        });
        metric('clock', '게임 시간', ['요일 및 시간', '다음 휴식'], d => [gameTime(d.clock?.minutes), d.clock?.restMinutes === 0 ? '—' : duration(d.clock?.restMinutes)]);
        metric('limit', '제한속도', [''], (d, o) => [d.navigation.speedLimitKph > 0 ? value(d.navigation.speedLimitKph * (o.mph ? 0.621371 : 1), o.mph ? ' mph' : ' km/h') : '제한 없음']);
        metric('remaining', '남은 거리', [''], d => [d.navigation.distanceM > 0 ? value(d.navigation.distanceM / 1000, ' km', 1) : '—']);
        metric('eta', '예상 도착', ['소요 시간', '게임 시각 추정'], d => {
            const minutes = d.navigation.timeRemainingSec / 60;
            return minutes > 0 ? [duration(minutes), gameTime(d.clock?.minutes + minutes)] : [];
        });
        metric('deadline', '납품 기한', [''], d => [d.job?.onJob && d.job.deliveryTime.value > 0 ? duration(d.job.deliveryTime.remainingMin) : '—']);
        metric('cargo', '운송 상세', ['출발 회사', '도착 회사', '화물', '적재', '화물 손상', '운송 종류', '예상 수익', '진행률 추정'], d => {
            const j = d.job;
            if (!j?.onJob) return [];
            const progress = j.plannedDistanceKm > 0 && d.navigation.distanceM > 0
                ? percent(Math.max(0, Math.min(1, 1 - d.navigation.distanceM / (1000 * j.plannedDistanceKm)))) : '—';
            return [j.source.company, j.destination.company, j.cargo.name, j.cargoLoaded ? '적재됨' : '미적재', percent(j.cargo.damage), j.market,
                j.income?.toLocaleString() + (d.system.game === 'ATS' ? ' $' : ' €'), progress];
        }, { minH: 5 });
        metric('trailer-count', '연결된 트레일러', [''], d => [value(d.trailers?.filter(t => t.attached).length, '대')]);
        const trailers = add('trailers', '트레일러 상세', { minW: 3, minH: 3 });
        const details = document.createElement('div');
        details.className = 'widget-contents';
        details.textContent = '—';
        trailers.append(details);
        rows.set('trailers', { readings: [details], getters: d => {
            const result = d.trailers?.filter(t => t.id || t.name || t.attached).map(t => `${[t.name || t.id || '트레일러', t.licensePlate, t.attached ? '연결' : '해제'].filter(Boolean).join(' · ')}\n차체 ${percent(t.damage.body)} · 섀시 ${percent(t.damage.chassis)} · 타이어 ${percent(t.damage.wheels)}`);
            details.style.whiteSpace = 'pre-line';
            return [result?.join('\n\n') || '연결된 트레일러 없음'];
        } });
        metric('smart', '스마트 경고', [''], () => [[...activeWarnings].map(id => labels[id]).join(' · ') || '경고 없음']);
        metric('nav-turn', '다음 방향 안내', [''], () => {
            const g = lastGuidance;
            if (!g || g.status === 'idle') return ['안내 대기'];
            if (g.status === 'arrived') return ['🏁 목적지 도착'];
            const icon = window.NavGuidance ? (window.NavGuidance.TURN_ICONS[g.nextManeuver?.type] || '') : '';
            const dist = window.NavGuidance ? window.NavGuidance.formatDist(g.nextManeuverDistM) : '—';
            if (g.nextManeuver) return [`${icon} ${g.nextManeuver.label} (${dist})`];
            return [`목적지까지 ${window.NavGuidance ? window.NavGuidance.formatDist(g.remainingM) : '—'}`];
        }, { minW: 3, minH: 2 });
        metric('nav-eta', '자체 경로 도착 예정', ['남은 시간', '게임 시각 추정', 'GPS 대비'], d => {
            const g = lastGuidance;
            if (!g || g.status === 'idle' || !Number.isFinite(g.remainingSec)) return [];
            const min = g.remainingSec / 60;
            const gpsSec = d.navigation?.timeRemainingSec;
            let delta = '—';
            if (Number.isFinite(gpsSec) && gpsSec > 0) {
                const diffMin = Math.round((g.remainingSec - gpsSec) / 60);
                delta = diffMin === 0 ? '동일' : (diffMin > 0 ? `+${diffMin}분` : `${diffMin}분`);
            }
            return [duration(min), gameTime(d.clock?.minutes + min), delta];
        }, { minW: 3, minH: 2 });
        metric('nav-route', '경로 정보', ['상태', '목적지', '자체 남은 거리', '페리 / 열차'], () => {
            const g = lastGuidance;
            if (!g || g.status === 'idle') return ['대기', '—', '—', '—'];
            const scaleSuffix = g.scaleLabel ? ` (${g.scaleLabel})` : '';
            const srcPrefix = g.destinationSource === 'cargo' ? '화물 자동' : g.destinationSource === 'manual' ? '수동' : '자체';
            const statusText = g.status === 'arrived' ? `${srcPrefix} · 도착`
                : g.pausedByUser ? `${srcPrefix} · 중지됨`
                : g.status === 'off_route' ? `${srcPrefix} · 이탈/재탐색`
                : g.status === 'ready' ? `${srcPrefix} · 대기${scaleSuffix}`
                : `${srcPrefix} · 안내 중${scaleSuffix}`;
            const distText = window.NavGuidance ? window.NavGuidance.formatDist(g.remainingM) : '—';
            const transfer = `페리 ${g.ferryCount || 0} · 열차 ${g.trainCount || 0}`;
            return [statusText, g.destinationLabel || '—', distText, transfer];
        }, { minW: 3, minH: 2 });
        window.DashboardJournal?.register(add);
    }

    function smartWarnings(d) {
        const t = d.truck;
        const j = d.job;
        const n = d.navigation;
        const damage = [t.damage.engine, t.damage.transmission, t.damage.cabin, t.damage.chassis, t.damage.wheelsAvg,
            j?.onJob ? j.cargo.damage : null];
        for (const trailer of d.trailers || []) {
            damage.push(...(trailer.attached ? [trailer.damage.body, trailer.damage.chassis, trailer.damage.wheels] : [null, null, null]));
        }
        if (previousGame !== d.system.game) { previousDamage = null; activeWarnings.clear(); damageUntil = 0; }
        previousGame = d.system.game;
        if (previousDamage && damage.some((amount, i) => isNumber(amount) && isNumber(previousDamage[i]) && amount - previousDamage[i] >= 0.002)) {
            damageUntil = Date.now() + 8000;
        }
        previousDamage = damage;
        const limit = n.speedLimitKph;
        const conditions = {
            speed: limit > 0 && t.speed.kph > 0 && t.speed.kph >= limit - (activeWarnings.has('speed') ? 5 : 2),
            rest: isNumber(d.clock?.restMinutes) && d.clock.restMinutes !== 0 && d.clock.restMinutes <= 45,
            late: Boolean(j?.onJob && j.deliveryTime.value > 0 && (j.deliveryTime.remainingMin < 0 || n.timeRemainingSec > 0 && n.timeRemainingSec / 60 > j.deliveryTime.remainingMin)),
            fuel: fuelEnough(d) === false || t.fuel.warning,
            damage: damageUntil > Date.now(),
            air: t.brake.airPressureEmergencyWarning
        };
        for (const [id, triggered] of Object.entries(conditions)) {
            if (triggered && window.DashboardLayout.warningEnabled(id)) {
                if (!activeWarnings.has(id)) showToast(labels[id], id === 'air' ? 'var(--accent-red)' : '#9a500c');
                activeWarnings.add(id);
            } else activeWarnings.delete(id);
        }
        document.getElementById('speed-limit-container').classList.toggle('speed-alert', activeWarnings.has('speed'));
    }

    function display() {
        const online = lastData?.system.sdkActive;
        const navIds = new Set(['nav-turn', 'nav-eta', 'nav-route']);
        for (const [id, entry] of rows) {
            const options = window.DashboardLayout.options(id);
            const active = navIds.has(id) ? (options.visible && (online || (lastGuidance && lastGuidance.status !== 'idle'))) : (online && options.visible);
            const values = active ? entry.getters(lastData || { truck: {}, job: {}, navigation: {}, clock: {}, system: {} }, options) : [];
            entry.readings.forEach((node, index) => {
                const text = String(values[index] ?? '—') || '—';
                if (node.textContent !== text) node.textContent = text;
            });
        }
    }

    function update(data) {
        lastData = data;
        if (data?.system.sdkActive) smartWarnings(data);
        else { previousGame = null; previousDamage = null; activeWarnings.clear(); damageUntil = 0; }
        display();
    }

    document.addEventListener('dashboardlayout', display);
    document.addEventListener('dashboardguidance', ev => {
        lastGuidance = ev.detail || null;
        display();
    });
    window.DashboardMetrics = { register, update, warningLabels: labels };
})();
