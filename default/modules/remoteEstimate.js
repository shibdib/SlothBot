/*
 * Pre-harvest remote value. Expected net energy per CPU before a harvester
 * is spawned. Cached on the heap and refreshed on the budget / prune
 * cadence, never per creep tick.
 *
 * Gross energy is source count × regen (reserved 3000, unreserved 1500,
 * keeper 4000) × harvester uptime, plus keeper tombstone credit.
 * Costs are spawn energy for harvesters, haulers, reservers, and SK
 * guards amortized over creep life; road and container upkeep; and a
 * small invader / keeper loss line. CPU is planned creep count times
 * per-role CPU (conservative defaults, replaced if noteRoleCpu has a
 * sample) plus a hop pathing term. Live windowStats blend in as they
 * fill, so a full window is measured room CPU and net, not the estimate.
 *
 * Hauler count is the staffing that maximizes energy per CPU, not the
 * convoy that covers every tick of regen. A second hauler that spends
 * more CPU than it returns is not planned.
 *
 * Live windowStats blend in as they fill: weight = energyTicks / 1500.
 * A full window is measured data. The energy-per-CPU floor (1.5) and
 * restore line (2.0) live on remoteCpu; this module only produces the
 * number those gates read.
 *
 * A parked remote (Memory._netPark hold that is not an armed probe) keeps
 * accumulating a residual window: tiny CPU, leftover decay, huge negative
 * epc. That residual is not evidence, so forRemote ignores any stat passed
 * for a parked room and leaves bNet / bCpu / bEpc on the pre-harvest
 * estimate. The decayed actual/estimate correction that re-admits such a
 * room is applied by remoteBudget on top of this unblended estimate.
 * A parked normal (non-keeper) remote is scored as reserved here, in
 * inputsOf, so every caller shares one cache key for it. The reserved
 * assumption is bounded by remoteBudget: once the probe arms, the estimate
 * reverts to the actual reservation state and the trial is judged on real data.
 *
 * The cache key is derived from the estimator's inputs: every field that
 * inputsOf returns and the role-CPU values staffScore reads. Any change to
 * that key is a miss, even inside EST_TTL, so the heavy path runs. The live
 * window is keyed only by the fields blend() reads, and a window-only change
 * reblends without the heavy path. The heavy path also runs at least every
 * EST_TTL ticks per remote. Segment 30 reads statsFor, which never recomputes.
 */

const LIFE = typeof CREEP_LIFE_TIME === 'number' && CREEP_LIFE_TIME > 0 ? CREEP_LIFE_TIME : 1500;
const REGEN = typeof ENERGY_REGEN_TIME === 'number' && ENERGY_REGEN_TIME > 0 ? ENERGY_REGEN_TIME : 300;
const CAP_RES = typeof SOURCE_ENERGY_CAPACITY === 'number' ? SOURCE_ENERGY_CAPACITY : 3000;
const CAP_NEUT = typeof SOURCE_ENERGY_NEUTRAL_CAPACITY === 'number' ? SOURCE_ENERGY_NEUTRAL_CAPACITY : 1500;
const CAP_KEEP = typeof SOURCE_ENERGY_KEEPER_CAPACITY === 'number' ? SOURCE_ENERGY_KEEPER_CAPACITY : 4000;
const CARRY_E = typeof CARRY_CAPACITY === 'number' ? CARRY_CAPACITY : 50;
const MIN_SAMPLE = 1500;
// Selection and prune recompute on this cadence, not every spawn/prune tick.
const EST_TTL = 250;

const HARVESTER_E = 0.85;
const CLAIM_COST = 600;
const MOVE_COST = 50;
const CARRY_COST = 50;
const SK_TOMB = 8;
const SK_HAUL_PREMIUM = 1.2;
const SK_GUARD_COST = 4410;
const SK_GUARD_PARTS = 50;
const SK_UPTIME = 0.85;
const SPAWN_LEAD = 50;
const HAUL_OVERHEAD = 6;
const UPTIME_FLOOR = 0.7;
const ROAD_E = 0.002;
const TILES_PER_HOP = 50;
const CONTAINER_E = 0.1;
const INVADER_BASE = 0.2;
const INVADER_RESERVED = 0.25;
const INVADER_THREAT = 0.5;
const KEEPER_LOSS = 0.4;
const PATH_CPU = 0.03;
const MAX_HAULERS = 6;
// Same ratio remoteBudget uses to decide a live window is mature enough to blend.
const MATURE_HAUL_RATIO = 0.8;

// Same floor remoteCpu owns. Fallback matches remoteCpu's value.
let ENERGY_PER_CPU_FLOOR_EST = 1.5;
try {
    const cpuFloorEst = require('remoteCpu');
    ENERGY_PER_CPU_FLOOR_EST = cpuFloorEst.ENERGY_PER_CPU_FLOOR;
} catch (e) { /* node test harness: remoteCpu is not resolvable by name */
}

const ROLE_CPU = {
    remoteHarvester: 0.4,
    remoteHauler: 0.55,
    reserver: 0.25,
    remoteBuilder: 0.12,
    SKAttacker: 1.0,
};

function bag() {
    if (!global._remoteEst) {
        global._remoteEst = {tick: -1, rooms: Object.create(null), role: Object.create(null), heavy: 0};
    }
    return global._remoteEst;
}

function heavyCount() {
    return bag().heavy || 0;
}

/** Drop a cached row so the next forRemote rebuilds it (add / drop / hostile). */
function invalidate(remoteName) {
    if (!remoteName) return;
    delete bag().rooms[remoteName];
}

function roleCpu(role, keeper) {
    // TODO(SK-3): skThreat.skRoleCpu is the measured keeper-role CPU once
    // SK-3 merges. null falls through to ROLE_CPU / noteRoleCpu.
    if (keeper) {
        try {
            const threat = require('skThreat');
            if (threat && typeof threat.skRoleCpu === 'function') {
                const n = threat.skRoleCpu(role);
                if (n != null && n > 0.05) return n;
            }
        } catch (e) { /* SK-3 not merged */
        }
    }
    const live = bag().role[role];
    if (live > 0.05) return live;
    return ROLE_CPU[role] || 0.4;
}

function sourceCap(keeper, reserved) {
    if (keeper) return CAP_KEEP;
    return reserved ? CAP_RES : CAP_NEUT;
}

function uptime(walk, keeper) {
    const travel = walk > 0 ? walk : TILES_PER_HOP;
    let u = (LIFE - travel - SPAWN_LEAD) / LIFE;
    if (u < UPTIME_FLOOR) u = UPTIME_FLOOR;
    if (u > 1) u = 1;
    if (keeper) u *= SK_UPTIME;
    return u;
}

function maxCarry(level, roads, energy) {
    const work = (level || 0) >= 7 ? 1 : 0;
    const moveRatio = roads ? 0.5 : 1;
    const maxNonMove = Math.floor(50 / (1 + moveRatio));
    let carry = Math.max(1, maxNonMove - work);
    if (energy > 0) {
        const part = 50 + 50 * moveRatio;
        const workCost = work * 100;
        while (carry > 1 && workCost + carry * part + Math.ceil((carry + work) * moveRatio) * 50 > energy) {
            carry--;
        }
        const cap = Math.max(1, Math.floor((energy - workCost) / (50 + 50 * moveRatio)));
        if (cap < carry) carry = Math.max(1, cap);
    }
    return carry;
}

function coverHaulers(rate, walk, roads, keeper, carryParts, sources) {
    if (!(rate > 0) || !(walk > 0) || !(carryParts > 0)) return 1;
    const buffer = (roads ? 1.25 : 1.4) + (keeper ? 0.15 : 0);
    const need = rate * walk * 2 * buffer;
    const each = carryParts * CARRY_E;
    if (!(each > 0)) return 1;
    const nSources = sources > 0 ? sources : 1;
    // MAX_HAULERS is a per-source ceiling; the fleet serves every source.
    return Math.max(1, Math.min(MAX_HAULERS * nSources, Math.ceil(need / each)));
}

function invaderLoss(threat, keeper, reserved) {
    if (keeper) return KEEPER_LOSS;
    let n = reserved ? INVADER_RESERVED : INVADER_BASE;
    if (threat > 0) n += Math.min(2, +threat || 0) * INVADER_THREAT;
    return n;
}

function guardCost(walk) {
    const spawnTicks = SK_GUARD_PARTS * 3;
    const travel = walk > 0 ? walk : TILES_PER_HOP;
    const lifeMod = LIFE / Math.max(300, LIFE - travel - spawnTicks);
    return (SK_GUARD_COST / LIFE) * lifeMod;
}

function reserverE(level, bodies) {
    if (!(level >= 4)) return 0;
    const claim = level >= 7 ? 3 : 2;
    const n = bodies > 1 ? bodies : 1;
    return n * claim * (CLAIM_COST + MOVE_COST) / 600;
}

function haulerE(carryParts, roads) {
    const parts = carryParts > 0 ? carryParts : 1;
    const moves = roads ? Math.ceil(parts / 2) : parts;
    return (parts * CARRY_COST + moves * MOVE_COST) / LIFE;
}

function staffScore(haulers, p) {
    const trip = (p.walk > 0 ? p.walk : TILES_PER_HOP) * 2 + HAUL_OVERHEAD;
    const haulCap = haulers * p.carryParts * CARRY_E / trip;
    const delivered = Math.min(p.produced, haulCap);
    const haulE = haulers * haulerE(p.carryParts, p.roads) * (p.keeper ? SK_HAUL_PREMIUM : 1);
    const spawnE = p.harvesters * HARVESTER_E + (p.reserver ? reserverE(p.level, p.reserverBodies) : 0) + (p.keeper ? guardCost(p.walk) : 0);
    const net = delivered - spawnE - haulE - p.road - p.container - p.invader;
    const keeper = !!p.keeper;
    const cpu = p.harvesters * roleCpu('remoteHarvester', keeper)
        + haulers * (roleCpu('remoteHauler', keeper) + p.hops * PATH_CPU)
        + (keeper ? roleCpu('SKAttacker', true) : (p.reserver ? roleCpu('reserver', false) * (p.reserverBodies > 1 ? p.reserverBodies : 1) : 0))
        + roleCpu('remoteBuilder', keeper);
    const epc = cpu > 0.01 ? net / cpu : 0;
    return {haulers: haulers, delivered: delivered, net: net, cpu: cpu, epc: epc, spawn: spawnE, haul: haulE};
}

/**
 * Pure estimate. `p` is {sources, keeper, reserved, hops, walk, roads,
 * level, energy, threat}. Missing fields get safe defaults.
 */
function estimate(p) {
    const o = p || {};
    const sources = o.sources > 0 ? o.sources : 1;
    const keeper = !!o.keeper;
    const reserved = !keeper && !!o.reserved;
    const hops = o.hops > 0 ? o.hops : 1;
    const walk = o.walk > 0 ? o.walk : hops * TILES_PER_HOP;
    const roads = !!o.roads;
    const level = o.level || 0;
    const energy = o.energy || 0;
    const each = sourceCap(keeper, reserved) / REGEN;
    const produced = sources * each * uptime(walk, keeper) + (keeper ? SK_TOMB : 0);
    const carryParts = maxCarry(level, roads, energy);
    const rateEach = each + (keeper ? SK_TOMB / sources : 0);
    const cover = coverHaulers(sources * rateEach, walk, roads, keeper, carryParts, sources);
    const road = ROAD_E * Math.max(1, hops) * TILES_PER_HOP * (sources >= 2 ? 0.75 : 1);
    const container = CONTAINER_E * sources;
    const invader = invaderLoss(o.threat, keeper, reserved);
    const reserver = !keeper && reserved && level >= 4;
    const reserverBodies = reserver ? (o.reserverBodies > 1 ? 2 : 1) : 0;
    const base = {
        produced: produced,
        harvesters: sources,
        reserver: reserver,
        reserverBodies: reserverBodies,
        keeper: keeper,
        walk: walk,
        hops: hops,
        roads: roads,
        level: level,
        carryParts: carryParts,
        road: road,
        container: container,
        invader: invader,
    };
    let best = staffScore(1, base);
    const maxH = Math.max(1, Math.min(MAX_HAULERS, cover));
    for (let n = 2; n <= maxH; n++) {
        const row = staffScore(n, base);
        if (row.epc > best.epc) best = row;
    }
    const gross = sources * each + (keeper ? SK_TOMB : 0);
    return {
        sources: sources,
        keeper: keeper ? 1 : 0,
        reserved: reserved ? 1 : 0,
        hops: hops,
        walk: walk,
        haulers: best.haulers,
        harvesters: sources,
        reserverBodies: reserverBodies,
        gross: gross,
        produced: best.delivered,
        spawn: best.spawn,
        haul: best.haul,
        defense: keeper ? guardCost(walk) : 0,
        road: road,
        container: container,
        invader: invader,
        net: best.net,
        cpu: best.cpu,
        epc: best.epc,
    };
}

/**
 * True when a FULL live window is measured bad: net <= 0, or energy per CPU
 * under the floor. Measured evidence only. Never reads the estimate, so a
 * cached optimistic figure cannot hide observed zero or losing income.
 *
 * A full window of ticks with net <= 0 is bad even when energyTicks is short:
 * a staffed remote that delivers nothing never accumulates energyTicks, and
 * waiting for them would let the optimistic estimate hide zero income. This
 * net test reads the raw window, so dead rooms (no harvester, no haulRatio
 * maturity) are still judged. The energy-per-CPU test is a performance verdict
 * and reads only a mature window (windowMature). When remoteName is given, a
 * parked residual window (hold that is not an armed probe) is not evidence and
 * returns false; a staffed room is never suppressed.
 */
function measuredBad(stat, remoteName) {
    if (!stat) return false;
    if (!(stat.ticks >= MIN_SAMPLE)) return false;
    if (remoteName && residualParked(remoteName)) return false;
    // Net is judged only once hauling is measurable (haulRatio not null).
    if ((+stat.net || 0) <= 0) return stat.haulRatio !== null;
    const live = windowMature(stat) ? stat : null;
    if (!live) return false;
    if (!(live.energyTicks >= MIN_SAMPLE)) return false;
    return (live.cpu > 0.01) && (+live.energyPerCpu || 0) < ENERGY_PER_CPU_FLOOR_EST;
}

/**
 * Named verdict for the energy-per-CPU floor: {ok, reason}. reason is null
 * when ok. One place owns the line so callers cannot reject silently.
 */
function floorVerdict(epc) {
    // A non-finite epc has no number to judge; it must not pass the floor.
    if (!(epc >= ENERGY_PER_CPU_FLOOR_EST)) return {ok: false, reason: 'epc'};
    return {ok: true, reason: null};
}

function round1(v) {
    return Math.round((+v || 0) * 10) / 10;
}

/**
 * Blend a live window into the estimate. weight = energyTicks / MIN_SAMPLE,
 * capped at 1. No window, or a short one, stays on the estimate.
 */
function blend(est, stat) {
    const e = est || {};
    if (!stat || !(stat.energyTicks > 0) || !(stat.ticks > 0)) {
        return {
            net: +e.net || 0,
            cpu: +e.cpu || 0,
            epc: +e.epc || 0,
            w: 0,
            measured: false,
        };
    }
    const w = Math.min(1, stat.energyTicks / MIN_SAMPLE);
    const net = w * (+stat.net || 0) + (1 - w) * (+e.net || 0);
    const cpu = w * (stat.cpu > 0 ? stat.cpu : (+e.cpu || 0)) + (1 - w) * (+e.cpu || 0);
    return {
        net: net,
        cpu: cpu,
        epc: cpu > 0.01 ? net / cpu : 0,
        w: w,
        measured: w >= 1,
    };
}

function isKeeperName(name) {
    if (!name) return false;
    try {
        const mining = require('remoteMining');
        if (mining.isKeeperYieldRoom(name)) return true;
    } catch (e) { /* optional */
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[name];
    if (intel && intel.sk) return true;
    return !!(global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(name));
}

function hopsOf(colonyName, remoteName) {
    if (!colonyName || !remoteName) return 1;
    try {
        const hops = require('remoteMining').skRouteHops(colonyName, remoteName);
        if (hops > 0) return hops;
    } catch (e) { /* optional */
    }
    if (typeof Game !== 'undefined' && Game.map && Game.map.getRoomLinearDistance) {
        const n = Game.map.getRoomLinearDistance(colonyName, remoteName);
        if (n > 0) return n;
    }
    return 1;
}

function walkOf(colonyName, remoteName, score) {
    try {
        const n = require('remoteMining').haulWalkTicks(colonyName, remoteName, score);
        if (n > 0) return n;
    } catch (e) { /* optional */
    }
    return hopsOf(colonyName, remoteName) * TILES_PER_HOP;
}

function roadsOf(colonyName, remoteName) {
    try {
        return !!require('bodyHelpers').routeHasBuiltRoads(colonyName, remoteName);
    } catch (e) {
        const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
        return !!(intel && intel.roadsBuilt);
    }
}

/** One lair is the mineral. Cap at 3 energy sources. */
function sourcesFromLairs(n) {
    return Math.min(3, Math.max(1, n - 1));
}

/** Keeper rooms: lairs minus 1, else 3 for the ring. */
function defaultKeeperSources(remoteName) {
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (intel) {
        if (intel.skLairs > 0) return sourcesFromLairs(intel.skLairs);
        const pts = intel.skDangerPoints;
        if (pts && pts.length) return sourcesFromLairs(pts.length);
    }
    return 3;
}

function sourceCount(remoteName, fallback) {
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (intel && intel.sources > 0) return intel.sources;
    if (intel && intel.remoteSourceData && intel.remoteSourceData.length) return intel.remoteSourceData.length;
    if (fallback > 0) return fallback;
    if (isKeeperName(remoteName)) return defaultKeeperSources(remoteName);
    return 1;
}

function reserverBodiesOf(remoteName, level, keeper) {
    if (keeper || !(level >= 4)) return 1;
    try {
        return require('remoteMining').reserverBodiesWanted(remoteName, level >= 7 ? 3 : 2) || 1;
    } catch (e) {
        return 1;
    }
}

function inputsOf(colonyRoom, remoteName, opts) {
    const o = opts || {};
    const colonyName = colonyRoom && colonyRoom.name;
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    const keeper = o.keeper != null ? !!o.keeper : isKeeperName(remoteName);
    const level = (colonyRoom && (colonyRoom.level || (colonyRoom.controller && colonyRoom.controller.level))) || 0;
    const ownReserved = !keeper && !!(intel && intel.reservation === (typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : ''));
    const reserved = o.reserved != null
        ? !!o.reserved
        : (ownReserved || (!keeper && residualParked(remoteName)));
    return {
        sources: o.sources > 0 ? o.sources : sourceCount(remoteName, o.sources),
        keeper: keeper,
        reserved: reserved,
        hops: o.hops > 0 ? o.hops : hopsOf(colonyName, remoteName),
        walk: o.walk > 0 ? o.walk : walkOf(colonyName, remoteName, o.score),
        roads: o.roads != null ? !!o.roads : roadsOf(colonyName, remoteName),
        level: level,
        energy: (colonyRoom && colonyRoom.energyCapacityAvailable) || 0,
        threat: (intel && intel.threatLevel) || 0,
        reserverBodies: o.reserverBodies != null ? o.reserverBodies : reserverBodiesOf(remoteName, level, keeper),
    };
}

function cachePut(remoteName, row) {
    if (!remoteName || !row) return row;
    bag().rooms[remoteName] = row;
    return row;
}

/**
 * True while the remote holds a Memory._netPark hold that is not an armed
 * probe. An armed probe (reset set, probe due) is staffed on trial and its
 * live window counts again.
 */
function residualParked(remoteName) {
    if (!remoteName || typeof Memory === 'undefined' || !Memory._netPark) return false;
    const hold = Memory._netPark[remoteName];
    if (!hold) return false;
    if (typeof hold !== 'object') return true;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    return !(hold.reset && hold.probe <= now);
}

/**
 * A live window is evidence for the blend only once hauling has caught up.
 * A null haulRatio (published, but no planned haulers) is immature. A stat
 * that does not carry the field at all (undefined) comes from a caller that
 * does not report maturity and is not gated. remoteCpu.windowStats always
 * publishes the field.
 */
function windowMature(stat) {
    if (!stat) return false;
    if (stat.haulRatio == null) return true;
    return stat.haulRatio >= MATURE_HAUL_RATIO;
}


/** Window fields blend() reads. Nothing else in the window is keyed. */
const WINDOW_FIELDS = ['energyTicks', 'ticks', 'net', 'cpu'];

/** Every field of the object, sorted by name. One serializer for every key. */
function keyOf(obj) {
    const o = obj || {};
    const names = Object.keys(o).sort();
    let s = '';
    for (let i = 0; i < names.length; i++) {
        const v = o[names[i]];
        s += names[i] + '=' + (v === undefined ? '' : String(v)) + ';';
    }
    return s;
}


/** Role CPU values that staffScore reads through roleCpu(). */
function roleCpuSnapshot() {
    const out = {};
    const roles = Object.keys(ROLE_CPU);
    for (let i = 0; i < roles.length; i++) out['cpu.' + roles[i]] = roleCpu(roles[i]);
    return out;
}

/**
 * Cache key for the heavy estimate: every estimate() input from inputsOf,
 * plus the role-CPU values staffScore reads. Any change is a miss.
 */
function estimateKey(input) {
    return keyOf(Object.assign({}, input, roleCpuSnapshot()));
}

/**
 * A fresh blended view of a cached estimate row. The cached row is never
 * mutated, so it holds no window state. stat must already be mature (or
 * null). The view is remembered for statsFor.
 */
function windowKey(stat) {
    if (!stat) return '';
    const picked = {};
    for (let i = 0; i < WINDOW_FIELDS.length; i++) picked[WINDOW_FIELDS[i]] = stat[WINDOW_FIELDS[i]];
    return keyOf(picked);
}

function blendInto(row, stat) {
    if (!row || !stat) return row;
    const b = blend(row, stat);
    row.bNet = b.net;
    row.bCpu = b.cpu;
    row.bEpc = b.epc;
    row.w = b.w;
    return row;
}

function clearBlend(row) {
    if (!row) return row;
    row.bNet = row.net;
    row.bCpu = row.cpu;
    row.bEpc = row.epc;
    row.w = 0;
    return row;
}

/**
 * Estimate plus optional live blend for one remote. The heap cache holds the
 * window-independent estimate only, keyed by remote name. Inputs are gathered
 * on every call; the cache hits only when the derived estimate key is
 * unchanged. A key change runs the heavy path even inside EST_TTL. The heavy
 * path also runs once EST_TTL has passed, or when force / invalidate says the
 * world changed. The return value is a fresh view: the live window is blended
 * in only when windowMature(stat) holds and the room is not parked. Safe to
 * call from prune / budget / ingest, not from creep roles.
 */
function forRemote(colonyRoom, remoteName, opts) {
    if (!remoteName) return null;
    const o = opts || {};
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const prev = bag().rooms[remoteName];
    // A parked room's residual window is not blended in.
    const parked = residualParked(remoteName);
    const stat = parked || !windowMature(o.stat) ? null : o.stat;
    const wkey = windowKey(stat);
    // A parked room that already holds a fresh row reuses it; the residual
    // window stays unblended.
    if (parked && prev && !o.force && now >= prev.tick && now - prev.tick < EST_TTL) {
        if (prev.wkey === wkey) return prev;
        prev.wkey = wkey;
        return clearBlend(prev);
    }
    const input = inputsOf(colonyRoom, remoteName, o);
    const key = estimateKey(input);
    // A row stamped after `now` (clock rewind, harness reset, or a reused heap)
    // has no valid age. It is treated as due, not as fresh for EST_TTL ticks.
    const due = !prev || !!o.force || now < prev.tick || now - prev.tick >= EST_TTL;
    if (!due && prev.key === key) {
        if (prev.wkey === wkey) return prev;
        prev.wkey = wkey;
        return stat ? blendInto(prev, stat) : clearBlend(prev);
    }
    bag().heavy = (bag().heavy || 0) + 1;
    const est = estimate(input);
    est.key = key;
    est.wkey = wkey;
    est.tick = now;
    est.room = remoteName;
    const b = blend(est, stat);
    est.bNet = b.net;
    est.bCpu = b.cpu;
    est.bEpc = b.epc;
    est.w = b.w;
    return cachePut(remoteName, est);
}

function cached(remoteName) {
    if (!remoteName) return null;
    return bag().rooms[remoteName] || null;
}

/**
 * Planned hauler count for one remote, from the same cached estimate that
 * judges it. 0 when there is no estimate, so callers can skip the clamp.
 */
function plannedHaulers(colonyRoom, remoteName) {
    if (!remoteName) return 0;
    const row = forRemote(colonyRoom, remoteName);
    return row && row.haulers > 0 ? row.haulers : 0;
}

/** Compact numbers for segment 30. Heap read only (last view); never recomputes. */
function statsFor(remoteName) {
    const row = cached(remoteName);
    if (!row) return null;
    return {
        estNet: round1(row.bNet != null ? row.bNet : row.net),
        estCpu: round1(row.bCpu != null ? row.bCpu : row.cpu),
        estEpc: round1(row.bEpc != null ? row.bEpc : row.epc),
        // Planned hauler count, to compare against staffed haulers per remote.
        estHaulers: row.haulers > 0 ? row.haulers : 0,
    };
}

/** Note live per-role CPU from a budget-cadence walk. Not a creep hot path. */
function noteRoleCpu(role, spent, n) {
    if (!ROLE_CPU[role] || !(spent > 0) || !(n > 0)) return;
    const avg = spent / n;
    if (!(avg > 0.05) || avg > 8) return;
    const prev = bag().role[role];
    bag().role[role] = prev > 0 ? prev * 0.7 + avg * 0.3 : avg;
}

module.exports = {
    MIN_SAMPLE: MIN_SAMPLE,
    EST_TTL: EST_TTL,
    ROLE_CPU: ROLE_CPU,
    PATH_CPU: PATH_CPU,
    MAX_HAULERS: MAX_HAULERS,
    estimate: estimate,
    blend: blend,
    measuredBad: measuredBad,
    estimateKey: estimateKey,
    forRemote: forRemote,
    cached: cached,
    plannedHaulers: plannedHaulers,
    statsFor: statsFor,
    invalidate: invalidate,
    heavyCount: heavyCount,
    residualParked: residualParked,
    roleCpu: roleCpu,
    noteRoleCpu: noteRoleCpu,
    coverHaulers: coverHaulers,
    windowMature: windowMature,
    MATURE_HAUL_RATIO: MATURE_HAUL_RATIO,
    uptime: uptime,
    defaultKeeperSources: defaultKeeperSources,
    sourceCount: sourceCount,
    floorVerdict: floorVerdict,
};
