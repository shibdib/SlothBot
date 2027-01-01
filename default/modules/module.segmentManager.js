/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// Segment broker. 0-3 intel | 69 path | 70 routes | 90 public ally requests
// 30 grafana | 31 transfers | 32 monitor | 33 report log. IDs and formats are unchanged.
//
// Engine facts (screeps/driver lib/runtime/*.js):
// - setActiveSegments(ids) takes effect next tick and is capped at 10 (runtime.js:129-146,
//   make.js:200-202, data.js:228-252).
// - Every loaded segment is copied into RawMemory.segments (runtime.js:191-195) and every key
//   there is saved at the end of the tick, capped at 10 keys (runtime.js:250-268). A write
//   does not need the segment to be active, but loaded + written-but-not-loaded must be <= 10
//   or the whole tick's result is thrown away.
// So the broker loads only what a reader needs next tick, and write() checks the save cap.
// Heap-authoritative caches (intel 0-3, path 69, routes 70) stay off the active set after
// the first read. The engine copies every loaded segment into JS and saves every key at
// tick end; leaving those caches loaded rewrote ~100-200KB every tick for no reader.
// They are requested again the tick a store is due so the write overwrites a loaded key.
const memoryPersist = require('module.memoryPersist');
const INTEL_SEGMENTS = [0, 1, 2, 3];
const RESERVED_SEGMENTS = [...INTEL_SEGMENTS, 69, 70, 90];
const publicSegments = [90];
const MAX_ACTIVE = 10;
const MAX_SAVED = 10;
const REPORT_BYTES = 50000;
const REPORT_VERSION = 1;

// Priorities: higher wins a slot. Unread caches outrank everything; a reset without them
// would wipe intel/paths.
const P_UNREAD = 100;
const P_STATS = 90;
const P_ALWAYS = 80;
const P_DIRTY = 70;
const P_ROTATE = 20;
const INTEL_EVERY = 500;
const ALLY_EVERY = 15;
const ALLY_PHASE = 7;

function statsOn() {
    return typeof GRAFANA_STATS !== 'undefined' && !!GRAFANA_STATS;
}

function grafanaSegmentId() {
    if (!statsOn()) return -1;
    const id = typeof GRAFANA_SEGMENT === 'number' ? GRAFANA_SEGMENT : 30;
    if (!(id >= 0 && id <= 99) || RESERVED_SEGMENTS.indexOf(id) >= 0) return -1;
    return id;
}

function transferSegmentId() {
    if (!statsOn()) return -1;
    const id = typeof GRAFANA_TRANSFER_SEGMENT === 'number' ? GRAFANA_TRANSFER_SEGMENT : 31;
    if (!(id >= 0 && id <= 99) || id === grafanaSegmentId() || RESERVED_SEGMENTS.indexOf(id) >= 0) return -1;
    return id;
}

function monitorSegmentId() {
    if (!statsOn()) return -1;
    const id = typeof GRAFANA_MONITOR_SEGMENT === 'number' ? GRAFANA_MONITOR_SEGMENT : 32;
    if (!(id >= 0 && id <= 99) || id === grafanaSegmentId() || id === transferSegmentId()) return -1;
    if (RESERVED_SEGMENTS.indexOf(id) >= 0) return -1;
    return id;
}

function grafanaInterval() {
    const n = typeof GRAFANA_INTERVAL === 'number' ? GRAFANA_INTERVAL : 20;
    return n > 0 ? n : 20;
}

// Heap state. Requests live until their `until` tick; a global reset clears them and the
// static rules below re-request what the caches need.
function state() {
    if (!global._segBroker) {
        global._segBroker = {
            req: {},            // id -> {p, every, phase, until, tag}
            intelRead: false,
            pathRead: false,
            lastList: null,
            loadedTick: -1,
            loaded: 0,
            win: {n: 0, freeSum: 0, freeMin: MAX_ACTIVE, reqMax: 0, loadedMax: 0, missed: 0, deferred: 0},
            missedTotal: 0,
            missedBy: {},
            reportLines: null,    // segment 33 heap buffer ("<tick> <tag> <line>"); null = empty heap
            reportDirty: false,
            reportParsed: false,  // segment 33 read back at most once per global reset
            reportAsked: -1,      // tick the report segment was requested for
        };
    }
    return global._segBroker;
}

function now() {
    return typeof Game !== 'undefined' && Game ? Game.time : 0;
}

/**
 * Ask for segment `id` to be loaded. Evaluated for the next tick (the engine loads it then).
 * opts.every/opts.phase: only on ticks where (tick % every) === phase.
 * opts.until: last tick the request is wanted (default: next tick only).
 */
function request(id, priority, opts) {
    id = +id;
    if (!(id >= 0 && id <= 99)) return false;
    const o = opts || {};
    const st = state();
    const until = o.until != null ? o.until : now() + 1;
    const prev = st.req[id];
    if (prev && prev.until >= until && prev.p >= (priority || 0) && !prev.every) return true;
    st.req[id] = {
        p: priority || 0,
        every: o.every > 0 ? o.every : 0,
        phase: o.every > 0 ? ((o.phase || 0) % o.every) : 0,
        until,
        tag: o.tag || '',
    };
    return true;
}

function release(id) {
    delete state().req[+id];
}

function wantedOn(r, tick) {
    if (r.until != null && tick > r.until) return false;
    if (r.every > 0 && (tick % r.every) !== r.phase) return false;
    return true;
}

// `tick` is the planned tick (Game.time + 1). The gate must stay in lockstep with the one in
// storeIntel() so the intel segments are loaded on the tick the store actually runs.
function intelStoreDue(tick) {
    if (!intelSegmentChecked) return false;
    if (!lastIntelStore) return true;
    return lastIntelStore + INTEL_EVERY < tick;
}

// `tick` is the planned tick (Game.time + 1). The gates must stay in lockstep with the ones in
// storePathing() so segments 69/70 are loaded on the tick the store actually runs.
function pathingStoreDue(tick) {
    if (!pathingSegmentChecked) return false;
    const life = typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : 1500;
    if (!lastPathStore || lastPathStore + life < tick) return true;
    if (!lastRouteStore || lastRouteStore + life < tick) return true;
    return false;
}

// Static rules: what the bot's own readers need on `tick`.
function staticWants(tick) {
    const st = state();
    const out = [];
    for (const id of INTEL_SEGMENTS) {
        if (!st.intelRead) out.push([id, P_UNREAD]);
        else if (intelStoreDue(tick)) out.push([id, P_DIRTY]);
    }
    if (!st.pathRead) {
        out.push([69, P_UNREAD]);
        out.push([70, P_UNREAD]);
    } else if (pathingStoreDue(tick)) {
        out.push([69, P_DIRTY]);
        out.push([70, P_DIRTY]);
    }
    if (tick % ALLY_EVERY === ALLY_PHASE) out.push([90, P_ROTATE]);
    // Room plan shards (40-49) that are not on the heap yet. Just under intel/paths.
    try {
        const ps = require('planStore');
        for (const id of ps.unreadSegments()) out.push([id, P_UNREAD - 1]);
    } catch (e) { /* store optional */
    }
    try {
        const ss = require('snapStore');
        for (const id of ss.unreadSegments()) out.push([id, P_UNREAD - 2]);
    } catch (e) { /* store optional */
    }
    // Report segment 33: request while dirty, or after a reset until its content is read.
    const rep = reportSegmentId();
    if (rep >= 0 && (st.reportDirty || !st.reportParsed)) {
        out.push([rep, P_DIRTY]);
        if (!st.reportParsed) st.reportAsked = tick;
    }
    // Grafana writes 30/31/32 only on tick % interval === statsPhase() and only when the
    // segment is loaded; 31 is also read back into the heap the first time it is loaded.
    // The phase is off the shared % 20 === 0 gameplay tick (see module.memoryPersist).
    const gi = grafanaInterval();
    if (statsOn() && tick % gi === memoryPersist.statsPhase(gi)) {
        const g = grafanaSegmentId();
        const t = transferSegmentId();
        const m = monitorSegmentId();
        if (g >= 0) out.push([g, P_STATS]);
        if (t >= 0) out.push([t, P_STATS]);
        if (m >= 0) out.push([m, P_STATS]);
    }
    return out;
}

// The list for `tick` (normally Game.time + 1), highest priority first, capped at 10.
function plan(tick) {
    const st = state();
    const best = {};
    const add = (id, p) => {
        if (best[id] == null || p > best[id]) best[id] = p;
    };
    for (const [id, p] of staticWants(tick)) add(id, p);
    for (const k in st.req) {
        const r = st.req[k];
        if (r.until != null && r.until < tick) {
            delete st.req[k];
            continue;
        }
        if (wantedOn(r, tick)) add(+k, r.p);
    }
    const ids = Object.keys(best).map(Number);
    ids.sort((a, b) => (best[b] - best[a]) || (a - b));
    return {list: ids.slice(0, MAX_ACTIVE), requested: ids.length};
}

// Count what the engine handed us this tick (before any write adds keys).
function observe() {
    const st = state();
    const t = now();
    if (st.loadedTick === t || typeof RawMemory === 'undefined' || !RawMemory.segments) return;
    st.loadedTick = t;
    st.loaded = Object.keys(RawMemory.segments).length;
}

// Last request of the tick wins. main.js calls this in its finally block.
function pinActive() {
    const st = state();
    flushReport();
    const p = plan(now() + 1);
    RawMemory.setActiveSegments(p.list);
    st.lastList = p.list;
    const w = st.win;
    const free = MAX_ACTIVE - p.list.length;
    w.n++;
    w.freeSum += free;
    if (free < w.freeMin) w.freeMin = free;
    if (p.requested > w.reqMax) w.reqMax = p.requested;
    if (st.loaded > w.loadedMax) w.loadedMax = st.loaded;
    st.requested = p.requested;
    return p.list;
}

function isLoaded(id) {
    return typeof RawMemory !== 'undefined' && !!RawMemory.segments && RawMemory.segments[id] !== undefined;
}

// A reader wanted `id` this tick and it was not loaded. It falls back to the heap.
function noteMiss(id, why) {
    const st = state();
    st.win.missed++;
    st.missedTotal++;
    const k = String(id) + (why ? ':' + why : '');
    st.missedBy[k] = (st.missedBy[k] || 0) + 1;
}

// Save-cap check: the engine saves every key in RawMemory.segments (loaded + written).
function canWrite(ids) {
    if (typeof RawMemory === 'undefined' || !RawMemory.segments) return false;
    const keys = Object.keys(RawMemory.segments);
    let extra = 0;
    for (const id of ids) if (RawMemory.segments[id] === undefined) extra++;
    return keys.length + extra <= MAX_SAVED;
}

/**
 * Write one or more whole segments ({id: string}) all-or-nothing. Returns false and asks for
 * the segments next tick when the save cap would be exceeded; the caller retries then.
 */
function writeMany(map) {
    observe();
    const ids = Object.keys(map).map(Number);
    if (!canWrite(ids)) {
        const st = state();
        st.win.deferred++;
        for (const id of ids) request(id, P_DIRTY, {until: now() + 1, tag: 'dirty'});
        return false;
    }
    for (const id of ids) RawMemory.segments[id] = map[id];
    return true;
}

function write(id, str) {
    const m = {};
    m[id] = str;
    return writeMany(m);
}

// Report segment (REPORT_SEGMENT, default 33). Lines are "<tick> <tag> <line>" where <line>
// is the exact Game.notify text that used to be emailed. Kept in heap; flushed once per tick.
function reportSegmentId() {
    const id = typeof REPORT_SEGMENT === 'number' ? REPORT_SEGMENT : 33;
    if (!(id >= 0 && id <= 99) || RESERVED_SEGMENTS.indexOf(id) >= 0) return -1;
    if (id === grafanaSegmentId() || id === transferSegmentId() || id === monitorSegmentId()) return -1;
    return id;
}

function reportEncode(lines, tick) {
    return JSON.stringify({v: REPORT_VERSION, u: tick, lines: lines});
}

// Drop the oldest lines until the encoded segment fits REPORT_BYTES. Walks back from the
// newest line so each entry is measured once (the +1 per entry over-counts the comma, which is safe).
function trimReport(lines, tick) {
    let size = reportEncode([], tick).length;
    let keep = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
        const add = JSON.stringify(lines[i]).length + 1;
        if (size + add > REPORT_BYTES) break;
        size += add;
        keep++;
    }
    if (keep < lines.length) lines.splice(0, lines.length - keep);
}

function parseReportLines(raw) {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return parsed && Array.isArray(parsed.lines) ? parsed.lines.filter((l) => typeof l === 'string') : [];
    } catch (e) {
        return [];
    }
}

// Once per global reset: read segment 33 back into the heap if it is loaded. Parsing happens
// only once; the heap is authoritative afterwards. If the segment was requested for this tick
// and is absent, there is nothing to read, so the flag is set without parsing.
function reportSync() {
    const st = state();
    const id = reportSegmentId();
    if (st.reportParsed || id < 0) return;
    if (isLoaded(id)) {
        st.reportParsed = true;
        const old = parseReportLines(RawMemory.segments[id]);
        st.reportLines = old.concat(st.reportLines || []);
    } else if (st.reportAsked === now()) {
        st.reportParsed = true;
    }
}

/**
 * Append one report line to the heap buffer. Callers gate on their own on/off flags
 * (CPU_SPIKE_NOTIFY, CPU_HOURLY_NOTIFY, ENERGY_HOURLY_NOTIFY). Nothing is written here.
 */
function reportLog(tag, line) {
    const st = state();
    if (reportSegmentId() < 0) return;
    if (!st.reportLines) st.reportLines = [];
    st.reportLines.push(now() + ' ' + tag + ' ' + line);
    st.reportDirty = true;
}

// Once per tick from pinActive(). Encodes and writes only when lines were added. A deferred
// write (save cap) keeps the buffer dirty; writeMany requests the segment for next tick.
function flushReport() {
    const st = state();
    reportSync();
    const id = reportSegmentId();
    if (id < 0 || !st.reportDirty || !st.reportLines) return;
    const tick = now();
    trimReport(st.reportLines, tick);
    if (write(id, reportEncode(st.reportLines, tick))) {
        st.reportDirty = false;
        st.reportParsed = true;
    }
}

// Per-window numbers for seg30; resets the window.
function stats() {
    const st = state();
    const w = st.win;
    const out = {
        requested: st.requested || 0,
        requestedMax: w.reqMax,
        loaded: st.loaded,
        loadedMax: w.loadedMax,
        active: st.lastList ? st.lastList.length : 0,
        freeSlots: {min: w.n ? w.freeMin : 0, avg: w.n ? Math.round(w.freeSum / w.n * 100) / 100 : 0},
        missedReads: w.missed,
        missedTotal: st.missedTotal,
        deferredWrites: w.deferred,
        intelRead: st.intelRead ? 1 : 0,
        pathRead: st.pathRead ? 1 : 0,
    };
    st.win = {n: 0, freeSum: 0, freeMin: MAX_ACTIVE, reqMax: 0, loadedMax: 0, missed: 0, deferred: 0};
    return out;
}

function activeSegmentList() {
    return plan(now() + 1).list;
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
    const m = {};
    for (const id of INTEL_SEGMENTS) m[id] = '';
    return writeMany(m);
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
module.exports.request = request;
module.exports.release = release;
module.exports.isLoaded = isLoaded;
module.exports.noteMiss = noteMiss;
module.exports.write = write;
module.exports.reportLog = reportLog;
module.exports.writeMany = writeMany;
module.exports.canWrite = canWrite;
module.exports.stats = stats;
module.exports.plan = plan;
module.exports.staticWants = staticWants;
module.exports.intelStoreDue = intelStoreDue;
module.exports.pathingStoreDue = pathingStoreDue;
module.exports.activeSegmentList = activeSegmentList;
module.exports.observe = observe;
module.exports.PRIORITY = {UNREAD: P_UNREAD, STATS: P_STATS, ALWAYS: P_ALWAYS, DIRTY: P_DIRTY, ROTATE: P_ROTATE};
module.exports.MAX_ACTIVE = MAX_ACTIVE;

module.exports.init = function () {
    observe();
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
        write(90, JSON.stringify(ALLY_HELP_REQUESTS[MY_USERNAME]));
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
                state().intelRead = true;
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
                for (const id of INTEL_SEGMENTS) {
                    if (RawMemory.segments[id] === undefined) noteMiss(id, 'intel');
                    request(id, P_UNREAD, {until: Game.time + 1, tag: 'intel'});
                }
                log.d('Intel segments not accessible, retrying next tick.', 'INTEL MANAGER: ');
                return true;
            }
        } else {
            intelSegmentChecked = true;
            state().intelRead = true;
            intelCheckCounter = 0;
            global.INTEL = {};
            // storeIntel runs later this tick (lastIntelStore unset) and rewrites all four.
            clearIntelSegments();
            Memory.intelVersion = INTEL_VERSION;
            global.rebuildIntelIndexes();
            log.a('Intel update detected, wiping caches.', 'INTEL MANAGER: ');
        }
    } else {
        intelSegmentChecked = true;
        state().intelRead = true;
        intelCheckCounter = 0;
        global.INTEL = {};
        global.rebuildIntelIndexes();
        log.a('Intel segments not accessible after 5 attempts, defaulting to empty.', 'INTEL MANAGER: ');
    }
    return true;
};

module.exports.intelLoaded = function () {
    return !!intelSegmentChecked;
};

let lastIntelStore;
// Built-but-unlanded intel payload after a deferred writeMany: {out, rooms}. It exists so a
// save-cap deferral does not rebuild and re-stringify all four segments every tick. It is only
// valid while there is no pending purge/forceIntel and the INTEL room count still matches the
// count taken when it was built. Any other change drops it and the full rebuild runs.
let pendingIntelStore = null;
let deadIntelTrimmed = false;

function intelRoomCount() {
    let n = 0;
    for (const r in INTEL) if (INTEL[r]) n++;
    return n;
}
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
    // Retry a deferred payload as-is: no rebuild, no re-stringify. lastIntelStore is not
    // changed while it is pending, so the gate that opened the build stays open for retries.
    const purgePending = INTEL_ROOM_PURGE.length > 0 || !!Memory.forceIntel;
    if (pendingIntelStore) {
        if (!purgePending && intelRoomCount() === pendingIntelStore.rooms) {
            if (writeMany(pendingIntelStore.out)) {
                lastIntelStore = Game.time;
                pendingIntelStore = null;
            }
            return;
        }
        pendingIntelStore = null;
    }

    if (!lastIntelStore || lastIntelStore + 500 < Game.time || purgePending) {
        Memory.forceIntel = undefined;

        if (!isValidIntel()) {
            log.a('Invalid intel cache, clearing.', 'INTEL MANAGER: ');
            global.INTEL = {};
            if (clearIntelSegments()) lastIntelStore = Game.time;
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

            const out = {};
            for (const id of INTEL_SEGMENTS) {
                let stringified = JSON.stringify(segmentsData[id]);
                if (stringified.length >= 95000) {
                    cleanStore(segmentsData[id]);
                    stringified = JSON.stringify(segmentsData[id]);
                }
                out[id] = stringified;
            }

            // All four or none: a partial write would mix old and new room splits.
            // On a deferred write the built payload is kept and retried next tick
            // (see pendingIntelStore). lastIntelStore is only set once it lands.
            if (writeMany(out)) {
                lastIntelStore = Game.time;
                pendingIntelStore = null;
            } else {
                pendingIntelStore = {out, rooms: intelRoomCount()};
            }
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
                for (const id of [69, 70]) {
                    if (RawMemory.segments[id] === undefined) noteMiss(id, 'path');
                    request(id, P_UNREAD, {until: Game.time + 1, tag: 'path'});
                }
                log.d('Pathing/Routing segments not accessible, retrying next tick.', 'PATHING MANAGER: ');
                return true;
            }

            pathingSegmentChecked = true;
            state().pathRead = true;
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
            state().pathRead = true;
            pathingCheckCounter = 0;
            global.CACHE.PATH_CACHE = {};
            global.CACHE.ROUTE_CACHE = {};
            writeMany({69: '', 70: ''});
            Memory.pathingVersion = PATHFINDER_VERSION;
            log.a('Pathfinder update detected, wiping caches.', 'PATHING MANAGER: ');
        }
    } else {
        pathingSegmentChecked = true;
        state().pathRead = true;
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
            // Remember the write so an empty cache is not due again every tick.
            if (write(69, '')) lastPathStore = Game.time;
        } else {
            try {
                const pc = require('pathPathCache');
                let exported = pc.exportPathCache(CACHE.PATH_CACHE);
                let stringified = JSON.stringify(exported);
                if (stringified.length >= SEGMENT_CAP_BYTES) {
                    // One trim pass sized from the measured length. No re-stringify loop.
                    const limit = shrinkKeepCount(_.size(CACHE.PATH_CACHE), stringified.length);
                    exported = pc.exportPathCache(CACHE.PATH_CACHE, limit);
                    stringified = JSON.stringify(exported);
                }
                if (stringified.length < 100000) {
                    if (write(69, stringified)) {
                        lastPathStore = Game.time;
                        global._pathSegStore = {
                            bytes: stringified.length,
                            entries: Object.keys(exported.e).length,
                            tick: Game.time,
                        };
                    }
                } else {
                    log.d('Path cache still over 100KB after cleanup, clearing.', 'PATHING MANAGER: ');
                    if (write(69, '')) lastPathStore = Game.time;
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
            if (write(70, '')) lastRouteStore = Game.time;
        } else {
            try {
                let stringified = JSON.stringify(CACHE.ROUTE_CACHE);
                if (stringified.length >= SEGMENT_CAP_BYTES) {
                    // One trim pass sized from the measured length. No re-stringify loop.
                    const keep = shrinkKeepCount(_.size(CACHE.ROUTE_CACHE), stringified.length);
                    trimStoreToCount(CACHE.ROUTE_CACHE, keep);
                    stringified = JSON.stringify(CACHE.ROUTE_CACHE);
                }
                if (stringified.length < 100000) {
                    if (write(70, stringified)) lastRouteStore = Game.time;
                } else {
                    log.e('Route cache still over 100KB after cleanup, clearing.', 'PATHING MANAGER: ');
                    global.CACHE.ROUTE_CACHE = {};
                    if (write(70, '')) lastRouteStore = Game.time;
                }
            } catch (e) {
                log.e('Error stringifying routing cache, skipping store.', 'PATHING MANAGER: ');
                if (e && e.stack) log.d(e.stack);
            }
        }
    }
};

const SEGMENT_CAP_BYTES = 95000;
const SEGMENT_TRIM_TARGET_BYTES = 85000;

// Entries to keep so a payload of `bytes` lands near the trim target. Used once per store.
function shrinkKeepCount(count, bytes) {
    if (!(count > 0) || !(bytes > 0)) return 0;
    return Math.max(0, Math.floor(count * SEGMENT_TRIM_TARGET_BYTES / bytes));
}

// Drops the oldest entries (same order as cleanStore) until `keep` remain. One pass.
function trimStoreToCount(store, keep) {
    const keys = Object.keys(store);
    if (keys.length <= keep) return store;
    keys.sort((a, b) => {
        const itemA = store[a];
        const itemB = store[b];
        return (itemA.cached || itemA.tick || 0) - (itemB.cached || itemB.tick || 0);
    });
    const drop = keys.length - Math.max(0, keep);
    for (let i = 0; i < drop; i++) delete store[keys[i]];
    log.d(`Dropped ${drop} entries to fit the segment cap`, 'PATHING MANAGER: ');
    return store;
}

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
