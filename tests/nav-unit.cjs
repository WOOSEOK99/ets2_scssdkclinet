'use strict';

const assert = require('node:assert/strict');
const NavPoi = require('../overlay/nav-poi.js');
const NavGuidance = require('../overlay/nav-guidance.js');
const NavReplay = require('../overlay/nav-replay.js');

// 1. Coordinate projection / unprojection round-trip
{
    const lin = NavPoi.createProjector({
        source: 'generated',
        bounds: { x1: -60000, x2: 70000, y1: -70000, y2: 60000 },
        tiles: { projection: 'linear', width: 16384, height: 16384, maxZoom: 5, tileSize: 512, format: '{z}/{x}/{y}.png', sample: '0/0/0.png' }
    });
    const pt = lin.project(10070.25, -9794.41);
    const back = lin.unproject(pt[0], pt[1]);
    assert.ok(Math.abs(back.x - 10070.25) < 0.01, 'linear round-trip x');
    assert.ok(Math.abs(back.z - (-9794.41)) < 0.01, 'linear round-trip z');

    const ets2 = NavPoi.createProjector({ tiles: { projection: 'builtin-ets2' } });
    const ept = ets2.project(-18562, -11736.2);
    const eback = ets2.unproject(ept[0], ept[1]);
    assert.ok(Math.abs(eback.x - (-18562)) < 0.01, 'builtin-ets2 round-trip x');
    assert.ok(Math.abs(eback.z - (-11736.2)) < 0.01, 'builtin-ets2 round-trip z');

    const ats = NavPoi.createProjector({ tiles: { projection: 'builtin-ats' } });
    const apt = ats.project(-46944.1, 31604);
    const aback = ats.unproject(apt[0], apt[1]);
    assert.ok(Math.abs(aback.x - (-46944.1)) < 0.01, 'builtin-ats round-trip x');
    assert.ok(Math.abs(aback.z - 31604) < 0.01, 'builtin-ats round-trip z');
}

// 2. Builtin map missing POI handling (never fabricate POIs)
{
    const idx = NavPoi.buildIndex(
        { source: 'builtin', cities: [{ id: 'berlin', name: 'Berlin', country: 'germany', x: 10000, z: -10000 }] },
        { source: 'builtin', companies: [], facilities: [] }
    );
    assert.equal(idx.hasPoiData, false);
    assert.equal(idx.companies.length, 0);
    assert.equal(idx.facilities.length, 0);
    assert.equal(NavPoi.search(idx, 'berlin').length, 1);
    assert.equal(NavPoi.nearest(idx, 'fuel', { x: 10000, z: -10000 }).length, 0);
    const fallback = NavPoi.matchCargoDestination(idx, { onJob: true, destination: { cityId: 'berlin', city: 'Berlin', companyId: 'trameri', company: 'Trameri' } });
    assert.equal(fallback.matchType, 'city');
}

// 3. Generated POI search, diacritics, nearest, and cargo destination matching
{
    const idx = NavPoi.buildIndex(
        {
            source: 'generated',
            cities: [
                { id: 'muenchen', name: 'München', country: 'Germany', x: 1000, z: 2000 },
                { id: 'berlin', name: 'Berlin', country: 'Germany', x: 10000, z: -10000 }
            ]
        },
        {
            source: 'generated',
            companies: [
                { id: 'trameri', name: 'Trameri', cityId: 'berlin', city: 'Berlin', country: 'Germany', x: 10200, z: -9900 },
                { id: 'posped', name: 'Posped', cityId: 'muenchen', city: 'München', country: 'Germany', x: 1100, z: 2100 }
            ],
            facilities: [
                { kind: 'fuel', name: '주유소', cityId: 'berlin', city: 'Berlin', x: 10050, z: -10000 },
                { kind: 'fuel', name: '주유소', cityId: 'berlin', city: 'Berlin', x: 10900, z: -10000 },
                { kind: 'ferry', name: '페리 터미널', cityId: 'calais', city: 'Calais', x: 500, z: 500 },
                { kind: 'train', name: '열차 터미널', cityId: 'calais', city: 'Calais', x: 200, z: 200 }
            ]
        }
    );
    assert.equal(idx.hasPoiData, true);
    assert.equal(NavPoi.search(idx, 'munchen')[0].id, 'muenchen', 'diacritic search');
    assert.equal(NavPoi.search(idx, 'germany', { kinds: ['city'] }).length, 2, 'country filter');
    const nearFuel = NavPoi.nearest(idx, 'fuel', { x: 10000, z: -10000 }, 2);
    assert.equal(Math.round(nearFuel[0].distanceM), 50);
    assert.equal(Math.round(nearFuel[1].distanceM), 900);
    const nearTransfer = NavPoi.nearest(idx, 'ferry_train', { x: 0, z: 0 }, 2);
    assert.equal(nearTransfer[0].kind, 'train');
    assert.equal(nearTransfer[1].kind, 'ferry');

    const exact = NavPoi.matchCargoDestination(idx, { onJob: true, destination: { cityId: 'berlin', companyId: 'trameri', company: 'Trameri' } });
    assert.equal(exact.matchType, 'exact');
    assert.equal(exact.target.x, 10200);
}

// 4. NavGuidance: matching, remaining distance, off-route persistence + cooldown, maneuver, arrival
{
    const route = {
        ok: true,
        totalDistanceM: 1000,
        totalTimeSec: 100,
        polyline: [[0, 0, 0], [500, 0, 0], [500, 500, 0]],
        maneuvers: [
            { type: 'right', label: '우회전', x: 500, z: 0, atDistanceM: 500 },
            { type: 'arrive', label: '목적지 도착', x: 500, z: 500, atDistanceM: 1000 }
        ]
    };
    const tr = NavGuidance.createTracker(route, { waypoints: [{ x: 250, z: 0 }] });

    const s1 = tr.update({ x: 250, z: 0 }, 1000);
    assert.equal(s1.status, 'guiding');
    assert.ok(Math.abs(s1.remainingM - 750) < 1);
    assert.equal(s1.nextManeuver.type, 'right');
    assert.ok(Math.abs(s1.nextManeuverDistM - 250) < 1);
    assert.deepEqual(s1.passedWaypoints, [0]);
    assert.equal(s1.shouldReroute, false);

    // Off-route < 3s does NOT trigger reroute yet
    const off1 = tr.update({ x: 250, z: 120 }, 2000);
    assert.equal(off1.status, 'off_route');
    assert.equal(off1.shouldReroute, false);

    // Off-route >= 3s triggers reroute once
    const off2 = tr.update({ x: 250, z: 120 }, 5100);
    assert.equal(off2.status, 'off_route');
    assert.equal(off2.shouldReroute, true);

    // Cooldown prevents immediate second reroute
    const off3 = tr.update({ x: 250, z: 120 }, 7000);
    assert.equal(off3.shouldReroute, false);

    // After 5s cooldown, reroute fires again
    const off4 = tr.update({ x: 250, z: 120 }, 10200);
    assert.equal(off4.shouldReroute, true);

    // Return near destination => arrival
    const arr = tr.update({ x: 500, z: 480 }, 11000);
    assert.equal(arr.status, 'arrived');
    assert.equal(arr.remainingM, 0);

    // Empty maneuvers must NOT fabricate turns
    const bare = NavGuidance.createTracker({ ok: true, totalDistanceM: 500, totalTimeSec: 50, polyline: [[0, 0, 0], [500, 0, 0]], maneuvers: [] });
    assert.equal(bare.update({ x: 100, z: 0 }, 1000).nextManeuver, null);
}

// 5. Scaled polyline interpolation (mixed EU 1:19 + ferry + UK 1:15), wrong-direction, pause freeze, resetTransient
{
    const mixedRoute = {
        ok: true,
        mapScale: 17.5,
        totalDistanceM: 19000 + 40000 + 15000,
        totalTimeSec: 950 + 2700 + 750,
        realTimeSec: 50 + 0 + 50,
        polyline: [
            [0, 0, 0, 0, 0, 0],
            [1000, 0, 0, 19000, 950, 50],       // EU 1:19 (1000 world m = 19 km)
            [2000, 0, 2, 59000, 3650, 50],      // Train transfer (40 km scaled, 0 real driving sec)
            [3000, 0, 0, 74000, 4400, 100]      // UK 1:15 (1000 world m = 15 km)
        ],
        maneuvers: [
            { type: 'train', label: '열차 터미널 탑승', x: 1000, z: 0, atDistanceM: 19000, atWorldDistanceM: 1000 },
            { type: 'arrive', label: '목적지 도착', x: 3000, z: 0, atDistanceM: 74000, atWorldDistanceM: 3000 }
        ]
    };
    const tr = NavGuidance.createTracker(mixedRoute);
    // Midpoint on EU 1:19 segment (x=500)
    const m1 = tr.update({ x: 500, z: 0, heading: 0.75, speedKph: 60, paused: false }, 1000); // heading 0.75 => +X (East)
    assert.equal(m1.status, 'guiding');
    assert.ok(Math.abs(m1.remainingM - 64500) < 10, `expected ~64500m, got ${m1.remainingM}`);
    assert.ok(Math.abs(m1.remainingRealSec - 75) < 1, `expected ~75s real, got ${m1.remainingRealSec}`);
    assert.equal(m1.nextManeuver.type, 'train');
    assert.ok(Math.abs(m1.nextManeuverDistM - 9500) < 10);

    // Midpoint on UK 1:15 segment (x=2500)
    const m2 = tr.update({ x: 2500, z: 0, heading: 0.75, speedKph: 60, paused: false }, 2000);
    assert.ok(Math.abs(m2.remainingM - 7500) < 10, `expected ~7500m, got ${m2.remainingM}`);
    assert.ok(Math.abs(m2.remainingRealSec - 25) < 1, `expected ~25s real, got ${m2.remainingRealSec}`);

    // Wrong direction on road segment (heading 0.25 => -X West while route goes +X East)
    const w1 = tr.update({ x: 2200, z: 0, heading: 0.25, speedKph: 50, paused: false }, 3000);
    assert.equal(w1.status, 'off_route');
    assert.equal(w1.offRouteReason, 'wrong_direction');
    assert.equal(w1.shouldReroute, false);

    // Pause freezes off-route duration
    const wp = tr.update({ x: 2200, z: 0, heading: 0.25, speedKph: 50, paused: true }, 7000);
    assert.equal(wp.shouldReroute, false, 'paused should not trigger reroute');
    const wu = tr.update({ x: 2200, z: 0, heading: 0.25, speedKph: 50, paused: false }, 12000);
    assert.ok(wu.offRouteSec >= 3.9 && wu.offRouteSec < 4.5, `pause gap should be excluded, got ${wu.offRouteSec}`);
    assert.equal(wu.shouldReroute, true);

    // resetTransient clears off-route timer without losing progress
    tr.resetTransient();
    const afterReset = tr.update({ x: 2200, z: 0, heading: 0.25, speedKph: 50, paused: false }, 13000);
    assert.equal(afterReset.offRouteSec, 0);
}

// 6. Strict lane guidance validation
{
    assert.equal(NavGuidance.validateLaneGuidance(null), null);
    assert.equal(NavGuidance.validateLaneGuidance({}), null);
    assert.equal(NavGuidance.validateLaneGuidance({ lanes: { total: 3, recommended: [2] } }), null, 'missing reliable flag');
    assert.equal(NavGuidance.validateLaneGuidance({ lanes: { reliable: false, total: 3, recommended: [2] } }), null, 'reliable=false');
    assert.equal(NavGuidance.validateLaneGuidance({ lanes: { reliable: true, total: 1, recommended: [0] } }), null, 'total<2');
    assert.equal(NavGuidance.validateLaneGuidance({ lanes: { reliable: true, total: 3, recommended: [0, 1, 2] } }), null, 'all lanes recommended');
    assert.equal(NavGuidance.validateLaneGuidance({ lanes: { reliable: true, total: 3, recommended: [3] } }), null, 'out of range index');
    const ok = NavGuidance.validateLaneGuidance({ lanes: { reliable: true, total: 4, recommended: [3, 2], source: 'ppd_verified' } });
    assert.deepEqual(ok, { total: 4, recommended: [2, 3], source: 'ppd_verified' });
}

// 7. NavReplay: JSONL parsing with malformed line tolerance, frame building, seek & events
{
    const logText = [
        JSON.stringify({ sessionId: 's1', ms: 1000, type: 'telemetry', game: 'ETS2', state: 'sdk_connected' }),
        '{broken json line',
        JSON.stringify({ sessionId: 's1', ms: 2000, type: 'drive', game: 'ETS2', x: 100, y: 10, z: 200, heading: 0.5, speedKph: 72, speedLimitKph: 80, gpsDistanceM: 50000, gpsTimeSec: 2400, onJob: true, jobDestCity: 'Hamburg', jobDestCompany: 'Trameri', clockMinutes: 1400, localScale: 19 }),
        JSON.stringify({ sessionId: 's1', ms: 2500, type: 'off_route', game: 'ETS2', cause: 'lateral_deviation', lateralErrorM: 92 }),
        JSON.stringify({ sessionId: 's1', ms: 3000, type: 'drive', game: 'ETS2', x: 150, y: 10, z: 200, heading: 0.5, speedKph: 65, speedLimitKph: 80, gpsDistanceM: 49000, gpsTimeSec: 2350, onJob: true, jobDestCity: 'Hamburg', jobDestCompany: 'Trameri', clockMinutes: 1401, localScale: 19 })
    ].join('\n');

    const parsed = NavReplay.parseJsonl(logText);
    assert.equal(parsed.malformedLines, 1);
    assert.equal(parsed.driveFrames.length, 2);
    assert.equal(parsed.events.length, 2);
    assert.equal(parsed.game, 'ETS2');
    assert.equal(parsed.durationMs, 1000);

    const frame0 = NavReplay.buildTelemetryFrame(parsed.driveFrames[0], parsed.game);
    assert.equal(frame0.system.simulated, true);
    assert.equal(frame0.system.replaying, true);
    assert.equal(frame0.truck.speed.kph, 72);
    assert.equal(frame0.navigation.distanceM, 50000);
    assert.equal(frame0.job.destination.city, 'Hamburg');

    const seenFrames = [];
    const seenEvents = [];
    let stopped = false;
    const player = NavReplay.createPlayer(parsed, {
        onFrame: (f, idx) => seenFrames.push({ idx, x: f.truck.position.x }),
        onEvent: ev => seenEvents.push(ev.type),
        onStop: () => { stopped = true; },
        setTimeout: () => 1,
        clearTimeout: () => {}
    });
    player.seek(0);
    assert.equal(seenFrames[0].x, 100);
    player.seekToMs(2600);
    assert.equal(player.getState().index, 1);
    player.setSpeed(5);
    assert.equal(player.getState().speed, 5);
    player.stop();
    assert.equal(stopped, true);
}

// 8. Regression: cargo destination cross-city mismatch blocking, umlaut/multi-word city matching
{
    const idx = NavPoi.buildIndex(
        {
            source: 'generated',
            cities: [
                { id: 'Hamburg', name: 'Hamburg', country: 'Germany', x: -1689.94, z: -16355.5 },
                { id: 'Frankfurt am Main', name: 'Frankfurt am Main', country: 'Germany', x: -5583.61, z: 2497.17 },
                { id: 'München', name: 'Munich', country: 'Germany', x: 1000, z: 2000 },
                { id: 'Nürnberg', name: 'Nuremberg', country: 'Germany', x: 1500, z: 7500 },
                { id: 'Köln', name: 'Cologne', country: 'Germany', x: -12000, z: -2000 }
            ]
        },
        {
            source: 'generated',
            companies: [
                { id: 'trameri', name: 'Trameri', cityId: 'Köln', city: 'Cologne', x: -12100, z: -2050 },
                { id: 'dfh', name: 'Deutsche Frachthäfen', cityId: 'Hamburg', city: 'Hamburg', x: -1233.44, z: -16521.62 },
                { id: 'sanbuild_cem', name: 'Sanbuilders', cityId: 'Frankfurt am Main', city: 'Frankfurt am Main', x: -6372.4, z: 2821.9 }
            ],
            facilities: []
        }
    );
    // City exists (Hamburg), company (Trameri) only exists in Köln -> MUST fall back to Hamburg city center, NOT Köln!
    const mismatch = NavPoi.matchCargoDestination(idx, {
        onJob: true,
        destination: { cityId: 'hamburg', city: 'Hamburg', companyId: 'trameri', company: 'Trameri' }
    }, { x: -12000, z: -2000 });
    assert.equal(mismatch.matchType, 'city');
    assert.equal(mismatch.target.id, 'Hamburg');

    // Unknown city with known company -> MUST return null (never steal another city's company)
    const unknownCity = NavPoi.matchCargoDestination(idx, {
        onJob: true,
        destination: { cityId: 'atlantis', city: 'Atlantis', companyId: 'dfh', company: 'Deutsche Frachthäfen' }
    }, { x: 0, z: 0 });
    assert.equal(unknownCity, null);

    // Multi-word city token & umlaut transliteration
    const frankfurt = NavPoi.matchCargoDestination(idx, {
        onJob: true,
        destination: { cityId: 'frankfurt', city: 'Frankfurt am Main', companyId: '', company: 'Sanbuilders' }
    });
    assert.equal(frankfurt.matchType, 'exact');
    assert.equal(frankfurt.target.id, 'sanbuild_cem');
    const job = { onJob: true, cargoLoaded: false, source: { city: 'Hamburg', companyId: 'dfh' },
        destination: { city: 'Frankfurt am Main', companyId: 'sanbuild_cem' } };
    assert.equal(NavPoi.matchCargoDestination(idx, job).target.id, 'dfh');
    assert.equal(NavPoi.matchCargoDestination(idx, { ...job, cargoLoaded: true }).target.id, 'sanbuild_cem');
    assert.equal(NavPoi.matchCargoDestination(idx, { ...job, source: {} }), null);
    assert.equal(NavPoi.matchCargoDestination(idx, { ...job, source: { city: 'Hamburg', companyId: 'unknown', company: 'Deutsche Frachthäfen' } }).matchType, 'city');
    assert.equal(NavPoi.resolveDestinationCity(idx, 'muenchen', '')?.id, 'München');
    assert.equal(NavPoi.resolveDestinationCity(idx, 'nuernberg', '')?.id, 'Nürnberg');
    assert.equal(NavPoi.resolveDestinationCity(idx, 'koeln', '')?.id, 'Köln');
}

// 9. Regression: persistent reroute cooldown across tracker recreation, stop/park/reverse suppression, same-spot, hysteresis, dual carriageway heading
{
    const route = {
        ok: true,
        totalDistanceM: 19000,
        worldDistanceM: 1000,
        totalTimeSec: 950,
        polyline: [[0, 0, 0], [1000, 0, 0]],
        maneuvers: [{ type: 'arrive', label: '목적지 도착', x: 1000, z: 0, atDistanceM: 19000, atWorldDistanceM: 1000 }]
    };
    const sig1 = NavGuidance.computeRouteSignature(route);
    assert.ok(sig1.includes('0,0->1000,0'));

    // Stopped / parkingBrake / reversing / paused suppress off-route duration and reroute
    const trSup = NavGuidance.createTracker(route, { rerouteCooldownMs: 10000, sameSpotRadiusM: 35 });
    assert.equal(trSup.update({ x: 300, z: 120, speedKph: 0, signedSpeedKph: 0, gear: 0, parkingBrake: false, paused: false }, 1000).suppressionReason, 'stopped');
    const sup2 = trSup.update({ x: 300, z: 120, speedKph: 0, signedSpeedKph: 0, gear: 0, parkingBrake: false, paused: false }, 6000);
    assert.equal(sup2.shouldReroute, false);
    assert.equal(sup2.offRouteSec, 0);
    const supPark = trSup.update({ x: 300, z: 120, speedKph: 10, signedSpeedKph: 10, gear: 1, parkingBrake: true, paused: false }, 7000);
    assert.equal(supPark.suppressionReason, 'parking_brake');
    assert.equal(supPark.shouldReroute, false);
    const supRev = trSup.update({ x: 300, z: 120, speedKph: 15, signedSpeedKph: -15, gear: -1, parkingBrake: false, paused: false }, 8000);
    assert.equal(supRev.suppressionReason, 'reversing');
    assert.equal(supRev.shouldReroute, false);

    // Moving forward triggers reroute once, then recreating tracker with preserved state blocks immediate repeat
    trSup.update({ x: 300, z: 120, speedKph: 50, signedSpeedKph: 50, gear: 4, parkingBrake: false, paused: false }, 10000);
    const rer1 = trSup.update({ x: 300, z: 120, speedKph: 50, signedSpeedKph: 50, gear: 4, parkingBrake: false, paused: false }, 13500);
    assert.equal(rer1.shouldReroute, true);
    const savedState = trSup.getRerouteState();

    const trNew = NavGuidance.createTracker(route, {
        rerouteCooldownMs: 10000,
        sameSpotRadiusM: 35,
        initialLastRerouteAt: savedState.lastRerouteAt,
        initialLastReroutePos: savedState.lastReroutePos
    });
    trNew.update({ x: 305, z: 120, speedKph: 50, signedSpeedKph: 50, gear: 4, parkingBrake: false, paused: false }, 14000);
    const blockedCooldown = trNew.update({ x: 305, z: 120, speedKph: 50, signedSpeedKph: 50, gear: 4, parkingBrake: false, paused: false }, 17500);
    assert.equal(blockedCooldown.shouldReroute, false);
    assert.equal(blockedCooldown.suppressionReason, 'cooldown');

    const blockedSameSpot = trNew.update({ x: 310, z: 120, speedKph: 50, signedSpeedKph: 50, gear: 4, parkingBrake: false, paused: false }, 25000);
    assert.equal(blockedSameSpot.shouldReroute, false);
    assert.equal(blockedSameSpot.suppressionReason, 'same_position');

    const allowedMoved = trNew.update({ x: 380, z: 120, speedKph: 50, signedSpeedKph: 50, gear: 4, parkingBrake: false, paused: false }, 26000);
    assert.equal(allowedMoved.shouldReroute, true);

    // Hysteresis: enter >75m, stay off_route at 60m, recover <=55m
    const trHys = NavGuidance.createTracker(route);
    assert.equal(trHys.update({ x: 400, z: 80, speedKph: 60 }, 1000).status, 'off_route');
    assert.equal(trHys.update({ x: 400, z: 60, speedKph: 60 }, 2000).status, 'off_route');
    assert.equal(trHys.update({ x: 400, z: 50, speedKph: 60 }, 3000).status, 'guiding');

    // NavReplay backwards & new fields compatibility (cargo_match, gear, parkingBrake, cityId/companyId)
    const newLog = [
        JSON.stringify({ sessionId: 's2', ms: 1000, type: 'cargo_match', game: 'ETS2', matchType: 'exact', city: 'Hamburg', company: 'DFH' }),
        JSON.stringify({ sessionId: 's2', ms: 2000, type: 'drive', game: 'ETS2', x: 10, y: 0, z: 20, heading: 0.2, speedKph: -8, gear: -1, parkingBrake: true, onJob: true, jobDestCity: 'Hamburg', jobDestCityId: 'hamburg', jobDestCompany: 'DFH', jobDestCompanyId: 'dfh' })
    ].join('\n');
    const parsedNew = NavReplay.parseJsonl(newLog);
    assert.equal(parsedNew.events.filter(e => e.type === 'cargo_match').length, 1);
    const nf = NavReplay.buildTelemetryFrame(parsedNew.driveFrames[0], 'ETS2');
    assert.equal(nf.truck.gear.selected, -1);
    assert.equal(nf.truck.brake.parkingBrake, true);
    assert.equal(nf.job.destination.cityId, 'hamburg');
    assert.equal(nf.job.destination.companyId, 'dfh');
    assert.equal(nf.job.cargoLoaded, null);
    const pickup = NavReplay.buildTelemetryFrame({ ...parsedNew.driveFrames[0], cargoLoaded: false, jobSourceCity: 'Berlin' });
    assert.equal(pickup.job.cargoLoaded, false);
    assert.equal(pickup.job.source.city, 'Berlin');
}

console.log('PASS: nav-unit.cjs (projection, POI, cargo matching, scaled guidance, suppression/cooldown/hysteresis, lane validation, replay).');
