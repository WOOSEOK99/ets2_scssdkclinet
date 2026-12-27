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

    function validateLaneGuidance(maneuver) {
        const lanes = maneuver && maneuver.lanes;
        if (!lanes || lanes.reliable !== true) return null;
        const total = lanes.total;
        if (!Number.isInteger(total) || total < 2 || total > 8) return null;
        if (!Array.isArray(lanes.recommended) || lanes.recommended.length === 0) return null;
        const seen = new Set();
        const recommended = [];
        for (const idx of lanes.recommended) {
            if (!Number.isInteger(idx) || idx < 0 || idx >= total) return null;
            if (!seen.has(idx)) {
                seen.add(idx);
                recommended.push(idx);
            }
        }
        if (recommended.length === 0 || recommended.length >= total) return null;
        recommended.sort((a, b) => a - b);
        return {
            total,
            recommended,
            source: typeof lanes.source === 'string' && lanes.source.trim() ? lanes.source.trim() : 'verified'
        };
    }

    function computeRouteSignature(route) {
        if (!route || !route.ok || !Array.isArray(route.polyline) || route.polyline.length < 2) return '';
        const p0 = route.polyline[0];
        const pn = route.polyline[route.polyline.length - 1];
        const sx = Math.round(Number(p0[0]) / 5) * 5;
        const sz = Math.round(Number(p0[1]) / 5) * 5;
        const ex = Math.round(Number(pn[0]) / 5) * 5;
        const ez = Math.round(Number(pn[1]) / 5) * 5;
        const worldDist = Number.isFinite(Number(route.worldDistanceM)) ? Number(route.worldDistanceM) : 0;
        const mCount = Array.isArray(route.maneuvers) ? route.maneuvers.length : 0;
        return `${sx},${sz}->${ex},${ez}|w${Math.round(worldDist / 10)}|m${mCount}`;
    }

    function createTracker(route, opts) {
        if (!route || !route.ok || !Array.isArray(route.polyline) || route.polyline.length < 2) return null;
        const cfg = Object.assign({
            offRouteThresholdM: 75,
            recoverThresholdM: 55,
            offRouteDurationMs: 3000,
            rerouteCooldownMs: 5000,
            waypointRadiusM: 60,
            arriveRadiusM: 80,
            minRerouteSpeedKph: 5,
            wrongDirSpeedKph: 20,
            wrongDirDotThreshold: -0.55,
            wrongDirMinSegLenM: 6,
            wrongDirEndMarginWorldM: 35,
            sameSpotRadiusM: 0,
            initialLastRerouteAt: -Infinity,
            initialLastReroutePos: null,
            maneuverPassMarginWorldM: 18
        }, opts || {});

        const poly = route.polyline;
        const n = poly.length;
        const cumWorldDist = new Array(n);
        cumWorldDist[0] = 0;
        for (let i = 1; i < n; i++) {
            cumWorldDist[i] = cumWorldDist[i - 1] + Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
        }
        const totalWorldPolyDist = cumWorldDist[n - 1] || 1;
        const reportedTotalDist = Number(route.totalDistanceM) || totalWorldPolyDist;
        const reportedTotalTime = Number(route.totalTimeSec) || 0;
        const reportedTotalRealTime = Number.isFinite(Number(route.realTimeSec)) ? Number(route.realTimeSec) : 0;

        // Detect whether polyline provides per-vertex cumulative scaled metrics: [x, z, flag, cumScaledM, cumScaledSec, cumRealSec].
        const hasVertexScaled = n >= 2 && poly.every(v => v.length >= 5 && Number.isFinite(Number(v[3])) && Number.isFinite(Number(v[4])));
        const hasVertexRealTime = hasVertexScaled && poly.every(v => v.length >= 6 && Number.isFinite(Number(v[5])));
        const vertexTotalScaledDist = hasVertexScaled ? Number(poly[n - 1][3]) : reportedTotalDist;
        const vertexTotalScaledTime = hasVertexScaled ? Number(poly[n - 1][4]) : reportedTotalTime;
        const vertexTotalRealTime = hasVertexRealTime ? Number(poly[n - 1][5]) : reportedTotalRealTime;
        const effTotalDist = vertexTotalScaledDist > 0 ? vertexTotalScaledDist : reportedTotalDist;
        const effTotalTime = vertexTotalScaledTime > 0 ? vertexTotalScaledTime : reportedTotalTime;
        const effTotalRealTime = vertexTotalRealTime > 0 ? vertexTotalRealTime : reportedTotalRealTime;

        const maneuvers = Array.isArray(route.maneuvers) ? route.maneuvers : [];
        const waypoints = Array.isArray(opts && opts.waypoints) ? opts.waypoints : [];
        const mapScale = Number.isFinite(Number(route.mapScale)) && Number(route.mapScale) > 0 ? Number(route.mapScale) : 1;

        let lastSegIndex = 0;
        let offRouteSince = null;
        let offRouteReason = null;
        let lastPauseAt = null;
        let lastRerouteAt = Number.isFinite(cfg.initialLastRerouteAt) ? cfg.initialLastRerouteAt : -Infinity;
        let lastReroutePos = (cfg.initialLastReroutePos && Number.isFinite(cfg.initialLastReroutePos.x) && Number.isFinite(cfg.initialLastReroutePos.z))
            ? { x: cfg.initialLastReroutePos.x, z: cfg.initialLastReroutePos.z }
            : null;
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
            return {
                segIndex: i, t, x: qx, z: qz,
                segDx: dx, segDz: dz, segLen,
                flag: poly[i + 1][2] || 0,
                lateralErrorM: dist,
                alongWorldM: cumWorldDist[i] + segLen * t
            };
        }

        function scoreCandidate(cand, truckDir) {
            let score = cand.lateralErrorM;
            if (truckDir && cand.segLen >= 1.0 && (cand.flag || 0) === 0) {
                const dot = (truckDir.dx * cand.segDx + truckDir.dz * cand.segDz) / cand.segLen;
                // Only tie-break segments that are very close in lateral distance (e.g., dual carriageway / overpass).
                if (dot > 0) score -= Math.min(12, dot * 12);
            }
            return score;
        }

        function findClosest(px, pz, heading) {
            const hasHeading = Number.isFinite(heading);
            let truckDir = null;
            if (hasHeading) {
                const rad = heading * Math.PI * 2;
                truckDir = { dx: -Math.sin(rad), dz: -Math.cos(rad) };
            }

            // Search window around previous match first to avoid highway loop/overpass jumps.
            const start = Math.max(0, lastSegIndex - 8);
            const end = Math.min(n - 2, lastSegIndex + 40);
            let bestRaw = null;
            const near = [];
            for (let i = start; i <= end; i++) {
                const cand = projectOntoSegment(px, pz, i);
                if (!bestRaw || cand.lateralErrorM < bestRaw.lateralErrorM) bestRaw = cand;
                if (cand.lateralErrorM <= 120) near.push(cand);
            }
            if (!bestRaw || bestRaw.lateralErrorM > 100) {
                for (let i = 0; i < n - 1; i++) {
                    if (i >= start && i <= end) continue;
                    const cand = projectOntoSegment(px, pz, i);
                    if (!bestRaw || cand.lateralErrorM < bestRaw.lateralErrorM) bestRaw = cand;
                    if (cand.lateralErrorM <= 120) near.push(cand);
                }
            }
            if (!bestRaw || !truckDir || near.length <= 1) return bestRaw;

            // Consider only segments within 20m of the closest lateral distance for heading tie-break.
            const cutoff = bestRaw.lateralErrorM + 20;
            let best = bestRaw;
            let bestScore = scoreCandidate(bestRaw, truckDir);
            for (let i = 0; i < near.length; i++) {
                const cand = near[i];
                if (cand.lateralErrorM > cutoff) continue;
                const sc = scoreCandidate(cand, truckDir);
                if (sc < bestScore) {
                    bestScore = sc;
                    best = cand;
                }
            }
            return best;
        }

        function resetTransient() {
            offRouteSince = null;
            offRouteReason = null;
            lastPauseAt = null;
        }

        function getRerouteState() {
            return {
                lastRerouteAt,
                lastReroutePos: lastReroutePos ? { x: lastReroutePos.x, z: lastReroutePos.z } : null
            };
        }

        function interpolateAlong(proj) {
            const ratio = Math.max(0, Math.min(1, proj.alongWorldM / totalWorldPolyDist));
            if (hasVertexScaled) {
                const i = proj.segIndex;
                const aDist = Number(poly[i][3]);
                const bDist = Number(poly[i + 1][3]);
                const aTime = Number(poly[i][4]);
                const bTime = Number(poly[i + 1][4]);
                const alongScaledM = aDist + (bDist - aDist) * proj.t;
                const alongScaledSec = aTime + (bTime - aTime) * proj.t;
                let alongRealSec = effTotalRealTime * ratio;
                if (hasVertexRealTime) {
                    const aReal = Number(poly[i][5]);
                    const bReal = Number(poly[i + 1][5]);
                    alongRealSec = aReal + (bReal - aReal) * proj.t;
                }
                return {
                    alongScaledM,
                    remainingM: Math.max(0, effTotalDist - alongScaledM),
                    remainingSec: Math.max(0, effTotalTime - alongScaledSec),
                    remainingRealSec: Math.max(0, effTotalRealTime - alongRealSec)
                };
            }
            const alongScaledM = ratio * effTotalDist;
            return {
                alongScaledM,
                remainingM: Math.max(0, effTotalDist - alongScaledM),
                remainingSec: Math.max(0, effTotalTime * (1 - ratio)),
                remainingRealSec: Math.max(0, effTotalRealTime * (1 - ratio))
            };
        }

        function computeLocalTangent(proj) {
            if (proj.segLen >= cfg.wrongDirMinSegLenM) {
                return { dx: proj.segDx, dz: proj.segDz, len: proj.segLen };
            }
            // Average forward across short prefab segments up to ~15m to avoid tangent noise.
            const sx = poly[proj.segIndex][0];
            const sz = poly[proj.segIndex][1];
            let ex = poly[proj.segIndex + 1][0];
            let ez = poly[proj.segIndex + 1][1];
            let accum = proj.segLen;
            for (let i = proj.segIndex + 1; i < n - 1 && accum < 15; i++) {
                if ((poly[i + 1][2] || 0) > 0) break;
                const dx = poly[i + 1][0] - poly[i][0];
                const dz = poly[i + 1][1] - poly[i][1];
                accum += Math.hypot(dx, dz);
                ex = poly[i + 1][0];
                ez = poly[i + 1][1];
            }
            const tx = ex - sx;
            const tz = ez - sz;
            return { dx: tx, dz: tz, len: Math.hypot(tx, tz) };
        }

        function isWrongDirection(pos, proj, isReversing, isParkedOrStopped) {
            if (isReversing || isParkedOrStopped) return false;
            if (!Number.isFinite(pos.heading) || !Number.isFinite(pos.speedKph)) return false;
            if (Math.abs(pos.speedKph) < cfg.wrongDirSpeedKph) return false;
            // Ignore ferry/train segments where heading may not match water/rail tangent.
            if ((proj.flag || 0) > 0) return false;
            // Avoid false wrong-direction alerts during start/end yard maneuvers on non-trivial routes.
            if (totalWorldPolyDist > 120) {
                const remainingWorldM = Math.max(0, totalWorldPolyDist - proj.alongWorldM);
                if (proj.alongWorldM < cfg.wrongDirEndMarginWorldM || remainingWorldM < cfg.wrongDirEndMarginWorldM) {
                    return false;
                }
            }
            const tan = computeLocalTangent(proj);
            if (tan.len < 1.0) return false;
            const rad = pos.heading * Math.PI * 2;
            const truckDx = -Math.sin(rad);
            const truckDz = -Math.cos(rad);
            const dot = (truckDx * tan.dx + truckDz * tan.dz) / tan.len;
            return dot < cfg.wrongDirDotThreshold;
        }

        function update(pos, nowMs) {
            const now = Number.isFinite(nowMs) ? nowMs : Date.now();
            if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return null;
            if (arrived) {
                return {
                    status: 'arrived',
                    lateralErrorM: 0,
                    alongDistanceM: effTotalDist,
                    alongWorldM: totalWorldPolyDist,
                    remainingM: 0,
                    remainingSec: 0,
                    remainingRealSec: 0,
                    remainingPolyline: [],
                    nextManeuver: maneuvers.length ? maneuvers[maneuvers.length - 1] : null,
                    nextManeuverDistM: 0,
                    nextManeuverWorldDistM: 0,
                    laneGuidance: null,
                    passedWaypoints: [...passedWaypoints],
                    shouldReroute: false,
                    suppressionReason: null,
                    offRouteSec: 0,
                    offRouteReason: null,
                    projectedPoint: [poly[n - 1][0], poly[n - 1][1]]
                };
            }

            const paused = pos.paused === true;
            const isReversing = (Number.isFinite(pos.gear) && pos.gear < 0) ||
                (Number.isFinite(pos.signedSpeedKph) && pos.signedSpeedKph < -0.5);
            const isParkingBrake = pos.parkingBrake === true;
            const hasSpeed = Number.isFinite(pos.speedKph);
            const isStopped = hasSpeed && Math.abs(pos.speedKph) < cfg.minRerouteSpeedKph;
            const isParkedOrStopped = isParkingBrake || isStopped;

            let suppressionReason = null;
            if (paused) suppressionReason = 'paused';
            else if (isParkingBrake) suppressionReason = 'parking_brake';
            else if (isReversing) suppressionReason = 'reversing';
            else if (isStopped) suppressionReason = 'stopped';

            // Freeze off-route timer while paused/parked/reversing/stopped so resuming doesn't falsely reroute.
            if (suppressionReason != null) {
                if (lastPauseAt == null) lastPauseAt = now;
            } else if (lastPauseAt != null) {
                if (offRouteSince != null) offRouteSince += Math.max(0, now - lastPauseAt);
                lastPauseAt = null;
            }

            const proj = findClosest(pos.x, pos.z, isReversing ? undefined : pos.heading);
            lastSegIndex = proj.segIndex;

            const interp = interpolateAlong(proj);
            const remainingWorldM = Math.max(0, totalWorldPolyDist - proj.alongWorldM);

            // Slice remaining polyline from projected point forward (preserving scaled metadata if present).
            const firstPt = hasVertexScaled
                ? [proj.x, proj.z, proj.flag, interp.alongScaledM, Math.max(0, effTotalTime - interp.remainingSec), Math.max(0, effTotalRealTime - interp.remainingRealSec)]
                : [proj.x, proj.z, proj.flag];
            const remainingPolyline = [firstPt];
            for (let i = proj.segIndex + 1; i < n; i++) {
                remainingPolyline.push(poly[i]);
            }

            // Check waypoint passing in world meters.
            for (let wi = 0; wi < waypoints.length; wi++) {
                if (passedWaypoints.has(wi)) continue;
                const wp = waypoints[wi];
                if (Math.hypot(pos.x - wp.x, pos.z - wp.z) <= cfg.waypointRadiusM) {
                    passedWaypoints.add(wi);
                }
            }

            // Check destination arrival in world meters.
            const dst = poly[n - 1];
            const distToDest = Math.hypot(pos.x - dst[0], pos.z - dst[1]);
            if (distToDest <= cfg.arriveRadiusM && (remainingWorldM <= cfg.arriveRadiusM * 2.5 || passedWaypoints.size === waypoints.length)) {
                arrived = true;
                resetTransient();
                return {
                    status: 'arrived',
                    lateralErrorM: proj.lateralErrorM,
                    alongDistanceM: effTotalDist,
                    alongWorldM: totalWorldPolyDist,
                    remainingM: 0,
                    remainingSec: 0,
                    remainingRealSec: 0,
                    remainingPolyline: [],
                    nextManeuver: { type: 'arrive', label: '목적지 도착', x: dst[0], z: dst[1], atDistanceM: effTotalDist, atWorldDistanceM: totalWorldPolyDist },
                    nextManeuverDistM: 0,
                    nextManeuverWorldDistM: 0,
                    laneGuidance: null,
                    passedWaypoints: [...passedWaypoints],
                    shouldReroute: false,
                    suppressionReason: null,
                    offRouteSec: 0,
                    offRouteReason: null,
                    projectedPoint: [proj.x, proj.z]
                };
            }

            // Check off-route persistence + hysteresis + cause + cooldown + same-position suppression.
            let shouldReroute = false;
            let status = 'guiding';
            let offRouteSec = 0;
            const lateralOff = offRouteReason === 'lateral_deviation'
                ? proj.lateralErrorM > cfg.recoverThresholdM
                : proj.lateralErrorM > cfg.offRouteThresholdM;
            const wrongDir = !lateralOff && isWrongDirection(pos, proj, isReversing, isParkedOrStopped);

            if (lateralOff || wrongDir) {
                const reason = lateralOff ? 'lateral_deviation' : 'wrong_direction';
                if (suppressionReason != null) {
                    // Do not accumulate off-route duration while paused, parked, stopped, or reversing.
                    if (offRouteSince == null) {
                        offRouteSec = 0;
                    } else {
                        const effectiveNow = lastPauseAt != null ? lastPauseAt : now;
                        offRouteSec = Math.max(0, effectiveNow - offRouteSince) / 1000;
                    }
                    offRouteReason = reason;
                    status = 'off_route';
                } else {
                    if (offRouteSince == null) offRouteSince = now;
                    offRouteReason = reason;
                    const elapsed = Math.max(0, now - offRouteSince);
                    offRouteSec = elapsed / 1000;
                    status = 'off_route';
                    if (elapsed >= cfg.offRouteDurationMs) {
                        const cooldownOk = (now - lastRerouteAt) >= cfg.rerouteCooldownMs;
                        const sameSpot = cfg.sameSpotRadiusM > 0 && lastReroutePos != null &&
                            Math.hypot(pos.x - lastReroutePos.x, pos.z - lastReroutePos.z) < cfg.sameSpotRadiusM;
                        if (!cooldownOk) {
                            suppressionReason = 'cooldown';
                        } else if (sameSpot) {
                            suppressionReason = 'same_position';
                        } else {
                            shouldReroute = true;
                            lastRerouteAt = now;
                            lastReroutePos = { x: pos.x, z: pos.z };
                        }
                    }
                }
            } else {
                offRouteSince = null;
                offRouteReason = null;
            }

            // Next real maneuver ahead (never fabricate turn instructions if maneuvers empty).
            let nextManeuver = null;
            let nextManeuverDistM = null;
            let nextManeuverWorldDistM = null;
            for (const m of maneuvers) {
                const hasWorld = Number.isFinite(Number(m.atWorldDistanceM));
                const mScaledDist = Number(m.atDistanceM);
                if (hasWorld) {
                    const mWorld = Number(m.atWorldDistanceM);
                    if (mWorld >= proj.alongWorldM - cfg.maneuverPassMarginWorldM) {
                        nextManeuver = m;
                        nextManeuverWorldDistM = Math.max(0, mWorld - proj.alongWorldM);
                        nextManeuverDistM = Number.isFinite(mScaledDist) ? Math.max(0, mScaledDist - interp.alongScaledM) : nextManeuverWorldDistM * mapScale;
                        break;
                    }
                } else if (Number.isFinite(mScaledDist)) {
                    const scaledMargin = cfg.maneuverPassMarginWorldM * mapScale;
                    if (mScaledDist >= interp.alongScaledM - scaledMargin) {
                        nextManeuver = m;
                        nextManeuverDistM = Math.max(0, mScaledDist - interp.alongScaledM);
                        nextManeuverWorldDistM = nextManeuverDistM / mapScale;
                        break;
                    }
                }
            }

            return {
                status,
                lateralErrorM: proj.lateralErrorM,
                alongDistanceM: interp.alongScaledM,
                alongWorldM: proj.alongWorldM,
                segmentIndex: proj.segIndex,
                roadClass: proj.flag ? null : poly[proj.segIndex + 1][6],
                remainingM: interp.remainingM,
                remainingSec: interp.remainingSec,
                remainingRealSec: interp.remainingRealSec,
                remainingPolyline,
                nextManeuver,
                nextManeuverDistM,
                nextManeuverWorldDistM,
                laneGuidance: validateLaneGuidance(nextManeuver),
                passedWaypoints: [...passedWaypoints],
                shouldReroute,
                suppressionReason,
                offRouteSec,
                offRouteReason,
                projectedPoint: [proj.x, proj.z]
            };
        }

        return {
            update,
            resetTransient,
            getRerouteState,
            formatDist,
            formatDuration,
            totalDistanceM: effTotalDist,
            totalTimeSec: effTotalTime,
            totalRealTimeSec: effTotalRealTime,
            totalWorldDistanceM: totalWorldPolyDist
        };
    }

    return { TURN_ICONS, formatDist, formatDuration, validateLaneGuidance, computeRouteSignature, createTracker };
});
