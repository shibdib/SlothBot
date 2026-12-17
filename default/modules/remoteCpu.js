/*
 * Per-remote CPU versus the energy it delivers.
 *
 * Creep CPU is the role time already measured around `new Role`. Body energy
 * is the cost spread across the creep's real life (CLAIM parts live 600, not
 * 1500), split into spawn (miner, reserver, builder), haul, and defense.
 * Net energy is energy delivered home minus those costs. With no delivery
 * sample yet, it is harvest minus ground decay minus the costs. The CPU rank
 * uses that same net. Numbers stay on the heap and are copied onto segment 30
 * as remotes.<room>.cpu / .energy / .delivered / .decay / .net.
 *
 * A far remote is dropped only while the account is under CPU pressure, only
 * after its energy per CPU has stayed under REMOTE_CPU_DROP_RATIO of the
 * empire median for a long window. Exit neighbors and keeper rooms use the
 * same floor and median math. One drop per cooldown. Holds expire at
 * MAX_HOLD_AGE, clear immediately when the bucket is full, and do not
 * extend forever while spike ticks keep a raw mean hot.
 */

const WINDOW_TICKS = 100;
const WINDOW_BUCKETS = 30;
const MIN_WINDOW = 1500;
const MIN_ROOMS = 3;
const MIN_CPU = 0.15;
const PRESSURE_RATIO = 0.9;
const PRESSURE_BUCKET = 5000;
const PRESSURE_CLEAR_BUCKET = 9000;
const PRESSURE_SAMPLES = 10;
const DEFAULT_DROP_RATIO = 0.5;
const HYSTERESIS_TICKS = 800;
const DROP_COOLDOWN = 1500;
const HOLD_TICKS = 3000;
const MAX_HOLD_AGE = HOLD_TICKS * 2;
const CALM_TICKS = 500;
const SAMPLE_CAP = 30;
// Absolute energy-per-CPU floor (net energy/tick per CPU/tick, the same unit as
// windowStats().energyPerCpu). A full window under FLOOR is parked. It is
// admitted again only at RESTORE. Exit neighbors and keeper rooms use the
// same floor (see belowFloorWorst). remoteBudget ranking uses this floor for
// SK and normal remotes on one per-colony list.
const ENERGY_PER_CPU_FLOOR = 1.5;
const ENERGY_PER_CPU_RESTORE = 2.0;

const REMOTE_ROLES = {
    remoteHarvester: 1,
    remoteHauler: 1,
    reserver: 1,
    remoteBuilder: 1,
    roadBuilder: 1,
    SKAttacker: 1,
    invaderKillerSk: 1,
    commodityMiner: 1,
};

function round1(v) {
    return Math.round((+v || 0) * 10) / 10;
}

function bag() {
    if (!global._remoteCpu) {
        global._remoteCpu = {
            tick: -1,
            tickCpu: Object.create(null),
            spawns: [],
            rooms: Object.create(null),
            samples: [],
            lastDrop: 0,
            calmSince: 0,
            dropTick: -1,
            decision: null,
            rebuilt: false,
            deliveredSeen: new Set(),
            roleCpu: Object.create(null),
            roleAvg: Object.create(null),
        };
    }
    return global._remoteCpu;
}

/** Colony decisions run on a per-room phase so N rooms spread across the cycle. */
const CADENCE_PERIOD = 5;

/** Stable offset in [0, CADENCE_PERIOD) from the room name. */
function roomPhase(roomName) {
    const s = String(roomName || '');
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return Math.abs(h) % CADENCE_PERIOD;
}

function cadenceDue(roomName) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    return (now + roomPhase(roomName)) % CADENCE_PERIOD === 0;
}

function dropRatio() {
    const v = typeof REMOTE_CPU_DROP_RATIO === 'number' ? REMOTE_CPU_DROP_RATIO : DEFAULT_DROP_RATIO;
    return v > 0 && v < 1 ? v : DEFAULT_DROP_RATIO;
}

function isOwnedRoom(roomName) {
    if (!roomName) return false;
    if (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && typeof MY_ROOM_SET.has === 'function'
        && MY_ROOM_SET.has(roomName)) return true;
    return typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.indexOf(roomName) !== -1;
}

function remoteRoomOf(mem) {
    if (!mem || !REMOTE_ROLES[mem.role]) return null;
    if (mem.role === 'remoteHauler') return (mem.other && mem.other.remoteRoom) || null;
    const dest = mem.destination || (mem.other && mem.other.remoteRoom) || null;
    if (!dest || dest === mem.colony) return null;
    return dest;
}

function noteRemoteCreepCpu(creep, spent) {
    if (!(spent > 0) || !creep || !creep.memory) return;
    const room = remoteRoomOf(creep.memory);
    if (!room || isOwnedRoom(room)) return;
    const b = bag();
    b.tickCpu[room] = (b.tickCpu[room] || 0) + spent;
    if (!b.roleCpu) b.roleCpu = Object.create(null);
    const roles = b.roleCpu[room] || (b.roleCpu[room] = Object.create(null));
    const role = creep.memory.role || 'unknown';
    roles[role] = (roles[role] || 0) + spent;
}

function costKind(memory) {
    const role = memory && memory.role;
    if (role === 'remoteHauler') return 'haul';
    if (role === 'SKAttacker' || role === 'invaderKillerSk') return 'defense';
    return 'spawn';
}

function emptyCost() {
    return {spawn: 0, haul: 0, defense: 0};
}

function spawnLifeTicks(memory) {
    const marked = memory && memory._el;
    if (marked > 0) return marked;
    const role = memory && memory.role;
    if (role === 'reserver' || role === 'claimer' || role === 'claimAttacker' || role === 'reactorClaimer') {
        const claim = (typeof CREEP_CLAIM_LIFE_TIME === 'number' && CREEP_CLAIM_LIFE_TIME > 0)
            ? CREEP_CLAIM_LIFE_TIME : 600;
        return claim;
    }
    const life = (typeof CREEP_LIFE_TIME === 'number' && CREEP_LIFE_TIME > 0) ? CREEP_LIFE_TIME : 1500;
    return life;
}

function amortizedPerTick(memory, cost) {
    if (!(cost > 0)) return 0;
    return cost / spawnLifeTicks(memory);
}

/** Harvester-gated remote staffing for a room (remoteBudget owns the gate). */
function remoteStaffed(room, sourceId) {
    try {
        return !!require('remoteBudget').sourceStaffed(room, sourceId);
    } catch (e) {
        return true;
    }
}

function noteRemoteSpawn(memory, cost) {
    const b = bag();
    const room = remoteRoomOf(memory);
    if (!room || isOwnedRoom(room) || !(cost > 0)) return;
    const life = spawnLifeTicks(memory);
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    // Reservers, haulers, and builders should not spawn into a room with no
    // harvester. Count any that do, so a gate leak shows up in stats.
    const sourceId = memory && memory.other && memory.other.source;
    const gatedRole = memory && (memory.role === 'remoteHauler' || memory.role === 'reserver'
        || memory.role === 'remoteBuilder' || memory.role === 'roadBuilder');
    if (gatedRole && !remoteStaffed(room, sourceId)) {
        b.unstaffed = (b.unstaffed || 0) + 1;
    }
    b.spawns.push({r: room, per: cost / life, until: now + life, k: costKind(memory)});
}

/** Count of non-miner remote spawns that landed in an unstaffed room (global reset clears it). */
function unstaffedSpawnCount() {
    return bag().unstaffed || 0;
}

function activeSpawnPerTick(room) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const spawns = bag().spawns;
    let n = 0;
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!s || s.r !== room || s.until <= now) continue;
        n += s.per;
    }
    return n;
}

/**
 * Delivered energy for one room. A creep name makes the call idempotent for
 * the tick: a second call for the same room from the same creep is ignored.
 */
function noteRemoteDelivery(room, amount, creepName) {
    const b = bag();
    if (!room || isOwnedRoom(room) || !(amount > 0)) return;
    if (creepName) {
        const key = room + '|' + creepName;
        if (b.deliveredSeen.has(key)) return;
        b.deliveredSeen.add(key);
    }
    if (!b.delivered) b.delivered = Object.create(null);
    b.delivered[room] = (b.delivered[room] || 0) + amount;
}

/**
 * Delivered energy for one remoteHauler, measured from its store between ticks.
 * Only a tick pair that stays inside the owned colony counts, so the total can
 * never exceed what the creep carried. Every drop-off target (storage, terminal,
 * link, tower, pad, spawn/extensions) is covered. Road repair at home (at most
 * 1 energy/tick, on roads we own) is not subtracted.
 */
function measureHaulerDelivery(creep) {
    if (!creep || !creep.memory || !creep.room || !creep.store) return 0;
    const mem = creep.memory;
    const key = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const energy = creep.store[key] || 0;
    const colony = mem.colony;
    const remote = mem.other && mem.other.remoteRoom;
    const here = creep.room.name;
    let delivered = 0;
    if (colony && remote && here === colony && mem._dR === colony && mem._dE != null) {
        delivered = Math.max(0, mem._dE - energy);
        if (delivered > 0) {
            noteRemoteDelivery(remote, delivered, creep.name);
            const other = mem.other;
            if (other) {
                const prev = other.lt;
                const now = (typeof Game !== 'undefined' && Game.time) || 0;
                if (prev > 0 && now > prev) {
                    try { require('remoteMining').notePoolLap(remote, now - prev); } catch (e) { /* optional */ }
                }
                other.lt = now;
                delete other._df;
            }
        }
    }
    mem._dE = energy;
    mem._dR = here;
    return delivered;
}

/**
 * Net energy per tick. Delivered home is the number that pays for the body.
 * Harvest still counts energy that decayed on the ground, so a delivery
 * sample wins. Without one, subtract decay (ceil(pile/1000) per pile).
 */
function remoteNet(parts) {
    const p = parts || {};
    const cost = (+p.spawn || 0) + (+p.haul || 0) + (+p.defense || 0);
    if (p.delivered != null) return (+p.delivered || 0) - cost;
    if (p.harvest == null && p.energyIn == null) return null;
    const harvest = p.harvest != null ? +p.harvest : +p.energyIn;
    return harvest - (+p.decay || 0) - cost;
}

function droppedDecay(roomName) {
    if (typeof Game === 'undefined' || !Game.rooms) return null;
    const room = Game.rooms[roomName];
    if (!room) return null;
    const piles = room.droppedEnergy;
    if (!piles || !piles.length) return 0;
    const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    let n = 0;
    for (let i = 0; i < piles.length; i++) {
        const pile = piles[i];
        if (!pile) continue;
        if (pile.resourceType && pile.resourceType !== energy) continue;
        const amount = pile.amount || 0;
        if (amount > 0) n += Math.ceil(amount / 1000);
    }
    return n;
}

function roomRec(b, room) {
    let rec = b.rooms[room];
    if (!rec) {
        rec = b.rooms[room] = {
            buckets: [],
            cur: {cpu: 0, spawn: 0, haul: 0, defense: 0, delivered: 0, decay: 0, decayN: 0, n: 0},
            badSince: 0,
            badSeen: 0,
        };
    }
    return rec;
}

function harvestRate(room) {
    try {
        const snap = require('module.energyTracker').snapshot(room);
        if (!snap || !(snap.samples > 0)) return null;
        return +snap.income || 0;
    } catch (e) {
        return null;
    }
}

/**
 * Load the modules this file reaches lazily, on the caller's load tick. A
 * circular or missing require then throws once there, not on the first
 * bucket close or drop decision.
 */
function preloadDeps() {
    require('module.energyTracker');
    require('remoteMining');
}

function emptyCur() {
    return {cpu: 0, spawn: 0, haul: 0, defense: 0, delivered: 0, decay: 0, decayN: 0, n: 0};
}

function closeBucket(room, rec) {
    const n = rec.cur.n || 1;
    const cpu = rec.cur.cpu / n;
    const spawn = rec.cur.spawn / n;
    const haul = (rec.cur.haul || 0) / n;
    const defense = (rec.cur.defense || 0) / n;
    const income = harvestRate(room);
    const decayN = rec.cur.decayN || 0;
    const decay = decayN > 0 ? (rec.cur.decay || 0) / decayN : null;
    const delivered = (rec.cur.delivered || 0) / n;
    const net = remoteNet({
        harvest: income,
        delivered: delivered,
        decay: decay,
        spawn: spawn,
        haul: haul,
        defense: defense,
    });
    rec.buckets.push({
        cpu: cpu,
        energy: net,
        energyIn: income == null ? null : income,
        delivered: delivered,
        decay: decay,
        spawn: spawn,
        haul: haul,
        defense: defense,
        n: n,
    });
    if (rec.buckets.length > WINDOW_BUCKETS) rec.buckets.shift();
    rec.cur = emptyCur();
}

function bodyCostOf(creep) {
    const body = creep.body || [];
    let cost = 0;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part) continue;
        cost += (typeof BODYPART_COST !== 'undefined' && BODYPART_COST[part.type]) || 0;
    }
    return cost;
}

/**
 * The spawn ledger lives on the heap. After a global reset, rebuild it once
 * from the live remote creeps so remote costs do not read low until respawn.
 */
function rebuildSpawnLedger(b) {
    if (typeof Game === 'undefined' || !Game.creeps) return;
    const now = Game.time || 0;
    for (const name in Game.creeps) {
        const creep = Game.creeps[name];
        if (!creep || !creep.memory) continue;
        const room = remoteRoomOf(creep.memory);
        if (!room || isOwnedRoom(room)) continue;
        const cost = bodyCostOf(creep);
        if (!(cost > 0)) continue;
        const life = spawnLifeTicks(creep.memory);
        const ttl = creep.ticksToLive > 0 ? creep.ticksToLive : life;
        b.spawns.push({r: room, per: cost / life, until: now + ttl, k: costKind(creep.memory)});
    }
}

function foldTick() {
    if (typeof Game === 'undefined') return;
    const b = bag();
    if (b.tick === Game.time) return;
    b.tick = Game.time;
    if (!b.rebuilt) {
        // Always rebuild once per global. Pending spawn starts (noteRemoteSpawn
        // runs during world(), before this fold) are kept; they are not in
        // Game.creeps yet, so the live walk does not double them.
        b.rebuilt = true;
        rebuildSpawnLedger(b);
    }

    const watch = typeof Memory !== 'undefined' && Memory.cpuWatch;
    const used = watch && watch.lastCpu;
    if (used > 0) {
        b.samples.push(used);
        if (b.samples.length > SAMPLE_CAP) b.samples.shift();
    }

    const now = Game.time;
    const spawnNow = Object.create(null);
    const spawns = b.spawns;
    let w = 0;
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!s || s.until <= now) continue;
        spawns[w++] = s;
        let row = spawnNow[s.r];
        if (!row) row = spawnNow[s.r] = emptyCost();
        const kind = s.k === 'haul' || s.k === 'defense' ? s.k : 'spawn';
        row[kind] += s.per;
    }
    spawns.length = w;

    const seen = Object.create(null);
    const deliveredNow = b.delivered || {};
    for (const room in b.tickCpu) seen[room] = 1;
    for (const room in spawnNow) seen[room] = 1;
    for (const room in deliveredNow) seen[room] = 1;
    for (const room in seen) {
        const rec = roomRec(b, room);
        const cost = spawnNow[room];
        rec.cur.cpu += b.tickCpu[room] || 0;
        rec.cur.spawn += cost ? cost.spawn : 0;
        rec.cur.haul = (rec.cur.haul || 0) + (cost ? cost.haul : 0);
        rec.cur.defense = (rec.cur.defense || 0) + (cost ? cost.defense : 0);
        rec.cur.delivered = (rec.cur.delivered || 0) + (deliveredNow[room] || 0);
        const decay = droppedDecay(room);
        if (decay != null) {
            rec.cur.decay = (rec.cur.decay || 0) + decay;
            rec.cur.decayN = (rec.cur.decayN || 0) + 1;
        }
        rec.cur.n++;
        if (rec.cur.n >= WINDOW_TICKS) closeBucket(room, rec);
    }
    foldRoleCpu(b);
    b.tickCpu = Object.create(null);
    b.delivered = Object.create(null);
    b.deliveredSeen = new Set();
    refreshHolds(b);
}

const ROLE_CPU_ALPHA = 1 / WINDOW_TICKS;
// Below this rolling per-tick average a role is dropped from the map, so
// roleAvg only holds roles that still cost CPU (keeps the walk O(active)).
const ROLE_CPU_PRUNE = 0.001;

/**
 * Smooths this tick's per-role remote CPU into a rolling per-tick average
 * (same WINDOW_TICKS horizon), then clears the per-tick accumulator. Read-only
 * for admission: windowStats and the drop logic never touch these numbers.
 */
function foldRoleCpu(b) {
    b.roleN = (b.roleN || 0) + 1;
    const cur = b.roleCpu || Object.create(null);
    const avg = b.roleAvg || (b.roleAvg = Object.create(null));
    for (const room in cur) {
        if (!avg[room]) avg[room] = Object.create(null);
    }
    for (const room in avg) {
        const roles = avg[room];
        const now = cur[room] || Object.create(null);
        for (const role in now) {
            if (roles[role] == null) roles[role] = 0;
        }
        for (const role in roles) {
            roles[role] = roles[role] * (1 - ROLE_CPU_ALPHA) + (now[role] || 0) * ROLE_CPU_ALPHA;
            if (roles[role] < ROLE_CPU_PRUNE) delete roles[role];
        }
        let live = false;
        for (const role in roles) {
            live = true;
            break;
        }
        if (!live) delete avg[room];
    }
    b.roleCpu = Object.create(null);
}

function roleStatsFor(room) {
    const b = bag();
    const roles = b.roleAvg && b.roleAvg[room];
    if (!roles) return null;
    // The EMA starts at 0, so its weight after n folds is 1 - (1 - alpha)^n.
    // Dividing by that weight removes the reset bias while the window fills.
    const n = b.roleN || 0;
    const weight = n > 0 ? 1 - Math.pow(1 - ROLE_CPU_ALPHA, n) : 1;
    const out = Object.create(null);
    for (const role in roles) {
        out[role] = Math.round(roles[role] / weight * 1000) / 1000;
    }
    return out;
}

function cpuDropUntil(entry) {
    if (entry == null) return 0;
    if (typeof entry === 'number') return entry;
    return entry.until || 0;
}

function cpuDropSince(entry) {
    if (!entry || typeof entry !== 'object') return 0;
    return entry.since || 0;
}

/**
 * Typical CPU from the rolling sample. Spikes above the 20ms limit are
 * dropped (a full bucket paid for them). The rest is a median so a few
 * high-but-legal ticks cannot pin pressure on.
 */
function typicalCpu(samples, limit) {
    if (!samples || !samples.length) return 0;
    const cap = limit > 0 ? limit : 0;
    const vals = [];
    for (let i = 0; i < samples.length; i++) {
        const v = samples[i];
        if (!(v > 0)) continue;
        if (cap && v > cap) continue;
        vals.push(v);
    }
    const n = vals.length;
    if (!n) return 0;
    vals.sort(function (a, b) { return a - b; });
    const mid = n >> 1;
    return n % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
}

function cpuUnderPressure(avgCpu, limit, bucket) {
    if (bucket != null && bucket >= PRESSURE_CLEAR_BUCKET) return false;
    if (bucket != null && bucket < PRESSURE_BUCKET) return true;
    if (!(limit > 0) || !(avgCpu > 0)) return false;
    return avgCpu > limit * PRESSURE_RATIO;
}

function pressureNow(b) {
    const cpu = (typeof Game !== 'undefined' && Game.cpu) || {};
    const samples = (b && b.samples) || [];
    if (samples.length >= PRESSURE_SAMPLES) {
        const typical = typicalCpu(samples, cpu.limit || 0);
        if (cpuUnderPressure(typical, cpu.limit || 0, cpu.bucket)) return true;
    }
    return cpu.bucket != null && cpu.bucket < PRESSURE_BUCKET;
}

function writeCpuDrop(roomName, until, since, floor) {
    const entry = {until: until, since: since};
    if (floor) entry.floor = 1;
    Memory._cpuDrop[roomName] = entry;
}

function cpuDropFloor(entry) {
    return !!(entry && typeof entry === 'object' && entry.floor);
}

/**
 * Clear pressure holds. A floor hold is an absolute efficiency verdict, not a
 * CPU-pressure one, so it stays until its own expiry (no flapping when the
 * bucket refills).
 */
function clearPressureHolds(now) {
    const hold = Memory._cpuDrop;
    if (!hold) return;
    for (const room in hold) {
        const entry = hold[room];
        if (cpuDropFloor(entry) && cpuDropUntil(entry) > now) continue;
        delete hold[room];
    }
}

function refreshHolds(b) {
    if (typeof Memory === 'undefined') return;
    const cpu = (typeof Game !== 'undefined' && Game.cpu) || {};
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (cpu.bucket != null && cpu.bucket >= PRESSURE_CLEAR_BUCKET) {
        clearPressureHolds(now);
        b.calmSince = now;
        return;
    }
    const hot = pressureNow(b);
    const hold = Memory._cpuDrop;
    if (hot) {
        b.calmSince = 0;
        if (!hold) return;
        const extend = now + CALM_TICKS;
        for (const room in hold) {
            const entry = hold[room];
            if (cpuDropFloor(entry)) {
                // Floor holds expire on their own; pressure never extends them.
                if (cpuDropUntil(entry) <= now) delete hold[room];
                continue;
            }
            const since = cpuDropSince(entry);
            // Live entries were a bare until-tick. No set time: drop them
            // so a ratcheted hold cannot outlive this deploy.
            if (!(since > 0) || now - since >= MAX_HOLD_AGE) {
                delete hold[room];
                continue;
            }
            const capUntil = since + MAX_HOLD_AGE;
            const until = cpuDropUntil(entry);
            let next = until > extend ? until : extend;
            if (next > capUntil) next = capUntil;
            if (next <= now) {
                delete hold[room];
                continue;
            }
            if (until !== next || typeof entry === 'number') writeCpuDrop(room, next, since);
        }
        return;
    }
    if (!b.calmSince) b.calmSince = now;
    if (now - b.calmSince >= CALM_TICKS) clearPressureHolds(now);
}

/**
 * Hauling catch-up for a room: live remoteHauler count over the haulers the
 * estimate plans. Null when no haulers are planned, so the ratio is unknown
 * and the window reads as immature. windowStats always publishes this field
 * (a number or null), so a real window is never "maturity not reported".
 */
function windowIsMature(stat) {
    try {
        return !!require('remoteEstimate').windowMature(stat);
    } catch (e) {
        // remoteEstimate is not resolvable (harness): do not block on it.
        return true;
    }
}

function haulRatioFor(room) {
    let planned = 0;
    try {
        const est = require('remoteEstimate').cached(room);
        planned = est && est.haulers > 0 ? est.haulers : 0;
    } catch (e) {
        planned = 0;
    }
    if (!(planned > 0)) return null;
    let live = 0;
    let counted = false;
    try {
        // Per-tick memo of live (non-spawning) remote haulers by remote room.
        const map = require('module.energyTracker').liveRemoteHaulerCounts();
        live = map[room] || 0;
        counted = true;
    } catch (e) {
        counted = false;
    }
    if (!counted && typeof Game !== 'undefined' && Game.creeps) {
        for (const name in Game.creeps) {
            const creep = Game.creeps[name];
            const mem = creep && creep.memory;
            if (!mem || mem.role !== 'remoteHauler' || (creep && creep.spawning)) continue;
            if (remoteRoomOf(mem) === room) live++;
        }
    }
    return live / planned;
}

function windowStats(room) {
    const rec = bag().rooms[room];
    if (!rec) return null;
    let cpu = 0;
    let n = 0;
    let energy = 0;
    let energyIn = 0;
    let spawn = 0;
    let haul = 0;
    let defense = 0;
    let delivered = 0;
    let decay = 0;
    let decayN = 0;
    let eN = 0;
    const buckets = rec.buckets;
    for (let i = 0; i < buckets.length; i++) {
        const item = buckets[i];
        cpu += item.cpu * item.n;
        n += item.n;
        if (item.energy != null) {
            energy += item.energy * item.n;
            const inn = item.energyIn != null
                ? item.energyIn
                : item.energy + (item.spawn || 0) + (item.haul || 0) + (item.defense || 0);
            energyIn += inn * item.n;
            spawn += (item.spawn || 0) * item.n;
            haul += (item.haul || 0) * item.n;
            defense += (item.defense || 0) * item.n;
            delivered += (item.delivered || 0) * item.n;
            if (item.decay != null) {
                decay += item.decay * item.n;
                decayN += item.n;
            }
            eN += item.n;
        }
    }
    if (rec.cur && rec.cur.n) {
        cpu += rec.cur.cpu;
        n += rec.cur.n;
    }
    if (!n) return null;
    const cpuAvg = cpu / n;
    const energyAvg = eN ? energy / eN : 0;
    return {
        room: room,
        cpu: cpuAvg,
        energy: energyAvg,
        energyIn: eN ? energyIn / eN : 0,
        spawn: eN ? spawn / eN : 0,
        haul: eN ? haul / eN : 0,
        defense: eN ? defense / eN : 0,
        delivered: eN ? delivered / eN : 0,
        decay: decayN ? decay / decayN : 0,
        net: energyAvg,
        energyPerCpu: cpuAvg > 0.01 ? energyAvg / cpuAvg : 0,
        ticks: n,
        energyTicks: eN,
        haulRatio: haulRatioFor(room),
        badSince: rec.badSince || 0,
        badSeen: rec.badSeen || 0,
    };
}

function resetWindow(room) {
    const rec = bag().rooms[room];
    if (!rec) return;
    rec.buckets = [];
    rec.cur = emptyCur();
}

function statsFor(room) {
    const s = windowStats(room);
    if (!s) return null;
    return {
        cpu: round1(s.cpu),
        energy: round1(s.energy),
        energyPerCpu: s.cpu > 0.01 ? round1(s.energy / s.cpu) : 0,
        delivered: round1(s.delivered),
        decay: round1(s.decay),
        net: round1(s.net != null ? s.net : s.energy),
    };
}

function exitNeighborOfOwned(remoteName) {
    const owned = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < owned.length; i++) {
        const exits = (typeof roomExits === 'function' ? roomExits(owned[i]) : null)
            || (typeof Game !== 'undefined' && Game.map && Game.map.describeExits && Game.map.describeExits(owned[i]));
        if (!exits) continue;
        for (const dir in exits) {
            if (exits[dir] === remoteName) return true;
        }
    }
    return false;
}

/**
 * Pure drop pick. `rows` carry cpu, energyPerCpu, ticks, energyTicks,
 * exitNeighbor, badSince, badSeen. Returns the room to drop, or null, and the
 * badSince/badSeen updates to persist (one evaluation, not one per colony).
 */
/**
 * Absolute floor pick: the lowest-energy-per-CPU remote whose full window
 * sits under ENERGY_PER_CPU_FLOOR. Exit neighbors and keeper rooms are
 * judged the same way as every other remote. Rows flagged budgetGoverned
 * are skipped: remoteBudget is the single authority for their floor parks.
 */
function belowFloorWorst(rows, minTicks, minCpu) {
    let worst = null;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || !row.room) continue;
        // remoteBudget owns floor parks for the rooms it judges (mature
        // windows, streak and drift). Do not race it with a second authority.
        if (row.budgetGoverned) continue;
        // An immature window (hauling not caught up) is not floor evidence.
        if (row.mature === false) continue;
        if (!(row.ticks >= minTicks) || !(row.energyTicks >= minTicks)) continue;
        if (!(row.cpu >= minCpu)) continue;
        if (!(row.energyPerCpu < ENERGY_PER_CPU_FLOOR)) continue;
        if (!worst || row.energyPerCpu < worst.energyPerCpu) worst = row;
    }
    return worst;
}

function pickRemoteToDrop(rows, opts) {
    const o = opts || {};
    const now = o.now || 0;
    const ratio = o.ratio > 0 && o.ratio < 1 ? o.ratio : DEFAULT_DROP_RATIO;
    const minTicks = o.minTicks || MIN_WINDOW;
    const hysteresis = o.hysteresis || HYSTERESIS_TICKS;
    const minCpu = o.minCpu != null ? o.minCpu : MIN_CPU;
    const updates = Object.create(null);
    if (o.lastDrop && now - o.lastDrop < (o.cooldown || DROP_COOLDOWN)) {
        return {room: null, updates: updates, median: 0, cut: 0};
    }
    // The absolute floor needs no CPU pressure. It runs before the pressure
    // gate, after the same cooldown that limits every drop. Rooms that
    // remoteBudget already governs are skipped (see belowFloorWorst).
    const low = belowFloorWorst(rows, minTicks, minCpu);
    if (low) return {room: low.room, updates: updates, median: 0, cut: ENERGY_PER_CPU_FLOOR, floor: true};
    if (!o.pressure) return {room: null, updates: updates, median: 0, cut: 0};
    const scored = [];
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || !row.room) continue;
        if (!(row.ticks >= minTicks) || !(row.energyTicks >= minTicks)) continue;
        if (!(row.cpu >= minCpu)) continue;
        if (row.mature === false) continue;
        scored.push(row);
    }
    if (scored.length < (o.minRooms || MIN_ROOMS)) {
        return {room: null, updates: updates, median: 0, cut: 0};
    }
    const vals = [];
    for (let i = 0; i < scored.length; i++) vals.push(scored[i].energyPerCpu);
    vals.sort(function (a, b) { return a - b; });
    const mid = vals.length >> 1;
    const median = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
    if (!(median > 0)) return {room: null, updates: updates, median: median, cut: 0};
    const cut = median * ratio;
    let worst = null;
    for (let i = 0; i < scored.length; i++) {
        const row = scored[i];
        const under = row.energyPerCpu < cut;
        const since = under ? (row.badSince || now) : 0;
        const seen = under ? now : 0;
        updates[row.room] = {badSince: since, badSeen: seen};
        if (!under || !(since > 0) || now - since < hysteresis) continue;
        if (row.badSeen && now - row.badSeen > hysteresis) continue;
        if (!worst || row.energyPerCpu < worst.energyPerCpu) worst = row;
    }
    return {room: worst ? worst.room : null, updates: updates, median: median, cut: cut};
}

/** True once remoteBudget has run a pass: it is then the authority for floor parks. */
function budgetGoverns() {
    return typeof Memory !== 'undefined' && !!(Memory._remoteBudget && Memory._remoteBudget.tick > 0);
}

function assignedRows() {
    const rows = [];
    const seen = Object.create(null);
    const homes = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' ? ROOM_REMOTE_TARGETS : null;
    if (targets) {
        for (let i = 0; i < homes.length; i++) {
            const list = targets[homes[i]];
            if (!list) continue;
            for (let j = 0; j < list.length; j++) {
                const name = list[j] && list[j].room;
                if (!name || seen[name]) continue;
                seen[name] = 1;
                const stat = windowStats(name);
                if (!stat) continue;
                stat.exitNeighbor = exitNeighborOfOwned(name);
                stat.budgetGoverned = budgetGoverns();
                stat.mature = windowIsMature(stat);
                rows.push(stat);
            }
        }
    }
    return rows;
}

function applyUpdates(updates) {
    const rooms = bag().rooms;
    for (const name in updates) {
        const rec = rooms[name];
        if (!rec) continue;
        rec.badSince = updates[name].badSince;
        rec.badSeen = updates[name].badSeen;
    }
}

function ownerOf(remoteName) {
    const homes = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' ? ROOM_REMOTE_TARGETS : null;
    if (!targets) return null;
    for (let i = 0; i < homes.length; i++) {
        const list = targets[homes[i]];
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
            if (list[j] && list[j].room === remoteName) return homes[i];
        }
    }
    return null;
}

function applyDrop(roomName, floor) {
    if (typeof Memory !== 'undefined') {
        if (!Memory._cpuDrop) Memory._cpuDrop = {};
        const prev = Memory._cpuDrop[roomName];
        const since = cpuDropSince(prev) || Game.time;
        writeCpuDrop(roomName, Game.time + HOLD_TICKS, since, floor || cpuDropFloor(prev));
    }
    // A floor drop judged the old window; start fresh so the remote is not
    // dropped again from stale samples the moment the hold ends.
    if (floor) resetWindow(roomName);
    const owner = ownerOf(roomName);
    if (owner) {
        try {
            require('remoteMining').dropRemoteFromColony(owner, roomName, 'cpuFloor');
        } catch (e) { /* spawn module still booting */
        }
    }
    bag().lastDrop = Game.time;
    return true;
}

function decisionThisTick() {
    const b = bag();
    if (b.dropTick === Game.time) return b.decision;
    b.dropTick = Game.time;
    const decision = pickRemoteToDrop(assignedRows(), {
        pressure: pressureNow(b),
        ratio: dropRatio(),
        now: Game.time,
        lastDrop: b.lastDrop,
    });
    applyUpdates(decision.updates);
    b.decision = decision;
    return decision;
}

function underPressure() {
    return pressureNow(bag());
}

function maybeDropOne(colonyName) {
    if (!colonyName || typeof Game === 'undefined') return null;
    if (!cadenceDue(colonyName)) return null;
    const decision = decisionThisTick();
    if (!decision || !decision.room || decision.applied) return null;
    if (ownerOf(decision.room) !== colonyName) return null;
    decision.applied = true;
    return applyDrop(decision.room, !!decision.floor) ? decision.room : null;
}

function cpuDropActive(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._cpuDrop) return false;
    const until = cpuDropUntil(Memory._cpuDrop[roomName]);
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    return until > now;
}

if (typeof global !== 'undefined') {
    global.noteRemoteCreepCpu = noteRemoteCreepCpu;
    global.noteRemoteSpawn = noteRemoteSpawn;
    global.noteRemoteDelivery = noteRemoteDelivery;
}

module.exports = {
    noteRemoteCreepCpu,
    noteRemoteSpawn,
    unstaffedSpawnCount,
    noteRemoteDelivery,
    measureHaulerDelivery,
    rebuildSpawnLedger,
    spawnLifeTicks,
    amortizedPerTick,
    remoteNet,
    droppedDecay,
    activeSpawnPerTick,
    foldTick,
    statsFor,
    roleStatsFor,
    windowStats,
    resetWindow,
    costKind,
    remoteRoomOf,
    cpuUnderPressure,
    typicalCpu,
    pressureNow,
    refreshHolds,
    cpuDropUntil,
    pickRemoteToDrop,
    roomPhase,
    cadenceDue,
    maybeDropOne,
    underPressure,
    cpuDropActive,
    exitNeighborOfOwned,
    PRESSURE_RATIO,
    PRESSURE_BUCKET,
    PRESSURE_CLEAR_BUCKET,
    HOLD_TICKS,
    MAX_HOLD_AGE,
    CALM_TICKS,
    DEFAULT_DROP_RATIO,
    MIN_WINDOW,
    HYSTERESIS_TICKS,
    DROP_COOLDOWN,
    ENERGY_PER_CPU_FLOOR,
    ENERGY_PER_CPU_RESTORE,
    belowFloorWorst,
    preloadDeps,
};
