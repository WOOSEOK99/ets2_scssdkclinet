(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.NavGuidance = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const TURN_ICONS = {
        straight: '↑',
        'slight-left': '↖',
        left: '←',
        'sharp-left': '↙',
        'slight-right': '↗',
        right: '→',
        'sharp-right': '↘',
        'u-turn': '↺',
        roundabout: '↻',
        ferry: '⛴',
        train: '🚆',
        waypoint: '⚑',
        arrive: '🏁'
    };

    function formatDist(m) {
        if (!Number.isFinite(m) || m < 0) return '—';
        if (m >= 1000) return (m / 1000).toFixed(1) + ' km';
        return Math.round(m) + ' m';
    }

    function formatDuration(sec) {
        if (!Number.isFinite(sec) || sec < 0) return '—';
        const totalMin = Math.round(sec / 60);
        if (totalMin < 60) return totalMin + '분';
        const h = Math.floor(totalMin / 60);
        const m = totalMin % 60;
        return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
    }

    function createTracker(route, opts) {
        if (!route || !route.ok || !Array.isArray(route.polyline) || route.polyline.length < 2) return null;
        const cfg = Object.assign({
            offRouteThresholdM: 75,
            offRouteDurationMs: 3000,
            rerouteCooldownMs: 5000,
            waypointRadiusM: 60,
            arriveRadiusM: 80
        }, opts || {});

        const poly = route.polyline;
        const cumDist = new Array(poly.length);
        cumDist[0] = 0;
        for (let i = 1; i < poly.length; i++) {
            cumDist[i] = cumDist[i - 1] + Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
        }
        const totalPolyDist = cumDist[poly.length - 1] || 1;
        const reportedTotalDist = Number(route.totalDistanceM) || totalPolyDist;
        const reportedTotalTime = Number(route.totalTimeSec) || 0;
        const maneuvers = Array.isArray(route.maneuvers) ? route.maneuvers : [];
        const waypoints = Array.isArray(opts && opts.waypoints) ? opts.waypoints : [];

        let lastSegIndex = 0;
        let offRouteSince = null;
        let lastRerouteAt = -Infinity;
        let arrived = false;
        const passedWaypoints = new Set();

        function projectOntoSegment(px, pz, i) {
            const ax = poly[i][0], az = poly[i][1];
            const bx = poly[i + 1][0], bz = poly[i + 1][1];
            const dx = bx - ax, dz = bz - az;
            const lenSq = dx * dx + dz * dz;
            const t = lenSq > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq)) : 0;
            const qx = ax + dx * t;
            const qz = az + dz * t;
            const dist = Math.hypot(px - qx, pz - qz);
            const segLen = Math.sqrt(lenSq);
            return { segIndex: i, t, x: qx, z: qz, flag: poly[i][2] || 0, lateralErrorM: dist, alongM: cumDist[i] + segLen * t };
        }

        function findClosest(px, pz) {
            // Search window around previous match first to avoid highway loop/overpass jumps.
            const start = Math.max(0, lastSegIndex - 8);
            const end = Math.min(poly.length - 2, lastSegIndex + 40);
            let best = null;
            for (let i = start; i <= end; i++) {
                const cand = projectOntoSegment(px, pz, i);
                if (!best || cand.lateralErrorM < best.lateralErrorM) best = cand;
            }
            if (!best || best.lateralErrorM > 100) {
                for (let i = 0; i < poly.length - 1; i++) {
                    if (i >= start && i <= end) continue;
                    const cand = projectOntoSegment(px, pz, i);
                    if (!best || cand.lateralErrorM < best.lateralErrorM) best = cand;
                }
            }
            return best;
        }

        function update(pos, nowMs) {
            const now = Number.isFinite(nowMs) ? nowMs : Date.now();
            if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return null;
            if (arrived) {
                return {
                    status: 'arrived',
                    lateralErrorM: 0,
                    alongDistanceM: reportedTotalDist,
                    remainingM: 0,
                    remainingSec: 0,
                    remainingPolyline: [],
                    nextManeuver: maneuvers.length ? maneuvers[maneuvers.length - 1] : null,
                    nextManeuverDistM: 0,
                    passedWaypoints: [...passedWaypoints],
                    shouldReroute: false,
                    offRouteSec: 0,
                    projectedPoint: [poly[poly.length - 1][0], poly[poly.length - 1][1]]
                };
            }

            const proj = findClosest(pos.x, pos.z);
            lastSegIndex = proj.segIndex;

            const ratio = Math.max(0, Math.min(1, proj.alongM / totalPolyDist));
            const scaledAlong = ratio * reportedTotalDist;
            const remainingM = Math.max(0, reportedTotalDist - scaledAlong);
            const remainingSec = reportedTotalTime * (1 - ratio);

            // Slice remaining polyline from projected point forward.
            const remainingPolyline = [[proj.x, proj.z, proj.flag]];
            for (let i = proj.segIndex + 1; i < poly.length; i++) {
                remainingPolyline.push(poly[i]);
            }

            // Check waypoint passing.
            for (let wi = 0; wi < waypoints.length; wi++) {
                if (passedWaypoints.has(wi)) continue;
                const wp = waypoints[wi];
                if (Math.hypot(pos.x - wp.x, pos.z - wp.z) <= cfg.waypointRadiusM) {
                    passedWaypoints.add(wi);
                }
            }

            // Check destination arrival.
            const dst = poly[poly.length - 1];
            const distToDest = Math.hypot(pos.x - dst[0], pos.z - dst[1]);
            if (distToDest <= cfg.arriveRadiusM && (remainingM <= cfg.arriveRadiusM * 2.5 || passedWaypoints.size === waypoints.length)) {
                arrived = true;
                offRouteSince = null;
                return {
                    status: 'arrived',
                    lateralErrorM: proj.lateralErrorM,
                    alongDistanceM: reportedTotalDist,
                    remainingM: 0,
                    remainingSec: 0,
                    remainingPolyline: [],
                    nextManeuver: { type: 'arrive', label: '목적지 도착', x: dst[0], z: dst[1], atDistanceM: reportedTotalDist },
                    nextManeuverDistM: 0,
                    passedWaypoints: [...passedWaypoints],
                    shouldReroute: false,
                    offRouteSec: 0,
                    projectedPoint: [proj.x, proj.z]
                };
            }

            // Check off-route persistence + cooldown.
            let shouldReroute = false;
            let status = 'guiding';
            let offRouteSec = 0;
            if (proj.lateralErrorM > cfg.offRouteThresholdM) {
                if (offRouteSince == null) offRouteSince = now;
                const elapsed = now - offRouteSince;
                offRouteSec = elapsed / 1000;
                status = 'off_route';
                if (elapsed >= cfg.offRouteDurationMs && (now - lastRerouteAt) >= cfg.rerouteCooldownMs) {
                    shouldReroute = true;
                    lastRerouteAt = now;
                }
            } else {
                offRouteSince = null;
            }

            // Next real maneuver ahead (never fabricate turn instructions if maneuvers empty).
            let nextManeuver = null;
            let nextManeuverDistM = null;
            for (const m of maneuvers) {
                const mDist = Number(m.atDistanceM);
                if (!Number.isFinite(mDist)) continue;
                if (mDist >= scaledAlong - 15) {
                    nextManeuver = m;
                    nextManeuverDistM = Math.max(0, mDist - scaledAlong);
                    break;
                }
            }

            return {
                status,
                lateralErrorM: proj.lateralErrorM,
                alongDistanceM: scaledAlong,
                remainingM,
                remainingSec,
                remainingPolyline,
                nextManeuver,
                nextManeuverDistM,
                passedWaypoints: [...passedWaypoints],
                shouldReroute,
                offRouteSec,
                projectedPoint: [proj.x, proj.z]
            };
        }

        return { update, formatDist, formatDuration, totalDistanceM: reportedTotalDist, totalTimeSec: reportedTotalTime };
    }

    return { TURN_ICONS, formatDist, formatDuration, createTracker };
});
