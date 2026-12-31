/*
 * Offline CPU spike / tick-timeout reporter.
 *
 * A timed-out tick cannot email itself: the VM is killed before Game.notify
 * and Memory serialization. This watchdog:
 *   - records cheap phase marks on the heap during the tick
 *   - emails on completed ticks that spike vs rolling average or near tickLimit
 *   - on the next tick, detects a missing completedTick (timeout) and emails
 *     whatever heap phases survived (global reset wipes phases; Memory gap remains)
 *   - snapshots hookBits / last search on Memory at endTick so a reset still
 *     has the previous completed tick's pattern
 *   - arms Game.profiler.email() for a short window so a repeat yields function data
 *   - PathFinder.search wrap also clamps maxOps / skips when the tick is already hot
 *
 * Hourly Game.notify digest (heap accumulator, Memory.cpuWatch hourLast only)
 * splits into [C] empire, [Cr] roles, [Ch] hot tags, [Cc] colonies so average
 * tax is visible without waiting for a spike mail. [Ch] also appends high-max
 * tags whose average is below the tax cutoff, so rare 20–80 CPU storms show.
 * Lost on global reset.
 */

const profiler = require('tools.profiler');

const SAMPLE_WINDOW = 25;
const MIN_SAMPLES = 10;
const NEAR_TIMEOUT_RATIO = 0.85;
const SPIKE_AVG_RATIO = 1.6;
const SPIKE_LIMIT_RATIO = 1.2;
const NOTIFY_COOLDOWN = 150;
const AUTO_PROFILE_TICKS = 15;
const MAX_PHASES = 40;
const EMAIL_LIMIT = 950;
const MAX_CPU_MAILS = 5;
const MIN_HOUR_TICKS = 200;
const HOT_SPIKE_MIN = 6;
const HOT_NT_NOTES = 10;
const HOT_HOUR_MIN_AVG = 0.4;
const HOT_HOUR_AVG_LIMIT = 12;
const HOT_HOUR_SPIKE_MIN = 12;
const HOT_HOUR_SPIKE_EXTRA = 8;
const HOT_ACCUM_MIN = 0.15;
// Completed-tick records feed grafana (one per endTick). The spike ring keeps the worst
// ticks in Memory, outside the notify cooldown and the hourly accumulator.
const COMPLETED_RING = 24;
const SPIKE_RING = 30;
// A ring entry older than this many ticks expires before any ranking, so old high-total
// ticks can never lock out a new job spike.
const SPIKE_RING_AGE = 5000;
const SPIKE_TOTAL_CPU = 40;
const SPIKE_PART_CPU = 15;
// Ticks at or above this share of the CPU limit keep a formatted snapshot for
// a possible timeout report. Quieter ticks skip the string formatting entirely.
const WARM_TICK_RATIO = 0.5;
// Unused: the old PathFinder.search hook never installed (non-writable on the engine).
const PF_RESERVE = 40;
const PF_CPU_CAP = 50;
const PF_INCOMPLETE_CAP = 35;
const PF_INCOMPLETE_CLAMP = 20;
const STALL_RING_SIZE = 24;
const STALL_LINES_PER_TICK = 3;
// Opt-in heap probe (CPU_HEAP_PROBE): keep only the top few CPU outliers per tick.
const HEAP_PROBE_TOP = 3;
const HEAP_PROBE_MIN_CPU = 1;

const ROLE_ABBR = {
    remoteHauler: 'rh', remoteHarvester: 'rm', stationaryHarvester: 'sh',
    drone: 'dr', hauler: 'ha', upgrader: 'up', waller: 'wa', hubManager: 'hm',
    labTech: 'lt', remoteBuilder: 'rb', longbowSquad: 'lq', longbow: 'lb',
    SKAttacker: 'sk', commodityMiner: 'cm', reserver: 'rs', shuttle: 'st',
    roadBuilder: 'rd', explorer: 'ex', scout: 'sc', mineralHarvester: 'mh',
    preHauler: 'pt',
};

const PHASE_ABBR = {
    colony: '', colonies: 'cols', military: 'mil', planner: 'pln',
    state: 'st', house: 'hs', start: 'st0', roles: 'rl', et: 'et',
    prof: 'pr', power: 'pw', save: 'sv', end: 'end', world: 'wd',
    tools: 'tl', hc: 'hc', expand: 'ex', seg: 'sg', graf: 'gf',
};

const samples = [];

function notifyEnabled() {
    return typeof CPU_SPIKE_NOTIFY === 'undefined' || !!CPU_SPIKE_NOTIFY;
}

function cpuHeadroom() {
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
    const used = (Game.cpu && Game.cpu.getUsed) ? Game.cpu.getUsed() : 0;
    return tickLimit - used;
}

let hookTick = -1;
let pfSearches = 0;
let pfOps = 0;
let pfIncomplete = 0;
let pfCpu = 0;
let pfSkipped = 0;
let pfCbAbort = 0;
let pfByRoom = null;
let marketCalls = 0;
let marketCpu = 0;
let moveCpu = 0;
let moveCalls = 0;
let moveDepth = 0;
let roleCpu = null;
let roleCount = null;
let roleRooms = null;
let roleRoomCount = null;
let obsNotes = null;
let intelNotes = null;
let hotNotes = null;

function resetHookStats() {
    if (hookTick === Game.time) return;
    hookTick = Game.time;
    moveDepth = 0; // A CPU timeout inside shibMove skips the finally block and leaves moveDepth stuck > 0, which silently disabled the creeps:move label.
    pfSearches = 0;
    pfOps = 0;
    pfIncomplete = 0;
    pfCpu = 0;
    pfSkipped = 0;
    pfCbAbort = 0;
    pfByRoom = Object.create(null);
    marketCalls = 0;
    marketCpu = 0;
    moveCpu = 0;
    moveCalls = 0;
    roleCpu = Object.create(null);
    roleCount = Object.create(null);
    roleRooms = Object.create(null);
    roleRoomCount = Object.create(null);
    obsNotes = [];
    intelNotes = [];
    hotNotes = [];
}

function noteRoleCpu(role, spent, room) {
    if (!(spent > 0)) return;
    resetHookStats();
    const key = role || '?';
    roleCpu[key] = (roleCpu[key] || 0) + spent;
    roleCount[key] = (roleCount[key] || 0) + 1;
    // remoteHauler / remoteHarvester report their own phase tags; everything
    // else (upgrader, drone, ...) gets one role-level sub-step so a room's
    // leftover still names it even when each call is under the 5 CPU cutoff.
    if (room && role !== 'remoteHauler' && role !== 'remoteHarvester') {
        noteSubStep(abbrRole(key), room, spent);
    }
    if (room && spent >= 5) {
        const rk = key + '@' + room;
        roleRooms[rk] = (roleRooms[rk] || 0) + spent;
        roleRoomCount[rk] = (roleRoomCount[rk] || 0) + 1;
    }
}

function noteSliceOver(row) {
    if (!row || !row.job) return;
    noteHot(row.job, row.unit, row.cpu);
    reportLine('[SL] t' + row.tick + ' ' + row.job + '.' + row.unit + ' ' + row.cpu);
}

// Per-tick tag totals for the completed-tick record. Summed across rooms by tag.
// Sub-steps (noteSubStep) are not tags and never reach this bag, so nothing is counted twice.
function addTickTag(key, spent) {
    const h = heap();
    if (h.tagTick !== Game.time) {
        h.tagTick = Game.time;
        h.tags = Object.create(null);
    }
    let row = h.tags[key];
    if (!row) row = h.tags[key] = {s: 0, n: 0, m: 0};
    row.s += spent;
    row.n++;
    if (spent > row.m) row.m = spent;
}

// Grafana run() cost on the write tick. It is billed to this tick's completed record,
// which grafana ingests in the window after the write.
function noteWriteCpu(spent) {
    if (!(spent > 0)) return;
    const h = heap();
    h.carryWrite = (h.carryWrite || 0) + spent;
}

function noteHot(tag, room, spent) {
    if (!(spent >= HOT_ACCUM_MIN)) return;
    resetHookStats();
    const key = tag || 'hot';
    addTickTag(key, spent);
    const h = getCpuHour();
    addBag(h.hot, key, spent);
    if (room) {
        let rooms = h.hotRooms[key];
        if (!rooms) rooms = h.hotRooms[key] = Object.create(null);
        addBag(rooms, room, spent);
    }
    if (spent >= HOT_SPIKE_MIN) {
        hotNotes.push({t: key, r: room || '?', c: Math.round(spent)});
    }
}

/**
 * Times fn() and records its CPU as a noteHot tag for this tick's completed
 * record. The result is returned unchanged; a throw still records the spent
 * CPU in the finally block and then propagates to the caller's existing
 * isolation boundary.
 */
function noteHotPhase(tag, room, fn) {
    const t0 = Game.cpu.getUsed();
    try {
        return fn();
    } finally {
        const spent = Game.cpu.getUsed() - t0;
        if (spent > 0) noteHot(tag, room, spent);
    }
}

const SUB_ARM_TICKS = 3;
const SUB_STASH_TICKS = 10;
const SUB_TOP_ROOMS = 3;
const SUB_TOP_TAGS = 3;
const SUB_MIN_CPU = 1;
const SUB_STASH_MIN = 2;

// Heap-only. The fine-sample expiry is mirrored on Memory.cpuWatch so a
// global reset right after a timeout does not drop the armed window.
function subBag() {
    let b = global._cpuWatchSub;
    if (!b) {
        const mem = Memory.cpuWatch;
        b = global._cpuWatchSub = {
            tick: -1,
            total: 0,
            rooms: Object.create(null),
            fineTick: -1,
            fine: Object.create(null),
            fineUntil: (mem && mem.fineUntil) || 0,
        };
    }
    return b;
}

/**
 * Keeps a role-phase spent value that the caller already computed, including
 * values below the noteHot / roleRooms cutoffs. No getUsed here.
 */
function noteSubStep(tag, room, spent) {
    if (!tag || !(spent > 0)) return;
    const b = subBag();
    if (b.tick !== Game.time) {
        b.tick = Game.time;
        b.total = 0;
        b.rooms = Object.create(null);
    }
    const r = room || '?';
    const row = b.rooms[r] || (b.rooms[r] = Object.create(null));
    row[tag] = (row[tag] || 0) + spent;
    b.total += spent;
}

function topSubBits(rooms) {
    const rows = [];
    for (const r in rooms) {
        let total = 0;
        for (const t in rooms[r]) total += rooms[r][t];
        rows.push({room: r, total: total, tags: rooms[r]});
    }
    rows.sort((a, b) => b.total - a.total);
    const bits = [];
    for (let i = 0; i < rows.length && bits.length < SUB_TOP_ROOMS; i++) {
        const tags = [];
        for (const t in rows[i].tags) tags.push({tag: t, cpu: rows[i].tags[t]});
        tags.sort((a, b) => b.cpu - a.cpu);
        const picks = [];
        for (let j = 0; j < tags.length && j < SUB_TOP_TAGS; j++) {
            if (tags[j].cpu < SUB_MIN_CPU) break;
            picks.push(`${tags[j].tag}:${Math.round(tags[j].cpu)}`);
        }
        if (picks.length) bits.push(`${rows[i].room}:${picks.join(',')}`);
    }
    return bits.length ? `ss ${bits.join(' ')}` : '';
}

function subSummary() {
    const b = global._cpuWatchSub;
    if (!b || b.tick !== Game.time || b.total < SUB_STASH_MIN) return '';
    return topSubBits(b.rooms);
}

function fineOn() {
    return subBag().fineUntil >= Game.time;
}

function armFineSample() {
    const until = Game.time + SUB_ARM_TICKS;
    subBag().fineUntil = until;
    watchMem().fineUntil = until;
}

function noteFine(room, label, spent) {
    if (!(spent > 0)) return;
    const b = subBag();
    if (b.fineTick !== Game.time) {
        b.fineTick = Game.time;
        b.fine = Object.create(null);
    }
    const key = `${room || '?'}:${label}`;
    b.fine[key] = (b.fine[key] || 0) + spent;
}

/**
 * Armed-only sampler. Returns null (and calls getUsed zero times) while the
 * flag is off, so role code can guard with `if (fs) fs.mark(...)`.
 * mark() returns undefined so it can sit in an `||` chain.
 */
function fineSampler(room) {
    if (!fineOn()) return null;
    let last = Game.cpu.getUsed();
    return {
        mark(label) {
            const now = Game.cpu.getUsed();
            noteFine(room, label, now - last);
            last = now;
        },
    };
}

function fineSummary() {
    const b = global._cpuWatchSub;
    if (!b || b.fineTick !== Game.time) return '';
    const rows = [];
    for (const k in b.fine) rows.push({key: k, cpu: b.fine[k]});
    rows.sort((a, c) => c.cpu - a.cpu);
    const bits = [];
    for (let i = 0; i < rows.length && i < SUB_TOP_TAGS; i++) {
        if (rows[i].cpu < SUB_MIN_CPU) break;
        bits.push(`${rows[i].key}:${Math.round(rows[i].cpu)}`);
    }
    return bits.length ? `fn ${bits.join(',')}` : '';
}

function freshFine(watch) {
    if (!watch.prevFine) return '';
    if (Game.time - (watch.prevFineTick || 0) > SUB_STASH_TICKS) return '';
    return watch.prevFine;
}

// A follow-up tick that is not itself a spike keeps its fine sample for the
// next [NT]/[SP]/[TO] line (same idea as prevPf).
function stashFine(watch) {
    const f = fineSummary();
    if (!f) return;
    watch.prevFine = f;
    watch.prevFineTick = Game.time;
}

function takeFine(watch) {
    const live = fineSummary();
    const old = freshFine(watch);
    delete watch.prevFine;
    delete watch.prevFineTick;
    return live || old;
}

function noteMarketCpu(spent) {
    if (!(spent > 0)) return;
    resetHookStats();
    marketCalls++;
    marketCpu += spent;
}

function noteObsCpu(home, target, intelCpu, totalCpu) {
    resetHookStats();
    obsNotes.push({
        h: home,
        t: target,
        i: Math.round(intelCpu),
        tot: Math.round(totalCpu),
    });
}

function noteIntelCpu(room, spent, tag) {
    resetHookStats();
    intelNotes.push({r: room, c: Math.round(spent), t: tag});
}

const KNOWN_PATH_TICKS = {tick: 1, cacheHits: 1, cacheMisses: 1, routeHits: 1, routeFinds: 1, stuckRepaths: 1, matrixClones: 1, matrixBuilds: 1, matrixReuses: 1, forcedRepaths: 1, repathBackoffSkips: 1, arrived: 1, hauledPathHits: 1, hauledPathInvalidations: 1, suffixHits: 1, towerMatrix: 1, breachMatrix: 1};
function extraCounts(t) {
    const out = {};
    for (const k in t) {
        if (KNOWN_PATH_TICKS[k]) continue;
        if (typeof t[k] === 'number') out[k] = t[k];
    }
    return out;
}

function pathingSnapshot() {
    resetHookStats();
    const extra = global._pathTicks && global._pathTicks.tick === Game.time ? global._pathTicks : null;
    return {
        searches: pfSearches,
        cpu: pfCpu,
        ops: pfOps,
        incomplete: pfIncomplete,
        skipped: pfSkipped,
        cacheHits: extra ? extra.cacheHits : 0,
        cacheMisses: extra ? extra.cacheMisses : 0,
        routeHits: extra ? extra.routeHits : 0,
        routeFinds: extra ? extra.routeFinds : 0,
        stuckRepaths: extra ? extra.stuckRepaths : 0,
        matrixClones: extra ? extra.matrixClones : 0,
        matrixBuilds: extra ? extra.matrixBuilds : 0,
        matrixReuses: extra ? extra.matrixReuses : 0,
        forcedRepaths: extra ? extra.forcedRepaths : 0,
        repathBackoffSkips: extra ? extra.repathBackoffSkips : 0,
        arrived: extra ? extra.arrived : 0,
        hauledPathHits: extra ? extra.hauledPathHits : 0,
        hauledPathInvalidations: extra ? extra.hauledPathInvalidations : 0,
        suffixHits: extra ? extra.suffixHits : 0,
        towerMatrix: extra ? extra.towerMatrix : 0,
        breachMatrix: extra ? extra.breachMatrix : 0,
        cacheEntries: global._pathCacheSize ? global._pathCacheSize.entries : 0,
        cacheBytes: global._pathCacheSize ? global._pathCacheSize.bytes : 0,
        segBytes: global._pathSegStore ? global._pathSegStore.bytes : 0,
        extra: extra ? extraCounts(extra) : {},
    };
}

function notePathFinderSearch(result, cpuSpent) {
    // pfSearch counts every search now; callers may still invoke this safely.
    return;
}

function pfRoomName(origin) {
    if (!origin) return '?';
    if (origin.roomName) return origin.roomName;
    if (origin.pos && origin.pos.roomName) return origin.pos.roomName;
    return '?';
}

function stampLastPf(origin, maxOps, used) {
    const h = global._cpuWatchHeap;
    if (!h || h.tick !== Game.time) return;
    h.lastPf = {
        r: pfRoomName(origin),
        ops: maxOps || 0,
        u: Math.round(used),
        t: Game.time,
        tag: global._pfTag || '',
    };
}

// Timed at the call site: PathFinder.search is non-writable on the engine,
// so wrapping it never took effect.
function pfSearch(origin, goal, opts) {
    resetHookStats();
    const t0 = Game.cpu.getUsed();
    stampLastPf(origin, (opts && opts.maxOps) || 2000, t0);
    const result = PathFinder.search(origin, goal, opts);
    const spent = Game.cpu.getUsed() - t0;
    pfCpu += spent;
    pfSearches++;
    if (result) {
        pfOps += result.ops || 0;
        if (result.incomplete) pfIncomplete++;
    }
    const roomName = pfRoomName(origin);
    if (roomName && pfByRoom) {
        const row = pfByRoom[roomName] || (pfByRoom[roomName] = {n: 0, c: 0, i: 0});
        row.n++;
        row.c += spent;
        if (result && result.incomplete) row.i++;
    }
    if (spent >= 8) noteHot('pf', roomName, spent);
    return result;
}

if (typeof global !== 'undefined') global.pfSearch = pfSearch;

// Wraps a creep move entry point. Nested calls pass through so only the
// outermost shibMove is billed.
function timeMove(fn) {
    return function (...args) {
        // Reset first: a stuck moveDepth from a timed-out tick must not skip the new-tick reset.
        resetHookStats();
        if (moveDepth > 0) return fn.apply(this, args);
        moveDepth++;
        const t0 = Game.cpu.getUsed();
        try {
            return fn.apply(this, args);
        } finally {
            moveDepth--;
            moveCpu += Game.cpu.getUsed() - t0;
            moveCalls++;
        }
    };
}

function moveSnapshot() {
    resetHookStats();
    return {cpu: moveCpu, calls: moveCalls};
}

// Copies of the per-role CPU and call counts for this tick: {role: {cpu, n}}.
function roleSnapshot() {
    resetHookStats();
    const out = Object.create(null);
    if (!roleCpu) return out;
    for (const role in roleCpu) {
        out[role] = {cpu: roleCpu[role], n: (roleCount && roleCount[role]) || 0};
    }
    return out;
}

function installHooks() {
    if (global._cpuWatchHooks) return;
    global._cpuWatchHooks = true;
    if (typeof Game !== 'undefined' && Game.market && Game.market.getAllOrders) {
        const origOrders = Game.market.getAllOrders.bind(Game.market);
        Game.market.getAllOrders = function (filter) {
            resetHookStats();
            const t0 = Game.cpu.getUsed();
            const result = origOrders(filter);
            marketCpu += Game.cpu.getUsed() - t0;
            marketCalls++;
            return result;
        };
    }
    if (typeof Game !== 'undefined' && Game.market && Game.market.getHistory) {
        const origHistory = Game.market.getHistory.bind(Game.market);
        Game.market.getHistory = function (resource) {
            resetHookStats();
            const t0 = Game.cpu.getUsed();
            const result = origHistory(resource);
            marketCpu += Game.cpu.getUsed() - t0;
            marketCalls++;
            return result;
        };
    }
}

function abbrRole(role) {
    return ROLE_ABBR[role] || (role ? role.slice(0, 3) : '?');
}

function hookBits() {
    resetHookStats();
    const parts = [];
    if (pfSearches || pfSkipped) {
        let text = `pf${pfSearches}/${Math.round(pfOps / 1000)}k`;
        if (pfCpu >= 3) text += ` ${pfCpu.toFixed(0)}c`;
        if (pfIncomplete) text += ` ${pfIncomplete}i`;
        if (pfSkipped) text += ` skip${pfSkipped}`;
        if (pfCbAbort) text += ` cbAbort${pfCbAbort}`;
        parts.push(text);
        if (pfByRoom) {
            const rooms = [];
            for (const name in pfByRoom) rooms.push({name: name, row: pfByRoom[name]});
            rooms.sort((a, b) => (b.row.i - a.row.i) || (b.row.c - a.row.c));
            if (rooms.length && (rooms[0].row.i >= 8 || rooms[0].row.c >= 12)) {
                const r = rooms[0];
                parts.push(`pf@${r.name} ${r.row.n}n ${r.row.i}i ${r.row.c.toFixed(0)}c`);
            }
        }
    }
    if (marketCalls && marketCpu >= 3) {
        parts.push(`mkt${marketCpu.toFixed(0)}`);
    }
    if (roleCpu) {
        const rows = [];
        for (const role in roleCpu) rows.push({role: role, cpu: roleCpu[role], n: (roleCount && roleCount[role]) || 0});
        rows.sort((a, b) => b.cpu - a.cpu);
        const hot = [];
        for (let i = 0; i < rows.length && hot.length < 4; i++) {
            if (rows[i].cpu < 10) break;
            let bit = `${abbrRole(rows[i].role)}${rows[i].cpu.toFixed(0)}`;
            if (rows[i].n > 1) bit += `x${rows[i].n}`;
            hot.push(bit);
        }
        if (hot.length) parts.push(hot.join(','));
    }
    if (roleRooms) {
        const rows = [];
        for (const key in roleRooms) {
            rows.push({key: key, cpu: roleRooms[key], n: (roleRoomCount && roleRoomCount[key]) || 0});
        }
        rows.sort((a, b) => b.cpu - a.cpu);
        const bits = [];
        for (let i = 0; i < rows.length && bits.length < 3; i++) {
            if (rows[i].cpu < 6) break;
            const at = rows[i].key.indexOf('@');
            const role = at > 0 ? rows[i].key.slice(0, at) : rows[i].key;
            const room = at > 0 ? rows[i].key.slice(at + 1) : '?';
            let bit = `${abbrRole(role)}@${room}:${rows[i].cpu.toFixed(0)}`;
            if (rows[i].n > 1) bit += `x${rows[i].n}`;
            bits.push(bit);
        }
        if (bits.length) parts.push(bits.join(','));
    }
    if (obsNotes && obsNotes.length) {
        obsNotes.sort((a, b) => b.tot - a.tot);
        const n = Math.min(2, obsNotes.length);
        const bits = [];
        for (let i = 0; i < n; i++) {
            if (obsNotes[i].tot < 12) break;
            const o = obsNotes[i];
            bits.push(`${o.h}>${o.t} ${o.i}/${o.tot}`);
        }
        if (bits.length) parts.push(`ob ${bits.join(',')}`);
    }
    if (intelNotes && intelNotes.length) {
        intelNotes.sort((a, b) => b.c - a.c);
        if (intelNotes[0].c >= 20) {
            const n = Math.min(2, intelNotes.length);
            const bits = [];
            for (let i = 0; i < n; i++) {
                if (intelNotes[i].c < 20) break;
                const tag = intelNotes[i].t ? intelNotes[i].t : '';
                bits.push(`${intelNotes[i].r}:${intelNotes[i].c}${tag}`);
            }
            if (bits.length) parts.push(`in ${bits.join(',')}`);
        }
    }
    if (hotNotes && hotNotes.length) {
        hotNotes.sort((a, b) => b.c - a.c);
        const bits = [];
        for (let i = 0; i < hotNotes.length && bits.length < HOT_NT_NOTES; i++) {
            bits.push(`${hotNotes[i].t}:${hotNotes[i].r}:${hotNotes[i].c}`);
        }
        if (bits.length) parts.push(bits.join(','));
    }
    return parts.join(' ');
}

function watchMem() {
    if (!Memory.cpuWatch) Memory.cpuWatch = {};
    return Memory.cpuWatch;
}

function heap() {
    if (!global._cpuWatchHeap) {
        global._cpuWatchHeap = {tick: 0, phases: [], ended: 0};
    }
    return global._cpuWatchHeap;
}

function mark(name, detail, spent) {
    const h = global._cpuWatchHeap;
    if (!h || h.tick !== Game.time) return;
    const entry = {name: name, cpu: Game.cpu.getUsed()};
    if (detail) entry.detail = detail;
    if (typeof spent === 'number' && isFinite(spent)) entry.spent = spent;
    h.phases.push(entry);
    if (h.phases.length > MAX_PHASES) h.phases.shift();
}

function noteSample(used) {
    samples.push(used);
    if (samples.length > SAMPLE_WINDOW) samples.shift();
}

function sampleAvg() {
    if (!samples.length) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i];
    return sum / samples.length;
}

function classify(used, limit, tickLimit) {
    if (used >= tickLimit * NEAR_TIMEOUT_RATIO) return 'near-timeout';
    if (used >= limit * 2) return 'spike';
    const avg = sampleAvg();
    if (samples.length >= MIN_SAMPLES && avg > 0) {
        const threshold = Math.max(limit * SPIKE_LIMIT_RATIO, avg * SPIKE_AVG_RATIO);
        if (used >= threshold) return 'spike';
    }
    return null;
}

function phaseLabel(p) {
    if (p.name === 'colony' && p.detail) return p.detail;
    const abbr = PHASE_ABBR[p.name];
    const name = abbr !== undefined ? abbr : p.name;
    if (p.detail) return name ? `${name}:${p.detail}` : p.detail;
    return name || p.name;
}

function formatPhases(phases) {
    if (!phases || !phases.length) return '';
    const rows = [];
    let prev = 0;
    for (let i = 0; i < phases.length; i++) {
        const p = phases[i];
        const delta = p.spent != null ? p.spent : p.cpu - prev;
        if (delta >= 8) rows.push({label: phaseLabel(p), delta: delta});
        prev = p.cpu;
    }
    rows.sort((a, b) => b.delta - a.delta);
    const parts = [];
    for (let i = 0; i < rows.length && i < 6; i++) {
        parts.push(`${rows[i].label}+${rows[i].delta.toFixed(0)}`);
    }
    return parts.join(' ');
}

function topRooms(n) {
    const arr = typeof ROOM_CPU_ARRAY !== 'undefined' ? ROOM_CPU_ARRAY : {};
    const rows = [];
    for (const name in arr) {
        const list = arr[name];
        if (!list || !list.length) continue;
        rows.push({name: name, last: list[list.length - 1]});
    }
    rows.sort((a, b) => b.last - a.last);
    const out = [];
    const limit = Math.min(n, rows.length);
    for (let i = 0; i < limit; i++) {
        if (rows[i].last < 8) break;
        out.push(`${rows[i].name}:${rows[i].last.toFixed(0)}`);
    }
    return out.join(', ');
}

function plannerBits() {
    try {
        const report = require('planOrchestrator').getLastTickReport();
        if (!report || report.tick !== Game.time || report.cpu == null || report.cpu < 5) return '';
        let text = `pln${report.cpu.toFixed(0)}`;
        if (report.room) text += ` ${report.room}`;
        const phases = report.phases;
        if (phases && phases.length) {
            const heavy = [];
            for (let i = 0; i < phases.length; i++) {
                const p = phases[i];
                if (p && p.cpu >= 5) heavy.push(`${p.phase}:${p.cpu.toFixed(0)}`);
            }
            if (heavy.length) text += `[${heavy.join(',')}]`;
        }
        return text;
    } catch (e) {
        return '';
    }
}

function creepCount() {
    let n = 0;
    for (const _ in Game.creeps) n++;
    return n;
}

function contextBits() {
    const rooms = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.length) ? MY_ROOMS.length : 0;
    return `r${rooms} c${creepCount()} b${Game.cpu.bucket}`;
}


function armProfiler(ticks) {
    if (typeof Game === 'undefined' || !Game.profiler || !Game.profiler.email) return false;
    if (Memory.profiler && Memory.profiler.enabledTick) {
        const type = Memory.profiler.type;
        if (type === 'email' || type === 'profile' || type === 'stream' || type === 'background') {
            return false;
        }
    }
    Game.profiler.email(ticks || AUTO_PROFILE_TICKS);
    return true;
}

function pack(parts) {
    let msg = '';
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part) continue;
        const add = msg ? `. ${part}` : part;
        if (msg.length + add.length > EMAIL_LIMIT) break;
        msg += add;
    }
    return msg;
}

// Spike, timeout, and hourly CPU reports go to report segment 33 instead of Game.notify.
// The leading [Tag] of the line picks the segment tag (NT, SP, TO, C, Cr, Ch, Cc, with paged forms).
let segmentMgr = null;

function reportLine(message) {
    const m = /^\[([A-Za-z]+\d*)\]/.exec(message);
    try {
        if (!segmentMgr) segmentMgr = require('module.segmentManager');
        segmentMgr.reportLog(m ? m[1] : 'C', message);
    } catch (e) { /* report segment optional */
    }
}

function send(message) {
    const extra = watchMem().suppressed || 0;
    if (extra) {
        const tag = ` +${extra}`;
        if (message.length + tag.length <= EMAIL_LIMIT) message += tag;
        watchMem().suppressed = 0;
    }
    if (message.length > EMAIL_LIMIT) message = message.slice(0, EMAIL_LIMIT);
    reportLine(message);
    if (typeof log !== 'undefined' && log.a) log.a(message, 'CPU: ');
    else console.log(message);
    watchMem().lastNotify = Game.time;
}

function canNotify() {
    if (!notifyEnabled()) return false;
    const last = watchMem().lastNotify || 0;
    if (last && Game.time - last < NOTIFY_COOLDOWN) {
        watchMem().suppressed = (watchMem().suppressed || 0) + 1;
        return false;
    }
    return true;
}

function sinceResetNow() {
    return global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
}

function diedLabel(prevPhases, prevTick, missed, lastPf) {
    if (prevTick === Game.time - missed && prevPhases && prevPhases.length) {
        const last = prevPhases[prevPhases.length - 1];
        return `${phaseLabel(last)}@${last.cpu.toFixed(0)}`;
    }
    if (lastPf && lastPf.r) {
        return `pf:${lastPf.r}@${lastPf.u || 0}`;
    }
    return 'noPhase';
}

function clearPendingTimeout(watch) {
    delete watch.pendingTimeout;
    delete watch.pendingRst;
    delete watch.pendingLastCpu;
    delete watch.pendingLastBucket;
    delete watch.pendingPrevHooks;
    delete watch.pendingPrevRooms;
    delete watch.pendingPrevPhases;
    delete watch.pendingPrevPf;
    delete watch.pendingPrevSub;
    delete watch.pendingPrevFine;
    delete watch.pendingDied;
}

function stashTimeout(watch, missed, phases, prevTick, lastPf) {
    if (watch.pendingTimeout) return;
    watch.pendingTimeout = missed;
    watch.pendingRst = sinceResetNow();
    watch.pendingLastCpu = watch.lastCpu;
    watch.pendingLastBucket = watch.lastBucket;
    watch.pendingPrevHooks = watch.prevHooks;
    watch.pendingPrevRooms = watch.prevRooms;
    watch.pendingPrevPhases = watch.prevPhases;
    watch.pendingPrevPf = watch.prevPf;
    watch.pendingPrevSub = watch.prevSub;
    watch.pendingPrevFine = freshFine(watch) || undefined;
    // A timed-out tick cannot report itself; sample the next few ticks finely.
    armFineSample();
    watch.pendingDied = diedLabel(phases, prevTick, missed, lastPf);
}

function reportTimeout() {
    const watch = watchMem();
    const missed = watch.pendingTimeout;
    if (!missed) return;
    if (!canNotify()) {
        clearPendingTimeout(watch);
        return;
    }
    const rst = sinceResetNow();
    const gapRst = watch.pendingRst != null ? watch.pendingRst : rst;
    const lastCpuVal = watch.pendingLastCpu != null ? watch.pendingLastCpu : watch.lastCpu;
    const lastCpu = lastCpuVal != null ? Number(lastCpuVal).toFixed(1) : '?';
    const lastBucket = watch.pendingLastBucket != null ? watch.pendingLastBucket : watch.lastBucket;
    const limit = Game.cpu.limit || 20;
    const died = watch.pendingDied || 'noPhase';
    const lastPfText = watch.pendingPrevPf;
    const arm = rst > 15 && armProfiler(AUTO_PROFILE_TICKS);
    send(pack([
        `[TO] -${missed} before ${Game.time} last ${lastCpu}/${limit} b${lastBucket}->${Game.cpu.bucket} ${contextBits()} died ${died} rst${rst}${gapRst !== rst ? ' gapRst' + gapRst : ''}`,
        lastPfText ? `prevPf ${lastPfText}` : '',
        watch.pendingPrevHooks ? `prev ${watch.pendingPrevHooks}` : '',
        watch.pendingPrevPhases || '',
        watch.pendingPrevSub || '',
        watch.pendingPrevFine || '',
        watch.pendingPrevRooms || '',
        arm ? 'arm15' : '',
    ]));
    clearPendingTimeout(watch);
}

// Opt-in diagnostic. Heap bytes come from Game.cpu.getHeapStatistics when the
// engine exposes it. A heap drop across a role burst is a GC candidate, not proof.
function heapProbeOn() {
    return typeof CPU_HEAP_PROBE !== 'undefined' && !!CPU_HEAP_PROBE;
}

function heapUsed() {
    const cpu = Game.cpu;
    if (!cpu || typeof cpu.getHeapStatistics !== 'function') return null;
    const stats = cpu.getHeapStatistics();
    return stats && typeof stats.used_heap_size === 'number' ? stats.used_heap_size : null;
}

function heapDeltaKb(before, after) {
    if (before == null || after == null) return null;
    return Math.round((after - before) / 1024);
}

// Keeps only the HEAP_PROBE_TOP highest-CPU rows for the current tick.
function keepHeapOutlier(row) {
    const h = heap();
    if (h.heapTick !== Game.time) {
        h.heapTick = Game.time;
        h.heapRows = [];
    }
    h.heapRows.push(row);
    h.heapRows.sort((a, b) => b.cpu - a.cpu);
    if (h.heapRows.length > HEAP_PROBE_TOP) h.heapRows.length = HEAP_PROBE_TOP;
}

/**
 * Runs fn() and, when CPU_HEAP_PROBE is on, records its CPU and heap delta.
 * Returns fn's result unchanged. Disabled cost is one typeof check.
 */
function roleHeapProbe(creep, role, fn) {
    if (!heapProbeOn()) return fn();
    const heap0 = heapUsed();
    const cpu0 = Game.cpu.getUsed();
    const result = fn();
    const spent = Game.cpu.getUsed() - cpu0;
    if (spent >= HEAP_PROBE_MIN_CPU) {
        keepHeapOutlier({
            id: (creep && (creep.id || creep.name)) || '?',
            role: role || '?',
            cpu: spent,
            heapKb: heapDeltaKb(heap0, heapUsed()),
        });
    }
    return result;
}

// Routes Creep.prototype.performRoleActions through roleHeapProbe while
// CPU_HEAP_PROBE is on, so every creep dispatch is measured. The original is
// called with the same `this` and arguments and its result is returned
// unchanged; when the flag is off the original is restored (zero overhead).
function installRoleProbe() {
    if (typeof Creep === 'undefined' || !Creep || !Creep.prototype) return false;
    const proto = Creep.prototype;
    const state = global._roleProbeWrap;
    if (!heapProbeOn()) {
        if (state) {
            if (proto.performRoleActions === state.wrapped) proto.performRoleActions = state.orig;
            global._roleProbeWrap = null;
        }
        return false;
    }
    if (state && proto.performRoleActions === state.wrapped) return true;
    const orig = proto.performRoleActions;
    if (typeof orig !== 'function') return false;
    const wrapped = function () {
        const self = this;
        const args = arguments;
        return roleHeapProbe(self, self && self.memory && self.memory.role, () => orig.apply(self, args));
    };
    global._roleProbeWrap = {orig: orig, wrapped: wrapped};
    proto.performRoleActions = wrapped;
    return true;
}

// One short segment for spike reports: tick-level heap delta plus the top outliers.
function heapProbeBits() {
    const h = global._cpuWatchHeap;
    if (!h || h.tick !== Game.time) return '';
    const bits = [];
    const tickKb = heapDeltaKb(h.heapStart, h.heapEnd);
    if (tickKb != null) bits.push(`heap${tickKb >= 0 ? '+' : ''}${tickKb}k`);
    if (h.heapTick === Game.time && h.heapRows && h.heapRows.length) {
        const rows = h.heapRows.map((r) => {
            const kb = r.heapKb != null ? ` ${r.heapKb >= 0 ? '+' : ''}${r.heapKb}k` : '';
            return `${abbrRole(r.role)}:${r.id}:${r.cpu.toFixed(0)}c${kb}`;
        });
        bits.push(rows.join(','));
    }
    return bits.length ? `hp ${bits.join(' ')}` : '';
}

function reportSpike(kind, used, limit, tickLimit, phases) {
    const sinceReset = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
    // Cold-cache ticks after a global reset are expected to spike.
    if (sinceReset <= 15) return;
    if (!canNotify()) return;
    const avg = sampleAvg();
    const tag = kind === 'near-timeout' ? 'NT' : 'SP';
    const fine = takeFine(watchMem());
    send(pack([
        `[${tag}] t${Game.time} ${used.toFixed(0)}/${limit} a${avg ? avg.toFixed(0) : '?'} ${contextBits()}`,
        hookBits(),
        formatPhases(phases),
        plannerBits(),
        subSummary(),
        heapProbeBits(),
        fine,
        topRooms(4),
        armProfiler(AUTO_PROFILE_TICKS) ? 'arm15' : '',
    ]));
}

function hourNotifyEnabled() {
    return typeof CPU_HOURLY_NOTIFY === 'undefined' || !!CPU_HOURLY_NOTIFY;
}

function hourSeconds() {
    const m = typeof CPU_HOURLY_MINUTES === 'number' ? CPU_HOURLY_MINUTES : 60;
    return Math.max(5, m) * 60;
}

function emptyCpuHour() {
    return {
        startTick: Game.time,
        ticks: 0,
        sumUsed: 0,
        sumLimit: 0,
        maxUsed: 0,
        bucket0: null,
        minBucket: Infinity,
        lastBucket: 0,
        overLimit: 0,
        nearTimeout: 0,
        spikes: 0,
        leftover: 0,
        leftoverN: 0,
        phases: Object.create(null),
        roles: Object.create(null),
        hot: Object.create(null),
        hotRooms: Object.create(null),
        rooms: Object.create(null),
        pfN: 0,
        pfCpu: 0,
        pfOps: 0,
        pfInc: 0,
        pfSkip: 0,
        mktN: 0,
        mktCpu: 0,
        obsN: 0,
        obsCpu: 0,
        obsMax: 0,
        intelN: 0,
        intelCpu: 0,
        intelMax: 0,
    };
}

function getCpuHour() {
    if (!global._cpuHour || global._cpuHour.startTick == null) {
        global._cpuHour = emptyCpuHour();
    }
    const h = global._cpuHour;
    if (!h.hot) h.hot = Object.create(null);
    if (!h.hotRooms) h.hotRooms = Object.create(null);
    if (!h.roles) h.roles = Object.create(null);
    if (!h.phases) h.phases = Object.create(null);
    if (!h.rooms) h.rooms = Object.create(null);
    return h;
}

function addBag(bag, key, spent, count) {
    if (!key || !(spent > 0)) return;
    let row = bag[key];
    if (!row) row = bag[key] = {s: 0, n: 0, m: 0};
    row.s += spent;
    row.n += count != null ? count : 1;
    if (spent > row.m) row.m = spent;
}

function cpuCompact(n) {
    const v = Number(n) || 0;
    const a = Math.abs(v);
    if (a >= 100) return String(Math.round(v));
    const text = v.toFixed(1);
    return text.endsWith('.0') ? text.slice(0, -2) : text;
}

function bucketCompact(n) {
    const v = Math.round(Number(n) || 0);
    const a = Math.abs(v);
    if (a >= 10000) return Math.round(v / 1000) + 'k';
    if (a >= 1000) {
        const text = (v / 1000).toFixed(1);
        return (text.endsWith('.0') ? text.slice(0, -2) : text) + 'k';
    }
    return String(v);
}

function cloakRoom(name) {
    if (!name) return '';
    return String(name).replace(/([EW])(\d+)([NS])(\d+)/i, (_, ew, x, ns, y) => {
        return ew.toUpperCase() + x + '_' + ns.toLowerCase() + y;
    });
}

function cloakRooms(text) {
    return text.replace(/[EW]\d+[NS]\d+/g, cloakRoom);
}

function elapsedSeconds(h) {
    const tickLen = (Memory.tickInfo && Memory.tickInfo.tickLength) || 3.5;
    return Math.max(0, Game.time - h.startTick) * tickLen;
}

function topBag(bag, ticks, minAvg, limit) {
    const rows = [];
    if (!bag || !(ticks > 0)) return rows;
    for (const key in bag) {
        const row = bag[key];
        const avg = row.s / ticks;
        if (avg < minAvg) continue;
        rows.push({key: key, avg: avg, n: row.n / ticks, max: row.m, sum: row.s, count: row.n});
    }
    rows.sort((a, b) => b.avg - a.avg);
    if (limit && rows.length > limit) rows.length = limit;
    return rows;
}

function topBagWithSpikes(bag, ticks, minAvg, avgLimit, minMax, extraLimit) {
    const avgRows = topBag(bag, ticks, minAvg, avgLimit);
    if (!bag || !(minMax > 0) || !(extraLimit > 0)) return avgRows;
    const seen = Object.create(null);
    for (let i = 0; i < avgRows.length; i++) seen[avgRows[i].key] = true;
    const spikes = [];
    for (const key in bag) {
        if (seen[key]) continue;
        const row = bag[key];
        if (!(row.m >= minMax)) continue;
        spikes.push({key: key, avg: row.s / ticks, n: row.n / ticks, max: row.m, sum: row.s, count: row.n});
    }
    spikes.sort((a, b) => b.max - a.max || b.avg - a.avg);
    if (spikes.length > extraLimit) spikes.length = extraLimit;
    if (!spikes.length) return avgRows;
    return avgRows.concat(spikes);
}

function phaseHourBit(row) {
    const abbr = PHASE_ABBR[row.key];
    const name = abbr !== undefined && abbr !== '' ? abbr : row.key;
    return `${name}${cpuCompact(row.avg)}`;
}

function roleHourBit(row) {
    const n = row.n >= 1 ? Math.round(row.n) : cpuCompact(row.n);
    return `${abbrRole(row.key)}${cpuCompact(row.avg)}x${n}`;
}

function hotHourBit(row) {
    let bit = `${row.key} ${cpuCompact(row.avg)}`;
    if (row.max >= 8 && row.max > row.avg * 1.8) bit += ` max${cpuCompact(row.max)}`;
    return bit;
}

function roomHourBit(row) {
    return `${row.key} ${cpuCompact(row.avg)}`;
}

function foldHour(used, limit, tickLimit, phases, kind) {
    const h = getCpuHour();
    h.ticks++;
    h.sumUsed += used;
    h.sumLimit += limit;
    if (used > h.maxUsed) h.maxUsed = used;
    const bucket = Game.cpu.bucket;
    if (h.bucket0 == null) h.bucket0 = bucket;
    h.lastBucket = bucket;
    if (bucket < h.minBucket) h.minBucket = bucket;
    if (used > limit) h.overLimit++;
    if (used >= tickLimit * NEAR_TIMEOUT_RATIO) h.nearTimeout++;
    if (kind) h.spikes++;

    if (phases && phases.length) {
        let prev = 0;
        for (let i = 0; i < phases.length; i++) {
            const p = phases[i];
            const delta = p.spent != null ? p.spent : p.cpu - prev;
            prev = p.cpu;
            if (!(delta > 0.2)) continue;
            if (p.name === 'start' || p.name === 'end' || p.name === 'world') continue;
            if (p.name === 'colonies') {
                h.leftover += delta;
                h.leftoverN++;
                continue;
            }
            if (p.name === 'colony') continue;
            addBag(h.phases, p.name, delta);
        }
    }

    if (roleCpu) {
        for (const role in roleCpu) {
            addBag(h.roles, role, roleCpu[role], roleCount && roleCount[role]);
        }
    }

    if (pfSearches || pfSkipped) {
        h.pfN += pfSearches;
        h.pfCpu += pfCpu;
        h.pfOps += pfOps;
        h.pfInc += pfIncomplete;
        h.pfSkip += pfSkipped;
    }
    if (marketCalls) {
        h.mktN += marketCalls;
        h.mktCpu += marketCpu;
    }
    if (obsNotes) {
        for (let i = 0; i < obsNotes.length; i++) {
            const tot = obsNotes[i].tot || 0;
            h.obsN++;
            h.obsCpu += tot;
            if (tot > h.obsMax) h.obsMax = tot;
        }
    }
    if (intelNotes) {
        for (let i = 0; i < intelNotes.length; i++) {
            const c = intelNotes[i].c || 0;
            h.intelN++;
            h.intelCpu += c;
            if (c > h.intelMax) h.intelMax = c;
        }
    }

    const arr = typeof ROOM_CPU_ARRAY !== 'undefined' ? ROOM_CPU_ARRAY : null;
    if (arr) {
        for (const name in arr) {
            const list = arr[name];
            if (!list || !list.length) continue;
            const last = list[list.length - 1];
            if (last > 0) addBag(h.rooms, name, last);
        }
    }
}

function paginateCpuMails(tag, items, sep, limit, maxPages) {
    const mails = [];
    if (!items.length || !(maxPages > 0)) return mails;
    let i = 0;
    let page = 0;
    while (i < items.length && page < maxPages) {
        page++;
        const head = page === 1 ? `[${tag}] ` : `[${tag}${page}] `;
        let msg = head;
        let n = 0;
        while (i < items.length) {
            const add = (n === 0 ? '' : sep) + items[i];
            if (msg.length + add.length > limit) break;
            msg += add;
            n++;
            i++;
        }
        if (!n) {
            msg = (head + items[i]).slice(0, limit);
            i++;
        }
        mails.push(msg);
    }
    if (i < items.length && mails.length) {
        const tagLeft = ' +' + (items.length - i);
        const last = mails[mails.length - 1];
        if (last.length + tagLeft.length <= limit) mails[mails.length - 1] = last + tagLeft;
    }
    return mails;
}

function buildCpuHourRates(h) {
    const ticks = Math.max(1, h.ticks);
    return {
        ticks: h.ticks,
        avg: h.sumUsed / ticks,
        limit: h.sumLimit / ticks,
        max: h.maxUsed,
        over: h.overLimit,
        nt: h.nearTimeout,
        spikes: h.spikes,
        leftover: h.leftover / ticks,
        dBucket: (h.lastBucket || 0) - (h.bucket0 || 0),
        minBucket: h.minBucket === Infinity ? 0 : h.minBucket,
        bucket0: h.bucket0 || 0,
        bucket1: h.lastBucket || 0,
        phases: topBag(h.phases, ticks, 1, 8),
        roles: topBag(h.roles, ticks, 1, 12),
        hot: topBagWithSpikes(h.hot, ticks, HOT_HOUR_MIN_AVG, HOT_HOUR_AVG_LIMIT, HOT_HOUR_SPIKE_MIN, HOT_HOUR_SPIKE_EXTRA),
        rooms: topBag(h.rooms, ticks, 4, 16),
        pfCpu: h.pfCpu / ticks,
        pfN: h.pfN / ticks,
        pfInc: h.pfInc / ticks,
        pfSkip: h.pfSkip / ticks,
        mktCpu: h.mktCpu / ticks,
        obsCpu: h.obsCpu / ticks,
        obsMax: h.obsMax,
        intelCpu: h.intelCpu / ticks,
        intelMax: h.intelMax,
    };
}

function buildCpuEmpireMessage(h, rates, cloak) {
    const secs = elapsedSeconds(h);
    const mins = Math.max(1, Math.round(secs / 60));
    const rooms = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.length) ? MY_ROOMS.length : 0;
    const net = rates.avg - rates.limit;
    const head = `[C] t${Game.time} ${mins}m ${rates.ticks}t ${cpuCompact(rates.avg)}/${cpuCompact(rates.limit)} n${net >= 0 ? '+' : ''}${cpuCompact(net)} max${cpuCompact(rates.max)} over${rates.over} nt${rates.nt} b${bucketCompact(rates.bucket0)}->${bucketCompact(rates.bucket1)} min${bucketCompact(rates.minBucket)} r${rooms} c${creepCount()}`;
    const phaseBits = rates.phases.map(phaseHourBit);
    if (rates.leftover >= 1) phaseBits.push('cols' + cpuCompact(rates.leftover));
    if (rates.pfCpu >= 1) {
        let pf = `pf${cpuCompact(rates.pfCpu)}`;
        if (rates.pfInc >= 0.2) pf += ` ${cpuCompact(rates.pfInc)}i`;
        if (rates.pfSkip >= 0.2) pf += ` skip${cpuCompact(rates.pfSkip)}`;
        phaseBits.push(pf);
    }
    if (rates.mktCpu >= 1) phaseBits.push('mkt' + cpuCompact(rates.mktCpu));
    if (rates.obsCpu >= 0.5) {
        let ob = 'obs' + cpuCompact(rates.obsCpu);
        if (rates.obsMax >= 12) ob += ` max${cpuCompact(rates.obsMax)}`;
        phaseBits.push(ob);
    }
    if (rates.intelCpu >= 0.5) phaseBits.push('in' + cpuCompact(rates.intelCpu));
    const ph = phaseBits.length ? 'ph ' + phaseBits.join(' ') : '';
    const roleBits = rates.roles.slice(0, 6).map(roleHourBit);
    const rl = roleBits.length ? 'rl ' + roleBits.join(',') : '';
    const hotBits = rates.hot.slice(0, 6).map(hotHourBit);
    const ht = hotBits.length ? 'hot ' + hotBits.join(',') : '';
    let msg = pack([head, ph, rl, ht]);
    return cloak ? cloakRooms(msg) : msg;
}

function hotRoomBits(h, tag, ticks) {
    const rooms = h.hotRooms && h.hotRooms[tag];
    if (!rooms) return '';
    const rows = topBag(rooms, ticks, 0.3, 3);
    if (!rows.length) return '';
    return ' @' + rows.map((r) => `${r.key}:${cpuCompact(r.avg)}`).join(',');
}

function sendCpuHour(h, rates) {
    const empire = buildCpuEmpireMessage(h, rates, true);
    const empireFull = buildCpuEmpireMessage(h, rates, false);
    const mails = [empire.length > EMAIL_LIMIT ? empire.slice(0, EMAIL_LIMIT) : empire];
    let left = MAX_CPU_MAILS - mails.length;

    const extraRoles = rates.roles.slice(6).map(roleHourBit);
    const roleMails = paginateCpuMails('Cr', extraRoles, ',', EMAIL_LIMIT, extraRoles.length ? Math.min(1, left) : 0);
    mails.push.apply(mails, roleMails);
    left = MAX_CPU_MAILS - mails.length;

    const hotLines = [];
    for (let i = 0; i < rates.hot.length; i++) {
        const row = rates.hot[i];
        hotLines.push(hotHourBit(row) + hotRoomBits(h, row.key, rates.ticks));
    }
    const hotMails = paginateCpuMails('Ch', hotLines, '; ', EMAIL_LIMIT, left > 1 ? Math.max(1, Math.ceil(left / 2)) : left);
    mails.push.apply(mails, hotMails);
    left = MAX_CPU_MAILS - mails.length;

    const roomLines = rates.rooms.map(roomHourBit);
    const roomMails = paginateCpuMails('Cc', roomLines, '; ', EMAIL_LIMIT, left);
    mails.push.apply(mails, roomMails);

    for (let i = 0; i < mails.length; i++) reportLine(mails[i]);

    const textParts = [empireFull];
    if (hotLines.length) textParts.push('hot ' + hotLines.join('; '));
    if (roomLines.length) textParts.push('rooms ' + roomLines.join('; '));
    const text = textParts.join('\n');
    if (typeof log !== 'undefined' && log.a) log.a(empireFull, 'CPU: ');
    else console.log(empireFull);
    const watch = watchMem();
    watch.hourNotify = Game.time;
    watch.hourLast = text;
    watch.hourMails = mails.length;
}

function maybeNotifyHourly(force) {
    const h = getCpuHour();
    const ticks = h.ticks;
    if (!force) {
        if (!hourNotifyEnabled()) return false;
        if (ticks < MIN_HOUR_TICKS) return false;
        const sinceReset = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
        if (sinceReset < 50) return false;
        if (elapsedSeconds(h) < hourSeconds()) return false;
    } else if (ticks < 1) {
        return false;
    }
    const rates = buildCpuHourRates(h);
    sendCpuHour(h, rates);
    global._cpuHour = emptyCpuHour();
    const next = global._cpuHour;
    next.bucket0 = Game.cpu.bucket;
    return true;
}

function startTick() {
    const watch = watchMem();
    const h = heap();
    const prevTick = h.tick;
    const prevPhases = h.phases;
    const prevEnded = h.ended;
    const prevLastPf = h.lastPf;

    const sinceReset = sinceResetNow();

    if (watch.completedTick != null && watch.completedTick < Game.time - 1) {
        const missed = Game.time - watch.completedTick - 1;
        const phases = (prevEnded !== prevTick && prevTick > watch.completedTick) ? prevPhases : null;
        // Boot-skip ticks call endTick and would overwrite lastCpu/hooks.
        // Snapshot the pre-gap tick now; email after rst>3 so boot CPU is not
        // billed as a live timeout with a later full-loop's 332/leftover rooms.
        stashTimeout(watch, missed, phases, prevTick, prevLastPf);
    }
    if (watch.pendingTimeout && sinceReset > 3) {
        reportTimeout();
    }

    h.tick = Game.time;
    h.phases = [{name: 'start', cpu: Game.cpu.getUsed()}];
    h.ended = 0;
    h.lastPf = null;
    h.heapStart = heapProbeOn() ? heapUsed() : null;
    h.heapEnd = null;
    watch.startedTick = Game.time;
    installHooks();
    installRoleProbe();
    resetHookStats();
}

// Quiet ticks keep no text snapshot. Touch Memory only when a stale one exists.
function clearSnapshot(watch) {
    if (watch.prevHooks !== undefined) delete watch.prevHooks;
    if (watch.prevPhases !== undefined) delete watch.prevPhases;
    if (watch.prevRooms !== undefined) delete watch.prevRooms;
}

function addModPhases(mods, phases) {
    if (!phases || !phases.length) return;
    let prev = 0;
    for (let i = 0; i < phases.length; i++) {
        const p = phases[i];
        const delta = p.spent != null ? p.spent : p.cpu - prev;
        prev = p.cpu;
        if (!(delta > 0)) continue;
        // 'colony' rows are nested inside the 'colonies' mark, so they are skipped here.
        if (p.name === 'start' || p.name === 'end' || p.name === 'world' || p.name === 'colony') continue;
        mods[p.name] = (mods[p.name] || 0) + delta;
    }
}

// One record per completed tick, stamped with Game.time. Module totals come from the
// phase list; tag totals come from noteHot (already summed across rooms).
function completedRecord(used, phases) {
    const h = heap();
    const mods = Object.create(null);
    addModPhases(mods, phases);
    const tags = Object.create(null);
    if (h.tagTick === Game.time && h.tags) {
        const keys = Object.keys(h.tags);
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            let nested = false;
            for (let j = 0; j < keys.length; j++) {
                if (j !== i && k.length > keys[j].length && k.indexOf(keys[j] + '.') === 0) {
                    nested = true;
                    break;
                }
            }
            if (!nested) tags[k] = {s: h.tags[k].s, n: h.tags[k].n, m: h.tags[k].m || h.tags[k].s};
        }
    }
    if (h.carryWrite > 0) {
        const row = tags['grafana.write'] || (tags['grafana.write'] = {s: 0, n: 0, m: 0});
        row.s += h.carryWrite;
        row.n++;
        if (h.carryWrite > row.m) row.m = h.carryWrite;
        h.carryWrite = 0;
    }
    return {t: Game.time, cpu: used, mods: mods, tags: tags};
}

// Individual jobs only (noteHot tags, already summed across rooms for the tick).
function worstJob(rec) {
    let name = '';
    let cpu = 0;
    for (const k in rec.tags) {
        if (rec.tags[k].s > cpu) {
            cpu = rec.tags[k].s;
            name = k;
        }
    }
    return {name: name, cpu: cpu};
}

// Module phases are aggregates (colonies sums every room), so they only name a tick
// that is already a total-CPU spike. They never qualify a tick by themselves.
function worstModule(rec) {
    let name = '';
    let cpu = 0;
    for (const k in rec.mods) {
        if (rec.mods[k] > cpu) {
            cpu = rec.mods[k];
            name = k;
        }
    }
    return {name: name, cpu: cpu};
}

function spikeRing() {
    const watch = watchMem();
    if (!watch.spikes) watch.spikes = [];
    return watch.spikes;
}

// Kept in Memory so it survives a global reset. Independent of classify(), canNotify()
// and the hourly accumulator, so a moderate spike is not lost to the notify cooldown.
// Entries older than SPIKE_RING_AGE expire first. When still full, drop the entry with the
// lowest job/module CPU (v), the oldest among equals. Total tick CPU is not part of the
// ranking, so a run of high-total ticks with a marginal job cannot evict or block a new
// moderate job spike. The newest entry is never the one dropped.
function trimSpikeRing(ring, now) {
    for (let i = ring.length - 2; i >= 0; i--) {
        if (now - ring[i].t > SPIKE_RING_AGE) ring.splice(i, 1);
    }
    while (ring.length > SPIKE_RING) {
        let drop = 0;
        let low = Infinity;
        for (let i = 0; i < ring.length - 1; i++) {
            if (ring[i].v < low) {
                low = ring[i].v;
                drop = i;
            }
        }
        ring.splice(drop, 1);
    }
}

function noteSpikeRing(rec, limit) {
    const job = worstJob(rec);
    const totalSpike = rec.cpu >= limit + SPIKE_TOTAL_CPU;
    const jobSpike = job.cpu >= SPIKE_PART_CPU;
    if (!totalSpike && !jobSpike) return;
    const worst = jobSpike ? job : worstModule(rec);
    const ring = spikeRing();
    if (ring.length && ring[ring.length - 1].t === rec.t) return;
    const entry = {t: rec.t, c: Math.round(rec.cpu), top: worst.name, v: Math.round(worst.cpu)};
    ring.push(entry);
    trimSpikeRing(ring, rec.t);
    // Every qualifying tick gets its report line, whatever the ring kept.
    reportLine(`[SX] t${rec.t} ${cpuCompact(rec.cpu)}/${limit} ${worst.name}:${Math.round(worst.cpu)}`);
}

function publishCompleted(rec, limit) {
    const h = heap();
    if (!h.completed) h.completed = [];
    h.completed.push(rec);
    while (h.completed.length > COMPLETED_RING) h.completed.shift();
    noteSpikeRing(rec, limit);
}

// Completed-tick records newer than t, oldest first. Grafana keeps its own cursor.
function completedSince(t) {
    const list = heap().completed || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        if (list[i].t > t) out.push(list[i]);
    }
    return out;
}

function endTick() {
    const h = heap();
    if (h.ended === Game.time) return;
    h.ended = Game.time;
    mark('end');

    const used = Game.cpu.getUsed();
    const limit = Game.cpu.limit || 20;
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
    const watch = watchMem();
    watch.completedTick = Game.time;
    watch.lastCpu = used;
    watch.lastBucket = Game.cpu.bucket;
    if (h.lastPf && h.lastPf.r) {
        watch.prevPf = `${h.lastPf.r} ops${h.lastPf.ops || 0} u${h.lastPf.u || 0}`;
    } else {
        watch.prevPf = undefined;
    }

    const kind = classify(used, limit, tickLimit);
    publishCompleted(completedRecord(used, h.phases), limit);
    if (heapProbeOn()) h.heapEnd = heapUsed();
    // The sub-step summary is cheap and a timeout on the next tick reports it, so keep it every tick.
    const sub = subSummary();
    if (sub) watch.prevSub = sub;
    else if (watch.prevSub !== undefined) delete watch.prevSub;
    // Format the rest of the text snapshot only where a spike or timeout report could use it.
    if (kind || used >= limit * WARM_TICK_RATIO) {
        watch.prevHooks = hookBits();
        watch.prevPhases = formatPhases(h.phases);
        watch.prevRooms = topRooms(4);
    } else {
        clearSnapshot(watch);
    }
    noteSample(used);
    foldHour(used, limit, tickLimit, h.phases, kind);
    if (kind) {
        reportSpike(kind, used, limit, tickLimit, h.phases);
        // Cold ticks after a global reset spike by design; do not arm for those.
        if (sinceResetNow() > 15) armFineSample();
    } else {
        stashFine(watch);
    }
    maybeNotifyHourly(false);
}

function status() {
    const watch = Memory.cpuWatch || {};
    const avg = sampleAvg();
    const h = global._cpuWatchHeap;
    console.log(`cpuWatch: completed ${watch.completedTick || '—'} lastCpu ${watch.lastCpu != null ? watch.lastCpu.toFixed(1) : '—'} avg ${avg.toFixed(1)} bucket ${Game.cpu.bucket} lastNotify ${watch.lastNotify || '—'}`);
    if (h && h.phases && h.phases.length) console.log(`  phases: ${formatPhases(h.phases)}`);
    return watch;
}

function hourStatus() {
    const bag = global._cpuHour;
    const watch = Memory.cpuWatch || {};
    if (!bag || !bag.ticks) {
        console.log('cpuHour: no hour accumulator (endTick has not folded this global)');
        return watch;
    }
    const rates = buildCpuHourRates(bag);
    const secs = elapsedSeconds(bag);
    console.log(`cpuHour: ${Math.round(secs / 60)}m ${rates.ticks}t ${cpuCompact(rates.avg)}/${cpuCompact(rates.limit)} over${rates.over} b${bucketCompact(rates.bucket0)}->${bucketCompact(rates.bucket1)} lastNotify ${watch.hourNotify || '—'}`);
    if (rates.hot.length) console.log('  hot: ' + rates.hot.slice(0, 8).map(hotHourBit).join(', '));
    if (rates.roles.length) console.log('  rl: ' + rates.roles.slice(0, 8).map(roleHourBit).join(','));
    if (watch.hourLast) console.log(`  last: ${watch.hourLast}`);
    return watch;
}

function hourTest() {
    const ok = maybeNotifyHourly(true);
    return ok ? 'sent CPU hour email' : 'CPU hour email not sent (no samples yet)';
}

function testNotify() {
    const used = Game.cpu.getUsed();
    const limit = Game.cpu.limit || 20;
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
    watchMem().lastNotify = 0;
    watchMem().suppressed = 0;
    send(`[CPU SPIKE] test email tick ${Game.time} used ${used.toFixed(1)}/${limit} (tickLimit ${tickLimit}). ${contextBits()}`);
    return 'sent test CPU spike email';
}

if (typeof global !== 'undefined') {
    global.cpuWatchStatus = status;
    global.cpuSpikeTest = testNotify;
    global.cpuHourStatus = hourStatus;
    global.cpuHourTest = hourTest;
    global.noteRoleCpu = noteRoleCpu;
    global.notePathFinderSearch = notePathFinderSearch;
    global.noteObsCpu = noteObsCpu;
    global.noteIntelCpu = noteIntelCpu;
    global.noteMarketCpu = noteMarketCpu;
    global.noteHot = noteHot;
    global.noteHotPhase = noteHotPhase;
    global.noteSliceOver = noteSliceOver;
    global.noteSubStep = noteSubStep;
    global.fineSampler = fineSampler;
    global.noteSpawnStall = noteSpawnStall;
    global.dumpSpawnStalls = dumpSpawnStalls;
    // Opt-in heap probe flag (see roleHeapProbe). Off by default; set
    // global.CPU_HEAP_PROBE = true (for example from the console) to enable it.
    // A flag already defined by the project's global config is left alone.
    if (typeof global.CPU_HEAP_PROBE === 'undefined') global.CPU_HEAP_PROBE = false;
}

// Sampled intent census (telemetry only). Every INTENT_CENSUS_EVERY ticks the
// listed Creep methods are wrapped for that one tick so OK intents are counted
// per role and method, and a second OK call by the same creep in the same tick
// is flagged as a duplicate. Wrappers return the original result unchanged.
// Originals are restored in censusEnd.
const INTENT_CENSUS_EVERY = 500;
const INTENT_CENSUS_HIST = 48;
const INTENT_CENSUS_CPU = 0.2;
const INTENT_CENSUS_METHODS = [
    'move', 'harvest', 'transfer', 'withdraw', 'pickup', 'repair', 'build',
    'upgradeController', 'dismantle', 'attack', 'rangedAttack', 'rangedMassAttack',
    'heal', 'rangedHeal', 'reserveController', 'claimController', 'attackController',
    'drop', 'pull', 'signController', 'notifyWhenAttacked', 'suicide', 'generateSafeMode',
];

function censusHeap() {
    if (!global._intentCensus) {
        global._intentCensus = {
            installed: false,
            originals: null,
            counts: null,
            seen: null,
            dupes: null,
            total: 0,
            dupTotal: 0,
            sampleT: 0,
        };
    }
    return global._intentCensus;
}

function censusRestore(c) {
    if (c.originals && typeof Creep !== 'undefined' && Creep && Creep.prototype) {
        const proto = Creep.prototype;
        for (const name in c.originals) {
            const saved = c.originals[name];
            if (saved.own) proto[name] = saved.fn;
            else delete proto[name];
        }
    }
    c.originals = null;
    c.installed = false;
}

function censusWrap(c, name, fn) {
    return function () {
        const result = fn.apply(this, arguments);
        if (result === OK) {
            try {
                const role = (this.memory && this.memory.role) || 'none';
                const id = this.id || this.name || '?';
                const key = id + ':' + name;
                c.total++;
                if (c.seen[key]) {
                    c.dupTotal++;
                    c.dupes[name] = (c.dupes[name] || 0) + 1;
                } else {
                    c.seen[key] = true;
                }
                let row = c.counts[role];
                if (!row) row = c.counts[role] = {total: 0, m: {}, ids: {}};
                row.total++;
                row.m[name] = (row.m[name] || 0) + 1;
                row.ids[id] = true;
            } catch (e) { /* census bookkeeping must never change the call */
            }
        }
        return result;
    };
}

function censusBegin() {
    if (Game.time % INTENT_CENSUS_EVERY !== 0) return;
    if (typeof Creep === 'undefined' || !Creep || !Creep.prototype) return;
    const c = censusHeap();
    censusRestore(c);
    const proto = Creep.prototype;
    c.originals = {};
    c.counts = {};
    c.seen = {};
    c.dupes = {};
    c.total = 0;
    c.dupTotal = 0;
    c.sampleT = Game.time;
    try {
        for (let i = 0; i < INTENT_CENSUS_METHODS.length; i++) {
            const name = INTENT_CENSUS_METHODS[i];
            const fn = proto[name];
            if (typeof fn !== 'function') continue;
            c.originals[name] = {fn: fn, own: Object.prototype.hasOwnProperty.call(proto, name)};
            proto[name] = censusWrap(c, name, fn);
        }
    } catch (e) {
        // A partial install must not stay wrapped: put every original back.
        censusRestore(c);
        return;
    }
    c.installed = true;
}

function censusEnd() {
    const c = global._intentCensus;
    if (!c || !c.installed) return;
    censusRestore(c);
    let creeps = 0;
    for (const _n in Game.creeps) creeps++;
    const byRole = {};
    for (const role in c.counts) {
        const row = c.counts[role];
        byRole[role] = {n: Object.keys(row.ids).length, total: row.total, m: row.m};
    }
    const total = c.total;
    const dupTotal = c.dupTotal;
    const watch = watchMem();
    watch.intentCensus = {
        t: c.sampleT,
        creeps: creeps,
        total: total,
        cpuEst: Math.round(total * INTENT_CENSUS_CPU * 10) / 10,
        dupes: c.dupes,
        dupTotal: dupTotal,
        byRole: byRole,
    };
    if (!watch.intentCensusHist) watch.intentCensusHist = [];
    watch.intentCensusHist.push({t: c.sampleT, total: total, dupTotal: dupTotal, creeps: creeps});
    while (watch.intentCensusHist.length > INTENT_CENSUS_HIST) watch.intentCensusHist.shift();
    c.counts = null;
    c.seen = null;
    c.dupes = null;
}

// Idle-spawn-with-queue stall diagnostic. The ring lives on Memory so it survives
// a global reset. Each record names the head queue key, its age in ticks, the room's
// energy state, the head body cost, the last spawn return code, and whether CPU
// skipped the spawn. Report lines use tag SS and go through reportLine (segment 33).
function stallRing() {
    const watch = watchMem();
    if (!watch.spawnStalls) watch.spawnStalls = [];
    return watch.spawnStalls;
}

function stallLine(rec) {
    const rc = rec.rc != null ? rec.rc : '-';
    return `[SS] ${rec.room} t${rec.t} q${rec.key} age${rec.age} e${rec.e}/${rec.cap} cost${rec.cost} rc${rc}` +
        `${rec.skip ? ' skipCpu' : ''}${rec.spawning ? ' spawning' : ''}`;
}

/**
 * Records one idle-spawn-with-queue stall. Call at the end of the spawn pass when a
 * spawn is idle and its queue is non-empty (once per spawn per tick).
 * info: {room, key, enqueuedAt, energy, energyCap, headCost, rc, skippedByCpu, spawning}
 */
function noteSpawnStall(info) {
    if (!info) return;
    const rec = {
        room: info.room || '?',
        t: Game.time,
        key: info.key || '?',
        age: info.enqueuedAt != null ? Game.time - info.enqueuedAt : -1,
        e: info.energy || 0,
        cap: info.energyCap || 0,
        cost: info.headCost || 0,
        rc: info.rc,
        skip: !!info.skippedByCpu,
        spawning: !!info.spawning,
    };
    const ring = stallRing();
    ring.push(rec);
    while (ring.length > STALL_RING_SIZE) ring.shift();
    // Cap report lines per tick; the ring still keeps every record.
    const h = heap();
    if (h.stallTick !== Game.time) {
        h.stallTick = Game.time;
        h.stallLines = 0;
    }
    if (h.stallLines < STALL_LINES_PER_TICK) {
        h.stallLines++;
        reportLine(stallLine(rec));
    }
}

// Pushes every ring record to the report segment. Returns the record count.
function dumpSpawnStalls() {
    const ring = stallRing();
    for (let i = 0; i < ring.length; i++) reportLine(stallLine(ring[i]));
    return ring.length;
}

module.exports = {
    censusBegin,
    censusEnd,
    startTick,
    endTick,
    mark,
    status,
    testNotify,
    hourStatus,
    hourTest,
    cpuHeadroom,
    noteRoleCpu,
    notePathFinderSearch,
    pfSearch,
    timeMove,
    moveSnapshot,
    roleSnapshot,
    pathingSnapshot,
    noteObsCpu,
    noteIntelCpu,
    noteMarketCpu,
    noteHot,
    noteHotPhase,
    noteSliceOver,
    noteSubStep,
    subSummary,
    fineSampler,
    fineSummary,
    fineOn,
    armFineSample,
    noteSpawnStall,
    dumpSpawnStalls,
    noteWriteCpu,
    completedSince,
    spikeRing,
    roleHeapProbe,
    installRoleProbe,
};
