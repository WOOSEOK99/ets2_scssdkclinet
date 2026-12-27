(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.NavReplay = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const EVENT_TYPES = new Set([
        'route', 'maneuver', 'off_route', 'reroute', 'guidance',
        'waypoint', 'arrived', 'tracking', 'telemetry', 'error', 'cargo_match'
    ]);

    function parseJsonl(text) {
        const records = [];
        const driveFrames = [];
        const events = [];
        let malformedLines = 0;
        let game = '';
        let sessionId = '';

        const lines = String(text || '').split(/\r?\n/);
        for (const raw of lines) {
            const line = raw.trim();
            if (!line) continue;
            let rec;
            try {
                rec = JSON.parse(line);
            } catch {
                malformedLines++;
                continue;
            }
            if (!rec || typeof rec !== 'object') {
                malformedLines++;
                continue;
            }
            if (!sessionId && typeof rec.sessionId === 'string') sessionId = rec.sessionId;
            if (!game && typeof rec.game === 'string' && rec.game) game = rec.game.toUpperCase();
            records.push(rec);
            if (rec.type === 'drive') {
                driveFrames.push(rec);
            } else if (EVENT_TYPES.has(rec.type)) {
                events.push(rec);
            }
        }

        const startMs = driveFrames.length > 0 && Number.isFinite(driveFrames[0].ms)
            ? driveFrames[0].ms
            : (records.length > 0 && Number.isFinite(records[0].ms) ? records[0].ms : 0);
        const endMs = driveFrames.length > 0 && Number.isFinite(driveFrames[driveFrames.length - 1].ms)
            ? driveFrames[driveFrames.length - 1].ms
            : (records.length > 0 && Number.isFinite(records[records.length - 1].ms) ? records[records.length - 1].ms : startMs);

        return {
            sessionId,
            game: game || 'ETS2',
            records,
            driveFrames,
            events,
            malformedLines,
            startMs,
            endMs,
            durationMs: Math.max(0, endMs - startMs)
        };
    }

    function buildTelemetryFrame(driveRec, fallbackGame) {
        const r = driveRec || {};
        const game = (r.game || fallbackGame || 'ETS2').toUpperCase();
        const kph = Number.isFinite(Number(r.speedKph)) ? Number(r.speedKph) : 0;
        const speedLimitKph = Number.isFinite(Number(r.speedLimitKph)) ? Number(r.speedLimitKph) : 0;
        const gpsDist = Number.isFinite(Number(r.gpsDistanceM)) ? Number(r.gpsDistanceM) : 0;
        const gpsTime = Number.isFinite(Number(r.gpsTimeSec)) ? Number(r.gpsTimeSec) : 0;

        const rawGear = Number(r.gear);
        const gearVal = Number.isFinite(rawGear) ? rawGear : (kph < -0.5 ? -1 : (kph > 1 ? 1 : 0));
        const parkingBrakeVal = Boolean(r.parkingBrake);

        return {
            system: {
                gameRunning: true,
                sdkActive: true,
                gamePaused: Boolean(r.paused),
                game,
                dllVersion: 0,
                timestamp: Number.isFinite(Number(r.ms)) ? Number(r.ms) : Date.now(),
                simulated: true,
                replaying: true
            },
            clock: {
                minutes: Number.isFinite(Number(r.clockMinutes)) ? Number(r.clockMinutes) : 0,
                restMinutes: 0,
                localScale: Number.isFinite(Number(r.localScale)) ? Number(r.localScale) : (game === 'ATS' ? 20 : 19)
            },
            truck: {
                electricEnabled: true,
                engineEnabled: true,
                speed: { ms: kph / 3.6, kph, mph: kph * 0.621371 },
                gear: { selected: gearVal, displayed: gearVal },
                rpm: Math.abs(kph) > 1 ? 1100 : 600,
                fuel: { amount: 0, capacity: 0, avgConsumption: 0, range: 0, warning: false },
                adblue: { amount: 0, capacity: 0, warning: false },
                brake: {
                    parkingBrake: parkingBrakeVal, motorBrake: false, retarderLevel: 0,
                    airPressure: 0, airPressureWarning: false, airPressureEmergencyWarning: false,
                    brakeTemperature: 0
                },
                cruiseControl: { active: false, speedKph: 0 },
                lights: {
                    parking: false, beamLow: false, beamHigh: false, beacon: false,
                    brakeLights: false, reverseLights: false,
                    blinkerLeft: { active: false, on: false },
                    blinkerRight: { active: false, on: false },
                    hazard: false, auxFront: 'None', auxRoof: 'None'
                },
                warnings: { oilPressure: false, waterTemperature: false, batteryVoltage: false },
                engine: { oilPressure: 0, oilTemperature: 0, waterTemperature: 0, batteryVoltage: 0 },
                wipers: false,
                odometer: 0,
                differentialLock: false,
                liftAxle: false,
                liftAxleIndicator: false,
                trailerLiftAxle: false,
                trailerLiftAxleIndicator: false,
                damage: { engine: 0, transmission: 0, cabin: 0, chassis: 0, wheelsAvg: 0 },
                position: {
                    x: Number.isFinite(Number(r.x)) ? Number(r.x) : 0,
                    y: Number.isFinite(Number(r.y)) ? Number(r.y) : 0,
                    z: Number.isFinite(Number(r.z)) ? Number(r.z) : 0,
                    heading: Number.isFinite(Number(r.heading)) ? Number(r.heading) : 0,
                    pitch: 0,
                    roll: 0
                },
                config: {
                    truckBrand: '재현 모드',
                    truckModel: r.sessionId ? `로그 ${r.sessionId.slice(0, 12)}` : '오프라인 로그',
                    licensePlate: '',
                    maxRpm: 2500,
                    forwardGears: 12,
                    reverseGears: 2,
                    retarderSteps: 0,
                    wheelCount: 6
                }
            },
            trailers: [],
            job: {
                onJob: Boolean(r.onJob),
                specialJob: false,
                cargoLoaded: typeof r.cargoLoaded === 'boolean' ? r.cargoLoaded : null,
                market: '',
                income: 0,
                plannedDistanceKm: 0,
                cargo: { name: '', id: '', massKg: 0, unitCount: 0, damage: 0 },
                source: {
                    city: r.jobSourceCity || '', cityId: r.jobSourceCityId || '',
                    company: r.jobSourceCompany || '', companyId: r.jobSourceCompanyId || ''
                },
                destination: {
                    city: r.jobDestCity || '',
                    cityId: r.jobDestCityId || '',
                    company: r.jobDestCompany || '',
                    companyId: r.jobDestCompanyId || ''
                },
                deliveryTime: { value: 0, remainingMin: 0 }
            },
            navigation: {
                speedLimitKph,
                distanceM: gpsDist,
                timeRemainingSec: gpsTime
            },
            controls: {
                input: { steering: 0, throttle: 0, brake: 0, clutch: 0 },
                game: { steering: 0, throttle: 0, brake: 0, clutch: 0 }
            },
            events: {
                jobDelivered: false, jobCancelled: false, jobFinished: false,
                fined: false, tollgate: false, ferry: false, train: false,
                refuel: false, refuelPayed: false
            }
        };
    }

    function createPlayer(parsed, handlers) {
        const frames = parsed && Array.isArray(parsed.driveFrames) ? parsed.driveFrames : [];
        const events = parsed && Array.isArray(parsed.events) ? parsed.events : [];
        const cb = handlers || {};
        const setTimeoutFn = cb.setTimeout || (typeof setTimeout === 'function' ? setTimeout : null);
        const clearTimeoutFn = cb.clearTimeout || (typeof clearTimeout === 'function' ? clearTimeout : null);

        let index = 0;
        let speed = 1;
        let playing = false;
        let active = frames.length > 0;
        let timer = null;
        let lastEmittedEventIdx = -1;

        function clearTimer() {
            if (timer != null && clearTimeoutFn) {
                clearTimeoutFn(timer);
                timer = null;
            }
        }

        function emitState() {
            if (typeof cb.onStateChange === 'function') cb.onStateChange(getState());
        }

        function emitFrameAndEvents(idx, emitPreviousEvents) {
            if (!frames.length) return;
            index = Math.max(0, Math.min(frames.length - 1, idx));
            const rec = frames[index];
            const frame = buildTelemetryFrame(rec, parsed.game);
            if (typeof cb.onFrame === 'function') cb.onFrame(frame, index, rec);

            if (typeof cb.onEvent === 'function' && Number.isFinite(rec.ms)) {
                if (emitPreviousEvents) {
                    let latest = -1;
                    for (let i = 0; i < events.length; i++) {
                        if (Number.isFinite(events[i].ms) && events[i].ms <= rec.ms) latest = i;
                    }
                    lastEmittedEventIdx = latest;
                } else {
                    for (let i = lastEmittedEventIdx + 1; i < events.length; i++) {
                        if (Number.isFinite(events[i].ms) && events[i].ms <= rec.ms) {
                            cb.onEvent(events[i], i);
                            lastEmittedEventIdx = i;
                        } else if (Number.isFinite(events[i].ms) && events[i].ms > rec.ms) {
                            break;
                        }
                    }
                }
            }
        }

        function scheduleNext() {
            clearTimer();
            if (!playing || !active || index >= frames.length - 1) {
                if (playing && index >= frames.length - 1) {
                    playing = false;
                    emitState();
                }
                return;
            }
            const curMs = Number(frames[index].ms) || 0;
            const nextMs = Number(frames[index + 1].ms) || curMs + 1000;
            const rawDelta = Math.max(50, nextMs - curMs);
            // Clamp huge idle gaps so replay never stalls waiting on a long game pause.
            const delayMs = Math.min(1500, Math.max(20, Math.round(rawDelta / speed)));
            if (setTimeoutFn) {
                timer = setTimeoutFn(() => {
                    timer = null;
                    if (!playing || !active) return;
                    emitFrameAndEvents(index + 1, false);
                    emitState();
                    scheduleNext();
                }, delayMs);
            }
        }

        function play() {
            if (!frames.length) return;
            active = true;
            if (index >= frames.length - 1) {
                index = 0;
                lastEmittedEventIdx = -1;
            }
            playing = true;
            emitFrameAndEvents(index, index === 0 ? false : true);
            emitState();
            scheduleNext();
        }

        function pause() {
            playing = false;
            clearTimer();
            emitState();
        }

        function stop() {
            playing = false;
            active = false;
            clearTimer();
            index = 0;
            lastEmittedEventIdx = -1;
            emitState();
            if (typeof cb.onStop === 'function') cb.onStop();
        }

        function seek(targetIndex) {
            if (!frames.length) return;
            active = true;
            emitFrameAndEvents(targetIndex, true);
            emitState();
            if (playing) scheduleNext();
        }

        function seekToMs(ms) {
            if (!frames.length) return;
            let best = 0;
            let bestDiff = Infinity;
            for (let i = 0; i < frames.length; i++) {
                const diff = Math.abs((Number(frames[i].ms) || 0) - ms);
                if (diff < bestDiff) { bestDiff = diff; best = i; }
            }
            seek(best);
        }

        function setSpeed(mult) {
            const v = Number(mult);
            if (!Number.isFinite(v) || v <= 0) return;
            speed = Math.max(0.25, Math.min(20, v));
            emitState();
            if (playing) scheduleNext();
        }

        function getState() {
            const rec = frames[index] || null;
            return {
                active,
                playing,
                speed,
                index,
                total: frames.length,
                currentMs: rec && Number.isFinite(rec.ms) ? rec.ms : 0,
                startMs: parsed ? parsed.startMs : 0,
                endMs: parsed ? parsed.endMs : 0,
                durationMs: parsed ? parsed.durationMs : 0,
                game: parsed ? parsed.game : 'ETS2',
                sessionId: parsed ? parsed.sessionId : ''
            };
        }

        return {
            play,
            pause,
            stop,
            seek,
            seekToMs,
            setSpeed,
            getState,
            isActive: () => active
        };
    }

    return { parseJsonl, buildTelemetryFrame, createPlayer };
});
