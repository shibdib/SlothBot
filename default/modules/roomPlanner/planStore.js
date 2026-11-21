/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Room plans live in raw segments 40-44 (plain JSON, sharded by room) with the
 * authoritative copy on the heap. Memory.rooms[r].plan becomes a non-enumerable
 * getter/setter onto the heap copy, so the ~40 synchronous readers keep working
 * and JSON.stringify(Memory) no longer carries the plans.
 *
 * Shard format (one segment): {"v":1,"t":<tick>,"p":{"<room>":<plan>,...}}
 * Index (Memory._planSeg): {v:1, r:{room:segId}, m:{room:1}}
 *   r = shard a room is assigned to; m = room's plan is stored ONLY in that
 *   segment (Memory copy deleted after a byte-for-byte verified read-back).
 *
 * Safety: a room with m=1 whose shard has not been read into the heap is "not
 * ready". Its getter returns undefined, its setter refuses writes, and the
 * planner / ensurePlan / migrateFromLegacy / cleanup skip it. A missing plan is
 * never treated as "no plan".
 *
 * Rollback: set Memory._planSeg.restore = 1. Every heap plan is copied back to
 * Memory.rooms[r].plan as a normal key, the index is marked restored, and the
 * segments are left untouched as a backup. Once Memory has saved (~5 ticks),
 * reverting the PR is safe. See restoreStatus().
 */

'use strict';

const SEG_FIRST = 40;
const SEG_LAST = 44;            // 45-49 belong to snapStore
const SHARD_TARGET = 60000;   // assignment target per segment
const SHARD_HARD = 95000;     // never write a shard above this
const CHECK_PER_TICK = 3;     // rooms re-stringified per tick for in-place changes
const WRITES_PER_TICK = 2;
const HIST = 3;
const VERIFY_EVERY = 1000;
const P_LOAD = 99;            // just under unread intel/paths
const P_VERIFY = 70;

function H() {
    if (!global._planStore) {
        global._planStore = {
            plans: {},         // room -> plan object (authoritative)
            str: {},           // room -> last JSON string seen
            loadedSeg: {},     // segId -> true once read (or created) this global
            dirtySeg: {},      // segId -> true
            hist: {},          // segId -> [{s, tick, rooms:{r:str}}]
            lost: {},          // room -> 1: index says stored but the shard lacks it (stays blocked)
            ptr: 0,
            segBytes: {},
            win: {dirtyWrites: 0, skipNotLoaded: 0, deferred: 0, verifyFail: 0, oversize: 0},
            totals: {dirtyWrites: 0, skipNotLoaded: 0, verifyFail: 0, migrated: 0, lost: 0},
            lastTick: -1,
        };
    }
    return global._planStore;
}

function now() {
    return typeof Game !== 'undefined' && Game ? Game.time : 0;
}

function index() {
    if (typeof Memory === 'undefined' || !Memory) return null;
    let ix = Memory._planSeg;
    if (!ix || typeof ix !== 'object' || ix.v !== 1) {
        ix = Memory._planSeg = {v: 1, r: {}, m: {}};
    }
    if (!ix.r) ix.r = {};
    if (!ix.m) ix.m = {};
    return ix;
}

function restoring() {
    const ix = typeof Memory !== 'undefined' && Memory && Memory._planSeg;
    return !!(ix && (ix.restore || ix.restored));
}

function seg() {
    try {
        return require('module.segmentManager');
    } catch (e) {
        return null;
    }
}

// ---------------------------------------------------------------- readiness

/** True when a room's plan can be read, created, or replaced this tick. */
function ready(roomName) {
    const ix = typeof Memory !== 'undefined' && Memory && Memory._planSeg;
    if (!ix || !ix.m || !ix.m[roomName]) return true;
    const id = ix.r && ix.r[roomName];
    const h = H();
    if (h.lost[roomName]) return false;
    return !!h.loadedSeg[id];
}

/** True while any stored plan is not on the heap yet. */
function anyNotReady() {
    const ix = typeof Memory !== 'undefined' && Memory && Memory._planSeg;
    if (!ix || !ix.m) return false;
    const h = H();
    for (const r in ix.m) {
        if (ix.m[r] && (!h.loadedSeg[ix.r[r]] || h.lost[r])) return true;
    }
    return false;
}

/** A room has a stored plan (loaded or not). Cleanup must not drop its memory. */
function has(roomName) {
    const ix = typeof Memory !== 'undefined' && Memory && Memory._planSeg;
    return !!(ix && ix.m && ix.m[roomName]) || !!H().plans[roomName];
}

function noteSkip(roomName, why) {
    const h = H();
    h.win.skipNotLoaded++;
    h.totals.skipNotLoaded++;
    void roomName;
    void why;
}

/** Shard ids that still have to be read into the heap (for the segment broker). */
function unreadSegments() {
    const ix = typeof Memory !== 'undefined' && Memory && Memory._planSeg;
    if (!ix || !ix.m || restoring()) return [];
    const h = H();
    const out = [];
    for (const r in ix.m) {
        const id = ix.r[r];
        if (ix.m[r] && !h.loadedSeg[id] && out.indexOf(id) < 0) out.push(id);
    }
    return out;
}

// ---------------------------------------------------------------- getters

function installGetter(roomName, mem) {
    const h = H();
    Object.defineProperty(mem, 'plan', {
        configurable: true,
        enumerable: false,
        get() {
            return h.plans[roomName];
        },
        set(v) {
            if (!ready(roomName)) {
                noteSkip(roomName, 'set');
                return;
            }
            if (v == null) {
                remove(roomName);
                return;
            }
            h.plans[roomName] = v;
            h.str[roomName] = undefined;          // force a compare on flush
            const ix = index();
            if (ix.r[roomName] == null) assign(roomName, JSON.stringify(v).length);
            if (ix.r[roomName] != null) h.dirtySeg[ix.r[roomName]] = true;
        },
    });
}

function hasOurGetter(mem) {
    const d = Object.getOwnPropertyDescriptor(mem, 'plan');
    return !!(d && d.get && !d.enumerable);
}

// ---------------------------------------------------------------- shards

function shardRooms(id) {
    const ix = index();
    const out = [];
    for (const r in ix.r) if (ix.r[r] === id) out.push(r);
    out.sort();
    return out;
}

function shardSize(id) {
    const h = H();
    let n = 20;
    for (const r of shardRooms(id)) n += (h.str[r] ? h.str[r].length : 4000) + r.length + 4;
    return n;
}

// A shard may be written only when every room stored in it is on the heap.
function writable(id) {
    const h = H();
    const ix = index();
    for (const r in ix.m) {
        if (!ix.m[r] || ix.r[r] !== id) continue;
        if (!h.loadedSeg[id] || h.lost[r]) return false;
    }
    return true;
}

function assign(roomName, bytes) {
    const ix = index();
    if (ix.r[roomName] != null) return ix.r[roomName];
    let best = -1;
    for (let id = SEG_FIRST; id <= SEG_LAST; id++) {
        if (!writable(id)) continue;
        const rooms = shardRooms(id);
        if (!rooms.length) {
            if (best < 0) best = id;
            continue;
        }
        if (shardSize(id) + bytes < SHARD_TARGET) {
            best = id;
            break;
        }
    }
    if (best < 0) return -1;
    ix.r[roomName] = best;
    H().loadedSeg[best] = true;   // nothing stored there that we have not seen
    return best;
}

function buildShard(id, tick) {
    const h = H();
    const rooms = shardRooms(id);
    const parts = [];
    const snap = {};
    for (const r of rooms) {
        if (!h.plans[r]) continue;
        let s = h.str[r];
        if (s == null) s = h.str[r] = JSON.stringify(h.plans[r]);
        snap[r] = s;
        parts.push(JSON.stringify(r) + ':' + s);
    }
    return {s: '{"v":1,"t":' + tick + ',"p":{' + parts.join(',') + '}}', rooms: snap};
}

function flushShard(id) {
    const h = H();
    if (!writable(id)) return false;
    const built = buildShard(id, now());
    if (built.s.length > SHARD_HARD) {
        h.win.oversize++;
        if (typeof log !== 'undefined' && log.e) log.e(`plan shard ${id} is ${built.s.length} bytes, not written`, 'PLAN STORE: ');
        return false;
    }
    const sm = seg();
    if (!sm || !sm.write(id, built.s)) {
        h.win.deferred++;
        return false;
    }
    const list = h.hist[id] || (h.hist[id] = []);
    list.push({s: built.s, tick: now(), rooms: built.rooms});
    while (list.length > HIST) list.shift();
    h.segBytes[id] = built.s.length;
    h.dirtySeg[id] = false;
    // Rooms not yet verified: read the shard back next tick.
    const ix = index();
    for (const r in built.rooms) {
        if (!ix.m[r]) {
            sm.request(id, P_VERIFY, {until: now() + 1, tag: 'plan-verify'});
            break;
        }
    }
    h.win.dirtyWrites++;
    h.totals.dirtyWrites++;
    return true;
}

// ---------------------------------------------------------------- load / verify

function parseShard(raw) {
    if (!raw) return null;
    try {
        const d = JSON.parse(raw);
        if (d && d.v === 1 && d.p && typeof d.p === 'object') return d;
    } catch (e) { /* bad shard */
    }
    return null;
}

// Read a not-yet-loaded shard into the heap (after a global reset).
function loadShard(id, raw) {
    const h = H();
    const ix = index();
    const d = parseShard(raw);
    const want = [];
    for (const r in ix.m) if (ix.m[r] && ix.r[r] === id) want.push(r);
    // A room the index says is stored here but the shard lacks stays blocked (no
    // re-plan, planner paused) until someone restores it. Logged once per global.
    const lostHere = [];
    for (const r of want) {
        if (!d || !d.p[r]) {
            if (!h.lost[r]) h.totals.lost++;
            h.lost[r] = 1;
            lostHere.push(r);
        }
    }
    if (lostHere.length && typeof log !== 'undefined' && log.e) {
        log.e(`plan shard ${id}: ${d ? 'missing' : 'unreadable'} plans for ${lostHere.join(',')}; planner paused, no re-plan`, 'PLAN STORE: ');
    }
    if (!d) {
        h.loadedSeg[id] = true;
        return false;
    }
    for (const r in d.p) {
        if (ix.r[r] !== id) continue;
        if (h.plans[r] && h.loadedSeg[id]) continue;
        h.plans[r] = d.p[r];
        h.str[r] = JSON.stringify(d.p[r]);
    }
    h.loadedSeg[id] = true;
    h.segBytes[id] = raw.length;
    return true;
}

// Compare a loaded shard with what this global wrote. Verified pending rooms migrate.
function verifyShard(id, raw) {
    const h = H();
    const list = h.hist[id];
    if (!list || !list.length) return;
    let hit = null;
    for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].s === raw) {
            hit = list[i];
            break;
        }
    }
    if (!hit) {
        // The engine loads what was saved at the end of the previous tick; anything
        // written two or more ticks ago that is not there is a failed save.
        const newest = list[list.length - 1];
        if (now() - newest.tick >= 2) {
            h.win.verifyFail++;
            h.totals.verifyFail++;
            h.dirtySeg[id] = true;
        }
        return;
    }
    const d = parseShard(raw);
    if (!d) return;
    const ix = index();
    for (const r in hit.rooms) {
        if (ix.m[r]) continue;
        // Decompress (parse) and compare with the exact string we wrote.
        if (!d.p[r] || JSON.stringify(d.p[r]) !== hit.rooms[r]) continue;
        const mem = Memory.rooms && Memory.rooms[r];
        if (!mem) continue;
        const d0 = Object.getOwnPropertyDescriptor(mem, 'plan');
        if (d0 && d0.enumerable) {
            if (d0.value !== h.plans[r]) continue;      // replaced since; next round
            delete mem.plan;
        }
        installGetter(r, mem);
        ix.m[r] = 1;
        h.totals.migrated++;
    }
}

// ---------------------------------------------------------------- tick

function remove(roomName) {
    const h = H();
    const ix = index();
    const id = ix.r[roomName];
    delete h.plans[roomName];
    delete h.str[roomName];
    delete ix.r[roomName];
    delete ix.m[roomName];
    if (id != null) h.dirtySeg[id] = true;
    const mem = typeof Memory !== 'undefined' && Memory.rooms && Memory.rooms[roomName];
    if (mem && hasOurGetter(mem)) delete mem.plan;
}

function restore() {
    const h = H();
    const ix = index();
    if (ix.restored) return;
    if (anyNotReady()) {
        const sm = seg();
        if (sm) for (const id of unreadSegments()) sm.request(id, P_LOAD, {until: now() + 1, tag: 'plans'});
        return;
    }
    let n = 0;
    for (const r in h.plans) {
        const mem = Memory.rooms[r] || (Memory.rooms[r] = {});
        if (hasOurGetter(mem)) delete mem.plan;
        mem.plan = h.plans[r];
        n++;
    }
    ix.m = {};
    ix.restored = Game.time;
    ix.restoredCount = n;
    if (typeof log !== 'undefined' && log.a) log.a(`restored ${n} plans to Memory; segments ${SEG_FIRST}-${SEG_LAST} kept as backup`, 'PLAN STORE: ');
}

/**
 * Call once per tick before any plan reader (main.js, after the intel/path loads).
 * Loads shards after a reset, installs getters, adopts Memory plans (migration),
 * and verifies what was written.
 */
function tick() {
    if (typeof Memory === 'undefined' || !Memory.rooms) return;
    const h = H();
    if (h.lastTick === now()) return;
    h.lastTick = now();
    if (restoring()) {
        restore();
        return;
    }
    const ix = index();
    const sm = seg();
    const segs = typeof RawMemory !== 'undefined' && RawMemory.segments ? RawMemory.segments : {};

    // 1. Load unread shards; ask for the rest.
    for (const id of unreadSegments()) {
        if (segs[id] !== undefined) loadShard(id, segs[id]);
        if (!h.loadedSeg[id] && sm) {
            sm.request(id, P_LOAD, {until: now() + 1, tag: 'plans'});
            if (segs[id] === undefined) sm.noteMiss(id, 'plans');
        }
    }

    // 2. Verify anything we wrote that is loaded this tick.
    for (const k in h.hist) {
        const id = +k;
        if (segs[id] !== undefined) verifyShard(id, segs[id]);
    }

    // 3. Getters for stored rooms; adopt plain Memory plans (migration / new plans).
    for (const r in ix.r) {
        if (!Memory.rooms[r]) {
            if (ready(r)) remove(r);
            continue;
        }
    }
    let pending = false;
    for (const r in Memory.rooms) {
        const mem = Memory.rooms[r];
        if (!mem || typeof mem !== 'object') continue;
        const d = Object.getOwnPropertyDescriptor(mem, 'plan');
        if (d && d.get) continue;
        if (d && d.enumerable && d.value && typeof d.value === 'object') {
            // Plain Memory plan: keep it in Memory until its shard is verified.
            if (!ready(r)) continue;
            if (h.plans[r] !== d.value) {
                h.plans[r] = d.value;
                h.str[r] = JSON.stringify(d.value);
            }
            let id = ix.r[r];
            if (id == null) id = assign(r, h.str[r].length);
            if (id < 0) continue;
            if (ix.m[r]) delete ix.m[r];     // a fresh Memory plan replaced the stored one
            h.dirtySeg[id] = true;
            pending = true;
            continue;
        }
        if (!d && ix.m[r]) installGetter(r, mem);
    }

    // Shards with unverified rooms are read back next tick.
    if (sm) {
        for (const k in h.hist) {
            const id = +k;
            const last = h.hist[id][h.hist[id].length - 1];
            let unverified = false;
            for (const r in last.rooms) if (!ix.m[r]) unverified = true;
            if (unverified || (now() % VERIFY_EVERY) === (id - SEG_FIRST)) {
                sm.request(id, P_VERIFY, {until: now() + 1, tag: 'plan-verify'});
            }
        }
    }
    void pending;
}

/**
 * Call once per tick after the planner (main.js save-caches block).
 * Re-stringifies a few rooms to catch in-place edits, then writes dirty shards.
 */
function flush() {
    if (typeof Memory === 'undefined' || !Memory.rooms || restoring()) return;
    const h = H();
    const ix = index();
    const rooms = Object.keys(h.plans);
    if (rooms.length) {
        for (let i = 0; i < CHECK_PER_TICK && i < rooms.length; i++) {
            const r = rooms[h.ptr++ % rooms.length];
            if (!ready(r) || ix.r[r] == null) continue;
            const s = JSON.stringify(h.plans[r]);
            if (s !== h.str[r]) {
                h.str[r] = s;
                h.dirtySeg[ix.r[r]] = true;
            }
        }
    }
    // Setter-dirty rooms (str cleared) are compared now.
    for (const r of rooms) {
        if (h.str[r] === undefined && ix.r[r] != null) h.dirtySeg[ix.r[r]] = true;
    }
    let writes = 0;
    for (const k in h.dirtySeg) {
        if (!h.dirtySeg[k]) continue;
        if (writes >= WRITES_PER_TICK) break;
        if (flushShard(+k)) writes++;
    }
}

// ---------------------------------------------------------------- metrics

function stats() {
    const h = H();
    const ix = typeof Memory !== 'undefined' && Memory && Memory._planSeg;
    let total = 0;
    let migrated = 0;
    let inMemory = 0;
    if (typeof Memory !== 'undefined' && Memory.rooms) {
        for (const r in Memory.rooms) {
            const mem = Memory.rooms[r];
            if (!mem) continue;
            const d = Object.getOwnPropertyDescriptor(mem, 'plan');
            if (d && d.enumerable && d.value) inMemory++;
        }
    }
    const seen = {};
    for (const r in h.plans) seen[r] = 1;
    if (ix && ix.m) for (const r in ix.m) if (ix.m[r]) {
        seen[r] = 1;
        migrated++;
    }
    total = Object.keys(seen).length;
    let segBytes = 0;
    let shards = 0;
    for (const k in h.segBytes) {
        segBytes += h.segBytes[k];
        if (h.segBytes[k]) shards++;
    }
    const out = {
        loaded: Object.keys(h.plans).length,
        total,
        migrated,
        inMemory,
        segBytes,
        shards,
        dirtyWrites: h.win.dirtyWrites,
        skipNotLoaded: h.win.skipNotLoaded,
        deferred: h.win.deferred,
        verifyFail: h.win.verifyFail,
        oversize: h.win.oversize,
        lost: Object.keys(h.lost).length,
        notReady: unreadSegments().length,
        restored: ix && ix.restored ? 1 : 0,
    };
    h.win = {dirtyWrites: 0, skipNotLoaded: 0, deferred: 0, verifyFail: 0, oversize: 0};
    return out;
}

function restoreStatus() {
    const ix = typeof Memory !== 'undefined' && Memory && Memory._planSeg;
    let inMemory = 0;
    for (const r in (Memory.rooms || {})) {
        const d = Memory.rooms[r] && Object.getOwnPropertyDescriptor(Memory.rooms[r], 'plan');
        if (d && d.enumerable && d.value) inMemory++;
    }
    return {restore: !!(ix && ix.restore), restored: ix && ix.restored, inMemory};
}

module.exports = {
    SEG_FIRST,
    SEG_LAST,
    SHARD_TARGET,
    SHARD_HARD,
    ready,
    anyNotReady,
    has,
    noteSkip,
    unreadSegments,
    tick,
    flush,
    remove,
    stats,
    restoreStatus,
    _H: H,
};
