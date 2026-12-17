/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Shared remote mining route cache, scoring, and discovery helpers.
 */

const {getRoute, nativeFindRoute} = require('pathRoute');
const {ENERGY_ACCRUAL_FLOOR, usableEnergyState} = require('spawnFlow');
const skThreat = require('skThreat');

function eachLiveCreep(fn) {
    const list = typeof global !== 'undefined' && global.world && global.world.allCreeps;
    if (list) {
        for (let i = 0; i < list.length; i++) fn(list[i]);
        return;
    }
    if (typeof Game === 'undefined' || !Game.creeps) return;
    for (const name in Game.creeps) fn(Game.creeps[name]);
}

const MINING_ROUTE_TTL = 1500;
const DEFAULT_ROUTE_MAX = 3;
const DEFAULT_PROBE_MAX = 8;
const DEFAULT_PROBE_BUDGET = 1; // empire-wide Game.map.findRoute calls per tick
const DEFAULT_LINEAR_MAX = 4;
const DEFAULT_SCORE_ROUTE_MULT = 20;
const DEFAULT_SCORE_ROUTE_BASE = 12;
const DEFAULT_SWAMP_PENALTY = 8;
const DEFAULT_REFRESH_STAGGER = 150;
const SCORE_BORDERLINE_MARGIN = 15;

// Keeper haul credit. Selection economics live in remoteEstimate (epc,
// SK_UPTIME, KEEPER_LOSS, guard cost). Tombstone credit is the ~2400 energy
// a keeper drops every 300 ticks, split across sources for hauler sizing.
const SK_TOMBSTONE_E_PER_TICK = 8;
const SK_MAX_ROUTE_HOPS = 2;
const SK_HAULER_PREMIUM = 1.2;
const SK_STICKY_MULT = 1.1;
const SK_GUARD_ATTACK = 17;
const SK_GUARD_RANGED = 2;
const SK_GUARD_HEAL = 6;
const SK_GUARD_MOVE = 25;
const SK_GUARD_BODY_PARTS = SK_GUARD_ATTACK + SK_GUARD_RANGED + SK_GUARD_HEAL + SK_GUARD_MOVE;
const SK_SPOOK_RANGE = 4;
const SK_SPOOK_SPAWN = 13;
const SK_SPOOK_FLEE = 14;
// A walk into an SK room is a few room-widths. A camped guard's age (~950)
// is not travel; using it as the lead made every TTL look expired.
const SK_TRAVEL_MAX = 300;
const SK_REPLACE_MARGIN = 40;
const SK_RETREAT_FRACTION = 1 / 3;

// Global live findRoute budget (Game.map.findRoute is very expensive).
let probeBudgetTick = -1;
let probesRemaining = 0;

function resetProbeBudgetIfNeeded() {
    if (probeBudgetTick === Game.time) return;
    probeBudgetTick = Game.time;
    probesRemaining = cfg('REMOTE_ROUTE_PROBE_BUDGET', DEFAULT_PROBE_BUDGET);
}

function consumeProbeBudget() {
    resetProbeBudgetIfNeeded();
    if (probesRemaining <= 0) return false;
    probesRemaining--;
    return true;
}

function cfg(name, fallback) {
    const v = global[name];
    return v !== undefined && v !== null ? v : fallback;
}

function miningRouteTTL() {
    return cfg('REMOTE_MINING_ROUTE_TTL', MINING_ROUTE_TTL);
}

function estimateMiningScore(routeLen, remoteIntel) {
    const mult = cfg('REMOTE_SCORE_ROUTE_MULT', DEFAULT_SCORE_ROUTE_MULT);
    const base = cfg('REMOTE_SCORE_ROUTE_BASE', DEFAULT_SCORE_ROUTE_BASE);
    const swamp = remoteIntel && remoteIntel.swampRoom ? cfg('REMOTE_SCORE_SWAMP_PENALTY', DEFAULT_SWAMP_PENALTY) : 0;
    return routeLen * mult + base + swamp;
}

function remoteDistanceMax() {
    return cfg('REMOTE_DISTANCE_MAX', 110);
}

function remoteScorePathMult() {
    return cfg('REMOTE_SCORE_PATH_MULT', 2);
}

function getRouteEstimateScore(remoteName, colonyName) {
    const rec = getMiningRouteRecord(remoteName, colonyName);
    if (rec && rec.estimateScore) return rec.estimateScore;
    // Stale but still-known mining route: prefer over a transient failed path cache.
    const stale = getStaleMiningRouteRecord(remoteName, colonyName);
    if (stale && stale.estimateScore) return stale.estimateScore;
    const route = getMiningRouteRooms(colonyName, remoteName);
    if (!route.length) return null;
    return estimateMiningScore(route.length, INTEL[remoteName]);
}

/**
 * @param {object} [options]
 * @param {boolean} [options.allowMissingEstimate] - keep existing assignments when route
 *   estimate is temporarily unavailable (failed path cache, TTL gap).
 * @param {boolean} [options.assigned] - already on this colony's list; allow SCORE_BORDERLINE_MARGIN slack.
 */
function isRemoteSourceScoreAcceptable(colonyName, remoteName, score, options = {}) {
    if (score === undefined || score === null || score === Infinity || !isFinite(score)) return false;
    const slack = options.assigned ? SCORE_BORDERLINE_MARGIN : 0;
    if (score > remoteDistanceMax() + slack) return false;
    const estimate = getRouteEstimateScore(remoteName, colonyName);
    if (estimate === null) return !!options.allowMissingEstimate;
    return score <= estimate * remoteScorePathMult() + slack;
}

function effectiveHaulScore(colonyName, remoteName, score) {
    if (score === undefined || score === null || score === Infinity || !isFinite(score)) {
        return remoteDistanceMax();
    }
    const max = remoteDistanceMax();
    const estimate = getRouteEstimateScore(remoteName, colonyName);
    let effective = score;
    if (estimate !== null) effective = Math.min(effective, estimate * remoteScorePathMult());
    return Math.min(effective, max);
}

// Carry throughput margin. 12% sits in the 10-15% band the haul has to beat
// production by. Overhead is the ticks a trip spends that are not walking:
// step onto the pad, withdraw, step onto storage, transfer.
const HAUL_MARGIN = 1.12;
const HAUL_OVERHEAD = 6;
const HAUL_TICK_TTL = 5000;
// Keeper rooms size one fleet for the whole room. 15% covers pickup/traffic
// without the old per-source 1.55/1.27 stack that fielded a convoy per pad.
const HAUL_POOL_MARGIN = 1.15;
// Measured keeper laps are longer than 2*walk+6 (blocking, in-room pile hops).
// Fill at departure is often < 1. Size off those EMAs, then clamp to the model.
const HAUL_POOL_MEASURED_MARGIN = 1.1;
const HAUL_POOL_FILL_FLOOR = 0.6;
const HAUL_POOL_BOUND_LO = 0.75;
const HAUL_POOL_BOUND_HI = 1.5;
const HAUL_POOL_STEP_TICKS = 300;
const HAUL_POOL_EMA = 0.2;
const HAUL_POOL_HARVEST_TICKS = 50;
const poolHaul = Object.create(null);

/**
 * Ticks one step costs the body we actually spawn.
 * Off-road is 1 MOVE per non-MOVE: plain 1, road 1, swamp 5
 * (fatigue 10, one MOVE clears 2).
 * On-road is 1 MOVE per 2 non-MOVE: road 1, plain 2, swamp 10.
 * A road tile is never half a tick. Dividing a road-cost path by 2
 * under-counted every paved step.
 */
function tileMoveTicks(kind, onRoads) {
    if (kind === 'swamp') return onRoads ? 10 : 5;
    if (kind === 'road') return 1;
    return onRoads ? 2 : 1;
}

function haulTicksFromTiles(tiles, onRoads) {
    const t = tiles || {};
    return tileMoveTicks('road', !!onRoads) * (+t.road || 0)
        + tileMoveTicks('plain', !!onRoads) * (+t.plain || 0)
        + tileMoveTicks('swamp', !!onRoads) * (+t.swamp || 0);
}

function haulRoundTrip(oneWay) {
    const one = oneWay > 0 && isFinite(oneWay) ? oneWay : 0;
    return one * 2 + HAUL_OVERHEAD;
}

/** Carry energy so throughput covers `rate` after the round trip and margin. */
function carryEnergyForRate(rate, oneWay, opts) {
    const o = opts || {};
    if (!(rate > 0) || !(oneWay > 0)) return 0;
    let margin = o.margin > 0 ? o.margin : (o.pooled ? HAUL_POOL_MARGIN : HAUL_MARGIN);
    if (o.keeper && !o.pooled) margin += 0.15;
    const overhead = o.overhead != null ? o.overhead : HAUL_OVERHEAD;
    return rate * (oneWay * 2 + overhead) * margin;
}

let haulSearchTick = -1;
/** @type {Object.<string, {tick: number, ticks: number}>} */
const haulTickCache = Object.create(null);

function haulTickKey(colonyName, sourceId, onRoads) {
    return (colonyName || '') + '|' + (sourceId || '') + '|' + (onRoads ? 1 : 0);
}

function rememberHaulTicks(colonyName, sourceId, onRoads, ticks) {
    if (!colonyName || !sourceId || !(ticks > 0) || !isFinite(ticks)) return;
    haulTickCache[haulTickKey(colonyName, sourceId, !!onRoads)] = {
        tick: (typeof Game !== 'undefined' && Game.time) || 0,
        ticks: ticks,
    };
}

function cachedHaulTicks(colonyName, sourceId, onRoads) {
    if (!colonyName || !sourceId) return 0;
    const row = haulTickCache[haulTickKey(colonyName, sourceId, !!onRoads)];
    if (!row || !(row.ticks > 0)) return 0;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (row.tick + HAUL_TICK_TTL <= now) return 0;
    return row.ticks;
}

/**
 * Largest pile, then the one that vanishes first. Dropped energy decays at
 * ceil(amount/1000), so a smaller pile of the same size dies sooner.
 */
function bestEnergyPile(piles) {
    if (!piles || !piles.length) return null;
    let best = null;
    let bestAmount = -1;
    let bestTtl = Infinity;
    for (let i = 0; i < piles.length; i++) {
        const pile = piles[i];
        if (!pile || !(pile.amount > 0)) continue;
        const type = pile.resourceType;
        const energyName = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
        if (type && type !== energyName && type !== 'energy') continue;
        const decay = Math.ceil(pile.amount / 1000);
        const ttl = decay > 0 ? pile.amount / decay : pile.amount;
        if (pile.amount > bestAmount || (pile.amount === bestAmount && ttl < bestTtl)) {
            best = pile;
            bestAmount = pile.amount;
            bestTtl = ttl;
        }
    }
    return best;
}

function haulOriginPos(colonyName) {
    const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[colonyName];
    if (!room) return null;
    if (room.storage && room.storage.pos) return room.storage.pos;
    if (room.terminal && room.terminal.pos) return room.terminal.pos;
    let hub = null;
    try {
        hub = require('planDoc').getHub(room);
    } catch (e) {
        hub = room.memory && room.memory.bunkerHub;
    }
    if (hub && hub.x != null && hub.y != null) return new RoomPosition(hub.x, hub.y, colonyName);
    return new RoomPosition(25, 25, colonyName);
}

/**
 * One PathFinder search per tick, storage to source. Costs are ticks
 * (plain 1, swamp 5), not the fatigue weights that used to be divided by 2.
 * A paved body takes the tile count of that path, one tick per road tile.
 */
function noteHaulPath(colonyName, sourceId, goalPos, onRoads) {
    const paved = !!onRoads;
    const cached = cachedHaulTicks(colonyName, sourceId, paved);
    if (cached > 0) return cached;
    if (!colonyName || !sourceId || !goalPos) return 0;
    if (typeof Game === 'undefined' || haulSearchTick === Game.time) return 0;
    if (typeof PathFinder === 'undefined' || typeof PathFinder.search !== 'function') return 0;
    const origin = haulOriginPos(colonyName);
    if (!origin || typeof origin.x !== 'number') return 0;
    const cpu = Game.cpu || {};
    const used = cpu.getUsed ? cpu.getUsed() : 0;
    const tickLimit = cpu.tickLimit || 500;
    if (tickLimit - used < 50) return 0;
    haulSearchTick = Game.time;
    let result;
    try {
        result = pfSearch(origin, {pos: goalPos, range: 1}, {
            plainCost: 1,
            swampCost: 5,
            maxOps: 2000,
            maxRooms: 8,
        });
    } catch (e) {
        return 0;
    }
    if (!result || result.incomplete || !(result.cost > 0)) return 0;
    // Off-road cost is already ticks (plain 1, swamp 5). A paved haul is one
    // tick per tile of the path that avoids swamp; using the weighted cost
    // would bill those roaded swamp tiles at 5.
    const tiles = result.path && result.path.length;
    const ticks = paved && tiles > 0 ? tiles : result.cost;
    rememberHaulTicks(colonyName, sourceId, paved, ticks);
    return ticks;
}

function swampRoomsOnHaul(colonyName, destName) {
    let n = 0;
    const seen = Object.create(null);
    const consider = (name) => {
        if (!name || seen[name]) return;
        seen[name] = 1;
        const intel = typeof INTEL !== 'undefined' && INTEL[name];
        if (intel && intel.swampRoom) n++;
    };
    consider(destName);
    const rooms = getMiningRouteRooms(colonyName, destName);
    for (let i = 0; i < rooms.length; i++) consider(rooms[i]);
    return n;
}

/**
 * One-way walk ticks. The hop rank (~32) is not a path. The floor is one
 * room-width per hop, which ignores the storage-to-exit leg, the source's
 * seat in the remote, and swamp (5 ticks a tile off-road). A remembered
 * path cost wins. Until that search lands, a swamp room adds the extra
 * ticks a 1:1 body spends on swamp instead of plain.
 */
function haulWalkTicks(colonyName, destName, score, opts) {
    const o = opts || {};
    const remembered = o.ticks > 0 ? o.ticks : cachedHaulTicks(colonyName, o.sourceId, o.onRoads);
    if (remembered > 0) return remembered;
    let hops = 1;
    if (colonyName && destName) {
        hops = Game.map.getRoomLinearDistance(colonyName, destName) || 1;
        const route = getMiningRouteRooms(colonyName, destName);
        if (route && route.length) hops = Math.max(hops, route.length);
    }
    let floor = hops * 50;
    if (!o.onRoads) {
        const swamps = swampRoomsOnHaul(colonyName, destName);
        if (swamps > 0) floor += Math.min(swamps, hops + 1) * 100;
    }
    // A missing score used to become REMOTE_DISTANCE_MAX (110) and size a
    // neighbor like a 2-hop haul. The rank itself stays a floor, not the clock.
    if (!(score > 0) || !isFinite(score)) return floor;
    return Math.max(effectiveHaulScore(colonyName, destName, score) || 0, floor);
}

/** A colony counts as having its own storage only when that storage is ours. */
function colonyHasOwnStorage(colonyRoom) {
    return !!(colonyRoom && colonyRoom.storage && colonyRoom.storage.my);
}

/**
 * A colony with no storage of its own yet keeps one remote room (REMOTE_MAX_ROOMS_LOW).
 * Exit neighbors do not bypass this cap; the cap lifts when its storage exists.
 */
function maxRemoteRoomsForColony(colonyRoom) {
    const level = colonyRoom.level || 0;
    let max;
    if (level >= 8) max = cfg('REMOTE_MAX_ROOMS_RCL8', 5);
    else if (level >= 7) max = cfg('REMOTE_MAX_ROOMS_RCL7', 4);
    else if (level >= 6 || colonyHasOwnStorage(colonyRoom)) max = cfg('REMOTE_MAX_ROOMS_RCL6', 2);
    else max = cfg('REMOTE_MAX_ROOMS_LOW', 1);
    return applyCpuOverageCap(colonyRoom, max);
}

/** cpuOverage ticks above room CPU share. Penalty/noRemote fire at 40/80. */
const CPU_OVERAGE_THROTTLE = 8;

function cpuOverageCount(room) {
    const n = (room && room.memory && room.memory.cpuOverage) || 0;
    return n > 40 ? 40 : n;
}

/**
 * Shrink remote staff as cpuOverage climbs, before remotePenalty/noRemote.
 * Hold 6 until 16; then 4 → 2 → 1. Skip the squeeze while the empire
 * bucket is healthy — room-share overage is not a haul emergency.
 */
function applyCpuOverageCap(room, baseCap) {
    const bucket = (typeof Game !== 'undefined' && Game.cpu && Game.cpu.bucket) || 0;
    const max = typeof BUCKET_MAX === 'number' ? BUCKET_MAX : 10000;
    if (bucket >= max * 0.8) return baseCap;
    const overage = cpuOverageCount(room);
    let cap = baseCap;
    if (overage >= 32) cap = 1;
    else if (overage >= 24) cap = 2;
    else if (overage >= 16) cap = 4;
    if (bucket >= max * 0.5 && cap < 2) cap = Math.min(baseCap, 2);
    return Math.min(baseCap, cap);
}

function cpuOverageThrottle(room) {
    return cpuOverageCount(room) >= CPU_OVERAGE_THROTTLE;
}

/** SK rooms share the colony room cap. Ranking, not a count, decides how many. */
function maxSkRoomsPerColony(colonyName) {
    const room = colonyName && Game.rooms[colonyName];
    if (!room) return 1;
    return maxRemoteRoomsForColony(room);
}

const HARVESTER_E_PER_TICK = 0.85;
const HAULER_E_PER_TICK = 1.3;
const RESERVER_ROOM_E_PER_TICK = 3.2;

/** Ticks of our reservation left. 0 if unreserved / unknown (size a 2-CLAIM filler). */
function reservationTicksLeft(roomName) {
    if (!roomName) return 0;
    const vis = Game.rooms[roomName];
    const controller = vis && vis.controller;
    if (controller) {
        // A visible unreserved controller used to fall through to
        // intel.reservationExpires. That stale high number kept spawning a
        // 1-CLAIM body, which cannot create a reservation (decay eats the +1).
        const res = controller.reservation;
        if (res && res.username === MY_USERNAME) return res.ticksToEnd || 0;
        return 0;
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel || intel.reservation !== MY_USERNAME) return 0;
    if (!intel.reservationExpires) return 0;
    return Math.max(0, intel.reservationExpires - Game.time);
}

/**
 * Minimum CLAIM parts that can hold this remote.
 * 1 CLAIM adds 1 tick and the controller decays 1, so it cannot start a
 * reservation and it cannot refill any gap after the previous body dies.
 * Overlap is spawn+80, and a 1-tile controller sets noExpireReplace so the
 * next body does not spawn until this one is dead. Either case bleeds a full
 * 5000 down to zero over a few hours while a reserver is still assigned.
 * 1 CLAIM is only safe when the route is one room and two creeps can stand.
 */
function reserverClaimFloor(colonyName, remoteName) {
    const ticks = reservationTicksLeft(remoteName);
    if (!(ticks >= 1000)) return 3;
    if (ticks < 4000) return 2;
    let hops = 1;
    if (colonyName && remoteName && colonyName !== remoteName) {
        hops = Game.map.getRoomLinearDistance(colonyName, remoteName) || 1;
        const route = getMiningRouteRooms(colonyName, remoteName);
        if (route && route.length) hops = Math.max(hops, route.length);
    }
    if (hops > 1) return 2;
    return controllerReserveSlots(remoteName) >= 2 ? 1 : 2;
}

const RESERVE_DECAY_PER_TICK = 1;
const RESERVE_HOLD_TICKS = 1000;

/** Enemy or foreign drain per tick on our reservation, from intel. */
function reserverDrainPerTick(remoteName) {
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (!intel) return 0;
    if (intel.reserveDrainPerTick > 0) return intel.reserveDrainPerTick;
    return intel.attackReservationParts > 0 ? intel.attackReservationParts * 2 : 0;
}

/**
 * True when one reserver body cannot keep this reservation up, so a second
 * concurrent CLAIM body is justified. Requires cap >= 2: never stack two CLAIM
 * creeps on a 1-tile controller. Net gain = CLAIM parts minus the controller's
 * 1/tick decay minus drain. Without drain a single body keeps climbing, so it
 * is not given a second body.
 */
function reserverNeedsSecondBody(remoteName, claimPerBody) {
    if (controllerReserveSlots(remoteName) < 2) return false;
    const claim = claimPerBody > 1 ? claimPerBody : 2;
    const life = typeof CREEP_CLAIM_LIFE_TIME === 'number' ? CREEP_CLAIM_LIFE_TIME : 600;
    const drain = reserverDrainPerTick(remoteName);
    const net = claim - RESERVE_DECAY_PER_TICK - drain;
    if (net <= 0) return true;
    if (drain <= 0) return false;
    const ticks = reservationTicksLeft(remoteName);
    if (ticks >= RESERVE_HOLD_TICKS) return false;
    // Time to reach the hold floor is longer than one CLAIM life of one body.
    return ticks + net * life < RESERVE_HOLD_TICKS;
}

/** Reserver bodies this destination should hold: one by default, two only when one cannot keep up. */
function reserverBodiesWanted(remoteName, claimPerBody) {
    const cap = controllerReserveSlots(remoteName);
    if (cap < 1) return 0;
    return reserverNeedsSecondBody(remoteName, claimPerBody) ? Math.min(2, cap) : 1;
}

const RESERVER_CAP_TTL = 200;
const reserverCapCache = Object.create(null);

/** Walkable tiles around the controller. Ignores creeps so occupancy is not the cap. */
function controllerReserveSlots(roomName) {
    if (!roomName) return 1;
    const cached = reserverCapCache[roomName];
    if (cached && cached.tick + RESERVER_CAP_TTL > Game.time) return cached.cap;

    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    const vis = Game.rooms[roomName];
    const controller = vis && vis.controller;
    if (controller && controller.pos && controller.pos.countOpenTerrainAround) {
        const cap = controller.pos.countOpenTerrainAround(false, true);
        if (intel) intel.reserverCap = cap;
        reserverCapCache[roomName] = {tick: Game.time, cap};
        return cap;
    }
    // No vision: intel is a plain read and can change between calls, so it is
    // not cached. A stale cache let a 1-tile controller look like a 2-tile one.
    return (intel && intel.reserverCap > 0) ? intel.reserverCap : 1;
}

function colonyNeedsRemoteIncome(room) {
    if (!room) return true;
    const energyState = room.energyState || 0;
    const ei = room.energyInfo;
    const spare = (ei && ei.spareIncome) || 0;
    const stressed = !!(ei && ei.flowStressed);
    return energyState < 3 || stressed || spare < ENERGY_ACCRUAL_FLOOR;
}

function roomRoadsBuiltFlag(roomName) {
    try {
        return !!require('planUtils').getRoadsBuiltFlag(roomName);
    } catch (e) {
        return !!(INTEL[roomName] && INTEL[roomName].roadsBuilt);
    }
}

function miningRouteHasRoads(colonyName, destName) {
    // Same gate as bodyHelpers.routeHasBuiltRoads: a paved remote is not a
    // roaded haul while the owned room is still below ROAD_LEVEL / storage.
    try {
        return require('bodyHelpers').routeHasBuiltRoads(colonyName, destName);
    } catch (e) {
        const rooms = getMiningRouteRooms(colonyName, destName);
        if (!rooms || !rooms.length) return false;
        const colony = Game.rooms[colonyName];
        const roadLevel = typeof ROAD_LEVEL !== 'undefined' ? ROAD_LEVEL : 4;
        if (!colony || !colony.storage
            || (colony.controller.level || colony.level || 0) < roadLevel) {
            return false;
        }
        const neighboring = (typeof roomExits === 'function' ? roomExits(colonyName) : Game.map.describeExits(colonyName)) || {};
        const neighborSet = new Set(Object.values(neighboring));
        let hop = neighborSet.has(destName) ? destName : null;
        if (!hop) {
            const idx = rooms.indexOf(colonyName);
            const next = idx >= 0 && idx < rooms.length - 1 ? rooms[idx + 1]
                : (idx < 0 ? rooms[0] : null);
            if (next && neighborSet.has(next)) hop = next;
        }
        if (!hop) return false;
        const dir = Game.map.findExit(colonyName, hop);
        if (!(dir > 0)) return false;
        const edgeTiles = colony.find(dir);
        if (!edgeTiles || !edgeTiles.length) return false;
        const edge = edgeTiles[Math.floor((edgeTiles.length - 1) / 2)];
        const gx = edge.x <= 0 ? 1 : (edge.x >= 49 ? 48 : edge.x);
        const gy = edge.y <= 0 ? 1 : (edge.y >= 49 ? 48 : edge.y);
        const goal = new RoomPosition(gx, gy, colonyName);
        const hasRoad = (pos) => !!(pos && pos.checkForRoad && pos.checkForRoad());
        let exitPaved = hasRoad(goal);
        if (!exitPaved) {
            for (let dx = -1; dx <= 1 && !exitPaved; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    const x = gx + dx;
                    const y = gy + dy;
                    if (x < 1 || x > 48 || y < 1 || y > 48) continue;
                    if (hasRoad(new RoomPosition(x, y, colonyName))) {
                        exitPaved = true;
                        break;
                    }
                }
            }
        }
        if (!exitPaved) return false;
        let hops = 0;
        for (let i = 0; i < rooms.length; i++) {
            if (rooms[i] === colonyName) continue;
            hops++;
            if (!roomRoadsBuiltFlag(rooms[i])) return false;
        }
        return hops > 0;
    }
}

/** Room-level keeper drops, split across the sources that haul them. */
function keeperTombstoneShare(remoteName) {
    if (!isSkRoomName(remoteName)) return 0;
    const sources = skSourceCount(remoteName) || 3;
    return SK_TOMBSTONE_E_PER_TICK / sources;
}

/**
 * Single source of truth for keeper-source sizing and haul rate.
 * sourceEnergy: source capacity. avoidTicks: regen window lost to keeper avoidance
 * (capped at 25% of regen). power: harvest power of the WORK fielded (omit for
 * capacity-only). tombShare: tombstone energy per tick.
 * Returns {saturationWork, maxRate, actualRate}.
 */
function keeperSourceRate(opts) {
    const o = opts || {};
    const sourceEnergy = o.sourceEnergy > 0 ? o.sourceEnergy : 0;
    const regen = ENERGY_REGEN_TIME;
    const avoid = Math.min(Math.max(0, o.avoidTicks || 0), regen * 0.25);
    const effectiveRegen = regen - avoid;
    // Game constant is 2 energy/tick per WORK. Guarded so the offline harness,
    // which does not define HARVEST_POWER, can still load and size sources.
    const perWork = typeof HARVEST_POWER === 'number' ? HARVEST_POWER : 2;
    const minSaturation = Math.ceil(sourceEnergy / (perWork * regen));
    const saturationWork = Math.max(minSaturation,
        Math.ceil(sourceEnergy / (perWork * effectiveRegen)));
    const maxRate = sourceEnergy / regen;
    const capped = o.power == null ? maxRate : Math.min(o.power, maxRate);
    const actualRate = capped + (o.tombShare || 0);
    return {saturationWork: saturationWork, maxRate: maxRate, actualRate: actualRate};
}

function sourceHarvestRate(colonyRoom, sourceEntry, planned) {
    const remoteName = sourceEntry && sourceEntry.room;
    let rate;
    if (isKeeperYieldRoom(remoteName)) {
        rate = keeperSourceRate({sourceEnergy: SOURCE_ENERGY_KEEPER_CAPACITY}).maxRate;
    }
    else {
        const level = (colonyRoom && colonyRoom.level) || 0;
        const reserved = INTEL[remoteName] && INTEL[remoteName].reservation === MY_USERNAME;
        // Worth-mining may assume RCL4+ will reserve. Live haul must use the
        // regen that is happening now, or an unreserved source fields a double fleet.
        rate = (reserved || (planned && level >= 4))
            ? SOURCE_ENERGY_CAPACITY / ENERGY_REGEN_TIME
            : SOURCE_ENERGY_NEUTRAL_CAPACITY / ENERGY_REGEN_TIME;
    }
    return rate + keeperTombstoneShare(remoteName);
}

function haulerBodyCost(carry, onRoads, work) {
    const moves = onRoads ? Math.ceil((carry + work) / 2) : (carry + work);
    return carry * BODYPART_COST[CARRY]
        + work * BODYPART_COST[WORK]
        + moves * BODYPART_COST[MOVE];
}

/**
 * Largest CARRY count this room can spawn and still move. The old RCL<6
 * level*2 cap (10 parts at RCL5) ignored energyCapacityAvailable and fielded
 * three creeps where one 24-CARRY body fits.
 */
function maxHaulerCarryParts(roomLevel, onRoads, energy) {
    const work = roomLevel >= 7 ? 1 : 0;
    const moveRatio = onRoads ? 0.5 : 1;
    const maxNonMove = Math.floor(50 / (1 + moveRatio));
    let carry = Math.max(1, maxNonMove - work);
    if (energy > 0) {
        while (carry > 1 && haulerBodyCost(carry, !!onRoads, work) > energy) carry--;
    }
    return carry;
}

function haulerUpkeepPerTick(carryParts, onRoads, work) {
    return haulerBodyCost(carryParts, onRoads, work) / CREEP_LIFE_TIME;
}

function padHaulerMinCarry(level, onRoads) {
    try {
        return require('bodyHelpers').remoteHaulerMinCarry(level || 0, !!onRoads, true);
    } catch (e) {
        return (level || 0) >= 7 ? (onRoads ? 12 : 8) : Math.max(2, (level || 0) * 2);
    }
}

/**
 * Carry parts the next hauler spawns with.
 * The first body is the full target (round trip, overhead, margin), capped
 * at what this room can spawn. A later body is only the carry still missing
 * from that target. Flooring a small hole up to minCarry made it cost more
 * than it returned, so a top-up stays at the hole (at least 2 CARRY).
 */
function nextHaulerCarryParts(have, targetCarry, carryParts, onRoads, level, rate, walk) {
    const trip = walk > 0 ? walk * 2 : 0;
    const inFlight = (rate > 0 && trip) ? rate * trip : 0;
    // Later bodies used to size off unbuffered regen. That dropped the margin
    // and, once one max body cleared the short hop clock, refused the rest.
    const need = targetCarry > 0 ? targetCarry : inFlight;
    const gap = need - (have > 0 ? have : 0);
    if (!(gap > 0)) return 0;
    let parts = Math.ceil(gap / CARRY_CAPACITY);
    const minCarry = padHaulerMinCarry(level, onRoads);
    // The first body stays at least pad-sized. A later body is the uncovered
    // regen only: flooring it to 12 CARRY made a 100-energy hole cost more
    // than it returned, so the hole never got a creep.
    if (!(have > 0)) {
        if (parts < minCarry) parts = minCarry;
    } else if (parts < 2) {
        parts = 2;
    }
    if (carryParts > 0 && parts > carryParts) parts = carryParts;
    return Math.max(1, parts);
}

/**
 * Another hauler is owed while carry on the road is still under the target
 * (round trip plus overhead and margin). Decay of the uncovered energy costs
 * more than the body. The part cap and the room's hauler ceiling stop a convoy.
 */
function nextHaulerPays(have, rate, walk, targetCarry, carryParts, onRoads, level) {
    if (!(carryParts > 0) || !(rate > 0) || !(walk > 0)) return false;
    const need = targetCarry > 0 ? targetCarry : rate * haulRoundTrip(walk);
    if (!(need > have)) return false;
    // Body cost used to reject the top-up. The uncovered energy decays, so
    // any body that still fits under the target is worth spawning.
    return nextHaulerCarryParts(have, need, carryParts, onRoads, level, rate, walk) > 0;
}

/** How many haulers it takes to hold the target. Stops once that carry exists. */
function planHaulerCount(rate, walk, targetCarry, carryParts, onRoads, level) {
    let n = 0;
    let have = 0;
    while (n < 6) {
        if (n > 0 && !nextHaulerPays(have, rate, walk, targetCarry, carryParts, onRoads, level)) break;
        const parts = nextHaulerCarryParts(have, targetCarry, carryParts, onRoads, level, rate, walk);
        if (!(parts > 0)) break;
        have += parts * CARRY_CAPACITY;
        n++;
        if (targetCarry > 0 && have >= targetCarry) break;
    }
    return Math.max(1, n);
}

function estimateHaulingRequired(colonyName, destName, score, harvestPower, opts) {
    if (!colonyName || !destName) return 0;
    const o = opts || {};
    const roads = o.onRoads != null ? !!o.onRoads : miningRouteHasRoads(colonyName, destName);
    const measured = cachedHaulTicks(colonyName, o.sourceId, roads);
    const walk = measured > 0
        ? measured
        : haulWalkTicks(colonyName, destName, score, {sourceId: o.sourceId, onRoads: roads});
    const colonyRoom = Game.rooms[colonyName];
    const share = keeperTombstoneShare(destName);
    const rateCap = sourceHarvestRate(colonyRoom, {room: destName, score: score});
    // Tombstone energy is not mined by WORK. A live harvester still has to
    // haul it on top of whatever the source itself is regenerating.
    const sourceOnly = Math.max(0, rateCap - share);
    const actualRate = keeperSourceRate({
        sourceEnergy: sourceOnly * ENERGY_REGEN_TIME,
        power: harvestPower > 0 ? harvestPower : undefined,
        tombShare: share,
    }).actualRate;
    const keeper = isKeeperYieldRoom(destName);
    if (measured > 0 || keeper) {
        return carryEnergyForRate(actualRate, walk, {keeper: keeper, onRoads: roads, pooled: keeper});
    }
    const buffer = roads ? 1.25 : 1.4;
    return actualRate * walk * 2 * buffer;
}

function sourceHaulersNeeded(colonyRoom, sourceEntry) {
    const colonyName = colonyRoom && colonyRoom.name;
    const remoteName = sourceEntry && sourceEntry.room;
    if (!colonyName || !remoteName) return 1;
    const roads = miningRouteHasRoads(colonyName, remoteName);
    const sourceId = sourceEntry && sourceEntry.source;
    const measured = cachedHaulTicks(colonyName, sourceId, roads);
    const walk = measured > 0
        ? measured
        : haulWalkTicks(colonyName, remoteName, sourceEntry.score, {sourceId: sourceId, onRoads: roads});
    const rate = sourceHarvestRate(colonyRoom, sourceEntry, true);
    const keeper = isKeeperYieldRoom(remoteName);
    if (keeper) return roomHaulersNeeded(colonyRoom, remoteName);
    let required;
    if (measured > 0) {
        required = carryEnergyForRate(rate, walk, {onRoads: roads});
    } else {
        required = rate * walk * 2 * (roads ? 1.25 : 1.4);
    }
    const level = colonyRoom.level || 0;
    const carryParts = maxHaulerCarryParts(level, roads, colonyRoom.energyCapacityAvailable);
    if (!carryParts) return 1;
    return planHaulerCount(rate, walk, required, carryParts, roads, level);
}

function poolHaulRow(remote) {
    let row = poolHaul[remote];
    if (!row) {
        row = poolHaul[remote] = {
            lap: 0, fill: 0, modelLap: 0, noted: 0, seeded: 0,
            applied: 0, stepAt: 0, trimAt: 0, hSum: 0, hFrom: 0,
        };
    }
    return row;
}

function resetPoolHaulStats() {
    for (const k in poolHaul) delete poolHaul[k];
}

function seedPoolHaul(remote, opts) {
    if (!remote) return;
    const o = opts || {};
    const row = poolHaulRow(remote);
    if (o.lap > 0) row.lap = o.lap;
    if (o.fill > 0) row.fill = o.fill;
    if (o.modelLap > 0) row.modelLap = o.modelLap;
    if (o.harvest >= 0 && o.ticks > 0) {
        row.hSum = o.harvest * o.ticks;
        const now = (typeof Game !== 'undefined' && Game.time) || 0;
        row.hFrom = now - o.ticks;
    }
    row.noted = o.noted != null ? o.noted : 1;
    row.seeded = 1;
    row.applied = o.applied != null ? o.applied : 0;
    row.stepAt = o.stepAt != null ? o.stepAt : 0;
    row.trimAt = o.trimAt != null ? o.trimAt : 0;
}

/** Delivery-end to delivery-end ticks. Cold rooms keep the model lap. */
function notePoolLap(remote, ticks) {
    if (!remote || !(ticks > 20) || ticks > 2500 || !isFinite(ticks)) return;
    const row = poolHaulRow(remote);
    if (!(row.lap > 0)) row.lap = ticks;
    else row.lap = row.lap * (1 - HAUL_POOL_EMA) + ticks * HAUL_POOL_EMA;
    row.noted = 1;
}

/** used/cap when the hauler leaves the remote. */
function notePoolFill(remote, fill) {
    if (!remote || !(fill > 0) || !isFinite(fill)) return;
    const f = fill > 1 ? 1 : fill;
    const row = poolHaulRow(remote);
    if (!(row.fill > 0)) row.fill = f;
    else row.fill = row.fill * (1 - HAUL_POOL_EMA) + f * HAUL_POOL_EMA;
    row.noted = 1;
}

/** Harvested energy in a keeper pool this tick. Rate is totals / elapsed ticks. */
function noteKeeperHarvest(remote, amount) {
    if (!remote || !(amount > 0) || !isFinite(amount)) return;
    const row = poolHaulRow(remote);
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (!row.hFrom) row.hFrom = now;
    row.hSum += amount;
}

function poolHarvestRate(remote, cap) {
    const row = remote && poolHaul[remote];
    if (!row || !row.hFrom) return cap;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const ticks = now - row.hFrom;
    if (!(ticks >= HAUL_POOL_HARVEST_TICKS)) return cap;
    const rate = row.hSum / ticks;
    if (!(rate > 0)) return cap;
    return cap > 0 ? Math.min(rate, cap) : rate;
}

/**
 * Model is rate × (2×walk+6) × 1.15. Once laps/fill exist, size off
 * rate × lap / max(fill, 0.6) × 1.1, clamped to [0.75×, 1.5×] of the model,
 * at most one applied step per ~300 ticks.
 */
/** Last applied pool carry target. Recycle reads this so it cannot step spawn. */
function peekPooledCarryNeed(remoteName) {
    const row = remoteName && poolHaul[remoteName];
    return (row && row.applied > 0) ? row.applied : 0;
}

/** One recycle per pool per HAUL_POOL_STEP_TICKS. Spawn steps on the same clock. */
function poolTrimReady(remoteName) {
    const row = remoteName && poolHaul[remoteName];
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (row && row.trimAt > 0 && now - row.trimAt < HAUL_POOL_STEP_TICKS) return false;
    return true;
}

function notePoolTrim(remoteName) {
    if (!remoteName) return;
    const row = poolHaulRow(remoteName);
    row.trimAt = (typeof Game !== 'undefined' && Game.time) || 0;
}

function poolHaulFill(remoteName) {
    const row = remoteName && poolHaul[remoteName];
    return (row && row.fill > 0) ? row.fill : 0;
}

function applyPooledMeasure(remote, rate, walk, modelNeed) {
    const model = modelNeed > 0
        ? modelNeed
        : carryEnergyForRate(rate, walk, {pooled: true});
    if (!(remote && rate > 0 && walk > 0 && model > 0)) return model;
    const modelLap = haulRoundTrip(walk);
    const row = poolHaulRow(remote);
    if (!row.seeded) {
        if (!(row.lap > 0)) row.lap = modelLap;
        if (!(row.fill > 0)) row.fill = 1;
        row.modelLap = modelLap;
        row.seeded = 1;
    } else if (!(row.modelLap > 0)) {
        row.modelLap = modelLap;
    }
    if (!row.noted) return model;
    const useRate = poolHarvestRate(remote, rate);
    const lap = row.lap > 0 ? row.lap : modelLap;
    const fill = Math.max(row.fill > 0 ? row.fill : 1, HAUL_POOL_FILL_FLOOR);
    let measured = useRate * lap / fill * HAUL_POOL_MEASURED_MARGIN;
    const lo = model * HAUL_POOL_BOUND_LO;
    const hi = model * HAUL_POOL_BOUND_HI;
    if (measured < lo) measured = lo;
    if (measured > hi) measured = hi;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (!(row.applied > 0)) {
        row.applied = measured;
        row.stepAt = now;
        return row.applied;
    }
    if (now - row.stepAt < HAUL_POOL_STEP_TICKS) return row.applied;
    row.applied = measured;
    row.stepAt = now;
    return row.applied;
}

function poolRateAndWalk(colonyRoom, remoteName) {
    const colonyName = colonyRoom && colonyRoom.name;
    const roads = miningRouteHasRoads(colonyName, remoteName);
    const targets = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[colonyName]) || [];
    let totalRate = 0;
    let walk = 0;
    let n = 0;
    for (let i = 0; i < targets.length; i++) {
        const entry = targets[i];
        if (!entry || entry.room !== remoteName) continue;
        totalRate += sourceHarvestRate(colonyRoom, entry, true);
        const sourceId = entry.source;
        const measured = cachedHaulTicks(colonyName, sourceId, roads);
        const one = measured > 0
            ? measured
            : haulWalkTicks(colonyName, remoteName, entry.score, {sourceId: sourceId, onRoads: roads});
        if (one > walk) walk = one;
        n++;
    }
    if (!n) {
        totalRate = sourceHarvestRate(colonyRoom, {room: remoteName}, true);
        walk = haulWalkTicks(colonyName, remoteName, 0, {onRoads: roads});
        n = 1;
    }
    return {rate: totalRate, walk: walk, n: n, roads: roads};
}

/**
 * One fleet for a keeper room: sum of source rates, one measured walk, one
 * 1.15 margin, then planHaulerCount on that total. Per-source ceil and
 * top-up bodies were 9 haulers where ~4–8 cover the same 3 pads.
 */
function roomHaulersNeeded(colonyRoom, remoteName) {
    const colonyName = colonyRoom && colonyRoom.name;
    if (!colonyName || !remoteName) return 1;
    const bag = poolRateAndWalk(colonyRoom, remoteName);
    const level = (colonyRoom && colonyRoom.level) || 0;
    const carryParts = maxHaulerCarryParts(level, bag.roads, colonyRoom.energyCapacityAvailable);
    if (!carryParts) return 1;
    if (!(bag.rate > 0) || !(bag.walk > 0)) return Math.max(1, bag.n);
    const required = applyPooledMeasure(
        remoteName, bag.rate, bag.walk,
        carryEnergyForRate(bag.rate, bag.walk, {pooled: true, onRoads: bag.roads}));
    return planHaulerCount(bag.rate, bag.walk, required, carryParts, bag.roads, level);
}

/**
 * Full-size bodies until the room carry target, then the remainder.
 * Never the no-container 4-CARRY scoop — that is a drop-pad body, not a fleet.
 */
function pooledHaulerCarryParts(have, target, maxCarry) {
    if (!(target > 0) || !(maxCarry > 0)) return 0;
    const gap = target - (have > 0 ? have : 0);
    if (!(gap > 0)) return 0;
    let parts = Math.ceil(gap / CARRY_CAPACITY);
    if (parts > maxCarry) parts = maxCarry;
    return Math.max(1, parts);
}

/**
 * One row per source. A replacement harvester overlapping the old one
 * must not double the room carry target or the harvest rate.
 */
function pooledHaulFromHarvesters(creeps, dest) {
    const bySource = Object.create(null);
    const list = creeps || [];
    for (let i = 0; i < list.length; i++) {
        const mem = list[i] && list[i].memory;
        if (!mem || mem.destination !== dest) continue;
        const other = mem.other || {};
        const sid = other.source;
        if (!sid) continue;
        let row = bySource[sid];
        if (!row) {
            row = bySource[sid] = {need: 0, rate: 0, walk: 0};
        }
        if (other.haulingRequired > row.need) row.need = other.haulingRequired;
        if (other.harvestRate > row.rate) row.rate = other.harvestRate;
        if (other.haulingWalk > row.walk) row.walk = other.haulingWalk;
    }
    const out = {need: 0, rate: 0, walk: 0, sources: 0};
    for (const sid in bySource) {
        const row = bySource[sid];
        out.need += row.need;
        out.rate += row.rate;
        if (row.walk > out.walk) out.walk = row.walk;
        out.sources++;
    }
    if (out.rate > 0 && out.walk > 0) {
        const model = out.need > 0
            ? out.need
            : carryEnergyForRate(out.rate, out.walk, {pooled: true});
        out.need = applyPooledMeasure(dest, out.rate, out.walk, model);
    }
    return out;
}

/** Carry the whole keeper room owes, not one source. */
function roomHaulingRequired(colonyRoom, remoteName) {
    const colonyName = colonyRoom && colonyRoom.name;
    if (!colonyName || !remoteName) return 0;
    const bag = poolRateAndWalk(colonyRoom, remoteName);
    if (!(bag.rate > 0) || !(bag.walk > 0)) return 0;
    const model = carryEnergyForRate(bag.rate, bag.walk, {pooled: true, onRoads: bag.roads});
    return applyPooledMeasure(remoteName, bag.rate, bag.walk, model);
}

/** Carry on the road versus carry the sources in this remote asked for. */
function haulBalanceFor(roomName) {
    const out = {need: 0, have: 0};
    if (!roomName || typeof Game === 'undefined' || !Game.creeps) return out;
    const carryPart = typeof CARRY !== 'undefined' ? CARRY : 'carry';
    const packet = typeof CARRY_CAPACITY === 'number' ? CARRY_CAPACITY : 50;
    eachLiveCreep((creep) => {
        const mem = creep && creep.memory;
        if (!mem) return;
        if (mem.role === 'remoteHarvester' && mem.destination === roomName && mem.other) {
            if (mem.other.haulingRequired > 0) out.need += mem.other.haulingRequired;
        } else if (mem.role === 'remoteHauler' && mem.other && mem.other.remoteRoom === roomName) {
            const body = creep.body;
            let parts = 0;
            if (body && body.length) {
                for (let i = 0; i < body.length; i++) {
                    if (body[i] && body[i].type === carryPart) parts++;
                }
            } else if (creep.getActiveBodyparts) {
                parts = creep.getActiveBodyparts(carryPart) || 0;
            }
            out.have += parts * packet;
        }
    });
    return out;
}

/**
 * Same numbers as haulBalanceFor for every remote room, in one creep pass.
 * The stats tick reads dozens of remotes; one walk per remote made that tick
 * O(remotes x creeps).
 */
function haulBalanceMap() {
    const out = Object.create(null);
    if (typeof Game === 'undefined' || !Game.creeps) return out;
    const carryPart = typeof CARRY !== 'undefined' ? CARRY : 'carry';
    const packet = typeof CARRY_CAPACITY === 'number' ? CARRY_CAPACITY : 50;
    eachLiveCreep((creep) => {
        const mem = creep && creep.memory;
        if (!mem || !mem.other) return;
        if (mem.role === 'remoteHarvester' && mem.destination) {
            if (!(mem.other.haulingRequired > 0)) return;
            const row = out[mem.destination] || (out[mem.destination] = {need: 0, have: 0});
            row.need += mem.other.haulingRequired;
        } else if (mem.role === 'remoteHauler' && mem.other.remoteRoom) {
            const body = creep.body;
            let parts = 0;
            if (body && body.length) {
                for (let i = 0; i < body.length; i++) {
                    if (body[i] && body[i].type === carryPart) parts++;
                }
            } else if (creep.getActiveBodyparts) {
                parts = creep.getActiveBodyparts(carryPart) || 0;
            }
            const row = out[mem.other.remoteRoom] || (out[mem.other.remoteRoom] = {need: 0, have: 0});
            row.have += parts * packet;
        }
    });
    return out;
}

function sourceNetEnergyPerTick(colonyRoom, sourceEntry, haulers) {
    const remoteName = sourceEntry && sourceEntry.room;
    const rate = sourceHarvestRate(colonyRoom, sourceEntry, true);
    const sources = (INTEL[remoteName] && INTEL[remoteName].sources) || 1;
    const reserverShare = isKeeperYieldRoom(remoteName) ? 0 : (RESERVER_ROOM_E_PER_TICK / sources);
    return rate - HARVESTER_E_PER_TICK - haulers * HAULER_E_PER_TICK - reserverShare;
}

/**
 * Pre-harvest energy per CPU for a remote not yet mined. Uses the
 * remoteEstimate heap cache (gross regen, amortized spawn, roads,
 * containers, invader/keeper loss, role CPU + pathing).
 */
function preHarvestEpc(colonyRoom, sourceEntry) {
    try {
        const est = require('remoteEstimate').forRemote(colonyRoom, sourceEntry && sourceEntry.room, {
            score: sourceEntry && sourceEntry.score,
        });
        if (est && est.bEpc != null) return est.bEpc;
        if (est) return est.epc;
    } catch (e) { /* estimator optional until the module loads */
    }
    const budget = require('remoteBudget');
    const haulers = Math.min(sourceHaulersNeeded(colonyRoom, sourceEntry), 2);
    const net = sourceNetEnergyPerTick(colonyRoom, sourceEntry, haulers);
    return net / budget.DEFAULT_CPU;
}

/**
 * Named verdict for the pre-harvest energy-per-CPU floor: {ok, reason}.
 * The estimator owns the floor line; remoteBudget is the fallback.
 */
function epcFloorVerdict(colonyRoom, sourceEntry) {
    const epc = preHarvestEpc(colonyRoom, sourceEntry);
    try {
        return require('remoteEstimate').floorVerdict(epc);
    } catch (e) { /* estimator optional */
        const budget = require('remoteBudget');
        return epc < budget.ENERGY_PER_CPU_FLOOR ? {ok: false, reason: 'epc'} : {ok: true, reason: null};
    }
}

function isRemoteSourceWorthMining(colonyRoom, sourceEntry, options = {}) {
    if (!sourceEntry || !colonyRoom) return false;
    // A NEW remote must clear the energy-per-CPU floor before its first
    // harvester. Assigned remotes stay on the measured window and
    // hysteresis path in remoteBudget. Exit neighbors and keeper rooms
    // use the same estimate as every other remote.
    if (!options.assigned) {
        const verdict = epcFloorVerdict(colonyRoom, sourceEntry);
        if (!verdict.ok) {
            if (isSkRoomName(sourceEntry.room)) {
                noteSkGate(colonyRoom.name, sourceEntry.room, verdict.reason);
            }
            return false;
        }
    }
    // SK rooms use the same estimate floor as every other remote; pickable
    // is the safety / hop gate. Ranking decides displacement.
    if (isSkRoomName(sourceEntry.room)) return skRoomPickable(colonyRoom, sourceEntry.room);
    const keeper = isKeeperYieldRoom(sourceEntry.room);
    // Keeper 4000-energy sources are a package with the SKAttacker. Inflated
    // walk scores (keeper blankets) used to fail the estimate*mult check and
    // prune a source that was already being mined — then it never restaffed.
    if (keeper) {
        const score = sourceEntry.score;
        const slack = options.assigned ? SCORE_BORDERLINE_MARGIN : 0;
        if (score !== undefined && score !== null && isFinite(score) && score <= remoteDistanceMax() + slack) {
            return true;
        }
        const estimate = getRouteEstimateScore(sourceEntry.room, colonyRoom.name);
        if (estimate === null) return true;
        return estimate <= remoteDistanceMax() + slack;
    }
    if (!isRemoteSourceScoreAcceptable(colonyRoom.name, sourceEntry.room, sourceEntry.score, {
        allowMissingEstimate: true,
        assigned: !!options.assigned,
    })) {
        return false;
    }
    const needed = sourceHaulersNeeded(colonyRoom, sourceEntry);
    const haulers = Math.min(needed, 2);
    if (sourceNetEnergyPerTick(colonyRoom, sourceEntry, haulers) <= 0) return false;
    // Surplus RCL7+: a second hauler is ~0.3 CPU for <1 e/t. A 1-hauler road
    // remote is still ~6 e/t net even if the uncapped formula wanted two.
    if (haulers > 1 && (colonyRoom.level || 0) >= 7 && !colonyNeedsRemoteIncome(colonyRoom)) {
        return false;
    }
    return true;
}

function remoteSourceStaffCap(room) {
    if (!room) return 1;
    if (room.memory && room.memory.remotePenalty) return room.level < 7 ? 5 : 1;
    if (typeof BUCKET_MAX !== 'undefined' && Game.cpu.bucket < BUCKET_MAX * 0.35) {
        return room.level < 7 ? 3 : 1;
    }
    if (room.level < 7) return applyCpuOverageCap(room, 10);
    const targets = ROOM_REMOTE_TARGETS[room.name] || [];
    let hasCenter = false;
    for (let i = 0; i < targets.length; i++) {
        if (isSectorCenterRoomName(targets[i].room)) {
            hasCenter = true;
            break;
        }
    }
    // Surplus used to cut 6→4 and starve net income. CPU overage already
    // scales 8→4→3→2→1; bucket/penalty gates are above.
    const base = hasCenter ? 8 : 6;
    return applyCpuOverageCap(room, base);
}

function pruneToStaffCap(colonyName, colonyRoom) {
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return;
    const cap = remoteSourceStaffCap(colonyRoom);
    const keepIds = new Set();
    const rest = [];
    let capUsed = 0;
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (!s || !s.source) continue;
        // Next-door and assigned SK stay with the attacker. cpuOverage used
        // to cut cap to 2 and drop the 3rd SK source; it never restaffed.
        if (isExitNeighbor(colonyName, s.room) || isSkRoomName(s.room)) {
            keepIds.add(s.source);
            // Reservation-paused claims restaff later; they must not starve far remotes.
            if (!remoteReservationPausesClaim(colonyName, s.room)) capUsed++;
        } else {
            rest.push(s);
        }
    }
    rest.sort((a, b) => {
        const cA = isSectorCenterRoomName(a.room) ? 0 : 1;
        const cB = isSectorCenterRoomName(b.room) ? 0 : 1;
        if (cA !== cB) return cA - cB;
        return (a.score || 99) - (b.score || 99);
    });
    const restSlots = Math.max(0, cap - capUsed);
    if (rest.length <= restSlots) return;
    for (let i = 0; i < restSlots; i++) {
        if (rest[i] && rest[i].source) keepIds.add(rest[i].source);
    }
    const next = [];
    const removedByRoom = {};
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (s.source && keepIds.has(s.source)) {
            next.push(s);
        } else if (s.source) {
            if (!removedByRoom[s.room]) removedByRoom[s.room] = [];
            removedByRoom[s.room].push(s.source);
        }
    }
    if (next.length === targets.length) return;
    ROOM_REMOTE_TARGETS[colonyName] = next;
    for (const remoteName in removedByRoom) {
        unindexColonyRemote(colonyName, remoteName, removedByRoom[remoteName]);
    }
}

// Per-tick index: one full creep/queue/targets pass instead of O(creeps) per lookup.
// Built lazily on first hasLiveRemoteWork / isRemoteClaimedByOther call each tick.
let claimIndexTick = -1;
/** @type {Object.<string, Object.<string, boolean>>} colony -> remote -> true */
let liveWorkIndex = null;
/** @type {Object.<string, Object.<string, boolean>>} colony -> remote -> harvester/hauler/SKAttacker */
let liveStaffIndex = null;
/** @type {Object.<string, Object.<string, boolean>>} remote -> colony -> true (targets or live) */
let roomOwnersIndex = null;
/** @type {Object.<string, string>} sourceId -> colony */
let sourceOwnersIndex = null;

const LIVE_REMOTE_ROLES = {
    remoteHarvester: true,
    reserver: true,
    remoteBuilder: true,
    roadBuilder: true,
    SKAttacker: true,
    commodityMiner: true,
};
// Paper claims with only a reserver/builder sat in [Er] for hours (E37s11).
// A hauler or guard without a harvester is cost, not staffing.
const LIVE_REMOTE_STAFF_ROLES = {
    remoteHarvester: true,
};

function markLiveWork(colony, remote) {
    if (!colony || !remote) return;
    if (!liveWorkIndex[colony]) liveWorkIndex[colony] = {};
    liveWorkIndex[colony][remote] = true;
    if (!roomOwnersIndex[remote]) roomOwnersIndex[remote] = {};
    roomOwnersIndex[remote][colony] = true;
}

function markLiveStaff(colony, remote) {
    if (!colony || !remote) return;
    if (!liveStaffIndex[colony]) liveStaffIndex[colony] = {};
    liveStaffIndex[colony][remote] = true;
}

function ensureClaimIndex() {
    if (claimIndexTick === Game.time && liveWorkIndex) return;
    const t0 = Game.cpu.getUsed();
    claimIndexTick = Game.time;
    liveWorkIndex = {};
    liveStaffIndex = {};
    roomOwnersIndex = {};
    sourceOwnersIndex = {};

    // Live creeps — single pass over the tick census (Game.creeps once)
    eachLiveCreep((c) => {
        if (!c.my) return;
        const mem = c.memory;
        const colony = mem.colony;
        if (!colony) return;
        const role = mem.role;
        if (role === 'remoteHauler') {
            if (mem.other && mem.other.remoteRoom) {
                markLiveWork(colony, mem.other.remoteRoom);
                markLiveStaff(colony, mem.other.remoteRoom);
            }
            return;
        }
        if (LIVE_REMOTE_ROLES[role] && mem.destination) {
            markLiveWork(colony, mem.destination);
            if (LIVE_REMOTE_STAFF_ROLES[role]) markLiveStaff(colony, mem.destination);
        }
    });

    // Spawn queues
    for (const colony in CREEP_QUEUES) {
        const queue = CREEP_QUEUES[colony];
        if (!queue) continue;
        for (const key in queue) {
            const entry = queue[key];
            if (!entry) continue;
            if (entry.role === 'remoteHauler') {
                if (entry.other && entry.other.remoteRoom) {
                    markLiveWork(colony, entry.other.remoteRoom);
                    markLiveStaff(colony, entry.other.remoteRoom);
                }
                continue;
            }
            if (LIVE_REMOTE_ROLES[entry.role] && entry.destination) {
                markLiveWork(colony, entry.destination);
                if (LIVE_REMOTE_STAFF_ROLES[entry.role]) markLiveStaff(colony, entry.destination);
            }
        }
    }

    // ROOM_REMOTE_TARGETS — paper claims (skip noRemote colonies)
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const colony = MY_ROOMS[i];
        const room = Game.rooms[colony];
        if (room && room.memory && room.memory.noRemote) continue;
        const targets = ROOM_REMOTE_TARGETS[colony];
        if (!targets || !targets.length) continue;
        for (let j = 0; j < targets.length; j++) {
            const s = targets[j];
            if (!s || !s.room) continue;
            if (!roomOwnersIndex[s.room]) roomOwnersIndex[s.room] = {};
            roomOwnersIndex[s.room][colony] = true;
            if (s.source) sourceOwnersIndex[s.source] = colony;
        }
    }
    if (typeof noteHot === 'function') noteHot('clm', 'emp', Game.cpu.getUsed() - t0);
}

function hasLiveRemoteWork(colonyName, remoteName) {
    ensureClaimIndex();
    return !!(liveWorkIndex[colonyName] && liveWorkIndex[colonyName][remoteName]);
}

function hasLiveRemoteStaff(colonyName, remoteName) {
    ensureClaimIndex();
    return !!(liveStaffIndex[colonyName] && liveStaffIndex[colonyName][remoteName]);
}

/** Paper claim with no live workers, held only through a foreign reservation. */
function remoteReservationPausesClaim(colonyName, remoteName) {
    if (foreignReservationTicks(remoteName) <= 0) return false;
    if (hasLiveRemoteWork(colonyName, remoteName)) return false;
    return true;
}

function ownerClaimBlocksOthers(owner, remoteName) {
    if (!owner) return false;
    return !remoteReservationPausesClaim(owner, remoteName);
}

/**
 * Another MY_ROOM colony is holding this remote via targets and/or live creeps.
 * Sticky remoteSourceData alone does not block reclaim (idle assignees with no targets).
 * noRemote colonies are not treated as owners (excluded when building the index).
 * A reservation-paused paper claim does not lock the room — another colony may take it.
 */
function isRemoteClaimedByOther(colonyName, remoteName, sourceId) {
    ensureClaimIndex();
    if (sourceId) {
        const owner = sourceOwnersIndex[sourceId];
        if (owner && owner !== colonyName && ownerClaimBlocksOthers(owner, remoteName)) return true;
    }
    const owners = roomOwnersIndex[remoteName];
    if (!owners) return false;
    for (const other in owners) {
        if (other !== colonyName && ownerClaimBlocksOthers(other, remoteName)) return true;
    }
    return false;
}

function collectRemoteOwners(remoteName) {
    ensureClaimIndex();
    const owners = roomOwnersIndex[remoteName];
    const names = [];
    if (!owners) return names;
    for (const colony in owners) names.push(colony);
    return names;
}

function staffableRemoteOwners(remoteName, names) {
    const staffable = [];
    for (let i = 0; i < names.length; i++) {
        const colony = names[i];
        if (remoteReservationPausesClaim(colony, remoteName)) continue;
        if (colonyRemoteHardBlocked(colony)) continue;
        staffable.push(colony);
    }
    return staffable;
}

/** One keeper when two colonies both paper-claim the same remote. */
function preferredColonyForRemote(remoteName) {
    const names = collectRemoteOwners(remoteName);
    if (names.length <= 1) return names[0] || null;
    const pool = staffableRemoteOwners(remoteName, names);
    const use = pool.length ? pool : names;
    const adj = pickColonyForAdjacentRemote(remoteName);
    if (adj) {
        for (let i = 0; i < use.length; i++) {
            if (use[i] === adj) return adj;
        }
    }
    use.sort((a, b) => {
        const sa = colonyRemoteSeniority(a);
        const sb = colonyRemoteSeniority(b);
        if (sa !== sb) return sb - sa;
        const liveA = !!(liveWorkIndex[a] && liveWorkIndex[a][remoteName]);
        const liveB = !!(liveWorkIndex[b] && liveWorkIndex[b][remoteName]);
        if (liveA !== liveB) return liveA ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
    });
    return use[0];
}

/** Patch claim index after removing a colony's paper claim on a remote. */
function unindexColonyRemote(colony, remoteName, removedSources) {
    if (roomOwnersIndex && sourceOwnersIndex) {
        if (removedSources) {
            for (let i = 0; i < removedSources.length; i++) {
                const sid = removedSources[i];
                if (sourceOwnersIndex[sid] === colony) delete sourceOwnersIndex[sid];
            }
        }
        // Drop room owner only if no remaining targets and no live work
        const targets = ROOM_REMOTE_TARGETS[colony];
        const stillTargeted = targets && targets.some(s => s.room === remoteName);
        const stillLive = liveWorkIndex[colony] && liveWorkIndex[colony][remoteName];
        if (!stillTargeted && !stillLive && roomOwnersIndex[remoteName]) {
            delete roomOwnersIndex[remoteName][colony];
        }
    }
    // Runs even when the claim index is not built yet. A dropped target must
    // leave remoteRoom, or the next vision scores the colony and reclaims it.
    forgetRemoteParent(colony, remoteName);
}

function indexColonyRemote(colony, remoteName, sources) {
    ensureClaimIndex();
    if (!roomOwnersIndex[remoteName]) roomOwnersIndex[remoteName] = {};
    roomOwnersIndex[remoteName][colony] = true;
    if (sources) {
        for (let i = 0; i < sources.length; i++) {
            if (sources[i]) sourceOwnersIndex[sources[i]] = colony;
        }
    }
}

/** Drop a remote room from every colony's targets except keepColony. */
function stripRemoteFromOtherColonies(remoteName, keepColony) {
    ensureClaimIndex();
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const other = MY_ROOMS[i];
        if (other === keepColony) continue;
        const targets = ROOM_REMOTE_TARGETS[other];
        if (!targets || !targets.length) continue;
        const removed = [];
        const next = [];
        for (let j = 0; j < targets.length; j++) {
            const s = targets[j];
            if (s.room === remoteName) {
                if (s.source) removed.push(s.source);
            } else {
                next.push(s);
            }
        }
        if (removed.length) {
            ROOM_REMOTE_TARGETS[other] = next;
            unindexColonyRemote(other, remoteName, removed);
        }
    }
}

function bumpEstimate(remoteName) {
    try { require('remoteEstimate').invalidate(remoteName); } catch (e) { /* estimator optional */ }
}

/** Assign remoteSourceData ownership and strip other colonies' targets for this room. */
function claimRemoteForColony(colonyName, remoteName) {
    const intel = INTEL[remoteName];
    if (intel && intel.remoteSourceData) {
        for (let i = 0; i < intel.remoteSourceData.length; i++) {
            intel.remoteSourceData[i].colony = colonyName;
        }
    }
    stripRemoteFromOtherColonies(remoteName, colonyName);
    const targets = ROOM_REMOTE_TARGETS[colonyName] || [];
    const sources = [];
    for (let i = 0; i < targets.length; i++) {
        if (targets[i].room === remoteName && targets[i].source) sources.push(targets[i].source);
    }
    indexColonyRemote(colonyName, remoteName, sources);
    // Other colonies just lost their targets. Drop them from remoteRoom unless
    // they still have creeps out, then keep the claimant.
    pruneRemoteRoomParents(remoteName);
    if (!colonyRemoteBlocked(colonyName)) {
        if (!INTEL[remoteName]) INTEL[remoteName] = {name: remoteName};
        const claimed = INTEL[remoteName];
        if (!claimed.remoteRoom) claimed.remoteRoom = [];
        if (claimed.remoteRoom.indexOf(colonyName) === -1) claimed.remoteRoom.push(colonyName);
        noteRemoteParent(remoteName, colonyName);
    }
    bumpEstimate(remoteName);
}

/**
 * Parked by a floor hold (Memory._netPark floor): the energy-per-CPU floor, a
 * pre-harvest estimate under it, or a dead / long-blocked keeper remote.
 * Not re-kept by the prune. The flag only parks while the hold is live
 * (probe window not open yet, or a CPU drop active). A stale flag left
 * after the probe must not keep a returning room out.
 */
function remoteFloorParked(roomName) {
    const park = typeof Memory !== 'undefined' && Memory._netPark ? Memory._netPark[roomName] : null;
    if (!(park && park.floor)) return false;
    try {
        return !!require('remoteBudget').netHeld(roomName);
    } catch (e) {
        return true;
    }
}

function remoteBlendedEpc(colonyRoom, roomName) {
    try {
        const row = require('remoteEstimate').cached(roomName)
            || require('remoteEstimate').forRemote(colonyRoom, roomName);
        if (row && row.bEpc != null) return row.bEpc;
        if (row) return row.epc;
    } catch (e) { /* estimator optional */
    }
    return null;
}

function pruneRemoteRoomCount(colonyName, colonyRoom) {
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return;

    const byRoom = {};
    for (const s of targets) {
        if (!byRoom[s.room]) byRoom[s.room] = [];
        byRoom[s.room].push(s);
    }

    // Sector-center rooms ride along with an adjacent SK remote and do not consume a slot.
    const rooms = Object.keys(byRoom).filter(r => !isSectorCenterRoomName(r));
    // A colony with no storage of its own keeps one remote room, exit
    // neighbors and SK rooms included, until its storage is built.
    const maxRooms = colonyHasOwnStorage(colonyRoom) ? maxRemoteRoomsForColony(colonyRoom) : 1;
    if (rooms.length <= maxRooms) return;

    // Rank by blended energy per CPU, then live work, then haul score.
    // Floor-parked rooms sort last so they are the ones dropped. Exit
    // neighbors and keeper rooms compete in the same order. Park flags
    // and estimates are computed once; the sort must not call forRemote
    // or netHeld per comparison.
    ensureClaimIndex();
    const park = Object.create(null);
    const epc = Object.create(null);
    for (let i = 0; i < rooms.length; i++) {
        const name = rooms[i];
        park[name] = remoteFloorParked(name) ? 1 : 0;
        epc[name] = remoteBlendedEpc(colonyRoom, name);
    }
    rooms.sort((a, b) => {
        if (park[a] !== park[b]) return park[a] - park[b];
        const epcA = epc[a];
        const epcB = epc[b];
        if (epcA != null && epcB != null && epcA !== epcB) return epcB - epcA;
        if (epcA != null && epcB == null) return -1;
        if (epcA == null && epcB != null) return 1;
        const liveA = !!(liveWorkIndex[colonyName] && liveWorkIndex[colonyName][a]);
        const liveB = !!(liveWorkIndex[colonyName] && liveWorkIndex[colonyName][b]);
        if (liveA !== liveB) return liveA ? -1 : 1;
        const bestA = Math.min(...byRoom[a].map(s => s.score));
        const bestB = Math.min(...byRoom[b].map(s => s.score));
        return bestA - bestB;
    });

    const keep = new Set();
    for (let i = 0; i < rooms.length && keep.size < maxRooms; i++) {
        if (!remoteFloorParked(rooms[i])) keep.add(rooms[i]);
    }
    for (const remoteName in byRoom) {
        if (isSectorCenterRoomName(remoteName)) keep.add(remoteName);
    }
    const drop = [];
    const seenDrop = Object.create(null);
    for (let i = 0; i < targets.length; i++) {
        const name = targets[i] && targets[i].room;
        if (!name || keep.has(name) || seenDrop[name]) continue;
        seenDrop[name] = 1;
        drop.push(name);
    }
    for (let i = 0; i < drop.length; i++) dropRemoteFromColony(colonyName, drop[i], 'roomCap');
}

function getColonySkRooms(colonyName) {
    const rooms = [];
    const seen = new Set();
    const targets = ROOM_REMOTE_TARGETS[colonyName] || [];
    for (let i = 0; i < targets.length; i++) {
        const remoteName = targets[i] && targets[i].room;
        if (!remoteName || seen.has(remoteName) || !isSkRoomName(remoteName)) continue;
        seen.add(remoteName);
        rooms.push(remoteName);
    }
    return rooms;
}

/** Assigned SK rooms within the hop ceiling. Ranking already chose the set. */
function getColonySkGuardRooms(colonyName) {
    const assigned = getColonySkRooms(colonyName);
    const out = [];
    for (let i = 0; i < assigned.length; i++) {
        if (skWithinHopRange(colonyName, assigned[i])) out.push(assigned[i]);
    }
    return out;
}

const EXIT_NEIGHBOR_CACHE = Object.create(null);

/** True when the two rooms share a cardinal exit (not a Chebyshev diagonal). */
function isExitNeighbor(fromName, toName) {
    if (!fromName || !toName) return false;
    const key = fromName + '|' + toName;
    const cached = EXIT_NEIGHBOR_CACHE[key];
    if (cached !== undefined) return cached;
    const exits = (typeof roomExits === 'function' ? roomExits(fromName) : Game.map.describeExits(fromName));
    let ok = false;
    if (exits) {
        for (const dir in exits) {
            if (exits[dir] === toName) {
                ok = true;
                break;
            }
        }
    }
    EXIT_NEIGHBOR_CACHE[key] = ok;
    EXIT_NEIGHBOR_CACHE[toName + '|' + fromName] = ok;
    return ok;
}

function isAllyName(name) {
    if (!name || name === MY_USERNAME || name === 'Invader') return false;
    return typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(name);
}

/** Ticks left on a non-us, non-Invader controller reservation. 0 if none. */
function foreignReservationTicks(remoteName) {
    if (!remoteName) return 0;
    const vis = Game.rooms[remoteName];
    if (vis && vis.controller) {
        const r = vis.controller.reservation;
        if (r && r.username && r.username !== MY_USERNAME && r.username !== 'Invader') {
            return r.ticksToEnd || 1;
        }
        return 0;
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (!intel || !intel.reservation) return 0;
    if (intel.reservation === MY_USERNAME || intel.reservation === 'Invader') return 0;
    if (intel.reservationExpires) {
        const left = intel.reservationExpires - Game.time;
        if (left > 0) return left;
    }
    // Unvisioned foreign claim with no live expiry — treat as stable so prune drops it.
    return 500;
}

let allyHoldTick = -1;
const allyHoldCache = Object.create(null);

function empireMiningRemote(remoteName) {
    const names = collectRemoteOwners(remoteName);
    for (let i = 0; i < names.length; i++) {
        if (remoteReservationPausesClaim(names[i], remoteName)) continue;
        return true;
    }
    return false;
}

/** Ally owns a cardinal neighbor and we do not. */
function allyHasCloserOwnedNeighbor(remoteName) {
    const exits = (typeof roomExits === 'function' ? roomExits(remoteName) : Game.map.describeExits(remoteName));
    if (!exits) return false;
    let allyBorder = false;
    let ourBorder = false;
    for (const dir in exits) {
        const neighbor = exits[dir];
        if (!neighbor) continue;
        if (isOwnedRoomName(neighbor)) ourBorder = true;
        const nIntel = INTEL[neighbor];
        if (nIntel && isAllyName(nIntel.owner)) allyBorder = true;
    }
    return allyBorder && !ourBorder;
}

/** Ally owns/reserves the remote, has WORK/CLAIM there, or has a closer colony we are not already mining against. */
function allyHoldsRemote(remoteName) {
    if (!remoteName) return false;
    if (allyHoldTick !== Game.time) {
        allyHoldTick = Game.time;
        for (const key in allyHoldCache) delete allyHoldCache[key];
    }
    if (remoteName in allyHoldCache) return allyHoldCache[remoteName];
    const intel = INTEL[remoteName];
    if (intel && (isAllyName(intel.owner) || isAllyName(intel.reservation))) {
        return allyHoldCache[remoteName] = true;
    }
    const vis = Game.rooms[remoteName];
    if (vis) {
        const allied = vis.alliedCreeps;
        if (allied) {
            for (let i = 0; i < allied.length; i++) {
                const c = allied[i];
                if (!c) continue;
                if (c.hasActiveBodyparts(WORK) || c.hasActiveBodyparts(CLAIM)) {
                    return allyHoldCache[remoteName] = true;
                }
            }
        }
    }
    if (allyHasCloserOwnedNeighbor(remoteName) && !empireMiningRemote(remoteName)) {
        return allyHoldCache[remoteName] = true;
    }
    return allyHoldCache[remoteName] = false;
}

function countColonyRemoteSources(colonyName, exceptRoom) {
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return 0;
    let n = 0;
    for (let i = 0; i < targets.length; i++) {
        if (exceptRoom && targets[i].room === exceptRoom) continue;
        if (remoteReservationPausesClaim(colonyName, targets[i].room)) continue;
        try {
            if (require('remoteBudget').netHeld(targets[i].room)) continue;
        } catch (e) { /* budget optional */
        }
        n++;
    }
    return n;
}

function colonyRemoteHardBlocked(colonyName) {
    const room = Game.rooms[colonyName];
    if (!room) return true;
    if (room.memory && room.memory.noRemote) return true;
    if (room.memory && room.memory.remotePenalty) return true;
    // Bootstrap rooms cannot staff remotes (bodyHelpers roomBootstrapping).
    if (require('bodyHelpers').roomBootstrapping(room)) return true;
    return false;
}

function colonyHasSpareRemoteCapacity(colonyName, exceptRoom) {
    const room = Game.rooms[colonyName];
    if (!room || colonyRemoteHardBlocked(colonyName)) return false;
    return countColonyRemoteSources(colonyName, exceptRoom) < remoteSourceStaffCap(room);
}

function pickBestBySeniority(list) {
    let best = list[0];
    let bestScore = colonyRemoteSeniority(best);
    for (let i = 1; i < list.length; i++) {
        const name = list[i];
        const score = colonyRemoteSeniority(name);
        if (score > bestScore || (score === bestScore && name < best)) {
            best = name;
            bestScore = score;
        }
    }
    return best;
}

let seniorityTick = -1;
const seniorityCache = Object.create(null);

/** Established rooms keep shared exits. Fewest-sources gave every overlap to the empty extra claim. */
function colonyRemoteSeniority(colonyName) {
    if (seniorityTick !== Game.time) {
        seniorityTick = Game.time;
        for (const key in seniorityCache) delete seniorityCache[key];
    }
    if (seniorityCache[colonyName] != null) return seniorityCache[colonyName];
    const room = Game.rooms[colonyName];
    if (!room || !room.controller) {
        seniorityCache[colonyName] = 0;
        return 0;
    }
    let score = (room.level || 0) * 100;
    if (room.storage) score += 30;
    if (room.terminal) score += 10;
    try {
        const profile = require('module.colonyProfile');
        if (profile.isFunnelRoom(room) && profile.empireHasRcl8Terminal()) {
            seniorityCache[colonyName] = -10000;
            return -10000;
        }
        const role = profile.getColonyRole(room);
        if (role === 'core') score += 15;
        else if (role === 'frontier') score += 8;
        else if (role === 'launch') score -= 5;
        else if (role === 'outpost') score -= 10;
    } catch (e) { /* optional */
    }
    seniorityCache[colonyName] = score;
    return score;
}

function borderingOwnedColonies(remoteName) {
    const out = [];
    if (!remoteName || !MY_ROOMS) return out;
    const exits = (typeof roomExits === 'function' ? roomExits(remoteName) : Game.map.describeExits(remoteName));
    if (!exits) return out;
    let funnelMod = null;
    for (const dir in exits) {
        const colony = exits[dir];
        if (!colony || !isOwnedRoomName(colony)) continue;
        const room = Game.rooms[colony];
        if (!room || (room.memory && room.memory.noRemote)) continue;
        // Funnel spends spawn on upgraders. Leaving it in the adjacent
        // auction parks the remote on a room that will not staff it.
        try {
            if (!funnelMod) funnelMod = require('module.colonyProfile');
            if (funnelMod.isFunnelRoom(room) && funnelMod.empireHasRcl8Terminal()) continue;
        } catch (e) { /* optional */
        }
        out.push(colony);
    }
    return out;
}

let claimantTick = -1;
let claimantByRemote = null;

function currentAdjacentClaimant(remoteName) {
    if (claimantTick !== Game.time) {
        claimantTick = Game.time;
        claimantByRemote = Object.create(null);
    }
    if (remoteName in claimantByRemote) return claimantByRemote[remoteName];
    const names = collectRemoteOwners(remoteName);
    if (!names.length) {
        claimantByRemote[remoteName] = null;
        return null;
    }
    if (names.length === 1) {
        claimantByRemote[remoteName] = names[0];
        return names[0];
    }
    const live = [];
    for (let i = 0; i < names.length; i++) {
        if (liveWorkIndex[names[i]] && liveWorkIndex[names[i]][remoteName]) live.push(names[i]);
    }
    const pool = live.length ? live : names;
    const pick = pickBestBySeniority(pool);
    claimantByRemote[remoteName] = pick;
    return pick;
}

let pickAdjTick = -1;
const pickAdjCache = Object.create(null);

/** Shared exits: seniority, then staffable/spare. Unique exits still go to the only neighbor. */
function pickColonyForAdjacentRemote(remoteName) {
    if (!remoteName) return null;
    if (pickAdjTick !== Game.time) {
        pickAdjTick = Game.time;
        for (const key in pickAdjCache) delete pickAdjCache[key];
    }
    if (remoteName in pickAdjCache) return pickAdjCache[remoteName];
    const result = pickColonyForAdjacentRemoteUncached(remoteName);
    pickAdjCache[remoteName] = result;
    return result;
}

function pickColonyForAdjacentRemoteUncached(remoteName) {
    return pickAdjacentFrom(remoteName, borderingOwnedColonies(remoteName));
}

/**
 * Shared exits: seniority default, fall through when the winner cannot staff
 * and another neighbor can. Unique exits still go to the only neighbor.
 */
function pickAdjacentFrom(remoteName, candidates) {
    if (!candidates || !candidates.length) return null;
    if (candidates.length === 1) return candidates[0];
    const current = currentAdjacentClaimant(remoteName);
    const currentIn = current && candidates.indexOf(current) !== -1;

    const staffable = [];
    for (let i = 0; i < candidates.length; i++) {
        const name = candidates[i];
        if (colonyRemoteHardBlocked(name)) continue;
        if (remoteReservationPausesClaim(name, remoteName)) continue;
        staffable.push(name);
    }
    const pool = staffable.length ? staffable : candidates;

    const withSpare = [];
    for (let i = 0; i < pool.length; i++) {
        if (colonyHasSpareRemoteCapacity(pool[i], remoteName)) withSpare.push(pool[i]);
    }
    const preferredPool = withSpare.length ? withSpare : pool;
    const best = pickBestBySeniority(preferredPool);
    const bestScore = colonyRemoteSeniority(best);

    if (currentIn && pool.indexOf(current) !== -1) {
        const currentHard = colonyRemoteHardBlocked(current)
            || remoteReservationPausesClaim(current, remoteName);
        if (!currentHard || !staffable.length) {
            if (hasLiveRemoteWork(current, remoteName)
                && colonyRemoteSeniority(current) >= bestScore
                && !colonyRemoteHardBlocked(current)) {
                return current;
            }
            const currentSpare = colonyHasSpareRemoteCapacity(current, remoteName);
            if (colonyRemoteSeniority(current) >= bestScore && (currentSpare || !withSpare.length)) {
                return current;
            }
        }
    }
    return best;
}

function pickDistantFrom(remoteName, candidates) {
    if (!candidates || !candidates.length) return null;
    if (candidates.length === 1) return candidates[0];
    const ranked = candidates.slice();
    ranked.sort((a, b) => {
        const ea = getRouteEstimateScore(remoteName, a);
        const eb = getRouteEstimateScore(remoteName, b);
        const aEst = (ea === null) ? 999 : ea;
        const bEst = (eb === null) ? 999 : eb;
        if (aEst !== bEst) return aEst - bEst;
        const aSpare = colonyHasSpareRemoteCapacity(a, remoteName) ? 0 : 1;
        const bSpare = colonyHasSpareRemoteCapacity(b, remoteName) ? 0 : 1;
        if (aSpare !== bSpare) return aSpare - bSpare;
        const sa = colonyRemoteSeniority(a);
        const sb = colonyRemoteSeniority(b);
        if (sa !== sb) return sb - sa;
        return a < b ? -1 : a > b ? 1 : 0;
    });
    return ranked[0];
}

/** Adjacent auction if any candidate borders; otherwise haul-estimate / spare / seniority. */
function pickColonyForRemote(remoteName, candidates) {
    if (!remoteName || !candidates || !candidates.length) return null;
    const unique = [];
    const seen = {};
    for (let i = 0; i < candidates.length; i++) {
        const name = candidates[i];
        if (!name || seen[name] || !isOwnedRoomName(name)) continue;
        seen[name] = true;
        unique.push(name);
    }
    if (!unique.length) return null;
    if (unique.length === 1) return unique[0];
    const borderingAll = borderingOwnedColonies(remoteName);
    if (borderingAll.length) {
        const pick = pickColonyForAdjacentRemote(remoteName);
        if (pick && seen[pick]) return pick;
        const bordering = [];
        for (let i = 0; i < unique.length; i++) {
            if (isExitNeighbor(unique[i], remoteName)) bordering.push(unique[i]);
        }
        if (bordering.length) return pickAdjacentFrom(remoteName, bordering);
    }
    return pickDistantFrom(remoteName, unique);
}

function ensureAdjacentMiningRoute(colonyName, remoteName) {
    if (!INTEL[remoteName]) INTEL[remoteName] = {name: remoteName};
    const existing = getMiningRouteRecord(remoteName, colonyName);
    if (existing && existing.route && existing.route.length) return existing;
    storeMiningRoute(remoteName, colonyName, [remoteName], true);
    return INTEL[remoteName].miningRoutes[colonyName];
}

function logRemoteDrop(colonyName, remoteName, reason) {
    if (!remoteName || !isSkRoomName(remoteName)) return;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const row = {t: now, colony: colonyName, room: remoteName, why: reason || '?'};
    if (typeof Memory !== 'undefined') {
        if (!Memory._skDrop) Memory._skDrop = [];
        Memory._skDrop.push(row);
        if (Memory._skDrop.length > 12) Memory._skDrop.shift();
    }
}

function dropRemoteFromColony(colonyName, remoteName, reason) {
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return;
    const removed = [];
    const next = [];
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (s.room === remoteName) {
            if (s.source) removed.push(s.source);
        } else {
            next.push(s);
        }
    }
    if (!removed.length && next.length === targets.length) return;
    ROOM_REMOTE_TARGETS[colonyName] = next;
    logRemoteDrop(colonyName, remoteName, reason || 'drop');
    unindexColonyRemote(colonyName, remoteName, removed);
    bumpEstimate(remoteName);
}

// Suspension expiry for a dead remote whose condition is still live. Expiry
// re-arms the suspension rather than resuming into a live hazard.
const SUSPEND_DEFAULT_TICKS = 500;

/** Park a paper claim with a reason and an expiry tick. Does not drop it. */
function suspendRemoteClaim(remoteName, reason, untilTick) {
    if (!remoteName || !reason || !(untilTick > 0)) return false;
    if (!INTEL[remoteName]) INTEL[remoteName] = {name: remoteName};
    INTEL[remoteName].suspended = {reason: reason, until: untilTick};
    return true;
}

/** Clear a suspension once the remote is staffed or released. */
function clearRemoteSuspension(remoteName) {
    if (INTEL[remoteName]) delete INTEL[remoteName].suspended;
}

/**
 * One rule for a paper claim the colony is not staffing.
 * - Unstaffable (no colony can staff it): release.
 * - Condition live: suspended until the stored expiry. Past expiry it re-arms.
 *   The energy-per-CPU bar is not run while the condition is live.
 * - Condition clear: re-run the energy-per-CPU bar. Clears it: resume. Fails it: release.
 * @param {{now: number, unstaffable?: boolean, conditionLive?: boolean, reason?: string,
 *   suspension?: {reason: string, until: number}, clearsBar?: function(): boolean}} input
 * @returns {{action: string, reason: string, until?: number}}
 */
function claimDisposition(input) {
    const o = input || {};
    const now = o.now > 0 ? o.now : 0;
    if (o.unstaffable) return {action: 'release', reason: 'unstaffable'};
    const s = o.suspension || null;
    if (o.conditionLive) {
        if (s && s.until > now) return {action: 'suspended', reason: s.reason, until: s.until};
        return {
            action: 'suspended',
            reason: (s && s.reason) || o.reason || 'condition',
            until: now + SUSPEND_DEFAULT_TICKS,
        };
    }
    if (typeof o.clearsBar !== 'function' || !o.clearsBar()) {
        return {action: 'release', reason: 'below-bar'};
    }
    return {action: 'resume', reason: 'clears-bar'};
}

/** Apply a claimDisposition result to ROOM_REMOTE_TARGETS and INTEL. */
function applyClaimDisposition(colonyName, remoteName, disposition) {
    if (!remoteName || !disposition) return false;
    if (disposition.action === 'suspended') {
        return suspendRemoteClaim(remoteName, disposition.reason, disposition.until);
    }
    if (disposition.action === 'resume') {
        clearRemoteSuspension(remoteName);
        return true;
    }
    if (disposition.action === 'release') {
        clearRemoteSuspension(remoteName);
        dropRemoteFromColony(colonyName, remoteName);
        return true;
    }
    return false;
}

function skSourceCount(remoteName) {
    try {
        return require('remoteEstimate').sourceCount(remoteName);
    } catch (e) { /* estimator optional */
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (intel && intel.sources > 0) return intel.sources;
    return isSkRoomName(remoteName) ? 3 : 0;
}

/** Route hops when a mining route is cached, otherwise linear distance. */
function skRouteHops(colonyName, remoteName) {
    if (!colonyName || !remoteName) return null;
    if (isExitNeighbor(colonyName, remoteName)) return 1;
    const route = getMiningRouteRooms(colonyName, remoteName);
    if (route && route.length) return route.length;
    if (Game.map && Game.map.getRoomLinearDistance) {
        const linear = Game.map.getRoomLinearDistance(colonyName, remoteName);
        if (linear > 0) return linear;
    }
    return null;
}

function skWithinHopRange(colonyName, remoteName) {
    const hops = skRouteHops(colonyName, remoteName);
    return hops !== null && hops <= SK_MAX_ROUTE_HOPS;
}

/** A formed invader core. Level 0 is still deploying and stays mineable. */
function skCoreAboveZero(remoteName) {
    return coreBlocksRoom(remoteName).block;
}

function skContainerUpkeep() {
    const decay = typeof CONTAINER_DECAY === 'number' ? CONTAINER_DECAY : 5000;
    const time = typeof CONTAINER_DECAY_TIME_OWNED === 'number' ? CONTAINER_DECAY_TIME_OWNED : 500;
    const repair = typeof REPAIR_POWER === 'number' ? REPAIR_POWER : 100;
    if (!(time > 0) || !(repair > 0)) return 0.1;
    return decay / time / repair;
}

function skBestScore(colonyName, remoteName) {
    const targets = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[colonyName]) || [];
    let best = null;
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (!s || s.room !== remoteName || !(s.score > 0)) continue;
        if (best === null || s.score < best) best = s.score;
    }
    if (best !== null) return best;
    return getRouteEstimateScore(remoteName, colonyName);
}

let skEconTick = -1;
const skEconCache = Object.create(null);

/**
 * Net energy/tick for one keeper room: 4000-energy sources, tombstone credit,
 * guard body amortized across spawn time and the walk, extra hauler cost,
 * road and container upkeep, and no reserver.
 */
function skRoomNetValue(colonyRoom, remoteName) {
    if (!colonyRoom || !remoteName) return -1;
    if (skEconTick !== Game.time) {
        skEconTick = Game.time;
        for (const key in skEconCache) delete skEconCache[key];
    }
    const sources = skSourceCount(remoteName);
    const hops = skRouteHops(colonyRoom.name, remoteName) || SK_MAX_ROUTE_HOPS;
    const level = colonyRoom.level || 0;
    const energy = colonyRoom.energyCapacityAvailable || 0;
    const score = skBestScore(colonyRoom.name, remoteName) || 0;
    const key = colonyRoom.name + '|' + remoteName + '|' + sources + '|' + hops + '|' + level + '|' + energy + '|' + score;
    const cached = skEconCache[key];
    if (cached !== undefined) return cached;
    if (!(sources > 0)) {
        skEconCache[key] = -1;
        return -1;
    }
    const walk = haulWalkTicks(colonyRoom.name, remoteName, skBestScore(colonyRoom.name, remoteName));
    let roads = false;
    try {
        roads = !!miningRouteHasRoads(colonyRoom.name, remoteName);
    } catch (e) {
        roads = false;
    }
    const each = SOURCE_ENERGY_KEEPER_CAPACITY / ENERGY_REGEN_TIME;
    const share = SK_TOMBSTONE_E_PER_TICK / sources;
    const rate = each + share;
    const buffer = (roads ? 1.25 : 1.4) + 0.15;
    const required = rate * walk * 2 * buffer;
    const carry = maxHaulerCarryParts(level, roads, energy);
    const perSourceHaulers = planHaulerCount(rate, walk, required, carry, roads, level);
    const life = CREEP_LIFE_TIME || 1500;
    const spawnTicks = SK_GUARD_BODY_PARTS * 3;
    const lifeMod = life / Math.max(300, life - walk - spawnTicks);
    const guard = (SK_ATTACKER_COST / life) * lifeMod;
    const road = 0.002 * Math.max(1, hops) * 50 * (sources >= 2 ? 0.75 : 1);
    const container = skContainerUpkeep() * sources;
    const gross = sources * each + SK_TOMBSTONE_E_PER_TICK;
    const haulers = perSourceHaulers * sources * HAULER_E_PER_TICK * SK_HAULER_PREMIUM;
    const net = gross - sources * HARVESTER_E_PER_TICK - haulers - guard - road - container;
    skEconCache[key] = net;
    return net;
}

/** Assigned rooms keep a 1.1x bonus so the pick does not bounce. */
function skPickScore(colonyRoom, remoteName, assigned) {
    if (!skRoomPickable(colonyRoom, remoteName)) return -1;
    const net = skRoomNetValue(colonyRoom, remoteName);
    if (net > 0) return assigned ? net * SK_STICKY_MULT : net;
    // Source count is 0 until the guard sees the room. Assigned claims stay
    // through that gap; a fresh room with no net stays out.
    if (assigned && !(skSourceCount(remoteName) > 0)) return SK_STICKY_MULT;
    return -1;
}

/**
 * Diagnostic: remember the first gate that rejected a candidate room.
 * Stored in global._skGate[colony][remote] = {reason, tick}. Writes once per
 * room per tick. Returns the reason so callers can `return noteSkGate(...)`.
 * Overflow is colony-wide, so it is stored under the '*' key.
 */
function noteSkGate(colonyName, remoteName, reason) {
    if (!colonyName || !remoteName || typeof global === 'undefined') return reason;
    const bag = global._skGate || (global._skGate = Object.create(null));
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const row = bag[colonyName] || (bag[colonyName] = Object.create(null));
    const prev = row[remoteName];
    if (prev && prev.tick === now && prev.reason === reason) return reason;
    row[remoteName] = {reason: reason, tick: now};
    return reason;
}

/** First failing SK pickable gate as a string, or null when the room is pickable. */
function skPickableReason(colonyRoom, remoteName) {
    if (!colonyRoom || !remoteName || !isSkRoomName(remoteName)) return 'room';
    if (typeof SK_MINING !== 'undefined' && !SK_MINING) return 'mode';
    const levelNeed = typeof SK_MINING_LEVEL === 'number' ? SK_MINING_LEVEL : 7;
    if ((colonyRoom.level || 0) < levelNeed) return 'level';
    if ((colonyRoom.energyCapacityAvailable || 0) < SK_ATTACKER_COST) return 'capacity';
    if (allyHoldsRemote(remoteName)) return 'ally';
    if (skCoreAboveZero(remoteName)) return 'core';
    if (remoteEconomySuspended(remoteName)) return 'suspended';
    if (!skWithinHopRange(colonyRoom.name, remoteName)) return 'hops';
    return null;
}

/**
 * Named verdict for one SK candidate: {ok, reason}. reason is null when ok.
 * Every rejection carries a reason so a silent reject is visible in the
 * skGate diagnostic.
 */
function skCandidateVerdict(colonyRoom, remoteName) {
    const reason = skChainReason(colonyRoom, remoteName, {stage: 'pickable'});
    if (reason === null) return {ok: true, reason: null};
    return {ok: false, reason: reason};
}

/**
 * The one SK gate chain: pickable (mode, level, capacity, ally, core,
 * suspended, hops), then budget (netHeld, admit). Returns the first failing
 * reason or null, and records it in the skGate diagnostic. Every call site
 * (discovery, ingest, guard queue, prune) goes through here so the gates
 * cannot disagree.
 * @param {object} [opts]
 * @param {string} [opts.stage] - 'pickable' stops before the budget checks.
 * @param {boolean} [opts.assignedPass] - an assigned room skips the budget checks.
 * @param {string} [opts.colony] - colony name when colonyRoom is not available.
 */
function skChainReason(colonyRoom, remoteName, opts) {
    const o = opts || {};
    const name = (colonyRoom && colonyRoom.name) || o.colony;
    const why = skPickableReason(colonyRoom, remoteName);
    if (why !== null) return noteSkGate(name, remoteName, why);
    if (o.stage === 'pickable' || o.assignedPass) return null;
    try {
        const budget = require('remoteBudget');
        if (budget.netHeld(remoteName)) return noteSkGate(name, remoteName, 'netHeld');
        if (!budget.admit(remoteName)) return noteSkGate(name, remoteName, 'admit');
    } catch (e) { /* budget optional */
    }
    return null;
}

const SK_GATE_WINDOW = 1500;

/** Per-colony counts of the SK gate reasons recorded within the window. */
function skGateCounts(maxAge) {
    const out = {};
    const bag = typeof global !== 'undefined' && global._skGate;
    if (!bag) return out;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const window = maxAge > 0 ? maxAge : SK_GATE_WINDOW;
    for (const colony in bag) {
        const row = bag[colony];
        const counts = {};
        let any = false;
        for (const remote in row) {
            const entry = row[remote];
            if (!entry || now - entry.tick > window) continue;
            counts[entry.reason] = (counts[entry.reason] || 0) + 1;
            any = true;
        }
        if (any) out[colony] = counts;
    }
    return out;
}

function skRoomPickable(colonyRoom, remoteName) {
    return skCandidateVerdict(colonyRoom, remoteName).ok;
}

/**
 * SK rooms join the same candidate list as other remotes, out to about 2
 * route hops. remoteBudget ranking (blended epc vs colony allowance) decides
 * which ones stay. Sector centers stay an add-on of a kept SK room.
 */
function isAllowedSkRoom(colonyName, remoteName) {
    if (!remoteName || !isSkRoomName(remoteName)) return true;
    const colonyRoom = Game.rooms[colonyName];
    const assigned = getColonySkRooms(colonyName).indexOf(remoteName) !== -1;
    return skChainReason(colonyRoom, remoteName, {
        assignedPass: assigned,
        colony: colonyName,
    }) === null;
}

function isSectorCenterRoomName(roomName) {
    return !!(global.isSectorCenterRoomName && global.isSectorCenterRoomName(roomName));
}

/** Sector-center neighbor of an SK room, if the two share an exit. */
function getAdjacentSectorCenter(roomName) {
    if (!roomName || !isSkRoomName(roomName)) return null;
    const exits = (typeof roomExits === 'function' ? roomExits(roomName) : Game.map.describeExits(roomName));
    if (!exits) return null;
    for (const dir in exits) {
        const neighbor = exits[dir];
        if (neighbor && isSectorCenterRoomName(neighbor)) return neighbor;
    }
    return null;
}

function getSectorCenterSkParent(colonyName, centerName) {
    if (!colonyName || !isSectorCenterRoomName(centerName)) return null;
    const assigned = getColonySkRooms(colonyName);
    for (let i = 0; i < assigned.length; i++) {
        if (getAdjacentSectorCenter(assigned[i]) === centerName) return assigned[i];
    }
    return null;
}

function isSectorCenterAddOn(colonyName, remoteName) {
    return !!getSectorCenterSkParent(colonyName, remoteName);
}

/** SK room whose attacker covers this remote (the room itself, or the parent SK of a center). */
function skGuardRoom(colonyName, remoteName) {
    if (!remoteName) return null;
    if (isSkRoomName(remoteName)) return remoteName;
    if (isSectorCenterRoomName(remoteName)) return getSectorCenterSkParent(colonyName, remoteName);
    return null;
}

function isKeeperYieldRoom(roomName) {
    return isSkRoomName(roomName) || isSectorCenterRoomName(roomName);
}

function pruneOrphanSectorCenters(colonyName) {
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return;

    const allowedCenters = new Set();
    const assignedSk = getColonySkRooms(colonyName);
    for (let i = 0; i < assignedSk.length; i++) {
        const center = getAdjacentSectorCenter(assignedSk[i]);
        if (center) allowedCenters.add(center);
    }

    const next = [];
    const removedByRoom = {};
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (!isSectorCenterRoomName(s.room) || allowedCenters.has(s.room)) {
            next.push(s);
        } else if (s.source) {
            if (!removedByRoom[s.room]) removedByRoom[s.room] = [];
            removedByRoom[s.room].push(s.source);
        }
    }
    if (next.length === targets.length) return;
    ROOM_REMOTE_TARGETS[colonyName] = next;
    for (const remoteName in removedByRoom) {
        unindexColonyRemote(colonyName, remoteName, removedByRoom[remoteName]);
    }
}

function pruneExcessSkRooms(colonyName) {
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return;
    const colonyRoom = Game.rooms[colonyName];
    const drop = [];
    const seen = Object.create(null);
    for (let i = 0; i < targets.length; i++) {
        const name = targets[i] && targets[i].room;
        if (!name || seen[name] || !isSkRoomName(name)) continue;
        seen[name] = 1;
        if (!skRoomPickable(colonyRoom, name) || !isAllowedSkRoom(colonyName, name)) drop.push(name);
    }
    for (let i = 0; i < drop.length; i++) dropRemoteFromColony(colonyName, drop[i]);
}

function routeAcceptable(route) {
    if (!route || !route.length) return false;
    for (let i = 0; i < route.length; i++) {
        const intel = INTEL[route[i]];
        if (!intel) continue;
        if (intel.threatLevel > 1) return false;
        if (intel.roomHeat > 250) return false;
        if (intel.owner && !FRIENDLIES.includes(intel.owner) && intel.towers) return false;
    }
    return true;
}

function getMiningRouteRecord(remoteName, colonyName) {
    const intel = INTEL[remoteName];
    if (!intel || !intel.miningRoutes) return null;
    const rec = intel.miningRoutes[colonyName];
    if (!rec || rec.tick + miningRouteTTL() < Game.time) return null;
    return rec;
}

/** Mining route past TTL but still present — used for score grace, not probing. */
function getStaleMiningRouteRecord(remoteName, colonyName) {
    const intel = INTEL[remoteName];
    if (!intel || !intel.miningRoutes) return null;
    return intel.miningRoutes[colonyName] || null;
}

function getMiningRouteRooms(colonyName, destName) {
    const rec = getMiningRouteRecord(destName, colonyName);
    if (rec && rec.route && rec.route.length) return rec.route;
    const stale = getStaleMiningRouteRecord(destName, colonyName);
    if (stale && stale.route && stale.route.length) return stale.route;
    const cached = getRoute(colonyName, destName);
    if (cached && cached !== 'failed' && cached.length) return cached;
    // Never live-pathfind here — only probeMiningRoute (budgeted) may call findRoute.
    return [];
}

function storeMiningRoute(remoteName, colonyName, route, safe) {
    if (!INTEL[remoteName]) INTEL[remoteName] = {name: remoteName};
    const intel = INTEL[remoteName];
    if (!intel.miningRoutes) intel.miningRoutes = {};
    intel.miningRoutes[colonyName] = {
        route: route.slice(),
        routeLen: route.length,
        estimateScore: estimateMiningScore(route.length, intel),
        tick: Game.time,
        safe: !!safe,
    };
}

/**
 * Ensure a mining route record exists. Prefer free caches over Game.map.findRoute.
 * @param {object} [options]
 * @param {boolean} [options.allowLive] - if false, never call findRoute (default true when budget allows)
 * @param {boolean} [options.forceLive] - re-path even if a fresh record exists (still budget-gated)
 */
function probeMiningRoute(colonyName, remoteName, options = {}) {
    const allowLive = options.allowLive !== false;
    const routeMax = cfg('REMOTE_ROUTE_MAX', DEFAULT_ROUTE_MAX);

    if (!options.forceLive) {
        const existing = getMiningRouteRecord(remoteName, colonyName);
        if (existing) return existing;
    }

    // Soft-extend a still-safe stale mining route — free, no pathfind.
    const stale = getStaleMiningRouteRecord(remoteName, colonyName);
    if (stale && stale.route && stale.route.length && !options.forceLive) {
        if (stale.route.length <= routeMax && routeAcceptable(stale.route)) {
            stale.tick = Game.time;
            stale.safe = true;
            if (!stale.estimateScore) {
                stale.estimateScore = estimateMiningScore(stale.route.length, INTEL[remoteName]);
            }
            return stale;
        }
    }

    // Reuse pathRoute cache without a new Game.map.findRoute.
    const cached = getRoute(colonyName, remoteName);
    if (cached && cached !== 'failed' && cached.length) {
        if (cached.length <= routeMax && routeAcceptable(cached)) {
            storeMiningRoute(remoteName, colonyName, cached, true);
            return INTEL[remoteName].miningRoutes[colonyName];
        }
        return null;
    }
    if (cached === 'failed') return null;

    // Live pathfind — hard-capped empire-wide per tick.
    if (!allowLive || !consumeProbeBudget()) {
        // Return unsafe stale only as a last resort for callers that need *something*
        return (stale && stale.route && stale.route.length) ? stale : null;
    }

    // Mining only needs hop count. Intel-weighted findRoute can spend 25 CPU
    // in the callback; three live probes billed ~72 as remoteCreepQueue.
    const route = nativeFindRoute(colonyName, remoteName);
    if (!route.length) return null;
    if (route.length > routeMax) return null;
    if (!routeAcceptable(route)) return null;

    storeMiningRoute(remoteName, colonyName, route, true);
    return INTEL[remoteName].miningRoutes[colonyName];
}

// How long a colony that tracked a remote, but does not yet have targets or
// creeps, stays a scoring parent. Long enough for the next vision. A colony
// that stops tracking ages out instead of keeping a permanent claim.
const REMOTE_PARENT_TTL = 500;
/** @type {Object.<string, number>} colony|remote -> Game.time of last track */
const remoteParentTick = Object.create(null);

function remoteParentKey(colony, remoteName) {
    return colony + '|' + remoteName;
}

function noteRemoteParent(remoteName, colony) {
    if (!remoteName || !colony) return;
    remoteParentTick[remoteParentKey(colony, remoteName)] = Game.time;
}

function clearRemoteParentNote(remoteName, colony) {
    delete remoteParentTick[remoteParentKey(colony, remoteName)];
}

function recentRemoteParent(remoteName, colony) {
    const at = remoteParentTick[remoteParentKey(colony, remoteName)];
    return !!(at && at + REMOTE_PARENT_TTL > Game.time);
}

function colonyHasRemoteTarget(colony, remoteName) {
    const targets = ROOM_REMOTE_TARGETS[colony];
    if (!targets) return false;
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] && targets[i].room === remoteName) return true;
    }
    return false;
}

function colonyRemoteBlocked(colony) {
    const room = Game.rooms[colony];
    return !!(room && room.memory && room.memory.noRemote);
}

/**
 * A colony is a current parent when it still targets the remote, has live
 * creeps there, or tracked it recently and has not been dropped since.
 * @param {boolean} [allowRecent] - keep a fresh track that has no targets yet
 */
function colonyParentsRemote(colony, remoteName, allowRecent) {
    if (!colony || !remoteName || !isOwnedRoomName(colony)) return false;
    if (colonyRemoteBlocked(colony)) return false;
    if (colonyHasRemoteTarget(colony, remoteName)) return true;
    if (hasLiveRemoteWork(colony, remoteName)) return true;
    return !!allowRecent && recentRemoteParent(remoteName, colony);
}

function forgetRemoteParent(colony, remoteName) {
    if (!colony || !remoteName) return;
    if (colonyHasRemoteTarget(colony, remoteName)) return;
    if (!colonyRemoteBlocked(colony) && isOwnedRoomName(colony)
        && hasLiveRemoteWork(colony, remoteName)) return;
    clearRemoteParentNote(remoteName, colony);
    const intel = INTEL[remoteName];
    if (!intel || !intel.remoteRoom) return;
    const idx = intel.remoteRoom.indexOf(colony);
    if (idx !== -1) intel.remoteRoom.splice(idx, 1);
    if (!intel.remoteRoom.length) intel.remoteRoom = undefined;
}

function pruneRemoteRoomParents(remoteName) {
    const intel = INTEL[remoteName];
    if (!intel || !intel.remoteRoom || !intel.remoteRoom.length) return;
    const keep = [];
    for (let i = 0; i < intel.remoteRoom.length; i++) {
        const colony = intel.remoteRoom[i];
        if (keep.indexOf(colony) !== -1) continue;
        if (!colonyParentsRemote(colony, remoteName, true)) {
            clearRemoteParentNote(remoteName, colony);
            continue;
        }
        keep.push(colony);
    }
    intel.remoteRoom = keep.length ? keep : undefined;
}

function trackRemoteRoom(remoteName, colonyRoom) {
    const colony = colonyRoom.name || colonyRoom;
    if (!INTEL[remoteName]) INTEL[remoteName] = {name: remoteName};
    const intel = INTEL[remoteName];
    if (!intel.remoteRoom) intel.remoteRoom = [];
    const owned = [];
    for (let i = 0; i < intel.remoteRoom.length; i++) {
        const parent = intel.remoteRoom[i];
        if (isOwnedRoomName(parent) && owned.indexOf(parent) === -1) owned.push(parent);
    }
    intel.remoteRoom = owned;
    if (intel.remoteRoom.indexOf(colony) === -1) intel.remoteRoom.push(colony);
    noteRemoteParent(remoteName, colony);
}

function remoteIntelEligible(colonyRoom, remoteName) {
    const colony = colonyRoom.name;
    if (remoteName === colony) return false;
    if (roomStatus(remoteName) !== roomStatus(colony)) return false;
    // Sector-center energy is an add-on to an adjacent SK room, not a discovered remote.
    if (isSectorCenterRoomName(remoteName)) return false;
    const intel = INTEL[remoteName];
    if (!intel || !intel.sources || intel.owner) return false;
    if (obstaclesBlockMining(intel, colony, remoteName)) return false;
    if (intel.reservation && intel.reservation !== MY_USERNAME && intel.reservation !== 'Invader') return false;
    const isSk = !!(intel.sk || (global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(remoteName)));
    const levelNeed = typeof SK_MINING_LEVEL === 'number' ? SK_MINING_LEVEL : 7;
    if (isSk && !(SK_MINING && colonyRoom.level >= levelNeed)) return false;
    if (isSk && !isAllowedSkRoom(colony, remoteName)) return false;
    return true;
}

function sourceHaulUrgent(source, urgent) {
    if (!source) return false;
    const pad = source.memory && source.memory.container && Game.getObjectById(source.memory.container);
    if (pad && pad.store && (pad.store[RESOURCE_ENERGY] || 0) >= urgent) return true;
    const vis = source.room;
    const piles = vis && vis.droppedEnergy;
    if (!piles) return false;
    for (let i = 0; i < piles.length; i++) {
        const r = piles[i];
        if (r && r.amount >= urgent && r.pos.getRangeTo(source.pos) <= 2) return true;
    }
    return false;
}

function colonyHomeHaulBacklogged(room) {
    if (!room) return false;
    const urgent = ((typeof CONTAINER_CAPACITY === 'number' && CONTAINER_CAPACITY) || 2000) * 0.5;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        if (sourceHaulUrgent(sources[i], urgent)) return true;
    }
    const targets = ROOM_REMOTE_TARGETS[room.name] || [];
    let remoteFull = 0;
    for (let i = 0; i < targets.length; i++) {
        const sid = targets[i] && targets[i].source;
        if (!sid) continue;
        const src = Game.getObjectById(sid);
        if (src && sourceHaulUrgent(src, urgent)) remoteFull++;
        if (remoteFull >= 2) return true;
    }
    return false;
}

function shouldProbeNewRemotes(room) {
    const ei = room.energyInfo;
    const energyState = room.energyState || 0;
    // Overflow + healthy flow: no new remotes. Spare can be negative from
    // factory/repair at e3; flowStressed is what means the room is actually poor.
    if (energyState >= 3 && ei && !ei.flowStressed) {
        noteSkGate(room.name, '*', 'overflow');
        return false;
    }
    if (colonyHomeHaulBacklogged(room)) return false;
    return true;
}

function hasRemoteSourceDataForColony(colonyName, remoteName) {
    // Any source data is enough to probe/ingest. Sticky assignment to another colony
    // is handled in ingest via reclaim when that colony is idle.
    const intel = INTEL[remoteName];
    return !!(intel && intel.remoteSourceData && intel.remoteSourceData.length);
}

function refreshStaggerDue(roomName, force) {
    if (force) return true;
    const staggerMod = cfg('REMOTE_REFRESH_STAGGER', DEFAULT_REFRESH_STAGGER);
    const stagger = ((roomName.charCodeAt(1) || 0) + (roomName.charCodeAt(4) || 0)) % staggerMod;
    return Game.time % staggerMod === stagger;
}

function sourcePickScore(sourceEntry) {
    const intel = INTEL[sourceEntry.room];
    const sources = (intel && intel.sources) || 1;
    // Assigned remotes only: do not penalize unreserved rooms. A +8 here plus
    // "reserver requires a harvester" meant new remotes never got a bootstrap
    // once reserved sources filled the cap.
    return sourceEntry.score - Math.min(6, (sources - 1) * 2);
}

function intelObservationTick(intel) {
    return Math.max(intel.lastObservation || 0, intel.cached || 0, intel.microUpdate || 0);
}

function visionHasArmedHostiles(room) {
    const hostiles = room.hostileCreeps;
    for (let i = 0; i < hostiles.length; i++) {
        const c = hostiles[i];
        const owner = c.owner && c.owner.username;
        if (!owner || owner === 'Source Keeper') continue;
        if (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK)) return true;
    }
    return false;
}

function visHasHostileTower(room) {
    const towers = room.towers || [];
    for (let i = 0; i < towers.length; i++) {
        if (towers[i] && !towers[i].my) return true;
    }
    return false;
}

function visHasInvaderCore(room) {
    return !!room.invaderCore;
}

const CORE_NONE = {block: false, reason: 'none'};
const CORE_L0 = {block: false, reason: 'l0'};
const CORE_TOWER = {block: true, reason: 'tower'};
const CORE_FORMED = {block: true, reason: 'core'};
const CORE_UNKNOWN = {block: true, reason: 'unknown'};

/**
 * One core/tower rule for every mining gate. A level-0 (deploying) core is
 * never a shut: vision `invaderCore.level === 0`, intel `invaderCoreLevel === 0`.
 * Level > 0 or any hostile tower (vision or intel) blocks. Unknown level is a
 * block. Same answer for SK, sector-centre, and normal rooms.
 * @returns {{block: boolean, reason: string}}
 */
function coreBlocksRoom(roomName) {
    if (!roomName) return CORE_NONE;
    const vis = typeof Game !== 'undefined' && Game.rooms && Game.rooms[roomName];
    if (vis) {
        if (visHasHostileTower(vis)) return CORE_TOWER;
        const core = vis.invaderCore;
        if (!core) return CORE_NONE;
        if (core.level === 0) return CORE_L0;
        return CORE_FORMED;
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel) return CORE_NONE;
    // A stale towers flag with an expired core is not a live stronghold
    // (same expiry rule as liveStronghold).
    if (intel.towers && intel.invaderCore > Game.time) return CORE_TOWER;
    if (!(intel.invaderCore > Game.time)) return CORE_NONE;
    if (intel.invaderCoreLevel === 0) return CORE_L0;
    if (intel.invaderCoreLevel > 0) return CORE_FORMED;
    return CORE_UNKNOWN;
}

/**
 * A level-0 or level-1 invader core has no towers, so a regular attacker can
 * kill it. Level 2+ (or any core with towers) is skipped and the remote
 * suspends. Prune keeps the claim while it is clearable.
 */
function clearableInvaderCore(remoteName) {
    if (!remoteName || typeof INTEL === 'undefined') return false;
    const intel = INTEL[remoteName];
    if (!intel || !(intel.invaderCore > Game.time)) return false;
    if (intel.owner) return false;
    const info = coreBlocksRoom(remoteName);
    if (info.reason === 'tower' || info.reason === 'unknown') return false;
    const vis = Game.rooms[remoteName];
    if (vis) {
        const level = vis.invaderCore ? (vis.invaderCore.level || 0) : (intel.invaderCoreLevel || 0);
        return level <= 1;
    }
    const level = intel.invaderCoreLevel;
    if (level == null) return false;
    return level <= 1;
}

/** Towers/cores are not a short invader wave — paper claims sit in [Er] until dropped. */
function remotePersistentBlock(remoteName) {
    if (clearableInvaderCore(remoteName)) return false;
    return coreBlocksRoom(remoteName).block;
}

/**
 * A formed stronghold (live core plus towers). Level-1 cores have no towers
 * and stay a local pause only.
 */
function liveStronghold(roomName) {
    if (!roomName) return false;
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel || !(intel.invaderCore > Game.time)) return false;
    if (intel.towers) return true;
    const vis = Game.rooms[roomName];
    return !!(vis && visHasHostileTower(vis));
}

function miningRouteRoomsOf(remoteName) {
    const out = [];
    const seen = Object.create(null);
    function add(list) {
        if (!list) return;
        for (let i = 0; i < list.length; i++) {
            const n = list[i];
            if (!n || seen[n]) continue;
            seen[n] = 1;
            out.push(n);
        }
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    const routes = intel && intel.miningRoutes;
    if (routes) {
        for (const colony in routes) {
            const rec = routes[colony];
            if (rec && rec.route) add(rec.route);
        }
    }
    const parents = (intel && intel.remoteRoom) || (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < parents.length; i++) add(getMiningRouteRooms(parents[i], remoteName));
    return out;
}

let economySuspendTick = -1;
const neighborStrongholdCache = Object.create(null);

/**
 * Suspend the stronghold room itself and remotes whose mining route passes
 * through one. A neighbour with a route that does not cross the stronghold
 * stays pickable — towers stay in the stronghold room.
 */
function neighborStrongholdSuspends(remoteName) {
    if (!remoteName) return false;
    if (economySuspendTick !== Game.time) {
        economySuspendTick = Game.time;
        for (const key in neighborStrongholdCache) delete neighborStrongholdCache[key];
    }
    if (neighborStrongholdCache[remoteName] !== undefined) return neighborStrongholdCache[remoteName];
    let suspended = liveStronghold(remoteName);
    if (!suspended) {
        const route = miningRouteRoomsOf(remoteName);
        for (let i = 0; i < route.length; i++) {
            if (route[i] !== remoteName && liveStronghold(route[i])) {
                suspended = true;
                break;
            }
        }
    }
    neighborStrongholdCache[remoteName] = suspended;
    return suspended;
}

/** Invader claimed the controller. A short Invader reservation is not this. */
function invaderOwnsController(remoteName) {
    if (!remoteName) return false;
    const vis = Game.rooms[remoteName];
    const controller = vis && vis.controller;
    if (controller) {
        const owner = controller.owner && controller.owner.username;
        return owner === 'Invader';
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    return !!(intel && intel.owner === 'Invader');
}

/**
 * Stop staffing this remote. A stronghold on the mining route keeps the
 * paper claim so it restaffs when the core timer ends. An Invader owner is
 * also closed.
 */
function remoteEconomySuspended(remoteName) {
    return invaderOwnsController(remoteName) || neighborStrongholdSuspends(remoteName)
        || ledgerDropped(remoteName) || coreBlocksRoom(remoteName).block;
}

/** Stage b: suspended after a long net-negative ledger window (module.remoteLedger). */
function ledgerDropped(remoteName) {
    try {
        return require('module.remoteLedger').isDropped(remoteName);
    } catch (e) {
        return false;
    }
}

/** Player or Invader owns it, or a non-Invader reservation holds it. Level 0 is not enough. */
function remoteClosedToCivilians(intel) {
    if (!intel) return false;
    if (intel.owner && intel.owner !== MY_USERNAME) return true;
    if (intel.level && intel.owner !== MY_USERNAME) return true;
    if (intel.reservation && intel.reservation !== MY_USERNAME && intel.reservation !== 'Invader') return true;
    return false;
}

/**
 * Miner is in the source room, or one room off it and not sitting at home.
 * Overmind only buys haul power for a site that already has a miner
 * (bencbartlett/Overmind src/overlords/core/transporter.ts).
 */
function harvesterCoversSource(harvester) {
    if (!harvester || harvester.spawning) return false;
    const mem = harvester.memory;
    if (!mem || mem.recycling) return false;
    const dest = mem.destination;
    if (!dest || !harvester.room) return false;
    if (harvester.room.name === dest) return true;
    if (harvester.room.name === mem.colony) return false;
    return Game.map.getRoomLinearDistance(harvester.room.name, dest) <= 1;
}

/**
 * Adjacent paper with no harvester (or queue). Keep through a
 * live invader TTL; drop towers, cores, foreign res, and idle unstaffed neighbors.
 * A neighbor stronghold is not idle — keep the claim and restaff when it ends.
 */
function adjacentPaperShouldDrop(colonyName, remoteName) {
    if (!remoteName || isSkRoomName(remoteName)) return false;
    if (hasLiveRemoteStaff(colonyName, remoteName)) return false;
    if (neighborStrongholdSuspends(remoteName)) return false;
    if (remotePersistentBlock(remoteName)) return true;
    if (foreignReservationTicks(remoteName) > 0) return true;
    if (remoteCombatBlocksMining(remoteName)) return false;
    return true;
}

let combatBlockTick = -1;
const skCombatBlockCache = Object.create(null);
const remoteCombatBlockCache = Object.create(null);

function resetCombatBlockCache() {
    if (combatBlockTick === Game.time) return;
    combatBlockTick = Game.time;
    for (const key in skCombatBlockCache) delete skCombatBlockCache[key];
    for (const key in remoteCombatBlockCache) delete remoteCombatBlockCache[key];
}

function armedCombatPower(creeps, includeHeal) {
    let power = 0;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c.hasActiveBodyparts(ATTACK) && !c.hasActiveBodyparts(RANGED_ATTACK)
            && !(includeHeal && c.hasActiveBodyparts(HEAL))) continue;
        power += c.combatPower || 0;
    }
    return power;
}

/**
 * Live friendlies already in the room beat live hostiles. Inbound INTEL.friendlyPower
 * does not count — a 1A on the miner still gets the kill while patrol is a room away.
 */
function visionCombatCovered(room) {
    if (room._visionCombatCoveredTick === Game.time) return room._visionCombatCovered;
    const covered = armedCombatPower(room.friendlyCreeps, false)
        > armedCombatPower(room.hostileCreeps, true);
    room._visionCombatCoveredTick = Game.time;
    room._visionCombatCovered = covered;
    return covered;
}

// Fat low-MOVE bodies close slower than a 1M harass. 12 tiles is ~6–12 ticks
// of head start before ranged range, enough to reach a nearby exit.
const CIVILIAN_FLEE_RANGE = 12;

function isOwnedRoomName(name) {
    if (!name) return false;
    if (typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && MY_ROOM_SET.has) return MY_ROOM_SET.has(name);
    return typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.includes(name);
}

function civilianShouldFlee(creep) {
    const room = creep.room;
    if (!room || isOwnedRoomName(room.name)) return false;
    // hostileCreeps already excludes Source Keepers, so SK rooms still flee
    // invaders/players at CIVILIAN_FLEE_RANGE and kite keepers via skSafety.
    const towers = room.towers || [];
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        if (t && !t.my && t.store && t.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST) return true;
    }
    const hostiles = room.hostileCreeps;
    if (hostiles && hostiles.length) {
        for (let i = 0; i < hostiles.length; i++) {
            const h = hostiles[i];
            if (!h.hasActiveBodyparts(ATTACK) && !h.hasActiveBodyparts(RANGED_ATTACK)) continue;
            if (creep.pos.getRangeTo(h) <= CIVILIAN_FLEE_RANGE) return true;
        }
    }
    // Player took the remote: damaged civilians go home instead of mining
    // into a room we do not hold.
    if (creep.hits < creep.hitsMax && !remoteIsHeld(room.name)) return true;
    return false;
}

/** Our reservation/ownership, or unreserved. Player reserved/owned is not held. */
function remoteIsHeld(roomName) {
    if (!roomName) return false;
    if (isOwnedRoomName(roomName)) return true;
    const vis = Game.rooms[roomName];
    const controller = vis && vis.controller;
    if (controller) {
        const owner = controller.owner && controller.owner.username;
        if (owner) return owner === MY_USERNAME;
        const res = controller.reservation && controller.reservation.username;
        return !res || res === MY_USERNAME || res === 'Invader';
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel) return true;
    if (intel.owner && intel.owner !== MY_USERNAME) return false;
    if (intel.level) return false;
    const res = intel.reservation;
    if (res && res !== MY_USERNAME && res !== 'Invader') return false;
    return true;
}

const PLAYER_SIGHTING_HOT = 600;

function remoteOriginStillHot(roomName) {
    if (!roomName || isOwnedRoomName(roomName)) return false;
    const vis = Game.rooms[roomName];
    if (vis) {
        const towers = vis.towers || [];
        for (let i = 0; i < towers.length; i++) {
            const t = towers[i];
            if (t && !t.my && t.store && t.store[RESOURCE_ENERGY] >= TOWER_ENERGY_COST) return true;
        }
        const hostiles = vis.hostileCreeps || [];
        for (let i = 0; i < hostiles.length; i++) {
            const h = hostiles[i];
            if (h.hasActiveBodyparts(ATTACK) || h.hasActiveBodyparts(RANGED_ATTACK)) return true;
        }
        return false;
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel) return false;
    if (intel.invaderTTL && intel.invaderTTL > Game.time) return true;
    if (intel.lastPlayerSighting && intel.lastPlayerSighting + PLAYER_SIGHTING_HOT > Game.time) return true;
    if (intel.threatLevel >= 3) {
        const seen = intelObservationTick(intel);
        if (seen && seen + PLAYER_SIGHTING_HOT > Game.time) return true;
    }
    return false;
}

/**
 * Live combat/stronghold that should pause SK mining. Stale threatLevel from a
 * previous invader wave must not drop the assignment forever once we have no vision.
 */
function skCombatBlocksMining(remoteName) {
    if (!remoteName) return false;
    resetCombatBlockCache();
    if (skCombatBlockCache[remoteName] !== undefined) return skCombatBlockCache[remoteName];
    const intel = INTEL[remoteName];
    if (!intel) {
        skCombatBlockCache[remoteName] = false;
        return false;
    }
    const vis = Game.rooms[remoteName];
    if (vis) {
        const blocked = coreBlocksRoom(remoteName).block || visionHasArmedHostiles(vis);
        skCombatBlockCache[remoteName] = blocked;
        return blocked;
    }
    const blocked = coreBlocksRoom(remoteName).block
        || !!(intel.invaderTTL && intel.invaderTTL > Game.time)
        || !!(intel.threatLevel > 1 && intelObservationTick(intel) + 300 > Game.time);
    skCombatBlockCache[remoteName] = blocked;
    return blocked;
}

/**
 * Live combat that should pause regular remote harvest / restaff. Patrol already
 * beating the room must not dump the pipeline. Same freshness rules as SK: a past
 * invader wave must not freeze the remote after vision (and threatLevel) goes stale.
 */
function remoteCombatBlocksMining(remoteName) {
    if (!remoteName) return false;
    resetCombatBlockCache();
    if (remoteCombatBlockCache[remoteName] !== undefined) return remoteCombatBlockCache[remoteName];
    const intel = INTEL[remoteName];
    if (!intel) {
        remoteCombatBlockCache[remoteName] = false;
        return false;
    }
    const vis = Game.rooms[remoteName];
    if (vis) {
        let blocked = coreBlocksRoom(remoteName).block;
        if (!blocked && visionHasArmedHostiles(vis)) blocked = !visionCombatCovered(vis);
        remoteCombatBlockCache[remoteName] = blocked;
        return blocked;
    }
    const blocked = coreBlocksRoom(remoteName).block
        || !!(intel.invaderTTL && intel.invaderTTL > Game.time)
        || !!(intel.threatLevel > 1 && intelObservationTick(intel) + 300 > Game.time);
    remoteCombatBlockCache[remoteName] = blocked;
    return blocked;
}

function shouldSkipRemotePrune(colonyRoom, remoteName) {
    if (Memory.avoidRemotes && _.includes(Memory.avoidRemotes, remoteName)) return true;
    if (!INTEL[remoteName]) {
        // Assigned SK rooms keep their claim through a vision gap. Source
        // ids return with the next guard; dropping here emptied the list
        // around first-gen attacker death (~t1850) while pickable stayed true.
        return !isSkRoomName(remoteName);
    }
    // Funnel keeps adj SK through the pickColony skip. Those claims sit
    // unstaffed (spawn is for upgraders) and block RCL8 parents.
    try {
        const {isFunnelRoom, empireHasRcl8Terminal} = require('module.colonyProfile');
        if (isFunnelRoom(colonyRoom) && empireHasRcl8Terminal()) return true;
    } catch (e) { /* optional */
    }
    if (isSectorCenterRoomName(remoteName)) {
        if (!isSectorCenterAddOn(colonyRoom.name, remoteName)) return true;
        if (INTEL[remoteName].owner || obstaclesBlockMining(INTEL[remoteName], colonyRoom.name, remoteName)) return true;
        if (INTEL[remoteName].roomHeat > 250 && intelObservationTick(INTEL[remoteName]) + CREEP_LIFE_TIME > Game.time) return true;
        return false;
    }
    const isSk = !!(INTEL[remoteName].sk || (global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(remoteName)));
    if (isSk && !skRoomPickable(colonyRoom, remoteName)) return true;
    if (isSk) {
        // A short invader wave pauses spawn. Keep a pickable claim so the
        // sector-center add-on is not orphaned for the length of the wave.
        return false;
    }
    if (allyHoldsRemote(remoteName)) return true;
    // Next door: keep the assignment through a short invader TTL. Unstaffed
    // paper (towers, cores, foreign res, idle) drops in pruneRoomRemoteTargets.
    if (isExitNeighbor(colonyRoom.name, remoteName)) {
        if (INTEL[remoteName].owner && INTEL[remoteName].owner !== MY_USERNAME) return true;
        if (pickColonyForAdjacentRemote(remoteName) !== colonyRoom.name) return true;
        // Keep a walkable neighbor through a short visible reservation fight.
        // Unvisioned foreign claims cannot be contested and sat on [Er] for hours.
        if (foreignReservationTicks(remoteName) >= 400) return true;
        if (foreignReservationTicks(remoteName) > 0 && !Game.rooms[remoteName]) return true;
        return false;
    }
    // Transient combat pauses spawn (shouldSkipRemote) but must not drop the
    // assignment — restaffing after every invader wave is an income hole.
    if (INTEL[remoteName].level || !INTEL[remoteName].sources) return true;
    if (INTEL[remoteName].reservation && ![MY_USERNAME, 'Invader'].includes(INTEL[remoteName].reservation)) return true;
    if (obstaclesBlockMining(INTEL[remoteName], colonyRoom.name, remoteName)) return true;
    return false;
}

// Heap list is wiped on global reset. Vision can re-paper one source before
// the rest, which looks like a prune to empty haulers. Re-add live workers
// only in that window — mid-life bodies must not restore a pruned source
// and refill the spawn cap.
function seedTargetsFromLiveWorkers(colonyName) {
    if (global.isPostResetDangerWindow && !global.isPostResetDangerWindow()) return;
    if (!ROOM_REMOTE_TARGETS[colonyName]) ROOM_REMOTE_TARGETS[colonyName] = [];
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    const have = new Set();
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] && targets[i].source) have.add(targets[i].source);
    }
    eachLiveCreep((c) => {
        if (!c.my || !c.memory || c.memory.colony !== colonyName || c.memory.recycling) return;
        const role = c.memory.role;
        let source;
        let remote;
        if (role === 'remoteHauler') {
            source = c.memory.other && c.memory.other.source;
            remote = c.memory.other && c.memory.other.remoteRoom;
        } else if (role === 'remoteHarvester') {
            source = (c.memory.other && c.memory.other.source) || c.memory.assignment;
            remote = c.memory.destination;
        } else return;
        if (!source || !remote || have.has(source)) return;
        let score = 99;
        const data = INTEL[remote] && INTEL[remote].remoteSourceData;
        if (data) {
            for (let j = 0; j < data.length; j++) {
                if (data[j].source === source) {
                    if (data[j].score) score = data[j].score;
                    break;
                }
            }
        }
        targets.push({room: remote, source, score});
        have.add(source);
    });
}

function pruneRoomRemoteTargets(colonyName, colonyRoom) {
    seedTargetsFromLiveWorkers(colonyName);
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return;
    ensureClaimIndex();
    const kept = [];
    const removedByRoom = {};
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        let keep = true;
        let why = '';
        if (shouldSkipRemotePrune(colonyRoom, s.room)) {
            keep = false;
            why = 'skipPrune';
        } else if (isExitNeighbor(colonyName, s.room)) {
            if (pickColonyForAdjacentRemote(s.room) !== colonyName) {
                keep = false;
                why = 'otherColony';
            } else if (adjacentPaperShouldDrop(colonyName, s.room)) {
                keep = false;
                why = 'adjacentPaper';
            }
        } else if (isRemoteClaimedByOther(colonyName, s.room, s.source)) {
            const prefer = preferredColonyForRemote(s.room);
            if (prefer && prefer !== colonyName) {
                keep = false;
                why = 'claimedByOther';
            }
        } else if (!isRemoteSourceWorthMining(colonyRoom, s, {assigned: true})) {
            keep = false;
            why = 'notWorth';
        } else if (!isSkRoomName(s.room) && !isSectorCenterRoomName(s.room)
            && !hasLiveRemoteStaff(colonyName, s.room)
            && !remoteCombatBlocksMining(s.room)
            && !neighborStrongholdSuspends(s.room)) {
            // Far paper with only a reserver/builder still counted as live work.
            // A neighbor stronghold keeps the claim; spawn stays skipped.
            keep = false;
            why = 'noStaff';
        }
        if (keep) {
            kept.push(s);
        } else if (s.source) {
            if (!removedByRoom[s.room]) {
                removedByRoom[s.room] = [];
                logRemoteDrop(colonyName, s.room, why || 'prune');
            }
            removedByRoom[s.room].push(s.source);
        }
    }
    ROOM_REMOTE_TARGETS[colonyName] = kept;
    for (const remoteName in removedByRoom) {
        unindexColonyRemote(colonyName, remoteName, removedByRoom[remoteName]);
    }
    pruneExcessSkRooms(colonyName);
    pruneOrphanSectorCenters(colonyName);
    pruneRemoteRoomCount(colonyName, colonyRoom);
    pruneToStaffCap(colonyName, colonyRoom);
    try {
        require('remoteCpu').maybeDropOne(colonyName);
    } catch (e) { /* cpu ledger is optional */
    }
    try {
        require('remoteBudget').dropUnchosen(colonyName);
    } catch (e) { /* budget module is optional */
    }
}

function worstFarRoomScore(colonyName, targets) {
    let worst = null;
    const seen = {};
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (!s || !s.room || seen[s.room]) continue;
        seen[s.room] = true;
        if (isExitNeighbor(colonyName, s.room) || isSectorCenterRoomName(s.room)) continue;
        const score = s.score;
        if (score === undefined || score === null || !isFinite(score)) continue;
        if (worst === null || score > worst) worst = score;
    }
    return worst;
}

function worstRestSourceScore(colonyName, targets) {
    let worst = null;
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (!s || !s.room) continue;
        if (isExitNeighbor(colonyName, s.room) || isSkRoomName(s.room)) continue;
        const score = s.score;
        if (score === undefined || score === null || !isFinite(score)) continue;
        if (worst === null || score > worst) worst = score;
    }
    return worst;
}

function countAssignedRemoteRooms(colonyName, exceptRoom) {
    const targets = ROOM_REMOTE_TARGETS[colonyName];
    if (!targets || !targets.length) return 0;
    const seen = {};
    let n = 0;
    for (let i = 0; i < targets.length; i++) {
        const room = targets[i] && targets[i].room;
        if (!room || seen[room] || room === exceptRoom) continue;
        if (isSectorCenterRoomName(room)) continue;
        try {
            if (require('remoteBudget').netHeld(room)) continue;
        } catch (e) { /* budget optional */
        }
        seen[room] = true;
        n++;
    }
    return n;
}

/**
 * New remotes must beat the current worst assignment by SCORE_BORDERLINE_MARGIN
 * when the colony is at room or staff cap. Adjacent / SK rooms use the same
 * pre-harvest energy-per-CPU floor as every other remote.
 */
function canIngestRemoteSource(colonyRoom, sourceEntry) {
    if (!colonyRoom || !sourceEntry || !sourceEntry.room) return false;
    const colonyName = colonyRoom.name;
    const remoteName = sourceEntry.room;
    const targets = ROOM_REMOTE_TARGETS[colonyName] || [];
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] && targets[i].source === sourceEntry.source) return true;
    }
    // A colony with no storage of its own keeps one remote room. A second
    // room is refused here; more sources in the kept room still ingest.
    if (!colonyHasOwnStorage(colonyRoom) && countAssignedRemoteRooms(colonyName, remoteName) >= 1) {
        return false;
    }
    if (colonyHomeHaulBacklogged(colonyRoom)) return noteSkGate(colonyName, remoteName, 'haulBacklog') === null;
    // Net or floor park holds the remote. Exit neighbors and keeper rooms
    // go through admit like every other remote.
    try {
        const budget = require('remoteBudget');
        if (budget.netHeld(remoteName)) {
            noteSkGate(colonyName, remoteName, 'netHeld');
            return false;
        }
        if (!budget.admit(remoteName)) {
            noteSkGate(colonyName, remoteName, 'admit');
            return false;
        }
        if (preHarvestEpc(colonyRoom, sourceEntry) < budget.ENERGY_PER_CPU_FLOOR) {
            noteSkGate(colonyName, remoteName, 'epc');
            return false;
        }
    } catch (e) { /* budget is optional until the module loads */
    }
    for (let i = 0; i < targets.length; i++) {
        if (targets[i] && targets[i].room === remoteName) return true;
    }
    try {
        const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
        if (saved && saved.rooms && saved.rooms.indexOf(remoteName) !== -1) return true;
    } catch (e) { /* optional */
    }
    let mine = 0;
    let slack = 1.15;
    try {
        mine = preHarvestEpc(colonyRoom, sourceEntry);
        slack = require('remoteBudget').HOLD_SLACK;
    } catch (e) { /* estimator optional */
    }
    const maxRooms = maxRemoteRoomsForColony(colonyRoom);
    if (countAssignedRemoteRooms(colonyName) >= maxRooms) {
        const worst = worstHeldEpc(colonyRoom, colonyName, remoteName);
        if (!(mine > worst * slack)) return noteSkGate(colonyName, remoteName, 'roomCap') === null;
    }
    const cap = remoteSourceStaffCap(colonyRoom);
    if (countColonyRemoteSources(colonyName) >= cap) {
        const worst = worstHeldEpc(colonyRoom, colonyName, remoteName);
        if (!(mine > worst * slack)) return noteSkGate(colonyName, remoteName, 'staffCap') === null;
    }
    return true;
}

function worstHeldEpc(colonyRoom, colonyName, exceptRoom) {
    const targets = ROOM_REMOTE_TARGETS[colonyName] || [];
    let worst = Infinity;
    const seen = Object.create(null);
    for (let i = 0; i < targets.length; i++) {
        const name = targets[i] && targets[i].room;
        if (!name || name === exceptRoom || seen[name] || isSectorCenterRoomName(name)) continue;
        seen[name] = 1;
        const epc = remoteBlendedEpc(colonyRoom, name);
        if (epc == null) continue;
        if (epc < worst) worst = epc;
    }
    return worst === Infinity ? 0 : worst;
}

function getCandidateRemotesForProbe(colonyRoom) {
    const colony = colonyRoom.name;
    const seen = new Set();
    const ordered = [];
    const probeMax = cfg('REMOTE_ROUTE_PROBE_MAX', DEFAULT_PROBE_MAX);
    const linearMax = cfg('REMOTE_LINEAR_MAX', DEFAULT_LINEAR_MAX);

    const add = (rName, priority, alreadyEligible) => {
        if (seen.has(rName)) return false;
        if (!alreadyEligible && !remoteIntelEligible(colonyRoom, rName)) return false;
        // SK rooms use the same list, out to about 2 hops. Ranking by
        // blended epc decides which ones stay; adjacency is not a filter.
        if (priority > 0 && isSkRoomName(rName) && !skWithinHopRange(colony, rName)) return false;
        seen.add(rName);
        ordered.push({room: rName, priority});
        return true;
    };

    // Priority 0: already assigned (always include for ingest/prune).
    const targets = ROOM_REMOTE_TARGETS[colony] || [];
    for (let i = 0; i < targets.length; i++) add(targets[i].room, 0);

    // Use intel indexes only (O(index) not O(all INTEL)).
    const idx = global.getIntelIndexes ? global.getIntelIndexes() : null;
    const activeRemotes = idx && idx.activeRemotes ? [...idx.activeRemotes] : [];
    for (let i = 0; i < activeRemotes.length; i++) {
        const rName = activeRemotes[i];
        if (seen.has(rName)) continue;
        const intel = INTEL[rName];
        if (!intel || !intel.remoteSourceData) continue;
        if (Game.map.getRoomLinearDistance(colony, rName) > linearMax) continue;
        let priority = 2;
        for (let j = 0; j < intel.remoteSourceData.length; j++) {
            if (intel.remoteSourceData[j].colony === colony) {
                priority = 1;
                break;
            }
        }
        add(rName, priority);
    }

    // Discovery pool: unowned sources within linear range.
    const unowned = idx && idx.unownedSources;
    const pool = [];
    if (unowned) for (const rName of unowned) {
        if (seen.has(rName)) continue;
        const linear = Game.map.getRoomLinearDistance(colony, rName);
        if (linear > linearMax) continue;
        if (!remoteIntelEligible(colonyRoom, rName)) continue;
        const intel = INTEL[rName];
        pool.push({
            room: rName,
            sources: (intel && intel.sources) || 1,
            linear,
            adj: isExitNeighbor(colony, rName) ? 0 : 1,
            stale: !intel || !intel.cached || intel.cached + 5000 < Game.time ? 1 : 0,
        });
    }

    pool.sort((a, b) => {
        if (b.sources !== a.sources) return b.sources - a.sources;
        if (a.adj !== b.adj) return a.adj - b.adj;
        if (a.linear !== b.linear) return a.linear - b.linear;
        return b.stale - a.stale;
    });

    const slots = Math.max(0, probeMax - ordered.length);
    let cursor = colonyRoom.memory.remoteProbeCursor || 0;
    if (pool.length && slots > 0) {
        for (let i = 0; i < slots; i++) {
            const entry = pool[(cursor + i) % pool.length];
            add(entry.room, 10 + entry.linear, true);
        }
        colonyRoom.memory.remoteProbeCursor = (cursor + slots) % pool.length;
    }

    ordered.sort((a, b) => a.priority - b.priority);

    // Never drop current assignments; cap discovery extras.
    let assignedCount = 0;
    for (let i = 0; i < ordered.length; i++) {
        if (ordered[i].priority === 0) assignedCount++;
    }
    const cap = Math.max(assignedCount, probeMax);
    const out = [];
    for (let i = 0; i < ordered.length && out.length < cap; i++) {
        out.push(ordered[i].room);
    }
    return out;
}

function bootstrapRemoteRoomOnVision(room) {
    if (room.controller && room.controller.my) return;
    if (!room.sources.length) return;
    const roomIntel = INTEL[room.name];
    if (!roomIntel || roomIntel.owner) return;

    pruneRemoteRoomParents(room.name);

    if (isSectorCenterRoomName(room.name)) {
        if (typeof MY_ROOMS === 'undefined' || !MY_ROOMS) return;
        for (let i = 0; i < MY_ROOMS.length; i++) {
            const colony = MY_ROOMS[i];
            if (getSectorCenterSkParent(colony, room.name)) trackRemoteRoom(room.name, colony);
        }
        return;
    }

    if (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) {
        let bordered = false;
        for (let i = 0; i < MY_ROOMS.length; i++) {
            if (isExitNeighbor(MY_ROOMS[i], room.name)) {
                bordered = true;
                break;
            }
        }
        if (bordered) {
            const pick = pickColonyForAdjacentRemote(room.name);
            if (!pick) return;
            ensureAdjacentMiningRoute(pick, room.name);
            trackRemoteRoom(room.name, pick);
            return;
        }
    }

    bootstrapDistantParent(room);
}

function miningRouteKnown(colonyName, remoteName) {
    if (getMiningRouteRecord(remoteName, colonyName)) return true;
    if (getStaleMiningRouteRecord(remoteName, colonyName)) return true;
    const cached = getRoute(colonyName, remoteName);
    return cached === 'failed' || !!(cached && cached.length);
}

/**
 * Parent a non-adjacent remote to the nearest RCL4+ colony that has a safe
 * route. The closest room is not always routable; keep walking the linear
 * list. At most one live findRoute — later colonies use a cached route only.
 */
function bootstrapDistantParent(room) {
    const sk = isSkRoomName(room.name);
    if (sk && typeof SK_MINING !== 'undefined' && !SK_MINING) return;
    if (!MY_ROOMS) return;
    const linearMax = cfg('REMOTE_LINEAR_MAX', DEFAULT_LINEAR_MAX);
    let funnelMod = null;
    const ordered = [];
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const colony = MY_ROOMS[i];
        if (!colony || colony === room.name) continue;
        const linear = Game.map.getRoomLinearDistance(room.name, colony);
        if (linear > (sk ? SK_MAX_ROUTE_HOPS : linearMax)) continue;
        const colonyRoom = Game.rooms[colony];
        if (!colonyRoom || !colonyRoom.controller || colonyRoom.controller.level < 4) continue;
        if (sk && (colonyRoom.level || colonyRoom.controller.level || 0) < (typeof SK_MINING_LEVEL === 'number' ? SK_MINING_LEVEL : 7)) continue;
        if (colonyRemoteHardBlocked(colony)) continue;
        if (typeof roomStatus === 'function' && roomStatus(room.name) !== roomStatus(colony)) continue;
        try {
            if (!funnelMod) funnelMod = require('module.colonyProfile');
            if (funnelMod.isFunnelRoom(colonyRoom) && funnelMod.empireHasRcl8Terminal()) continue;
        } catch (e) { /* optional */
        }
        ordered.push({colony, linear});
    }
    if (!ordered.length) return;
    ordered.sort((a, b) => a.linear - b.linear);

    let liveLeft = 1;
    const viable = [];
    for (let i = 0; i < ordered.length; i++) {
        const colony = ordered[i].colony;
        const known = miningRouteKnown(colony, room.name);
        const allowLive = !known && liveLeft > 0;
        const rec = getMiningRouteRecord(room.name, colony)
            || probeMiningRoute(colony, room.name, {allowLive});
        if (allowLive) liveLeft = 0;
        if (rec && rec.safe) {
            if (sk && rec.route && rec.route.length > SK_MAX_ROUTE_HOPS) continue;
            viable.push(colony);
        }
    }
    if (!viable.length) return;
    const pick = pickDistantFrom(room.name, viable);
    if (pick) trackRemoteRoom(room.name, pick);
}

function maybeRefreshRemoteIntel(rName) {
    const visRoom = Game.rooms[rName];
    if (!visRoom) return;
    const intel = INTEL[rName];
    if (intel && intel.microUpdate + 150 >= Game.time) return;
    visRoom.cacheRoomIntel();
}

// Heap cache for visible-path remote scores — pathOnly shibMove never hits creep path cache.
// Must outlive remoteCreepQueue's CREEP_LIFE_TIME refresh. 500 meant every
// refresh recached every source with a 4000-op pathOnly search (~80 CPU).
const SCORE_PATH_TTL = 3200;
let scorePathCacheTick = -1;
/** @type {Object.<string, {tick: number, cost: number}>} */
const scorePathCache = Object.create(null);

function scorePathCacheKey(sourceId, colonyName) {
    return `${sourceId}|${colonyName}|nosk`;
}

function getCachedSourceScore(sourceId, colonyName) {
    const entry = scorePathCache[scorePathCacheKey(sourceId, colonyName)];
    if (!entry) return null;
    if (entry.tick + SCORE_PATH_TTL <= Game.time) return null;
    return entry.cost;
}

function setCachedSourceScore(sourceId, colonyName, cost) {
    // Opportunistic prune once per tick when the map grows large.
    if (scorePathCacheTick !== Game.time) {
        scorePathCacheTick = Game.time;
        if (Object.keys(scorePathCache).length > 200) {
            for (const k in scorePathCache) {
                if (scorePathCache[k].tick + SCORE_PATH_TTL <= Game.time) delete scorePathCache[k];
            }
        }
    }
    scorePathCache[scorePathCacheKey(sourceId, colonyName)] = {tick: Game.time, cost};
}

function calculateRemoteSourceScore(room, source, colonyName) {
    if (!Game.rooms[colonyName] || !Game.rooms[colonyName].memory) return Infinity;

    const max = remoteDistanceMax();
    const estimate = getRouteEstimateScore(room.name, colonyName);
    if (estimate === null) return Infinity;

    const roomVisible = !!Game.rooms[room.name];
    if (!roomVisible) {
        if (estimate < max - SCORE_BORDERLINE_MARGIN
            && isRemoteSourceScoreAcceptable(colonyName, room.name, estimate)) {
            return estimate;
        }
        return Infinity;
    }

    const cached = getCachedSourceScore(source.id, colonyName);
    if (cached !== null) return cached;

    // Hop estimate already says this remote is worth mining. Skip the
    // 4000-op pathOnly search that billed ~80 as remoteCreepQueue.
    if (estimate < max - SCORE_BORDERLINE_MARGIN
        && isRemoteSourceScoreAcceptable(colonyName, room.name, estimate)) {
        setCachedSourceScore(source.id, colonyName, estimate);
        return estimate;
    }

    const route = getMiningRouteRooms(colonyName, room.name);
    // No known mining route: estimate only — never cold multi-room PathFinder + findRoute.
    if (!route.length) {
        if (estimate <= max && isRemoteSourceScoreAcceptable(colonyName, room.name, estimate)) {
            setCachedSourceScore(source.id, colonyName, estimate);
            return estimate;
        }
        return Infinity;
    }

    const colony = Game.rooms[colonyName];
    let hubXY = null;
    try {
        hubXY = require('planDoc').getHub(colony);
    } catch (e) {
        hubXY = colony.memory.bunkerHub;
    }
    const target = colony.storage
        || (hubXY
            ? new RoomPosition(hubXY.x, hubXY.y, colonyName)
            : new RoomPosition(25, 25, colonyName));

    const pathResult = source.pos.shibMove(target, {
        route,
        range: 1,
        noLiveRoute: true,
        maxOps: 4000,
        // Haul distance, not combat routing. Keeper blankets are cost 250 and
        // pushed SK/center sources over REMOTE_DISTANCE_MAX even one hop away.
        ignoreSk: true,
    });
    if (!pathResult || pathResult.incomplete || typeof pathResult.cost !== 'number') {
        // Vision without a complete path still allows hop-viable remotes via estimate.
        if (estimate <= max && isRemoteSourceScoreAcceptable(colonyName, room.name, estimate)) {
            setCachedSourceScore(source.id, colonyName, estimate);
            return estimate;
        }
        return Infinity;
    }

    const raw = Math.ceil(pathResult.cost / 2);
    // Cap windy paths at estimate * mult instead of rejecting — otherwise scouting a
    // hop-viable remote permanently blocks it when the walk path is longer than expected.
    const pathCap = Math.ceil(estimate * remoteScorePathMult());
    const capped = Math.min(raw, pathCap);
    if (capped > max || !isRemoteSourceScoreAcceptable(colonyName, room.name, capped)) {
        setCachedSourceScore(source.id, colonyName, Infinity);
        return Infinity;
    }
    setCachedSourceScore(source.id, colonyName, capped);
    return capped;
}

function getActiveRemoteRooms(colonyRoom, shouldSkipRemote, deps = {}) {
    const colony = colonyRoom.name;
    const rooms = new Set();

    for (const s of (ROOM_REMOTE_TARGETS[colony] || [])) {
        if (shouldSkipRemote(colonyRoom, s.room) || isRemoteClaimedByOther(colony, s.room, s.source)) continue;
        if (isExitNeighbor(colony, s.room)
            || isRemoteSourceScoreAcceptable(colony, s.room, s.score, {allowMissingEstimate: true})) {
            rooms.add(s.room);
        }
    }

    const liveRemotes = deps.liveRemoteRooms;
    if (liveRemotes) {
        for (const r of liveRemotes) {
            if (!shouldSkipRemote(colonyRoom, r) && !isRemoteClaimedByOther(colony, r)) rooms.add(r);
        }
    }

    return [...rooms];
}

function shouldProcessRemote(colonyRoom, remoteName, deps) {
    const colony = colonyRoom.name;
    const max = remoteDistanceMax();
    if (deps.shouldSkipRemote(colonyRoom, remoteName)) return false;
    if (isRemoteClaimedByOther(colony, remoteName)) return false;

    if ((ROOM_REMOTE_TARGETS[colony] || []).some(s =>
        s.room === remoteName && (isExitNeighbor(colony, remoteName)
            || isRemoteSourceScoreAcceptable(colony, s.room, s.score, {allowMissingEstimate: true})))) {
        return true;
    }
    if (deps.getCreepCount(undefined, 'remoteHarvester', remoteName)) return true;
    if (deps.getCreepCount(undefined, 'reserver', remoteName)) return true;
    if (deps.countQueuedRole(colony, 'remoteHarvester', remoteName)) return true;
    if (deps.countQueuedRole(colony, 'reserver', remoteName)) return true;

    const rec = getMiningRouteRecord(remoteName, colony);
    return !!(rec && rec.safe && rec.estimateScore <= max);
}

function isContestedRemoteCandidate(colonyRoom, remoteName) {
    if (!remoteName || !INTEL[remoteName]) return false;
    if (roomStatus(remoteName) !== roomStatus(colonyRoom.name)) return false;
    const intel = INTEL[remoteName];
    if (intel.sk || intel.safemode || intel.towers || intel.obstacles || !intel.sources) return false;
    if (allyHoldsRemote(remoteName)) return false;
    const holder = intel.owner
        || (intel.reservation && intel.reservation !== MY_USERNAME && intel.reservation !== 'Invader'
            ? intel.reservation : null)
        || (intel.user && intel.user !== 'Invader' ? intel.user : null);
    if (!holder || holder === MY_USERNAME) return false;
    if ((intel.lastContest || 0) + (CREEP_LIFE_TIME * 4) >= Game.time) return false;
    const adjacent = isExitNeighbor(colonyRoom.name, remoteName);
    const assigned = colonyHasRemoteTarget(colonyRoom.name, remoteName);
    if (!adjacent && !assigned) {
        const estimate = getRouteEstimateScore(remoteName, colonyRoom.name);
        if (estimate === null) return false;
        if (!isRemoteSourceWorthMining(colonyRoom, {room: remoteName, score: estimate})) return false;
    }
    return true;
}

function isBlockedRemoteCandidate(colonyRoom, remoteName) {
    if (!remoteName || !INTEL[remoteName]) return false;
    if (isOwnedRoomName(remoteName)) return false;
    if (roomStatus(remoteName) !== roomStatus(colonyRoom.name)) return false;
    const intel = INTEL[remoteName];
    if (!intel.obstacles) return false;
    if (intel.sk || intel.owner) return false;
    if (intel.safemode && intel.safemode > Game.time) return false;
    return true;
}

/**
 * Leftover bunker walls mark INTEL.obstacles even when sources are still
 * walkable from a neighboring colony. Adjacent rooms still mine; cleaners
 * open the rest. Farther remotes stay skipped.
 */
function obstaclesBlockMining(intel, colonyName, remoteName) {
    if (!intel || !intel.obstacles) return false;
    if (colonyName && remoteName && isExitNeighbor(colonyName, remoteName)) return false;
    return true;
}

const SK_UNGUARDED_RECYCLE_TICKS = 100;

function skPartCost(name, fallback) {
    const table = typeof BODYPART_COST === 'object' && BODYPART_COST ? BODYPART_COST : {};
    const key = typeof name === 'string' ? name : fallback;
    return table[key] > 0 ? table[key] : fallback;
}

// 17 ATTACK, 2 RANGED_ATTACK, 6 HEAL, 25 MOVE. Tigga keeperGuard2 costs 4410.
const SK_ATTACKER_COST = SK_GUARD_ATTACK * skPartCost(typeof ATTACK !== 'undefined' ? ATTACK : 'attack', 80)
    + SK_GUARD_RANGED * skPartCost(typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack', 150)
    + SK_GUARD_HEAL * skPartCost(typeof HEAL !== 'undefined' ? HEAL : 'heal', 250)
    + SK_GUARD_MOVE * skPartCost(typeof MOVE !== 'undefined' ? MOVE : 'move', 50);
const SK_GUARD_DEPENDENT_ROLES = new Set([
    'remoteHarvester', 'remoteHauler', 'remoteBuilder', 'roadBuilder', 'commodityMiner',
    'invaderKillerSk',
]);
const skUnguardedSince = Object.create(null);

function isSkRoomName(roomName) {
    return !!(INTEL[roomName] && INTEL[roomName].sk)
        || !!(global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(roomName));
}

let liveSkTick = -1;
const liveSkByDest = Object.create(null);
const onSiteSkByDest = Object.create(null);

function refreshLiveSkAttackers() {
    if (liveSkTick === Game.time) return;
    liveSkTick = Game.time;
    // Drop unguarded timers for creeps that no longer exist so a stale timer
    // cannot suppress or trigger a recycle for a later creep of the same name.
    if (Game.time % 100 === 0) {
        for (const name in skUnguardedSince) {
            if (!Game.creeps[name]) delete skUnguardedSince[name];
        }
    }
    for (const key in liveSkByDest) delete liveSkByDest[key];
    for (const key in onSiteSkByDest) delete onSiteSkByDest[key];
    // Only spawned creeps. A queued SKAttacker used to count as coverage, so
    // cheap harvesters/haulers spawned while the guard body never did.
    let budget = null;
    try { budget = require('remoteBudget'); } catch (e) { budget = null; }
    eachLiveCreep((creep) => {
        if (!creep.my || creep.memory.role !== 'SKAttacker') return;
        if (creep.memory.recycling) return;
        const dest = creep.memory.destination || creep.room.name;
        if (!dest) return;
        liveSkByDest[dest] = true;
        if (!creep.spawning && creep.room.name === dest && creep.memory.arrived) {
            onSiteSkByDest[dest] = true;
        }
        if (budget && budget.setSkGuardName) budget.setSkGuardName(dest, creep.name);
    });
}

function hasLiveSkAttacker(remoteName) {
    if (!remoteName) return false;
    refreshLiveSkAttackers();
    return !!liveSkByDest[remoteName];
}

function hasSkAttackerOnSite(remoteName) {
    if (!remoteName) return false;
    refreshLiveSkAttackers();
    return !!onSiteSkByDest[remoteName];
}

/** True when SK/center work should stop: parent SK has invaders/core, or no on-site attacker. */
function skGuardBlocksWork(colonyName, remoteName) {
    const guard = skGuardRoom(colonyName, remoteName);
    if (!guard || !isSkRoomName(guard)) return false;
    if (skCombatBlocksMining(guard)) return true;
    const vis = Game.rooms[guard];
    if (vis && skThreat.skRoomThreat(vis).guardOnSite) return false;
    return !hasSkAttackerOnSite(guard);
}

function hasQueuedSkAttacker(remoteName) {
    if (!remoteName) return false;
    for (const colony in CREEP_QUEUES) {
        const queue = CREEP_QUEUES[colony];
        if (!queue) continue;
        for (const key in queue) {
            const entry = queue[key];
            if (entry && entry.role === 'SKAttacker' && entry.destination === remoteName) return true;
        }
    }
    return false;
}

function creepRemoteDest(creep) {
    const memory = creep && creep.memory;
    if (!memory) return undefined;
    if (memory.role === 'remoteHauler') return memory.other && memory.other.remoteRoom;
    return memory.destination;
}

/** SK room whose attacker this creep depends on (own dest, or parent SK of a center). */
function skGuardAssignment(creep) {
    const memory = creep && creep.memory;
    if (!memory) return undefined;
    if (memory.other && memory.other.skRoom) return memory.other.skRoom;
    const dest = creepRemoteDest(creep);
    if (!dest) return undefined;
    if (isSkRoomName(dest)) return dest;
    if (isSectorCenterRoomName(dest) && memory.colony) {
        return getSectorCenterSkParent(memory.colony, dest);
    }
    return undefined;
}

function shouldRecycleExcessSkCreep(creep) {
    if (!creep || !creep.memory) return false;
    const role = creep.memory.role;
    // SKAttacker leftover is the role's reassign / finish-kill / recycle
    // path. Recycling it here sent ska8301-style bodies home from a parked
    // room the tick the paper dropped.
    if (role === 'SKAttacker') return false;
    if (!SK_GUARD_DEPENDENT_ROLES.has(role)) return false;
    const dest = creepRemoteDest(creep);
    const guard = skGuardAssignment(creep);
    if (dest && isSectorCenterRoomName(dest) && !guard) return true;
    if (!guard || !isSkRoomName(guard)) return false;
    const colony = creep.memory.colony;
    if (!colony) return false;
    if (!skWithinHopRange(colony, guard)) return true;
    const assigned = getColonySkRooms(colony);
    if (!assigned.length) return false;
    return assigned.indexOf(guard) === -1;
}

/**
 * True when this SK remote is admitted for economic staffing: not net-held
 * and in the budget set (or the set is open). A parked or unchosen room
 * does not get a guard of its own.
 */
function skDestinationAdmitted(dest, colony) {
    if (!dest) return false;
    try {
        const budget = require('remoteBudget');
        if (budget.netHeld(dest)) return false;
        if (!budget.admit(dest)) return false;
    } catch (e) { /* budget optional */
    }
    if (colony) {
        const assigned = getColonySkRooms(colony);
        if (assigned.length && assigned.indexOf(dest) === -1) return false;
    }
    return true;
}

function pickSkReassignDest(creep) {
    const colony = creep && creep.memory && creep.memory.colony;
    if (!colony) return null;
    const assigned = getColonySkRooms(colony);
    const current = creep.memory.destination;
    for (let i = 0; i < assigned.length; i++) {
        const name = assigned[i];
        if (!name || name === current) continue;
        if (!skWithinHopRange(colony, name)) continue;
        if (!skDestinationAdmitted(name, colony)) continue;
        if (hasLiveSkAttacker(name) || hasQueuedSkAttacker(name)) continue;
        return name;
    }
    return null;
}

function skGuardHasUsefulTask(creep) {
    if (!creep || !creep.memory) return false;
    if (creep.memory.skDoneTask || creep.memory.arrived) return true;
    if (creep.memory.keeper) return true;
    return false;
}

/**
 * What a live SKAttacker should do when its dest is no longer admitted.
 * Reassign to another admitted unguarded SK room of the same colony.
 * Else finish the current keeper, then recycle at home — never immediately
 * at home before the first useful task (arrival or a kill).
 */
function skGuardAdmissionAction(creep) {
    if (!creep || !creep.memory) return {action: 'recycle'};
    const dest = creep.memory.destination;
    const colony = creep.memory.colony;
    const roomName = creep.room && creep.room.name;
    if (!dest) return {action: 'recycle'};
    if (skDestinationAdmitted(dest, colony)) return {action: 'keep'};
    if (creep.memory.keeper && roomName === dest) return {action: 'finish'};
    const next = pickSkReassignDest(creep);
    if (next) return {action: 'reassign', dest: next};
    if (!skGuardHasUsefulTask(creep)) return {action: 'task'};
    if (colony && roomName !== colony) return {action: 'home'};
    return {action: 'recycle'};
}

function shouldRecycleUnguardedSkCreep(creep) {
    if (!creep || !creep.memory) return false;
    if (creep.memory.skUnguardedSince) delete creep.memory.skUnguardedSince;
    const name = creep.name;
    if (creep.memory.recycling) {
        delete skUnguardedSince[name];
        return false;
    }
    const role = creep.memory.role;
    const isGuardDependent = SK_GUARD_DEPENDENT_ROLES.has(role);
    const isSkAttacker = role === 'SKAttacker';
    if (!isGuardDependent && !isSkAttacker) {
        delete skUnguardedSince[name];
        return false;
    }
    if (shouldRecycleExcessSkCreep(creep)) {
        delete skUnguardedSince[name];
        return true;
    }
    if (isSkAttacker) {
        delete skUnguardedSince[name];
        return false;
    }
    const guard = skGuardAssignment(creep);
    if (!guard || !isSkRoomName(guard)) {
        delete skUnguardedSince[name];
        return false;
    }
    if (hasLiveSkAttacker(guard) || hasQueuedSkAttacker(guard)) {
        delete skUnguardedSince[name];
        return false;
    }
    if (skUnguardedSince[name] === undefined) {
        skUnguardedSince[name] = Game.time;
        return false;
    }
    if (Game.time - skUnguardedSince[name] < SK_UNGUARDED_RECYCLE_TICKS) return false;
    delete skUnguardedSince[name];
    return true;
}

/** Ticks of zero income, a lost reservation, or hostile/denied before haul and build spawn stops. */
const REMOTE_DEAD_TICKS = 500;

/**
 * Hauler and builder spawn for one remote.
 * A dead remote goes to 0. An active claim keeps minReserve (default 1) of
 * each so the claim is not staffed from nothing. Reservers stay when a
 * reservation would bring income back, and not while hostiles or a deny
 * would kill them. Defenders stay only while the room is hostile.
 * `incomeKnown` is required: a remote with no samples is not "0 income".
 */
function remoteFleetScale(state) {
    const s = state || {};
    const ticks = s.deadTicks > 0 ? s.deadTicks : REMOTE_DEAD_TICKS;
    const incomeDead = !!s.incomeKnown && !((s.income || 0) > 0) && (s.incomeIdle || 0) >= ticks;
    const lost = !!s.reservationLost && (s.reservationIdle || 0) >= ticks;
    const hostile = !!s.hostile && (s.hostileIdle || 0) >= ticks;
    const denied = !!s.denied && (s.deniedIdle || 0) >= ticks;
    const dead = incomeDead || lost || hostile || denied;
    const haulers = s.haulers > 0 ? s.haulers : 0;
    const builders = s.builders > 0 ? s.builders : 0;
    if (!dead) {
        return {haulers: haulers, builders: builders, reserver: true, defender: !!s.hostile, dead: false};
    }
    const reserver = !denied && !hostile;
    const defender = hostile && !denied;
    if (s.claimPressure) {
        const keep = s.minReserve > 0 ? s.minReserve : 1;
        return {
            haulers: Math.min(haulers, keep),
            builders: Math.min(builders, keep),
            reserver: reserver,
            defender: defender,
            dead: true,
        };
    }
    return {haulers: 0, builders: 0, reserver: reserver, defender: defender, dead: true};
}

function remoteIdleBag() {
    if (!global._remoteIdle) global._remoteIdle = {rooms: Object.create(null)};
    return global._remoteIdle;
}

function stampIdle(row, on, key, now) {
    if (on) {
        if (!(row[key] > 0)) row[key] = now;
    } else {
        row[key] = 0;
    }
}

function pruneRemoteIdle(now) {
    if (now % 100 !== 0) return;
    const homes = typeof ROOM_REMOTE_TARGETS !== 'undefined' ? ROOM_REMOTE_TARGETS : null;
    if (!homes) return;
    const live = Object.create(null);
    let any = false;
    for (const home in homes) {
        const list = homes[home];
        if (!list || !list.length) continue;
        any = true;
        for (let i = 0; i < list.length; i++) {
            const name = list[i] && list[i].room;
            if (name) live[name] = 1;
        }
    }
    if (!any) return;
    const rooms = remoteIdleBag().rooms;
    for (const name in rooms) {
        if (!live[name]) delete rooms[name];
    }
}

/**
 * Heap timer for one remote. Unknown income does not count as zero.
 * A reservation is "lost" only after this room has held ours.
 */
function noteRemoteIdle(name, signals, now) {
    if (!name) return null;
    const t = now > 0 ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    pruneRemoteIdle(t);
    const bag = remoteIdleBag();
    let row = bag.rooms[name];
    if (!row) {
        row = bag.rooms[name] = {held: 0, zeroSince: 0, lostSince: 0, hostileSince: 0, deniedSince: 0};
    }
    const sig = signals || {};
    if (sig.incomeKnown) stampIdle(row, !((sig.income || 0) > 0), 'zeroSince', t);
    else row.zeroSince = 0;
    if (sig.reserved) {
        row.held = 1;
        row.lostSince = 0;
    } else if (row.held) {
        stampIdle(row, true, 'lostSince', t);
    } else {
        row.lostSince = 0;
    }
    const wasHostile = row.hostileSince > 0;
    stampIdle(row, !!sig.hostile, 'hostileSince', t);
    stampIdle(row, !!sig.denied, 'deniedSince', t);
    if (sig.hostile && !wasHostile) bumpEstimate(name);
    const age = (since) => (since > 0 ? t - since : 0);
    return {
        incomeKnown: !!sig.incomeKnown,
        income: sig.income || 0,
        incomeIdle: age(row.zeroSince),
        reservationLost: !!(row.held && !sig.reserved),
        reservationIdle: age(row.lostSince),
        hostile: !!sig.hostile,
        hostileIdle: age(row.hostileSince),
        denied: !!sig.denied,
        deniedIdle: age(row.deniedSince),
    };
}

function remoteClaimPressure(remoteName) {
    if (!remoteName || typeof Memory === 'undefined' || !Memory) return false;
    const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[remoteName];
    if (aux && (aux.type === 'claim' || aux.type === 'rebuild')) return true;
    return false;
}

function remoteIsHostile(remoteName) {
    // Same answers the spawn skip already cached this tick. No second creep walk.
    if (remoteCombatBlocksMining(remoteName)) return true;
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (!intel || !(intel.threatLevel > 1)) return false;
    return intelObservationTick(intel) + 300 > Game.time;
}

function remoteIsDenied(remoteName) {
    // Intel only. Neighbor-stronghold scans already happen on the skip path.
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (remoteClosedToCivilians(intel)) return true;
    if (!intel) return false;
    if (intel.owner === 'Invader') return true;
    return coreBlocksRoom(remoteName).block;
}

function remoteSignals(remoteName) {
    let income = 0;
    let incomeKnown = false;
    try {
        const snap = require('module.energyTracker').snapshot(remoteName);
        if (snap && snap.samples > 0) {
            incomeKnown = true;
            income = snap.income || 0;
        }
    } catch (e) { /* no samples is not zero income */
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    const reserved = reservationTicksLeft(remoteName) > 0
        || !!(intel && intel.reservation === MY_USERNAME);
    return {
        income: income,
        incomeKnown: incomeKnown,
        reserved: reserved,
        hostile: remoteIsHostile(remoteName),
        denied: remoteIsDenied(remoteName),
    };
}

let fleetTick = -1;
const fleetNoted = Object.create(null);

function remoteNoted(remoteName) {
    if (typeof Game === 'undefined') return noteRemoteIdle(remoteName, {}, 0);
    if (fleetTick !== Game.time) {
        fleetTick = Game.time;
        for (const key in fleetNoted) delete fleetNoted[key];
    }
    if (fleetNoted[remoteName]) return fleetNoted[remoteName];
    const noted = noteRemoteIdle(remoteName, remoteSignals(remoteName), Game.time);
    fleetNoted[remoteName] = noted;
    return noted;
}

function remoteScale(remoteName, wanted) {
    const noted = remoteNoted(remoteName);
    const ask = wanted || {};
    return remoteFleetScale(Object.assign({
        haulers: ask.haulers || 0,
        builders: ask.builders || 0,
        claimPressure: remoteClaimPressure(remoteName),
        minReserve: ask.minReserve,
    }, noted));
}

/** Haulers to spawn for this remote. 0 once it has been dead for REMOTE_DEAD_TICKS. */
function remoteHaulerCap(remoteName, wanted) {
    return remoteScale(remoteName, {haulers: wanted, builders: 0}).haulers;
}

function remoteBuilderRooms(colony) {
    const list = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[colony]) || [];
    const seen = Object.create(null);
    let any = 0;
    let alive = 0;
    for (let i = 0; i < list.length; i++) {
        const name = list[i] && list[i].room;
        if (!name || seen[name]) continue;
        seen[name] = 1;
        any++;
        const scale = remoteScale(name, {haulers: 0, builders: 1});
        if (!scale.dead || scale.builders > 0) alive++;
    }
    return {any: any, alive: alive};
}

/** False when a reserver would not restore income (hostile or denied long enough). */
function remoteReserverKept(remoteName) {
    const scale = remoteScale(remoteName, {haulers: 0, builders: 0});
    return !scale.dead || !!scale.reserver;
}

/** Called from the remote spawn pass so the idle timer advances without a second scan. */
function noteRemoteRoom(remoteName) {
    if (!remoteName) return null;
    return remoteNoted(remoteName);
}

function skCombatPowers() {
    return {
        attack: typeof ATTACK_POWER === 'number' ? ATTACK_POWER : 30,
        ranged: typeof RANGED_ATTACK_POWER === 'number' ? RANGED_ATTACK_POWER : 10,
        heal: typeof HEAL_POWER === 'number' ? HEAL_POWER : 12,
    };
}

function skGuardShouldRetreat(hits, hitsMax) {
    return hitsMax > 0 && hits * 3 < hitsMax;
}

/** Heal instead of only swinging when a keeper is in melee and the guard is hurt. */
function skGuardHealsInMelee(hits, hitsMax, range) {
    return range <= 1 && hitsMax > 0 && hits < hitsMax;
}

/**
 * Effective part count. A boost multiplies that part (UH/KO/LO tiers).
 * Hostiles passed as {attack, ranged, heal} already include the multiplier.
 */
function skBoostedParts(creep, type) {
    if (!creep) return 0;
    const body = creep.body;
    if (body && body.length) {
        const table = typeof BOOSTS !== 'undefined' && BOOSTS[type];
        let n = 0;
        for (let i = 0; i < body.length; i++) {
            const part = body[i];
            if (!part || part.type !== type || part.hits === 0) continue;
            let mult = 1;
            if (part.boost && table && table[part.boost]) {
                const effect = table[part.boost];
                mult = effect.attack || effect.rangedAttack || effect.heal || 1;
            }
            n += mult;
        }
        return n;
    }
    if (creep.getActiveBodyparts) return creep.getActiveBodyparts(type) || 0;
    return 0;
}

function skHostileTotals(hostiles) {
    const list = hostiles || [];
    const totals = {attack: 0, ranged: 0, heal: 0, n: 0, player: false, keepers: 0};
    for (let i = 0; i < list.length; i++) {
        const h = list[i];
        if (!h) continue;
        if (h.owner === 'Source Keeper') {
            totals.keepers++;
            continue;
        }
        if (h.owner && h.owner !== 'Invader') totals.player = true;
        else totals.n++;
        totals.attack += h.attack || 0;
        totals.ranged += h.ranged || 0;
        totals.heal += h.heal || 0;
    }
    return totals;
}

function skGuardBody() {
    return {attack: SK_GUARD_ATTACK, ranged: SK_GUARD_RANGED, heal: SK_GUARD_HEAL};
}

function skBodyHits(body) {
    const n = (body.attack || 0) + (body.ranged || 0) + (body.heal || 0);
    return n > 0 ? n * 200 : SK_GUARD_BODY_PARTS * 100;
}

function skHostileHits(h) {
    if (h && h.hits > 0) return h.hits;
    if (h && h.hitsMax > 0) return h.hitsMax;
    const n = (h && ((h.attack || 0) + (h.ranged || 0) + (h.heal || 0))) || 0;
    return n > 0 ? n * 100 : 1600;
}

function skHostileTtl(h) {
    if (h && h.ticksToLive > 0) return h.ticksToLive;
    return typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : 1500;
}

/** Ticks to drop `hp` at `dmg` after `heal`. Infinity if heal holds. */
function skTimeToKill(hp, dmg, heal) {
    const net = dmg - (heal > 0 ? heal : 0);
    if (!(net > 0) || !(hp > 0)) return Infinity;
    return Math.ceil(hp / net);
}

function skHealerTarget(hostiles) {
    const list = hostiles || [];
    let best = null;
    let bestHeal = -1;
    let bestHits = Infinity;
    for (let i = 0; i < list.length; i++) {
        const h = list[i];
        if (!h || h.owner === 'Source Keeper') continue;
        if (h.owner && h.owner !== 'Invader') continue;
        const heal = h.heal || 0;
        const hits = skHostileHits(h);
        if (heal > bestHeal || (heal === bestHeal && hits < bestHits)) {
            best = h;
            bestHeal = heal;
            bestHits = hits;
        }
    }
    return best;
}

/**
 * Fight when our TTK on their healer (pack heal, boosts in the part counts)
 * is less than their TTK on us and less than remaining TTL. One rule for the
 * melee guard and the ranged follower. A per-tick heal-vs-damage check
 * refused a 22-RA / 2-HEAL body that kills a 1600-hp healer in ~8 ticks.
 */
function skShouldFight(hostiles, ourBody, ourHits) {
    const totals = skHostileTotals(hostiles);
    if (!ourBody || totals.player || totals.n <= 0) return false;
    const power = skCombatPowers();
    const ourDmg = (ourBody.attack || 0) * power.attack + (ourBody.ranged || 0) * power.ranged;
    const ourHeal = (ourBody.heal || 0) * power.heal;
    const theirDmg = totals.attack * power.attack + totals.ranged * power.ranged;
    const theirHeal = totals.heal * power.heal;
    const target = skHealerTarget(hostiles);
    const ttkThem = skTimeToKill(skHostileHits(target), ourDmg, theirHeal);
    const hp = ourHits > 0 ? ourHits : skBodyHits(ourBody);
    const ttkUs = skTimeToKill(hp, theirDmg, ourHeal);
    return ttkThem < ttkUs && ttkThem < skHostileTtl(target);
}

function guardHoldsInvaders(hostiles, hits) {
    if (hostiles && !Array.isArray(hostiles) && hostiles.n != null) {
        return false;
    }
    return skShouldFight(hostiles, skGuardBody(), hits);
}

/**
 * Leave a player. Fight invaders we out-TTK. Wait (stay in room) otherwise.
 * Retreat from keepers under 1/3 HP.
 * `attack`/`ranged`/`heal` are boost-weighted part counts.
 */
function guardCombatDecision(hostiles, hits, hitsMax) {
    const totals = skHostileTotals(hostiles);
    if (totals.player) return 'leave';
    if (totals.n > 0) {
        if (!skShouldFight(hostiles, skGuardBody(), hits)) return 'wait';
        if (skGuardShouldRetreat(hits, hitsMax)) return 'retreat';
        return 'hold';
    }
    if (totals.keepers && skGuardShouldRetreat(hits, hitsMax)) return 'retreat';
    if (totals.keepers) return 'fight';
    return 'camp';
}

/** Ranged hostiles are kited to this range. Melee we are holding is not a flee. */
function skRangedFleeRange(hostiles) {
    const totals = skHostileTotals(hostiles);
    return totals.ranged > 0 ? 4 : 0;
}

/** One ranged follower. Same TTK rule as the guard, with this body. */
function skFollowerCanBeat(hostiles, body, ourHits) {
    if (!body) return false;
    const hp = ourHits > 0 ? ourHits : skBodyHits({ranged: body.ranged, heal: body.heal});
    return skShouldFight(hostiles, {attack: 0, ranged: body.ranged, heal: body.heal}, hp);
}

/** Parts the invaderKillerSk builder fields at this energy. */
function skFollowerBody(energy) {
    const rangedCost = ((typeof BODYPART_COST === 'object' && BODYPART_COST[RANGED_ATTACK]) || 150)
        + ((typeof BODYPART_COST === 'object' && BODYPART_COST[MOVE]) || 50);
    const healCost = ((typeof BODYPART_COST === 'object' && BODYPART_COST[HEAL]) || 250)
        + ((typeof BODYPART_COST === 'object' && BODYPART_COST[MOVE]) || 50);
    if (!(energy >= rangedCost * 5 + healCost)) return null;
    let heal = 1;
    let ranged = Math.min(22, Math.floor((energy - healCost) / rangedCost));
    while (heal < 3 && ranged > (heal + 1) * 7) {
        const next = heal + 1;
        if (ranged * rangedCost + next * healCost > energy) {
            ranged = Math.floor((energy - next * healCost) / rangedCost);
        }
        if (ranged < 5) break;
        heal = next;
    }
    if (ranged < 5) return null;
    return {ranged: ranged, heal: heal};
}

function skFollowerShouldSpawn(hostiles, energy) {
    if (skShouldFight(hostiles, skGuardBody(), skBodyHits(skGuardBody()))) return false;
    const body = skFollowerBody(energy);
    if (!body) return false;
    return skFollowerCanBeat(hostiles, body);
}

/** Invader wave the melee guard will not hold. Remote defense takes it. */
function skInvadersNeedPatrol(hostiles) {
    const totals = skHostileTotals(hostiles);
    if (totals.player || totals.n <= 0) return false;
    return !skShouldFight(hostiles, skGuardBody(), skBodyHits(skGuardBody()));
}

let skWaveLog = Object.create(null);

/** One line per room per decision, not every tick of the wave. */
function logSkWave(roomName, decision) {
    if (!roomName || !decision) return false;
    const prev = skWaveLog[roomName];
    const life = typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : 1500;
    if (prev && prev.decision === decision && prev.tick + life > Game.time) return false;
    skWaveLog[roomName] = {decision: decision, tick: Game.time};
    const line = roomName + ' SK wave ' + decision;
    if (typeof log !== 'undefined' && log.a) log.a(line, 'SK');
    return true;
}

function skTravelCeiling(hopTravel) {
    if (hopTravel > 0) return hopTravel + SK_REPLACE_MARGIN;
    return SK_TRAVEL_MAX;
}

/** 0 when the sample is missing or longer than a real walk. */
function clampSkTravel(ticks, hopTravel) {
    if (!(ticks > 0) || ticks > SK_TRAVEL_MAX) return 0;
    if (hopTravel > 0 && ticks > skTravelCeiling(hopTravel)) return 0;
    return Math.floor(ticks);
}

/**
 * Body spawn time plus the walk, plus a small margin.
 * Measured travel is used only when it fits the hop ceiling. A value past
 * that (time already lived on the lair) is ignored and the hop estimate wins.
 * The result never exceeds spawn + that ceiling.
 */
function skGuardReplaceLead(bodyLen, travelTicks, hopTravel) {
    const parts = bodyLen > 0 ? bodyLen : SK_GUARD_BODY_PARTS;
    const spawn = parts * 3;
    const hops = hopTravel > 0 ? hopTravel : 0;
    const measured = clampSkTravel(travelTicks, hops);
    const travel = measured > 0 ? measured : hops;
    const cap = spawn + skTravelCeiling(hops > 0 ? hops : 0) ;
    // When hops are unknown the ceiling is SK_TRAVEL_MAX, which is the cap.
    const lead = spawn + travel + SK_REPLACE_MARGIN;
    return lead < cap ? lead : cap;
}

function skMeasuredTravel(remoteName) {
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (!intel) return 0;
    const travel = clampSkTravel(intel.skTravel);
    if (intel.skTravel > 0 && !(travel > 0)) delete intel.skTravel;
    return travel;
}

/**
 * Ticks from spawn to the first tick in the destination. A creep that is
 * already arrived (or whose age is past a real walk) does not write a sample.
 */
function noteSkArrival(creep) {
    if (!creep || !creep.memory) return 0;
    if (creep.memory.skTravel > 0 || creep.memory.arrived) return creep.memory.skTravel || 0;
    const life = typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : 1500;
    const spent = life - (creep.ticksToLive || 0);
    creep.memory.arrived = true;
    const travel = clampSkTravel(spent);
    if (!(travel > 0)) return 0;
    creep.memory.skTravel = travel;
    const dest = creep.memory.destination;
    const intel = dest && typeof INTEL !== 'undefined' && INTEL[dest];
    if (intel && !(clampSkTravel(intel.skTravel) > 0)) intel.skTravel = travel;
    return travel;
}

// Roles that pre-spawn one replacement per destination (see skShouldPrespawn).
const SK_PRESPAWN_ROLES = {SKAttacker: 1, invaderKillerSk: 1};

/** A spawning body or a queue entry is already the one replacement. */
function skReplacementInFlight(role, destination) {
    if (!role || !destination || !SK_PRESPAWN_ROLES[role]) return false;
    const creeps = typeof Game !== 'undefined' && Game.creeps;
    if (creeps) {
        for (const name in creeps) {
            const creep = creeps[name];
            if (!creep || !creep.my || !creep.memory || creep.memory.recycling) continue;
            if (creep.memory.role !== role) continue;
            const dest = creep.memory.destination || (creep.room && creep.room.name);
            if (dest !== destination || !creep.spawning) continue;
            return true;
        }
    }
    const queues = typeof CREEP_QUEUES !== 'undefined' ? CREEP_QUEUES : null;
    if (!queues) return false;
    for (const roomName in queues) {
        const queue = queues[roomName];
        if (!queue) continue;
        for (const key in queue) {
            const entry = queue[key];
            if (entry && entry.role === role && entry.destination === destination) return true;
        }
    }
    return false;
}

/** True when this TTL should start the single pre-spawn, and nothing is in flight. */
function skShouldPrespawn(role, destination, ttl, bodyLen, hopTravel) {
    if (!(ttl > 0) || ttl === Infinity) return false;
    // No successor for a room that is not admitted. The live body finishes
    // its kill and is reassigned or recycled; a 4410-energy replacement is
    // not paid for a parked remote.
    if (destination && !skDestinationAdmitted(destination)) return false;
    const lead = skGuardReplaceLead(bodyLen, skMeasuredTravel(destination), hopTravel);
    if (ttl > lead) return false;
    return !skReplacementInFlight(role, destination);
}

/**
 * Parked civilians: a lair within 4 tiles that spawns in under 13 ticks.
 * Guard camping that lair => step aside (keep cargo). No guard => fleeHome.
 * Drop only when the creep is actually under fire.
 * @returns {{drop: boolean, fleeHome?: boolean, stepAside?: boolean}|null}
 */
function civilianSkSpook(creep) {
    return skThreat.civilianSkSpook(creep);
}

/** Civilians used to suicide on an invader core. They walk home instead. */
function skCoreCivilianAction(roomName) {
    if (roomName && !coreBlocksRoom(roomName).block) return 'stay';
    return 'flee';
}

/** Armed Invader creeps, not a player squad and not a source keeper. */
function skInvaderWaveActive(remoteName) {
    if (!remoteName) return false;
    const vis = Game.rooms[remoteName];
    if (vis && vis.hostileCreeps) {
        let invaders = false;
        const hostiles = vis.hostileCreeps;
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            if (!c) continue;
            const owner = c.owner && c.owner.username;
            if (!owner || owner === 'Source Keeper') continue;
            if (owner !== 'Invader') return false;
            if (c.hasActiveBodyparts && (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK))) {
                invaders = true;
            }
        }
        return invaders;
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[remoteName];
    if (!intel || !(intel.invaderTTL > Game.time)) return false;
    if (intel.user && intel.user !== 'Invader') return false;
    return true;
}

module.exports = {
    estimateMiningScore,
    routeAcceptable,
    getMiningRouteRecord,
    getStaleMiningRouteRecord,
    getMiningRouteRooms,
    storeMiningRoute,
    probeMiningRoute,
    trackRemoteRoom,
    pruneRemoteRoomParents,
    remoteIntelEligible,
    shouldProbeNewRemotes,
    colonyHomeHaulBacklogged,
    hasRemoteSourceDataForColony,
    hasLiveRemoteWork,
    hasLiveRemoteStaff,
    SK_ATTACKER_COST,
    isRemoteClaimedByOther,
    claimRemoteForColony,
    stripRemoteFromOtherColonies,
    refreshStaggerDue,
    sourcePickScore,
    colonyNeedsRemoteIncome,
    reservationTicksLeft,
    reserverClaimFloor,
    reserverNeedsSecondBody,
    reserverBodiesWanted,
    controllerReserveSlots,
    estimateHaulingRequired,
    haulWalkTicks,
    haulTicksFromTiles,
    haulRoundTrip,
    carryEnergyForRate,
    rememberHaulTicks,
    cachedHaulTicks,
    noteHaulPath,
    haulBalanceFor,
    haulBalanceMap,
    bestEnergyPile,
    HAUL_MARGIN,
    HAUL_POOL_MARGIN,
    HAUL_POOL_MEASURED_MARGIN,
    HAUL_POOL_FILL_FLOOR,
    HAUL_POOL_BOUND_LO,
    HAUL_POOL_BOUND_HI,
    HAUL_POOL_STEP_TICKS,
    HAUL_OVERHEAD,
    notePoolLap,
    notePoolFill,
    noteKeeperHarvest,
    poolHarvestRate,
    applyPooledMeasure,
    peekPooledCarryNeed,
    poolTrimReady,
    notePoolTrim,
    poolHaulFill,
    resetPoolHaulStats,
    seedPoolHaul,
    maxHaulerCarryParts,
    nextHaulerCarryParts,
    nextHaulerPays,
    planHaulerCount,
    sourceHaulersNeeded,
    roomHaulersNeeded,
    skRoomNetValue,
    skPickScore,
    roomHaulingRequired,
    pooledHaulerCarryParts,
    pooledHaulFromHarvesters,
    isRemoteSourceWorthMining,
    remoteSourceStaffCap,
    applyCpuOverageCap,
    cpuOverageThrottle,
    sourceHaulUrgent,
    pruneRoomRemoteTargets,
    pruneRemoteRoomCount,
    colonyHasOwnStorage,
    getCandidateRemotesForProbe,
    bootstrapRemoteRoomOnVision,
    maybeRefreshRemoteIntel,
    calculateRemoteSourceScore,
    getRouteEstimateScore,
    isRemoteSourceScoreAcceptable,
    effectiveHaulScore,
    getActiveRemoteRooms,
    shouldProcessRemote,
    isContestedRemoteCandidate,
    isBlockedRemoteCandidate,
    obstaclesBlockMining,
    isSkRoomName,
    skCombatBlocksMining,
    remotePersistentBlock,
    clearableInvaderCore,
    coreBlocksRoom,
    remoteCombatBlocksMining,
    remoteEconomySuspended,
    neighborStrongholdSuspends,
    invaderOwnsController,
    remoteClosedToCivilians,
    harvesterCoversSource,
    civilianShouldFlee,
    remoteIsHeld,
    remoteOriginStillHot,
    isAllowedSkRoom,
    isExitNeighbor,
    allyHoldsRemote,
    foreignReservationTicks,
    pickColonyForAdjacentRemote,
    pickColonyForRemote,
    canIngestRemoteSource,
    ensureAdjacentMiningRoute,
    dropRemoteFromColony,
    suspendRemoteClaim,
    clearRemoteSuspension,
    claimDisposition,
    applyClaimDisposition,
    SUSPEND_DEFAULT_TICKS,
    adjacentPaperShouldDrop,
    getColonySkRooms,
    getColonySkGuardRooms,
    pruneExcessSkRooms,
    pruneOrphanSectorCenters,
    getAdjacentSectorCenter,
    getSectorCenterSkParent,
    isSectorCenterRoomName,
    isSectorCenterAddOn,
    skGuardRoom,
    isKeeperYieldRoom,
    hasLiveSkAttacker,
    hasSkAttackerOnSite,
    skGuardBlocksWork,
    shouldRecycleUnguardedSkCreep,
    SK_GUARD_DEPENDENT_ROLES,
    SK_UNGUARDED_RECYCLE_TICKS,
    REMOTE_DEAD_TICKS,
    remoteFleetScale,
    noteRemoteIdle,
    noteRemoteRoom,
    remoteHaulerCap,
    remoteBuilderRooms,
    remoteReserverKept,
    keeperTombstoneShare,
    keeperSourceRate,
    skRoomPickable,
    skCandidateVerdict,
    skChainReason,
    skGateCounts,
    noteSkGate,
    skRouteHops,
    skWithinHopRange,
    maxSkRoomsPerColony,
    guardCombatDecision,
    guardHoldsInvaders,
    skHostileTotals,
    skBoostedParts,
    skRangedFleeRange,
    skShouldFight,
    skTimeToKill,
    skGuardBody,
    skFollowerCanBeat,
    skFollowerBody,
    skFollowerShouldSpawn,
    skInvadersNeedPatrol,
    logSkWave,
    skGuardShouldRetreat,
    skGuardHealsInMelee,
    skGuardReplaceLead,
    skMeasuredTravel,
    noteSkArrival,
    skReplacementInFlight,
    skShouldPrespawn,
    skDestinationAdmitted,
    pickSkReassignDest,
    skGuardAdmissionAction,
    skGuardHasUsefulTask,
    SK_TRAVEL_MAX,
    SK_REPLACE_MARGIN,
    civilianSkSpook,
    skCoreCivilianAction,
    skInvaderWaveActive,
    SK_GUARD_BODY_PARTS,
    SK_GUARD_ATTACK,
    SK_GUARD_RANGED,
    SK_GUARD_HEAL,
    SK_SPOOK_FLEE,
    SK_SPOOK_SPAWN,
    SK_SPOOK_RANGE,
    SK_TOMBSTONE_E_PER_TICK,
    SK_MAX_ROUTE_HOPS,
};
