/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Built-structure snapshots (liveStructSnapshot, liveExtSnapshot, liveRoadSnapshot)
 * in raw segments 45-49, same pattern as planStore (#145). They are the planner's
 * "already built when planning started" keep-lists that gate every demolish
 * (planRoads.mayRemoveBuilt), so they persist instead of being rebuilt from the
 * room: a rebuild would protect everything standing now and change what the
 * planner may relocate.
 *
 * One doc per room: {liveStructSnapshot?: [], liveExtSnapshot?: [], liveRoadSnapshot?: []}.
 * Shard: {"v":1,"t":<tick>,"p":{"<room>":<doc>,...}}
 * Index (Memory._snapSeg): {v:1, r:{room:segId}, m:{room:1}}
 *
 * Safety: a room whose shard is not on the heap is not ready. Its getters return
 * undefined, setters refuse, mayRemoveBuilt keeps everything, and the planner
 * skips the tick. A missing snapshot is never treated as "nothing was built".
 *
 * Rollback: Memory._snapSeg.restore = 1 copies every field back into Memory as
 * normal keys and stops the store; segments stay as a backup.
 */

'use strict';

const FIELDS = ['liveStructSnapshot', 'liveExtSnapshot', 'liveRoadSnapshot'];
const SEG_FIRST = 45;
const SEG_LAST = 49;
const SHARD_TARGET = 60000;
const SHARD_HARD = 95000;
const CHECK_PER_TICK = 3;
const WRITES_PER_TICK = 2;
const HIST = 3;
const VERIFY_EVERY = 1000;
const P_LOAD = 98;            // under unread intel/paths (100) and plans (99)
const P_VERIFY = 70;
const MEM_KEY = '_snapSeg';

function H() {
    if (!global._snapStore) {
        global._snapStore = {
            docs: {},
            str: {},
            loadedSeg: {},
            dirtySeg: {},
            hist: {},
            lost: {},
            ptr: 0,
            segBytes: {},
            win: {dirtyWrites: 0, skipNotLoaded: 0, deferred: 0, verifyFail: 0, oversize: 0},
            totals: {dirtyWrites: 0, skipNotLoaded: 0, verifyFail: 0, migrated: 0},
            lastTick: -1,
        };
    }
    return global._snapStore;
}

function now() {
    return typeof Game !== 'undefined' && Game ? Game.time : 0;
}

function rawIndex() {
    return typeof Memory !== 'undefined' && Memory && Memory[MEM_KEY];
}

function index() {
    if (typeof Memory === 'undefined' || !Memory) return null;
    let ix = Memory[MEM_KEY];
    if (!ix || typeof ix !== 'object' || ix.v !== 1) ix = Memory[MEM_KEY] = {v: 1, r: {}, m: {}};
    if (!ix.r) ix.r = {};
    if (!ix.m) ix.m = {};
    return ix;
}

function restoring() {
    const ix = rawIndex();
    return !!(ix && (ix.restore || ix.restored));
}

function seg() {
    try {
        return require('module.segmentManager');
    } catch (e) {
        return null;
    }
}

function log_(level, msg) {
    if (typeof log !== 'undefined' && log[level]) log[level](msg, 'SNAP STORE: ');
}

// ---------------------------------------------------------------- readiness

function ready(roomName) {
    const ix = rawIndex();
    if (!ix || !ix.m || !ix.m[roomName]) return true;
    const h = H();
    if (h.lost[roomName]) return false;
    return !!h.loadedSeg[ix.r && ix.r[roomName]];
}

function anyNotReady() {
    const ix = rawIndex();
    if (!ix || !ix.m) return false;
    const h = H();
    for (const r in ix.m) {
        if (ix.m[r] && (!h.loadedSeg[ix.r[r]] || h.lost[r])) return true;
    }
    return false;
}

function has(roomName) {
    const ix = rawIndex();
    return !!(ix && ix.m && ix.m[roomName]) || !!H().docs[roomName];
}

function noteSkip() {
    const h = H();
    h.win.skipNotLoaded++;
    h.totals.skipNotLoaded++;
}

function unreadSegments() {
    const ix = rawIndex();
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

function isOurs(mem, f) {
    const d = Object.getOwnPropertyDescriptor(mem, f);
    return !!(d && d.get && !d.enumerable);
}

function installGetters(roomName, mem) {
    const h = H();
    for (const f of FIELDS) {
        if (isOurs(mem, f)) continue;
        const d = Object.getOwnPropertyDescriptor(mem, f);
        if (d && d.enumerable) continue;     // plain value waiting for its own verify
        Object.defineProperty(mem, f, {
            configurable: true,
            enumerable: false,
            get() {
                const doc = h.docs[roomName];
                return doc ? doc[f] : undefined;
            },
            set(v) {
                if (!ready(roomName)) {
                    noteSkip();
                    return;
                }
                const ix = index();
                let doc = h.docs[roomName];
                if (v == null) {
                    if (!doc) return;
                    delete doc[f];
                } else {
                    if (!doc) doc = h.docs[roomName] = {};
                    doc[f] = v;
                }
                h.str[roomName] = undefined;
                if (ix.r[roomName] == null) assign(roomName, v ? JSON.stringify(v).length : 0);
                if (ix.r[roomName] != null) h.dirtySeg[ix.r[roomName]] = true;
            },
        });
    }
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
    for (const r of shardRooms(id)) n += (h.str[r] ? h.str[r].length : 5000) + r.length + 4;
    return n;
}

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
    H().loadedSeg[best] = true;
    return best;
}

function docString(doc) {
    return JSON.stringify(doc);
}

function buildShard(id, tick) {
    const h = H();
    const parts = [];
    const snap = {};
    for (const r of shardRooms(id)) {
        if (!h.docs[r]) continue;
        let s = h.str[r];
        if (s == null) s = h.str[r] = docString(h.docs[r]);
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
        log_('e', `snapshot shard ${id} is ${built.s.length} bytes, not written`);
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
    h.win.dirtyWrites++;
    h.totals.dirtyWrites++;
    const ix = index();
    for (const r in built.rooms) {
        if (!ix.m[r]) {
            sm.request(id, P_VERIFY, {until: now() + 1, tag: 'snap-verify'});
            break;
        }
    }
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

function loadShard(id, raw) {
    const h = H();
    const ix = index();
    const d = parseShard(raw);
    const want = [];
    for (const r in ix.m) if (ix.m[r] && ix.r[r] === id) want.push(r);
    const lostHere = [];
    for (const r of want) {
        if (!d || !d.p[r]) {
            h.lost[r] = 1;
            lostHere.push(r);
        }
    }
    if (lostHere.length) {
        log_('e', `snapshot shard ${id}: ${d ? 'missing' : 'unreadable'} for ${lostHere.join(',')}; planner paused, nothing demolished`);
    }
    if (!d) {
        h.loadedSeg[id] = true;
        return false;
    }
    for (const r in d.p) {
        if (ix.r[r] !== id) continue;
        if (h.docs[r] && h.loadedSeg[id]) continue;
        h.docs[r] = d.p[r];
        h.str[r] = docString(d.p[r]);
    }
    h.loadedSeg[id] = true;
    h.segBytes[id] = raw.length;
    return true;
}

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
        if (!d.p[r] || docString(d.p[r]) !== hit.rooms[r]) continue;
        const mem = Memory.rooms && Memory.rooms[r];
        const doc = h.docs[r];
        if (!mem || !doc) continue;
        // Every plain field must still be the exact object that was written.
        let same = true;
        for (const f of FIELDS) {
            const dd = Object.getOwnPropertyDescriptor(mem, f);
            if (dd && dd.enumerable && dd.value !== doc[f]) same = false;
        }
        if (!same) continue;
        for (const f of FIELDS) {
            const dd = Object.getOwnPropertyDescriptor(mem, f);
            if (dd && dd.enumerable) delete mem[f];
        }
        installGetters(r, mem);
        ix.m[r] = 1;
        h.totals.migrated++;
    }
}

// ---------------------------------------------------------------- tick

function remove(roomName) {
    const h = H();
    const ix = index();
    const id = ix.r[roomName];
    delete h.docs[roomName];
    delete h.str[roomName];
    delete ix.r[roomName];
    delete ix.m[roomName];
    if (id != null) h.dirtySeg[id] = true;
    const mem = typeof Memory !== 'undefined' && Memory.rooms && Memory.rooms[roomName];
    if (mem) for (const f of FIELDS) if (isOurs(mem, f)) delete mem[f];
}

function restore() {
    const h = H();
    const ix = index();
    if (ix.restored) return;
    if (anyNotReady()) {
        const sm = seg();
        if (sm) for (const id of unreadSegments()) sm.request(id, P_LOAD, {until: now() + 1, tag: 'snaps'});
        return;
    }
    let n = 0;
    for (const r in h.docs) {
        const mem = Memory.rooms[r] || (Memory.rooms[r] = {});
        const doc = h.docs[r];
        for (const f of FIELDS) {
            if (isOurs(mem, f)) delete mem[f];
            if (doc[f] !== undefined) mem[f] = doc[f];
        }
        n++;
    }
    ix.m = {};
    ix.restored = Game.time;
    ix.restoredCount = n;
    log_('a', `restored snapshots for ${n} rooms to Memory; segments ${SEG_FIRST}-${SEG_LAST} kept as backup`);
}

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

    for (const id of unreadSegments()) {
        if (segs[id] !== undefined) loadShard(id, segs[id]);
        if (!h.loadedSeg[id] && sm) {
            sm.request(id, P_LOAD, {until: now() + 1, tag: 'snaps'});
            if (segs[id] === undefined) sm.noteMiss(id, 'snaps');
        }
    }

    for (const k in h.hist) {
        const id = +k;
        if (segs[id] !== undefined) verifyShard(id, segs[id]);
    }

    for (const r in ix.r) {
        if (!Memory.rooms[r] && ready(r)) remove(r);
    }
    for (const r in Memory.rooms) {
        const mem = Memory.rooms[r];
        if (!mem || typeof mem !== 'object') continue;
        let plain = null;
        for (const f of FIELDS) {
            const d = Object.getOwnPropertyDescriptor(mem, f);
            if (d && d.enumerable && Array.isArray(d.value)) (plain || (plain = [])).push([f, d.value]);
        }
        if (plain) {
            if (!ready(r)) continue;
            let doc = h.docs[r];
            if (!doc) doc = h.docs[r] = {};
            let changed = false;
            for (const [f, v] of plain) {
                if (doc[f] !== v) {
                    doc[f] = v;
                    changed = true;
                }
            }
            if (changed || h.str[r] == null) h.str[r] = docString(doc);
            let id = ix.r[r];
            if (id == null) id = assign(r, h.str[r].length);
            if (id < 0) continue;
            if (ix.m[r]) delete ix.m[r];
            h.dirtySeg[id] = true;
            continue;
        }
        if (ix.m[r]) installGetters(r, mem);
    }

    if (sm) {
        for (const k in h.hist) {
            const id = +k;
            const last = h.hist[id][h.hist[id].length - 1];
            let unverified = false;
            for (const r in last.rooms) if (!ix.m[r]) unverified = true;
            if (unverified || (now() % VERIFY_EVERY) === (id - SEG_FIRST + 500)) {
                sm.request(id, P_VERIFY, {until: now() + 1, tag: 'snap-verify'});
            }
        }
    }
}

function flush() {
    if (typeof Memory === 'undefined' || !Memory.rooms || restoring()) return;
    const h = H();
    const ix = index();
    const rooms = Object.keys(h.docs);
    if (rooms.length) {
        for (let i = 0; i < CHECK_PER_TICK && i < rooms.length; i++) {
            const r = rooms[h.ptr++ % rooms.length];
            if (!ready(r) || ix.r[r] == null) continue;
            const s = docString(h.docs[r]);
            if (s !== h.str[r]) {
                h.str[r] = s;
                h.dirtySeg[ix.r[r]] = true;
            }
        }
    }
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

function countInMemory() {
    let n = 0;
    if (typeof Memory === 'undefined' || !Memory.rooms) return 0;
    for (const r in Memory.rooms) {
        const mem = Memory.rooms[r];
        if (!mem) continue;
        for (const f of FIELDS) {
            const d = Object.getOwnPropertyDescriptor(mem, f);
            if (d && d.enumerable && d.value) {
                n++;
                break;
            }
        }
    }
    return n;
}

function stats() {
    const h = H();
    const ix = rawIndex();
    let migrated = 0;
    const seen = {};
    for (const r in h.docs) seen[r] = 1;
    if (ix && ix.m) for (const r in ix.m) if (ix.m[r]) {
        seen[r] = 1;
        migrated++;
    }
    let segBytes = 0;
    let shards = 0;
    for (const k in h.segBytes) {
        segBytes += h.segBytes[k];
        if (h.segBytes[k]) shards++;
    }
    const out = {
        loaded: Object.keys(h.docs).length,
        total: Object.keys(seen).length,
        migrated,
        inMemory: countInMemory(),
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
    const ix = rawIndex();
    return {restore: !!(ix && ix.restore), restored: ix && ix.restored, inMemory: countInMemory()};
}

module.exports = {
    FIELDS,
    SEG_FIRST,
    SEG_LAST,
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
