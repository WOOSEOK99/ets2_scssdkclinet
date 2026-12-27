(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.NavPoi = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const CATEGORIES = {
        city: { label: '도시', color: '#e2e8f0', short: '도시' },
        company: { label: '회사', color: '#fbbf24', short: '회사' },
        fuel: { label: '주유소', color: '#38bdf8', short: '주유' },
        rest: { label: '휴게소', color: '#a3e635', short: '휴게' },
        service: { label: '정비소', color: '#fb7185', short: '정비' },
        garage: { label: '차고', color: '#c084fc', short: '차고' },
        ferry: { label: '페리', color: '#2dd4bf', short: '페리' },
        train: { label: '열차', color: '#14b8a6', short: '열차' },
        dealer: { label: '딜러', color: '#f97316', short: '딜러' },
        recruitment: { label: '인력', color: '#94a3b8', short: '인력' }
    };

    const BUILTIN_ETS2 = {
        width: 131072, height: 131072,
        project: (x, z) => [(x + 94621.8047) * 131072 / 173991.9347, 131072 - (z + 80209.1641) * 131072 / 173991.9341],
        unproject: (px, py) => ({
            x: px * 173991.9347 / 131072 - 94621.8047,
            z: (131072 - py) * 173991.9341 / 131072 - 80209.1641
        })
    };

    const BUILTIN_ATS = {
        width: 135168, height: 128512,
        project: (x, z) => [x / 0.78125 + 166400, 128512 - (z / 0.78125 + 76800)],
        unproject: (px, py) => ({
            x: (px - 166400) * 0.78125,
            z: (128512 - py - 76800) * 0.78125
        })
    };

    function createProjector(meta) {
        const tiles = meta && meta.tiles ? meta.tiles : {};
        const proj = tiles.projection || (meta && meta.game === 'ATS' ? 'builtin-ats' : 'builtin-ets2');
        const width = tiles.width || (proj === 'builtin-ats' ? BUILTIN_ATS.width : BUILTIN_ETS2.width);
        const height = tiles.height || (proj === 'builtin-ats' ? BUILTIN_ATS.height : BUILTIN_ETS2.height);
        const minZoom = Number.isInteger(tiles.minZoom) ? tiles.minZoom : 0;
        const maxZoom = Number.isInteger(tiles.maxZoom) ? tiles.maxZoom : 5;
        const tileSize = tiles.tileSize || 512;
        const format = tiles.format || '{z}/{x}/{y}.png';
        const sample = tiles.sample || '0/0/0.png';

        if (proj === 'linear' && meta && meta.bounds) {
            const { x1, x2, y1, y2 } = meta.bounds;
            const spanX = Math.max(1e-6, x2 - x1);
            const spanY = Math.max(1e-6, y2 - y1);
            return {
                projection: 'linear', width, height, minZoom, maxZoom, tileSize, format, sample,
                project: (x, z) => [(x - x1) / spanX * width, height - (z - y1) / spanY * height],
                unproject: (px, py) => ({ x: x1 + px / width * spanX, z: y1 + (height - py) / height * spanY })
            };
        }
        const preset = proj === 'builtin-ats' ? BUILTIN_ATS : BUILTIN_ETS2;
        return {
            projection: proj, width, height, minZoom, maxZoom, tileSize, format, sample,
            project: preset.project,
            unproject: preset.unproject
        };
    }

    function normalize(str) {
        if (!str) return '';
        return String(str)
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/ß/g, 'ss')
            .replace(/[-_./,]+/g, ' ')
            .replace(/\s+/g, ' ')
            .toLowerCase()
            .trim();
    }

    function transliterateGerman(str) {
        if (!str) return '';
        return String(str)
            .replace(/ä/gi, 'ae')
            .replace(/ö/gi, 'oe')
            .replace(/ü/gi, 'ue')
            .replace(/ß/g, 'ss')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/[-_./,]+/g, ' ')
            .replace(/\s+/g, ' ')
            .toLowerCase()
            .trim();
    }

    function foldGermanDigraphs(str) {
        return normalize(str)
            .replace(/ae/g, 'a')
            .replace(/oe/g, 'o')
            .replace(/ue/g, 'u')
            .replace(/ss/g, 's');
    }

    function tokenKeys(str) {
        if (!str) return [];
        const n = normalize(str);
        if (!n) return [];
        const set = new Set([n]);
        const t = transliterateGerman(str);
        if (t) set.add(t);
        const f = foldGermanDigraphs(str);
        if (f) set.add(f);
        return [...set];
    }

    function tokensMatch(a, b) {
        if (!a || !b) return false;
        const ka = tokenKeys(a);
        const kb = new Set(tokenKeys(b));
        return ka.some(k => kb.has(k));
    }

    function firstWord(str) {
        const n = foldGermanDigraphs(str);
        if (!n) return '';
        return n.split(' ')[0] || '';
    }

    function resolveDestinationCity(index, cityId, cityName) {
        if (!index || !Array.isArray(index.cities) || (!cityId && !cityName)) return null;
        const queryTokens = new Set([...tokenKeys(cityId), ...tokenKeys(cityName)]);
        if (queryTokens.size === 0) return null;

        // 1. Exact match on city id / name / realName / token (normalized + umlaut transliteration)
        for (const c of index.cities) {
            const cKeys = [
                ...tokenKeys(c.id),
                ...tokenKeys(c.name),
                ...tokenKeys(c.realName),
                ...tokenKeys(c.token)
            ];
            if (cKeys.some(k => queryTokens.has(k))) return c;
        }

        // 2. First-word token match (e.g., 'frankfurt' -> 'Frankfurt am Main', 'newcastle' -> 'Newcastle-upon-Tyne')
        const firstId = firstWord(cityId);
        const firstName = firstWord(cityName);
        if (firstId || firstName) {
            const candidates = index.cities.filter(c => {
                const cWords = new Set([firstWord(c.id), firstWord(c.name), firstWord(c.realName)].filter(Boolean));
                return (firstId && cWords.has(firstId)) || (firstName && cWords.has(firstName));
            });
            if (candidates.length === 1) return candidates[0];
            if (candidates.length > 1 && cityName) {
                const nameTokens = new Set(tokenKeys(cityName));
                const narrowed = candidates.filter(c =>
                    [...tokenKeys(c.name), ...tokenKeys(c.realName), ...tokenKeys(c.id)].some(k => nameTokens.has(k))
                );
                if (narrowed.length === 1) return narrowed[0];
            }
        }
        return null;
    }

    function companyMatchesCity(comp, cityObj) {
        if (!comp || !cityObj) return false;
        const cityVals = [cityObj.id, cityObj.name, cityObj.realName, cityObj.cityId, cityObj.city].filter(Boolean);
        return cityVals.some(v => tokensMatch(comp.cityId, v) || tokensMatch(comp.city, v));
    }

    function buildIndex(citiesDoc, poisDoc) {
        const cities = (citiesDoc && Array.isArray(citiesDoc.cities) ? citiesDoc.cities : []).map(c => ({
            kind: 'city',
            id: c.id || c.gameName || '',
            name: c.name || c.realName || c.id || '',
            realName: c.realName || c.name || '',
            countryId: c.countryId || c.country || '',
            country: c.country || '',
            cityId: c.id || '',
            city: c.name || c.realName || '',
            x: Number(c.x),
            z: Number(c.z),
            _key: normalize([c.id, c.name, c.realName, c.country, c.countryId].join(' '))
        })).filter(c => Number.isFinite(c.x) && Number.isFinite(c.z));

        const companies = (poisDoc && Array.isArray(poisDoc.companies) ? poisDoc.companies : []).map(c => ({
            kind: 'company',
            id: c.id || '',
            name: c.name || c.id || '',
            cityId: c.cityId || '',
            city: c.city || '',
            country: c.country || '',
            x: Number(c.x),
            z: Number(c.z),
            _key: normalize([c.id, c.name, c.city, c.cityId, c.country, '회사 company'].join(' '))
        })).filter(c => Number.isFinite(c.x) && Number.isFinite(c.z));

        const facilities = (poisDoc && Array.isArray(poisDoc.facilities) ? poisDoc.facilities : []).map(f => ({
            kind: f.kind || 'other',
            id: f.extra || '',
            name: f.name || (CATEGORIES[f.kind] ? CATEGORIES[f.kind].label : f.kind),
            cityId: f.cityId || '',
            city: f.city || '',
            country: f.country || '',
            x: Number(f.x),
            z: Number(f.z),
            _key: normalize([f.name, f.kind, CATEGORIES[f.kind] ? CATEGORIES[f.kind].label : '', f.city, f.cityId, f.country, f.extra].join(' '))
        })).filter(f => Number.isFinite(f.x) && Number.isFinite(f.z));

        const source = (poisDoc && poisDoc.source) || (citiesDoc && citiesDoc.source) || 'builtin';
        const hasPoiData = source === 'generated' && (companies.length > 0 || facilities.length > 0);
        return {
            source,
            hasPoiData,
            cities,
            companies,
            facilities,
            items: cities.concat(companies, facilities)
        };
    }

    function distanceM(a, b) {
        if (!a || !b || !Number.isFinite(a.x) || !Number.isFinite(a.z) || !Number.isFinite(b.x) || !Number.isFinite(b.z)) return null;
        return Math.hypot(a.x - b.x, a.z - b.z);
    }

    function search(index, query, opts) {
        if (!index) return [];
        const options = opts || {};
        const q = normalize(query);
        const kinds = options.kinds ? new Set(options.kinds) : null;
        const origin = options.origin || null;
        const limit = options.limit || 25;

        const matches = [];
        for (const item of index.items) {
            if (kinds && !kinds.has(item.kind)) continue;
            let score = 0;
            if (q) {
                const nameNorm = normalize(item.name);
                const cityNorm = normalize(item.city);
                if (nameNorm === q || normalize(item.id) === q) score = 100;
                else if (nameNorm.startsWith(q)) score = 80;
                else if (cityNorm.startsWith(q)) score = 60;
                else if (item._key.includes(q)) score = 40;
                else continue;
            }
            if (item.kind === 'city') score += 5;
            else if (item.kind === 'company') score += 3;
            const d = origin ? distanceM(origin, item) : null;
            matches.push({ item, score, distanceM: d });
        }

        matches.sort((a, b) => {
            if (q && b.score !== a.score) return b.score - a.score;
            if (a.distanceM != null && b.distanceM != null) return a.distanceM - b.distanceM;
            return a.item.name.localeCompare(b.item.name);
        });
        return matches.slice(0, limit).map(m => ({ ...m.item, distanceM: m.distanceM }));
    }

    function nearest(index, kind, origin, limit) {
        if (!index || !origin || !Number.isFinite(origin.x) || !Number.isFinite(origin.z)) return [];
        const allowed = kind === 'ferry_train' ? new Set(['ferry', 'train']) : new Set([kind]);
        const list = [];
        for (const item of index.facilities) {
            if (!allowed.has(item.kind)) continue;
            list.push({ ...item, distanceM: Math.hypot(item.x - origin.x, item.z - origin.z) });
        }
        list.sort((a, b) => a.distanceM - b.distanceM);
        return list.slice(0, limit || 8);
    }

    function matchCargoDestination(index, job, origin) {
        if (!index || !job || !job.onJob || !job.destination) return null;
        const dst = job.destination;
        const rawCityId = (dst.cityId || '').trim();
        const rawCityName = (dst.city || '').trim();
        const rawCompId = (dst.companyId || '').trim();
        const rawCompName = (dst.company || '').trim();

        const compMatches = item => (rawCompId && tokensMatch(item.id, rawCompId)) || (rawCompName && tokensMatch(item.name, rawCompName));
        const hasCityQuery = Boolean(rawCityId || rawCityName);
        const hasCompQuery = Boolean(rawCompId || rawCompName);

        if (hasCityQuery) {
            const resolvedCity = resolveDestinationCity(index, rawCityId, rawCityName);
            if (resolvedCity) {
                if (hasCompQuery) {
                    const inCity = index.companies.filter(c => companyMatchesCity(c, resolvedCity) && compMatches(c));
                    if (inCity.length > 0) {
                        if (origin && inCity.length > 1) {
                            inCity.sort((a, b) => (distanceM(origin, a) || 0) - (distanceM(origin, b) || 0));
                        }
                        const picked = inCity[0];
                        return {
                            matchType: 'exact',
                            target: picked,
                            city: resolvedCity.name,
                            company: picked.name,
                            label: `${picked.name} (${resolvedCity.name})`
                        };
                    }
                }
                // Fallback strictly to destination city center — never mismatch to a same-named company in another city.
                return {
                    matchType: 'city',
                    target: resolvedCity,
                    city: resolvedCity.name,
                    company: rawCompName || rawCompId || '',
                    label: `${resolvedCity.name} (도시 중심)`
                };
            }

            // City query was given but not found in index.cities: only allow company entries whose city text directly matches.
            if (hasCompQuery) {
                const directCityMatch = index.companies.filter(c =>
                    ((rawCityId && tokensMatch(c.cityId, rawCityId)) || (rawCityName && tokensMatch(c.city, rawCityName))) &&
                    compMatches(c)
                );
                if (directCityMatch.length > 0) {
                    if (origin && directCityMatch.length > 1) {
                        directCityMatch.sort((a, b) => (distanceM(origin, a) || 0) - (distanceM(origin, b) || 0));
                    }
                    const picked = directCityMatch[0];
                    return {
                        matchType: 'exact',
                        target: picked,
                        city: picked.city || rawCityName || rawCityId,
                        company: picked.name,
                        label: `${picked.name} (${picked.city || rawCityName || rawCityId})`
                    };
                }
            }
            return null;
        }

        // Only when no destination city is provided at all, allow company-only matching.
        if (hasCompQuery) {
            const anyComp = index.companies.filter(compMatches);
            if (anyComp.length > 0) {
                if (origin && anyComp.length > 1) {
                    anyComp.sort((a, b) => (distanceM(origin, a) || 0) - (distanceM(origin, b) || 0));
                }
                const picked = anyComp[0];
                return {
                    matchType: 'company',
                    target: picked,
                    city: picked.city || '',
                    company: picked.name,
                    label: `${picked.name} (${picked.city || '위치 근사'})`
                };
            }
        }
        return null;
    }

    return { CATEGORIES, createProjector, buildIndex, search, nearest, matchCargoDestination, distanceM, normalize, transliterateGerman, resolveDestinationCity };
});
