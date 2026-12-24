'use strict';

const assert = require('node:assert/strict');
const NavPoi = require('../overlay/nav-poi.js');
const NavGuidance = require('../overlay/nav-guidance.js');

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

console.log('PASS: nav-unit.cjs (projection, POI search/missing/nearest/cargo, guidance/off-route/cooldown/maneuver/arrival).');
