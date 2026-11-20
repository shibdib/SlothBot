/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// 0-3 intel | 69 path | 70 routes | 90 public ally requests | 30 grafana | 31 transfers | 32 monitor
// Screeps allows 10 active segments. This list is at that cap.
const INTEL_SEGMENTS = [0, 1, 2, 3];
const BASE_SEGMENTS = [...INTEL_SEGMENTS, 69, 70, 90];
const publicSegments = [90];

function grafanaSegmentId() {
    if (typeof GRAFANA_STATS === 'undefined' || !GRAFANA_STATS) return -1;
    const id = typeof GRAFANA_SEGMENT === 'number' ? GRAFANA_SEGMENT : 30;
    if (!(id >= 0 && id <= 99)) return -1;
    for (let i = 0; i < BASE_SEGMENTS.length; i++) {
        if (BASE_SEGMENTS[i] === id) return -1;
    }
    return id;
}

function transferSegmentId() {
    if (typeof GRAFANA_STATS === 'undefined' || !GRAFANA_STATS) return -1;
    const id = typeof GRAFANA_TRANSFER_SEGMENT === 'number' ? GRAFANA_TRANSFER_SEGMENT : 31;
    if (!(id >= 0 && id <= 99)) return -1;
    const g = grafanaSegmentId();
    if (id === g) return -1;
    for (let i = 0; i < BASE_SEGMENTS.length; i++) {
        if (BASE_SEGMENTS[i] === id) return -1;
    }
    return id;
}

function monitorSegmentId() {
    if (typeof GRAFANA_STATS === 'undefined' || !GRAFANA_STATS) return -1;
    const id = typeof GRAFANA_MONITOR_SEGMENT === 'number' ? GRAFANA_MONITOR_SEGMENT : 32;
    if (!(id >= 0 && id <= 99)) return -1;
    if (id === grafanaSegmentId() || id === transferSegmentId()) return -1;
    for (let i = 0; i < BASE_SEGMENTS.length; i++) {
        if (BASE_SEGMENTS[i] === id) return -1;
    }
    return id;
}

function activeSegmentList() {
    const g = grafanaSegmentId();
    const t = transferSegmentId();
    const m = monitorSegmentId();
    const segs = BASE_SEGMENTS.slice();
    const add = (id) => {
        if (!(id >= 0 && id <= 99) || segs.indexOf(id) >= 0 || segs.length >= 10) return;
        segs.push(id);
    };
    add(g);
    add(t);
    add(m >= 0 ? m : 32);
    return segs;
}

// Last request of the tick wins. Later callers must not drop 32.
function pinActive() {
    RawMemory.setActiveSegments(activeSegmentList());
}

const DEFAULT_ALLY_REQUESTS = () => ({
    requests: {
        resource: [],
        defense: [],
        attack: [],
        player: [],
        work: [],
        funnel: [],
        room: []
    }
});

function isValidIntel() {
    if (!global.INTEL || !_.size(INTEL)) return false;
    for (const roomName in INTEL) {
        const entry = INTEL[roomName];
        if (entry && entry.name) return true;
    }
    return false;
}

function clearIntelSegments() {
    for (const id of INTEL_SEGMENTS) {
        RawMemory.segments[id] = '';
    }
}

function parseAllyRequests(raw) {
    if (!raw) return null;
    try {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (parsed && parsed.requests && typeof parsed.requests === 'object') return parsed;
    } catch (e) {
        log.d(`Invalid ally request segment data: ${e}`, 'SEGMENT MANAGER: ');
    }
    return null;
}

function ensureMyAllyRequests() {
    if (!ALLY_HELP_REQUESTS[MY_USERNAME]) ALLY_HELP_REQUESTS[MY_USERNAME] = DEFAULT_ALLY_REQUESTS();
    if (!ALLY_HELP_REQUESTS[MY_USERNAME].requests) ALLY_HELP_REQUESTS[MY_USERNAME].requests = DEFAULT_ALLY_REQUESTS().requests;
}

function pruneOwnRequestsToHub() {
    const mine = ALLY_HELP_REQUESTS[MY_USERNAME];
    if (!mine || !mine.requests) return;
    const hub = Memory._banker && Memory._banker.marketHub;
    const keep = (r) => r && r.roomName && hub && r.roomName === hub;
    if (Array.isArray(mine.requests.resource)) {
        mine.requests.resource = mine.requests.resource.filter(keep);
        for (const r of mine.requests.resource) if (r.terminal !== true) r.terminal = true;
    }
    if (Array.isArray(mine.requests.funnel)) {
        mine.requests.funnel = mine.requests.funnel.filter(keep);
        for (const r of mine.requests.funnel) if (r.terminal !== true) r.terminal = true;
    }
}

function readForeignAllyRequests() {
    const foreign = RawMemory.foreignSegment;
    if (!foreign || !FRIENDLIES.includes(foreign.username) || foreign.id !== 90) return;
    const parsed = parseAllyRequests(foreign.data);
    if (parsed) ALLY_HELP_REQUESTS[foreign.username] = parsed;
}

function scheduleForeignAllyRead() {
    const filtered = _.filter(FRIENDLIES, (f) => f !== MY_USERNAME).sort();
    if (!filtered.length) return;
    if (!Memory.allySegmentCycle) Memory.allySegmentCycle = 0;
    const ally = filtered[Memory.allySegmentCycle % filtered.length];
    Memory.allySegmentCycle = (Memory.allySegmentCycle + 1) % filtered.length;
    try {
        RawMemory.setActiveForeignSegment(ally, 90);
    } catch (e) {
    }
}

module.exports.pinActive = pinActive;

module.exports.init = function () {
    pinActive();
    RawMemory.setPublicSegments(publicSegments);
    RawMemory.setDefaultPublicSegment(publicSegments[0]);

    if (global.LOAN_CHECK) {
        readForeignAllyRequests();
        ensureMyAllyRequests();
    }
};

module.exports.storeAllyRequests = function () {
    if (!global.LOAN_CHECK) return;
    ensureMyAllyRequests();
    pruneOwnRequestsToHub();
    try {
        require('termBuy').syncOwnAllyRequests();
    } catch (e) {
        log.d(`Error syncing ally boost requests: ${e}`, 'SEGMENT MANAGER: ');
    }
    try {
        RawMemory.segments[90] = JSON.stringify(ALLY_HELP_REQUESTS[MY_USERNAME]);
    } catch (e) {
        log.e(`Error storing ally requests: ${e}`, 'SEGMENT MANAGER: ');
    }
    scheduleForeignAllyRead();
};

let intelSegmentChecked;
let intelCheckCounter = 0;

module.exports.retrieveIntel = function () {
    if (intelSegmentChecked) return true;

    if (intelCheckCounter < 5) {
        if (Memory.intelVersion === INTEL_VERSION) {
            let allAccessible = true;
            for (const id of INTEL_SEGMENTS) {
                if (RawMemory.segments[id] === undefined) {
                    allAccessible = false;
                    break;
                }
            }

            if (allAccessible) {
                intelSegmentChecked = true;
                intelCheckCounter = 0;
                global.INTEL = {};
                for (const id of INTEL_SEGMENTS) {
                    if (RawMemory.segments[id]) {
                        try {
                            Object.assign(global.INTEL, JSON.parse(RawMemory.segments[id]));
                        } catch (e) {
                            log.d(`Error parsing intel segment ${id}, skipping.`, 'INTEL MANAGER: ');
                        }
                    }
                }
                if (!isValidIntel()) global.INTEL = {};
                // Remove any tombstones left by legacy purge code (INTEL[r] = undefined)
                for (const k in global.INTEL) if (!global.INTEL[k]) delete global.INTEL[k];
                global.rebuildIntelIndexes();
                log.d('Intel segments retrieved.', 'INTEL MANAGER: ');
            } else {
                intelCheckCounter++;
                RawMemory.setActiveSegments(activeSegmentList());
                log.d('Intel segments not accessible, retrying next tick.', 'INTEL MANAGER: ');
                return true;
            }
        } else {
            intelSegmentChecked = true;
            intelCheckCounter = 0;
            global.INTEL = {};
            clearIntelSegments();
            Memory.intelVersion = INTEL_VERSION;
            global.rebuildIntelIndexes();
            log.a('Intel update detected, wiping caches.', 'INTEL MANAGER: ');
        }
    } else {
        intelSegmentChecked = true;
        intelCheckCounter = 0;
        global.INTEL = {};
        global.rebuildIntelIndexes();
        log.a('Intel segments not accessible after 5 attempts, defaulting to empty.', 'INTEL MANAGER: ');
    }
    return true;
};

let lastIntelStore;
let deadIntelTrimmed = false;
const DEAD_INTEL_KEYS = ['shardName', 'extensions', 'roadCount', 'pathingPenalty', 'alertEmail', 'claimClear', 'attackDirectionOrigin'];

function trimDeadIntel() {
    if (deadIntelTrimmed || !global.INTEL) return;
    deadIntelTrimmed = true;
    const intel = global.INTEL;
    for (const name in intel) {
        const row = intel[name];
        if (!row) continue;
        for (let i = 0; i < DEAD_INTEL_KEYS.length; i++) {
            if (row[DEAD_INTEL_KEYS[i]] != null) delete row[DEAD_INTEL_KEYS[i]];
        }
    }
}

module.exports.storeIntel = function () {
    if (!intelSegmentChecked) {
        log.d('Intel segments not accessed, not storing.', 'INTEL MANAGER: ');
        return;
    }
    if (!lastIntelStore || lastIntelStore + 500 < Game.time || INTEL_ROOM_PURGE.length || Memory.forceIntel) {
        Memory.forceIntel = undefined;

        if (!isValidIntel()) {
            log.a('Invalid intel cache, clearing.', 'INTEL MANAGER: ');
            global.INTEL = {};
            clearIntelSegments();
            lastIntelStore = Game.time;
            return;
        }

        if (INTEL_ROOM_PURGE.length) {
            INTEL_ROOM_PURGE.forEach((r) => {
                const old = INTEL[r];
                delete INTEL[r];
                if (global.updateIntelIndex) global.updateIntelIndex(r, old, null);
            });
            global.INTEL_ROOM_PURGE = [];
        }

        try {
            trimDeadIntel();
            const segmentsData = {0: {}, 1: {}, 2: {}, 3: {}};
            let i = 0;
            for (const roomName in INTEL) {
                if (!INTEL[roomName]) continue;
                segmentsData[INTEL_SEGMENTS[i % INTEL_SEGMENTS.length]][roomName] = INTEL[roomName];
                i++;
            }

            for (const id of INTEL_SEGMENTS) {
                let stringified = JSON.stringify(segmentsData[id]);
                if (stringified.length >= 95000) {
                    cleanStore(segmentsData[id]);
                    stringified = JSON.stringify(segmentsData[id]);
                }
                RawMemory.segments[id] = stringified;
            }

            lastIntelStore = Game.time;
        } catch (e) {
            log.e('Error stringifying intel cache, skipping store.', 'INTEL MANAGER: ');
            if (e && e.stack) log.d(e.stack);
        }
    }
};

let pathingSegmentChecked;
let pathingCheckCounter = 0;

module.exports.retrievePathing = function () {
    if (pathingSegmentChecked) return true;

    if (pathingCheckCounter < 25) {
        if (Memory.pathingVersion === PATHFINDER_VERSION) {
            if (RawMemory.segments[69] === undefined || RawMemory.segments[70] === undefined) {
                pathingCheckCounter++;
                RawMemory.setActiveSegments(activeSegmentList());
                log.d('Pathing/Routing segments not accessible, retrying next tick.', 'PATHING MANAGER: ');
                return true;
            }

            pathingSegmentChecked = true;
            pathingCheckCounter = 0;

            if (_.size(RawMemory.segments[69])) {
                try {
                    const pc = require('pathPathCache');
                    CACHE.PATH_CACHE = pc.importPathCache(JSON.parse(RawMemory.segments[69]));
                    const restored = Object.keys(CACHE.PATH_CACHE).length;
                    if (restored > pc.PATH_CACHE_MAX) CACHE.PATH_CACHE = {};
                    log.d('Pathing segment retrieved.', 'PATHING MANAGER: ');
                } catch (e) {
                    CACHE.PATH_CACHE = {};
                }
            } else {
                CACHE.PATH_CACHE = {};
                log.d('Pathing segment empty, refreshing path cache.', 'PATHING MANAGER: ');
            }

            if (_.size(RawMemory.segments[70])) {
                try {
                    CACHE.ROUTE_CACHE = JSON.parse(RawMemory.segments[70]);
                    log.d('Routing segment retrieved.', 'PATHING MANAGER: ');
                } catch (e) {
                    CACHE.ROUTE_CACHE = {};
                }
            } else {
                CACHE.ROUTE_CACHE = {};
                log.d('Routing segment empty, refreshing route cache.', 'PATHING MANAGER: ');
            }
        } else {
            pathingSegmentChecked = true;
            pathingCheckCounter = 0;
            global.CACHE.PATH_CACHE = {};
            global.CACHE.ROUTE_CACHE = {};
            RawMemory.segments[69] = '';
            RawMemory.segments[70] = '';
            Memory.pathingVersion = PATHFINDER_VERSION;
            log.a('Pathfinder update detected, wiping caches.', 'PATHING MANAGER: ');
        }
    } else {
        pathingSegmentChecked = true;
        pathingCheckCounter = 0;
        global.CACHE.PATH_CACHE = {};
        global.CACHE.ROUTE_CACHE = {};
        log.a('Pathing/Routing segment not accessible, resetting.', 'PATHING MANAGER: ');
    }
    return true;
};

let lastPathStore;
let lastRouteStore;

module.exports.storePathing = function () {
    if (!pathingSegmentChecked) {
        log.d('Pathing segment not accessed, not storing.', 'PATHING MANAGER: ');
        return;
    }

    if (!lastPathStore || lastPathStore + CREEP_LIFE_TIME < Game.time) {
        if (!_.size(CACHE.PATH_CACHE)) {
            global.CACHE.PATH_CACHE = {};
            RawMemory.segments[69] = '';
        } else {
            try {
                const pc = require('pathPathCache');
                let exported = pc.exportPathCache(CACHE.PATH_CACHE);
                let stringified = JSON.stringify(exported);
                let safetyGuard = 0;
                while (stringified.length >= 95000 && _.size(CACHE.PATH_CACHE) && safetyGuard++ < 10) {
                    cleanStore(CACHE.PATH_CACHE);
                    exported = pc.exportPathCache(CACHE.PATH_CACHE);
                    stringified = JSON.stringify(exported);
                }
                if (stringified.length < 100000) {
                    RawMemory.segments[69] = stringified;
                    lastPathStore = Game.time;
                    global._pathSegStore = {
                        bytes: stringified.length,
                        entries: Object.keys(exported.e).length,
                        tick: Game.time,
                    };
                } else {
                    log.d('Path cache still over 100KB after cleanup, clearing.', 'PATHING MANAGER: ');
                    global.CACHE.PATH_CACHE = {};
                    RawMemory.segments[69] = '';
                    lastPathStore = Game.time;
                }
            } catch (e) {
                log.e('Error stringifying pathing cache, skipping store.', 'PATHING MANAGER: ');
                if (e && e.stack) log.d(e.stack);
            }
        }
    }

    if (!lastRouteStore || lastRouteStore + CREEP_LIFE_TIME < Game.time) {
        if (!_.size(CACHE.ROUTE_CACHE)) {
            global.CACHE.ROUTE_CACHE = {};
            RawMemory.segments[70] = '';
        } else {
            try {
                let stringified = JSON.stringify(CACHE.ROUTE_CACHE);
                let safetyGuard = 0;
                while (stringified.length >= 95000 && _.size(CACHE.ROUTE_CACHE) && safetyGuard++ < 10) {
                    cleanStore(CACHE.ROUTE_CACHE);
                    stringified = JSON.stringify(CACHE.ROUTE_CACHE);
                }
                if (stringified.length < 100000) {
                    RawMemory.segments[70] = stringified;
                    lastRouteStore = Game.time;
                } else {
                    log.e('Route cache still over 100KB after cleanup, clearing.', 'PATHING MANAGER: ');
                    global.CACHE.ROUTE_CACHE = {};
                    RawMemory.segments[70] = '';
                    lastRouteStore = Game.time;
                }
            } catch (e) {
                log.e('Error stringifying routing cache, skipping store.', 'PATHING MANAGER: ');
                if (e && e.stack) log.d(e.stack);
            }
        }
    }
};

function cleanStore(store) {
    const keys = Object.keys(store);
    keys.sort((a, b) => {
        const itemA = store[a];
        const itemB = store[b];
        const valA = itemA.cached || itemA.tick || 0;
        const valB = itemB.cached || itemB.tick || 0;
        return valA - valB;
    });

    const toRemove = Math.floor(keys.length * 0.25);
    for (let i = 0; i < toRemove; i++) {
        const key = keys[i];
        log.d(`Dropping item due to size limit: ${key}`, 'INTEL MANAGER: ');
        delete store[key];
    }
    return store;
}
