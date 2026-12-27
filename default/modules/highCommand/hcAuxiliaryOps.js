/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Auxiliary operation planning (power, commodity, mineral, rebuild).

 */

const state = require('hcState');
const {
    empireNeedsPower,
    empirePowerStock,
    POWER_STOCK_TARGET,
    POWER_STOCK_RESUME,
} = require('spawnFlow');
const {planPowerAttackers, powerCalendarTicks, powerSeatCapacity, farBankTooSmall, powerPlanBoostMult, POWER_FRESH_RANGE, POWER_FAR_MIN_AMOUNT} = require('powerPlan');
const {planTeams, stockLimit, cooldownLine, sectorKey, commodityPause, commodityLossView} = require('module.depositEconomics');

const POWER_MAX_RANGE = 12;
const POWER_MIN_AMOUNT = 1000;
const POWER_MIN_SPACE = 1;
const POWER_TRAVEL_PER_ROOM = 50;
const POWER_MAX_ATTACKERS = 3;
const POWER_OPS_FLOOR = 2;
const POWER_OPS_CAP = 4;
const POWER_HAULER_CARRY = 1250;
const POWER_HEALER_COST = 6000;
const POWER_HEALERS_PER_ATTACKER = 2;
// 25 ATTACK. Attackers boost when matching HEAL is in labs; TTL math uses
// the best matching ATTACK/HEAL tier the empire actually has.
const POWER_ATTACK_PARTS = 25;
const POWER_ATTACK_POWER = typeof ATTACK_POWER !== 'undefined' ? ATTACK_POWER : 30;
const POWER_BANK_MAX_HITS = typeof POWER_BANK_HITS !== 'undefined' ? POWER_BANK_HITS : 2000000;
const POWER_BOOST_MINERAL = typeof LAB_BOOST_MINERAL !== 'undefined' ? LAB_BOOST_MINERAL : 30;
const POWER_BOOST_FACTORS = [4, 3, 2];
// 50-part attacker (150t) + 2× 40-part healers on 2–3 RCL8 spawns, then
// attackers idle at home until two healers exist (role.powerAttacker).
// Squad size is the fewest of those bodies that finish before decay
// (powerPlan), not one attacker per open tile.
const POWER_TEAM_SPAWN = 250;
let powerBoostCache = {tick: -1, mult: 1};
// Same as replacementLeadTime: linear ignores the walk from spawn to exit.
const POWER_EXIT_HOP = 1;
const POWER_SKIP_LOG_INTERVAL = 100;
let lastPowerSkipLog = 0;
const POWER_SEAT_TTL = 1500;
const powerSeatCache = {};
const loggedBankSkips = {};

/**
 * Open attacker seats around a bank (powerSeatCapacity). Terrain-only results
 * never expire; results from a visible room are re-read after POWER_SEAT_TTL.
 */
function powerSeatsFor(rName, r) {
    const fallback = Math.min(POWER_MAX_ATTACKERS, Math.max(1, r.powerSpace || 1));
    if (r.powerX == null || r.powerY == null) return fallback;
    const key = `${rName}:${r.powerX}:${r.powerY}`;
    const hit = powerSeatCache[key];
    if (hit && (!hit.visible || Game.time - hit.tick <= POWER_SEAT_TTL)) return hit.seats;
    const room = Game.rooms[rName];
    const terrain = Game.map.getRoomTerrain(rName);
    const blocked = Object.create(null);
    if (room) {
        const structures = room.find(FIND_STRUCTURES);
        for (let i = 0; i < structures.length; i++) {
            const s = structures[i];
            const type = s.structureType;
            const obstacle = typeof OBSTACLE_OBJECT_TYPES !== 'undefined' && OBSTACLE_OBJECT_TYPES.includes(type);
            if (obstacle || type === STRUCTURE_POWER_BANK || type === STRUCTURE_WALL) {
                blocked[`${s.pos.x},${s.pos.y}`] = true;
            }
        }
    }
    const isWalkable = (x, y) => terrain.get(x, y) !== TERRAIN_MASK_WALL && !blocked[`${x},${y}`];
    const seats = powerSeatCapacity(r.powerX, r.powerY, isWalkable, POWER_MAX_ATTACKERS, POWER_HEALERS_PER_ATTACKER);
    powerSeatCache[key] = {seats, tick: Game.time, visible: !!room};
    return seats;
}

/** Log a bank that has no launchable squad or seat, once per bank per ttl. */
function logBankSkipOnce(rName, r, reason) {
    if (reason.indexOf('no squad fits') !== 0 && reason.indexOf('no seat') !== 0) return;
    const key = `${rName}:${r.power}`;
    if (loggedBankSkips[key]) return;
    loggedBankSkips[key] = 1;
    log.a(`Power bank ${roomLink(rName)} skipped — ${reason}`, 'HIGH COMMAND: ');
}

const REBUILD_ABANDON_TICKS = 200;
const REBUILD_ABANDON_MAX_RCL = 3;

// Hostile power at or below this is a harasser one guard handles. Used for
// guard sizing only; rebuildIsSafe() still treats the room as unsafe.
const REBUILD_TRIVIAL_HOSTILE = 600;

let rebuildSafeTick = -1;
const rebuildSafeByRoom = Object.create(null);

// Per-tick cache: every rebuild drone asks this each tick, so the intel read
// runs once per room per tick instead of once per drone.
function rebuildIsSafe(roomName) {
    if (rebuildSafeTick !== Game.time) {
        rebuildSafeTick = Game.time;
        for (const key in rebuildSafeByRoom) delete rebuildSafeByRoom[key];
    }
    if (roomName in rebuildSafeByRoom) return rebuildSafeByRoom[roomName];
    const safe = rebuildSafeCompute(roomName);
    rebuildSafeByRoom[roomName] = safe;
    return safe;
}

// A live ranged escort (longbow/longbowSquad) in the room. Cached per tick
// per room: several rebuild predicates ask this on the same tick, and the
// myCreeps scan was repeated for each one.
let rebuildEscortTick = -1;
const rebuildEscortByRoom = Object.create(null);

function rebuildEscortLive(room) {
    if (!room) return false;
    const cacheable = !!room.name;
    if (cacheable) {
        if (rebuildEscortTick !== Game.time) {
            rebuildEscortTick = Game.time;
            for (const key in rebuildEscortByRoom) delete rebuildEscortByRoom[key];
        }
        if (rebuildEscortByRoom[room.name] !== undefined) return rebuildEscortByRoom[room.name];
    }
    let live = false;
    // Fall back to a find only when the cached myCreeps array is absent
    // (e.g. dojo rooms without the prototype cache). The per-tick cache
    // above bounds this to once per room per tick, so drones asking every
    // tick do not repeat the scan -- the per-creep findInRange that caused
    // the bucket rollback is not reintroduced here.
    const creeps = Array.isArray(room.myCreeps) ? room.myCreeps
        : (typeof room.find === 'function' && typeof FIND_MY_CREEPS !== 'undefined' ? room.find(FIND_MY_CREEPS) : []);
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.recycling) continue;
        if (c.memory.role !== 'longbow' && c.memory.role !== 'longbowSquad') continue;
        // A badly damaged escort is not protecting the drones; do not count it as cover.
        if (c.hits < c.hitsMax * 0.5) continue;
        if (c.hasActiveBodyparts(RANGED_ATTACK)) { live = true; break; }
    }
    if (cacheable) rebuildEscortByRoom[room.name] = live;
    return live;
}

let rebuildLiveTick = -1;
const rebuildArmedByRoom = Object.create(null);
const rebuildTowerByRoom = Object.create(null);

function rebuildLiveCaches() {
    if (rebuildLiveTick !== Game.time) {
        rebuildLiveTick = Game.time;
        for (const key in rebuildArmedByRoom) delete rebuildArmedByRoom[key];
        for (const key in rebuildTowerByRoom) delete rebuildTowerByRoom[key];
    }
}

function rebuildArmedHostileCount(roomOrName) {
    const room = typeof roomOrName === 'string' ? Game.rooms[roomOrName] : roomOrName;
    if (!room || !room.name) return 0;
    rebuildLiveCaches();
    if (rebuildArmedByRoom[room.name] !== undefined) return rebuildArmedByRoom[room.name];
    let count = 0;
    // Same cached fallback as rebuildEscortLive: hostileCreeps is a
    // framework cache in live play; when it is absent or empty (dojo /
    // cache miss), a single cached find per room per tick is the only
    // reliable armed signal. Bounded by the per-tick cache above, so this
    // is one room scan per rebuild room per tick, not a per-creep scan.
    const cachedHostiles = Array.isArray(room.hostileCreeps) ? room.hostileCreeps : null;
    const hostiles = cachedHostiles && cachedHostiles.length ? cachedHostiles
        : (typeof room.find === 'function' && typeof FIND_HOSTILE_CREEPS !== 'undefined' ? room.find(FIND_HOSTILE_CREEPS) : (cachedHostiles || []));
    for (let i = 0; i < hostiles.length; i++) {
        const body = hostiles[i].body || [];
        for (let j = 0; j < body.length; j++) {
            const p = body[j];
            if (p.hits > 0 && (p.type === ATTACK || p.type === RANGED_ATTACK)) { count++; break; }
        }
    }
    rebuildArmedByRoom[room.name] = count;
    return count;
}

function roomHasTowerDefense(room) {
    if (!room || !room.name) return false;
    rebuildLiveCaches();
    if (rebuildTowerByRoom[room.name] !== undefined) return rebuildTowerByRoom[room.name];
    let found = false;
    if (room.controller && room.controller.my && room.controller.safeMode) {
        found = true;
    } else {
        const cost = typeof TOWER_ENERGY_COST !== 'undefined' ? TOWER_ENERGY_COST : 10;
        let towers = Array.isArray(room.towers) ? room.towers : null;
        if (!towers) {
            towers = [];
            const structs = Array.isArray(room.structures) ? room.structures
                : (typeof room.find === 'function' && typeof FIND_STRUCTURES !== 'undefined' ? room.find(FIND_STRUCTURES) : []);
            for (let i = 0; i < structs.length; i++) {
                if (structs[i].structureType === STRUCTURE_TOWER) towers.push(structs[i]);
            }
        }
        for (let i = 0; i < towers.length; i++) {
            const t = towers[i];
            if (t && t.my && t.store && (t.store[RESOURCE_ENERGY] || 0) >= cost) { found = true; break; }
        }
    }
    rebuildTowerByRoom[room.name] = found;
    return found;
}

// Cheap intel-only hostile check (no room scans): hostile power, a threat
// level, a support request, or a recently armed hostile. Used to hold
// drone dispatch for rooms we cannot currently see.
function rebuildIntelHostile(roomName) {
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
    if (!intel) return false;
    if (intel.hostilePower > 0) return true;
    if (intel.threatLevel > 0) return true;
    if (intel.requestingSupport) return true;
    const life = typeof CREEP_LIFE_TIME !== 'undefined' ? CREEP_LIFE_TIME : 1500;
    if (!(intel.armedHostile && intel.armedHostile + life > Game.time)) return false;
    // A visible room with no armed hostile already disproves stale armed intel,
    // so it must not hold drones. Uses the per-tick cached count.
    const room = Game.rooms[roomName];
    if (room && rebuildArmedHostileCount(room) === 0) return false;
    return true;
}

// Safe-for-drones is distinct from dispatching a guard: a trivial or
// physically present harasser still dispatches an escort while drones are
// withheld until that escort is live (or tower/safe-mode cover exists, or
// no armed hostile is present in the room).
function rebuildSafeForDrones(roomName) {
    if (!rebuildIsSafe(roomName)) return false;
    const room = Game.rooms[roomName];
    if (room) {
        if (rebuildEscortLive(room)) return true;
        // Visible armed hostile: tower cover alone does not make drones
        // safe (aligned with spawnGlobal confirmedCover, which also
        // requires armedCount === 0 for tower cover). Hold drones and
        // let the escort dispatch in spawnGlobal handle the hostile.
        if (rebuildArmedHostileCount(room) > 0) return false;
        if (roomHasTowerDefense(room)) return true;
    }
    // No live escort/tower cover in view (or no view at all): hostile intel
    // alone holds the drones. Blind dispatch was the exposed-arrival race:
    // drones reached a harasser the intel had already reported unseen.
    return !rebuildIntelHostile(roomName);
}

function rebuildNeedsEscortDispatch(roomName) {
    const room = Game.rooms[roomName];
    if (room && rebuildEscortLive(room)) return false;
    // Visible armed hostile needs an escort even if a tower is present:
    // intel/tower predicates must not suppress the fail-safe dispatch.
    // Tower cover only suppresses intel-only dispatch below.
    if (room && rebuildArmedHostileCount(room) > 0) return true;
    if (room && roomHasTowerDefense(room)) return false;
    if (rebuildIntelHostile(roomName)) return true;
    return false;
}

// Live escort or tower/safe-mode cover already in the room. All reads go
// through the per-tick caches above, so this is cheap to ask on every
// global queue scan; spawnGlobal uses it to hold drone dispatch until
// cover is actually present instead of queueing drones with the escort.
function rebuildEscortCovered(roomName) {
    const room = Game.rooms[roomName];
    if (!room) return false;
    if (rebuildEscortLive(room)) return true;
    return roomHasTowerDefense(room);
}

// Confirmed ranged cover in the room right now: a live escort that is not
// recycling and is armed. Tower or safe-mode cover does not count here.
function rebuildEscortLiveIn(roomName) {
    return rebuildEscortLive(Game.rooms[roomName]);
}

let rebuildDefenseTick = -1;
const rebuildDefenseByRoom = Object.create(null);

// True when the room has no tower with energy and no safe mode we can pop.
// Cached per tick: spawnGlobal asks this on every full queue scan.
function rebuildLacksDefense(roomName) {
    if (rebuildDefenseTick !== Game.time) {
        rebuildDefenseTick = Game.time;
        for (const key in rebuildDefenseByRoom) delete rebuildDefenseByRoom[key];
    }
    if (roomName in rebuildDefenseByRoom) return rebuildDefenseByRoom[roomName];
    const room = Game.rooms[roomName];
    let lacks;
    if (room && room.controller) {
        // Same tower source as roomHasTowerDefense so both predicates agree.
        const structures = Array.isArray(room.towers) ? room.towers
            : Array.isArray(room.structures) ? room.structures
                : (typeof room.find === 'function' && typeof FIND_STRUCTURES !== 'undefined' ? room.find(FIND_STRUCTURES) : []);
        const cost = typeof TOWER_ENERGY_COST !== 'undefined' ? TOWER_ENERGY_COST : 10;
        let tower = false;
        for (let i = 0; i < structures.length; i++) {
            const s = structures[i];
            if (s.structureType === STRUCTURE_TOWER && s.my && s.store
                && (s.store[RESOURCE_ENERGY] || 0) >= cost) { tower = true; break; }
        }
        const c = room.controller;
        const safe = !!(c.my && (c.safeMode || (c.safeModeAvailable > 0 && !c.safeModeCooldown)));
        lacks = !tower && !safe;
    } else {
        const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
        lacks = !(intel && intel.towers);
    }
    rebuildDefenseByRoom[roomName] = lacks;
    return lacks;
}

function rebuildSafeCompute(roomName) {
    const room = Game.rooms[roomName];
    if (room && room.controller && room.controller.my && room.controller.safeMode) return true;
    // Visible armed hostile with no live escort is unsafe even when intel
    // hostilePower/threatLevel is absent or stale. Both helpers are
    // cached per tick, and this compute itself is cached by rebuildIsSafe.
    if (room && rebuildArmedHostileCount(room) > 0 && !rebuildEscortLive(room)) return false;
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
    if (!intel) return true;
    const hostile = intel.hostilePower || 0;
    const friendly = intel.friendlyPower || 0;
    if (hostile > friendly) {
        // A trivial harasser still needs an escort in the room before drones go in.
        // Any visible armed hostile without a live escort is unsafe, regardless of size.
        if (room && rebuildArmedHostileCount(room) > 0 && !rebuildEscortLive(room)) return false;
        if (hostile <= REBUILD_TRIVIAL_HOSTILE) return rebuildEscortLive(room);
        if (intel.requestingSupport) return false;
        if ((intel.threatLevel || 0) >= 2) return false;
        if (room && room.memory && room.memory.dangerousAttack) return false;
    }
    return true;
}


function rebuildShouldAbandon(room, op) {
    if (!room || !op || op.manual) return false;
    if (typeof FORCE_CLAIM !== 'undefined' && FORCE_CLAIM && FORCE_CLAIM === room.name) return false;
    if (!op.cannotHold || op.cannotHold + REBUILD_ABANDON_TICKS > Game.time) return false;
    const controller = room.controller;
    if (!controller || !controller.my) return false;
    if (controller.safeMode || controller.safeModeAvailable) return false;
    if (room.spawns && room.spawns.length) return false;
    if (controller.level > REBUILD_ABANDON_MAX_RCL) return false;
    const intel = typeof INTEL !== 'undefined' ? INTEL[room.name] : null;
    if (!intel || (intel.threatLevel || 0) < 3) return false;
    return true;
}

// A visible armed hostile in a room that still has drones needs a rebuild op
// even when buildersNeeded is clear, so the escort can dispatch. Uses the
// per-tick cached hostile count and the cached myCreeps array.
function rebuildArmedWithDrones(room) {
    if (!room || rebuildArmedHostileCount(room) <= 0) return false;
    const creeps = Array.isArray(room.myCreeps) ? room.myCreeps : [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.memory && c.memory.role === 'drone') return true;
    }
    // Dojo / framework-cache miss: room.myCreeps can be absent or empty
    // even though drones are present. Only armed rooms reach this scan,
    // so the Game.creeps fallback stays off the hot path for quiet rooms.
    if (typeof Game !== 'undefined' && Game.creeps) {
        for (const name in Game.creeps) {
            const c = Game.creeps[name];
            if (c && c.my && c.memory && c.memory.role === 'drone' && c.room && c.room.name === room.name) return true;
        }
    }
    return false;
}

function auxEntryEligible(r, cache, roomName) {
    const name = roomName || (r && r.name);
    if (!name || !r || cache[name] || r.hostile) return false;
    const banned = Memory.nonCombatRooms;
    return !(banned && banned.includes(name));
}

function closestPowerOrigin(roomName) {
    if (!MY_ROOMS) return null;
    let bestLinear = Infinity;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const name = MY_ROOMS[i];
        const room = Game.rooms[name];
        if (!roomCanSpawnPower(room)) continue;
        const linear = Game.map.getRoomLinearDistance(name, roomName);
        if (linear > POWER_MAX_RANGE) continue;
        if (linear < bestLinear) bestLinear = linear;
    }
    if (!Number.isFinite(bestLinear)) return null;
    return {linear: bestLinear};
}

function roomCanSpawnPower(room) {
    return !!(room && room.controller && room.controller.level >= 8
        && (room.energyCapacityAvailable || 0) >= POWER_HEALER_COST);
}

function countPowerOrigins() {
    if (!MY_ROOMS) return 0;
    let n = 0;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        if (roomCanSpawnPower(Game.rooms[MY_ROOMS[i]])) n++;
    }
    return n;
}

function anyPowerOrigin() {
    return countPowerOrigins() > 0;
}

function powerMaxOps() {
    const origins = countPowerOrigins();
    if (!origins) return 0;
    const bucket = (typeof Game !== 'undefined' && Game.cpu && Game.cpu.bucket) || 0;
    if (bucket < 500) return 0;
    // One extra concurrent bank per extra RCL8 origin. 1 origin stays at 2.
    let cap = Math.min(POWER_OPS_CAP, Math.max(POWER_OPS_FLOOR, origins + 1));
    if (bucket < 2000) cap = Math.min(cap, POWER_OPS_FLOOR);
    return cap;
}

function powerBoostMultiplier() {
    if (powerBoostCache.tick === Game.time) return powerBoostCache.mult;
    let mult = 1;
    if (typeof BOOST_USE !== 'undefined' && BOOST_USE[ATTACK] && BOOST_USE[HEAL]
        && typeof getResourceTotal === 'function') {
        const atkTiers = BOOST_USE[ATTACK];
        const healTiers = BOOST_USE[HEAL];
        const atkNeed = POWER_ATTACK_PARTS * POWER_BOOST_MINERAL;
        const healNeed = 20 * POWER_BOOST_MINERAL * POWER_HEALERS_PER_ATTACKER;
        for (let t = 0; t < POWER_BOOST_FACTORS.length; t++) {
            if (!atkTiers[t] || !healTiers[t]) continue;
            if (getResourceTotal(atkTiers[t]) >= atkNeed && getResourceTotal(healTiers[t]) >= healNeed) {
                mult = POWER_BOOST_FACTORS[t];
                break;
            }
        }
    }
    powerBoostCache = {tick: Game.time, mult};
    return mult;
}

// No boost reservation exists for power squads yet, so planning and logs use 1x.
function powerPlanMult() {
    return powerPlanBoostMult(0);
}

function forEachPowerRoom(cb) {
    const seen = {};
    const idx = global.getIntelIndexes ? global.getIntelIndexes() : null;
    if (idx && idx.power) {
        for (const rName of idx.power) {
            seen[rName] = true;
            cb(rName, INTEL[rName]);
        }
    }
    const intel = global.INTEL || {};
    for (const rName in intel) {
        if (seen[rName]) continue;
        const r = intel[rName];
        if (r && r.power > Game.time) cb(rName, r);
    }
}

function powerOriginSkipReason() {
    if (!MY_ROOMS) return 'no RCL8 origin in range';
    let rcl8 = 0;
    let spawnCap = 0;
    for (let i = 0; i < MY_ROOMS.length; i++) {
        const room = Game.rooms[MY_ROOMS[i]];
        if (!room || !room.controller || room.controller.level < 8) continue;
        rcl8++;
        if ((room.energyCapacityAvailable || 0) >= POWER_HEALER_COST) spawnCap++;
    }
    if (!rcl8) return 'no RCL 8';
    if (!spawnCap) return `RCL8 energy cap < ${POWER_HEALER_COST}`;
    return `no RCL8 within ${POWER_MAX_RANGE} rooms`;
}

/**
 * Shared planner inputs. DPS is UNBOOSTED on purpose: boosts are optional and
 * not applied live. Relay replacements are timed to arrive as incumbents die,
 * so the calendar overlaps waves (see powerCalendarTicks).
 */
function powerPlanOpts(rName, r, linear) {
    const hits = r.powerHits != null ? r.powerHits : POWER_BANK_MAX_HITS;
    return {
        hits,
        ticksLeft: (r.power || 0) - Game.time,
        linear: linear || 0,
        dpsEach: POWER_ATTACK_PARTS * POWER_ATTACK_POWER,
        space: powerSeatsFor(rName, r),
        creepLife: typeof CREEP_LIFE_TIME !== 'undefined' ? CREEP_LIFE_TIME : 1500,
        spawnTicks: POWER_TEAM_SPAWN,
        travelPerRoom: POWER_TRAVEL_PER_ROOM,
        exitHop: POWER_EXIT_HOP,
        minOnSite: 400,
        maxAttackers: POWER_MAX_ATTACKERS,
    };
}

function powerAttackersFor(rName, r, linear) {
    return planPowerAttackers(powerPlanOpts(rName, r, linear));
}

function powerTimeNeeded(rName, r, linear) {
    const attackers = powerAttackersFor(rName, r, linear);
    if (!attackers) return Infinity;
    // powerAttackersFor already picked the smallest n that fits the calendar.
    return powerCalendarTicks(powerPlanOpts(rName, r, linear), attackers);
}

function isUncontestedPowerBank(r) {
    if (!r.power || r.power <= Game.time) return false;
    if (r.powerMined) return false;
    if (r.powerAmount != null && r.powerAmount < POWER_MIN_AMOUNT) return false;
    if (r.powerSpace != null && r.powerSpace < POWER_MIN_SPACE) return false;
    return true;
}

function scorePowerBank(r, linear) {
    const timeRemaining = r.power - Game.time;
    const amount = r.powerAmount || POWER_MIN_AMOUNT;
    return linear * 80 - Math.min(timeRemaining / 80, 40) - Math.min(amount / 40, 200);
}

function logPowerSkip(reason) {
    // At-capacity is the steady state, not an event. Debug-only.
    if (typeof reason === 'string' && reason.indexOf('ops already running') !== -1) {
        if (typeof log !== 'undefined' && log.d) {
            log.d(`Power mining skipped — ${reason}`, 'HIGH COMMAND: ');
        }
        return;
    }
    if (lastPowerSkipLog + POWER_SKIP_LOG_INTERVAL > Game.time) return;
    lastPowerSkipLog = Game.time;
    log.a(`Power mining skipped — ${reason}`, 'HIGH COMMAND: ');
}

function powerBankSkipReason(rName, r, cache) {
    if (!r) return 'no intel';
    const existing = cache[rName];
    // Highway rooms hold banks AND deposits. A commodity/mineral op must not
    // sit on the only aux slot and starve a 5k-TTL bank.
    if (existing && existing.type === 'power') {
        if (!existing.complete) return 'already targeted';
        if (!(r.power > Game.time)) return 'already targeted (complete)';
    }
    const banned = Memory.nonCombatRooms;
    if (banned && banned.includes(rName)) return 'non-combat';
    if (!r.power || r.power <= Game.time) return 'expired';
    if (r.powerMined) return 'contested';
    if (r.powerAmount != null && r.powerAmount < POWER_MIN_AMOUNT) return `amount ${r.powerAmount} < ${POWER_MIN_AMOUNT}`;
    if (r.powerSpace != null && r.powerSpace < POWER_MIN_SPACE) return `space ${r.powerSpace}`;
    const origin = closestPowerOrigin(rName);
    if (!origin) return powerOriginSkipReason();
    if (farBankTooSmall(r.powerAmount, origin.linear)) {
        return `amount ${r.powerAmount} < ${POWER_FAR_MIN_AMOUNT} past ${POWER_FRESH_RANGE} rooms`;
    }
    const seats = powerSeatsFor(rName, r);
    if (seats < 1) return `no seat with ${POWER_HEALERS_PER_ATTACKER} healer tiles`;
    const left = r.power - Game.time;
    const attackers = powerAttackersFor(rName, r, origin.linear);
    if (!attackers) {
        const calendar = powerCalendarTicks(powerPlanOpts(rName, r, origin.linear), seats);
        return `no squad fits ttl ${left}: ${seats} seats need ${calendar}t (${origin.linear} rooms)`;
    }
    const need = powerTimeNeeded(rName, r, origin.linear);
    if (left < need) {
        return `ttl ${left} < ${need} (${origin.linear} rooms, ${attackers} atk x${powerPlanMult()}, ${r.powerAmount || '?'} power)`;
    }
    return null;
}

function planPowerTeam(rName, r, linear) {
    // Fewest 25-ATTACK bodies that finish before decay at the stocked boost.
    // Two healers spawn per attacker. Open seats still cap the squad at 3.
    const attackers = powerAttackersFor(rName, r, linear);
    if (!attackers) return null;
    const haulers = Math.max(1, Math.ceil((r.powerAmount || POWER_MIN_AMOUNT) / POWER_HAULER_CARRY));
    return {attackers, haulers};
}

function nearestOwnedLinear(roomName) {
    const owned = typeof MY_ROOMS !== 'undefined' ? MY_ROOMS : null;
    if (!owned || !owned.length || typeof Game === 'undefined' || !Game.map) return Infinity;
    let best = Infinity;
    for (let i = 0; i < owned.length; i++) {
        const dist = Game.map.getRoomLinearDistance(roomName, owned[i]);
        if (dist < best) best = dist;
    }
    return best;
}

function commodityMinersByRoom() {
    const out = Object.create(null);
    if (typeof Game === 'undefined' || !Game.creeps) return out;
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (!c || !c.memory || c.memory.role !== 'commodityMiner') continue;
        const dest = c.memory.destination;
        if (!dest) continue;
        const rec = out[dest] || (out[dest] = {live: 0, recycling: 0});
        rec.live++;
        if (c.memory.recycling) rec.recycling++;
    }
    return out;
}

// Once per tick. Keeps the waller fields from bodyEconomic and adds live
// (non-recycling) commodity miners and active commodity ops.
function noteCommodityStats(opRooms, minersByRoom) {
    if (typeof Memory === 'undefined' || !Memory || typeof Game === 'undefined') return;
    const now = Game.time;
    let s = Memory._ed;
    if (!s || s.tick !== now) s = Memory._ed = {tick: now, drip: 0, full: 0, under: {}};
    let live = 0;
    for (let i = 0; i < opRooms.length; i++) {
        const m = minersByRoom[opRooms[i]];
        if (m) live += Math.max(0, m.live - m.recycling);
    }
    s.commodityMiners = live;
    s.commodityOps = opRooms.length;
}

/**
 * One team per deposit that is still under its sector cooldown line.
 * Linear distance only — route searches stay on the creep that walks there.
 * freezeAdds is set when the empire is not launching aux ops: teams that
 * crossed the line still go home, and no new team starts.
 */
function planCommodityTeams(cache, idx, freezeAdds) {
    const names = (idx && idx.commodity) || [];
    const deposits = [];
    const existing = [];
    const banned = Memory.nonCombatRooms;
    for (const key in cache) {
        if (cache[key] && cache[key].type === 'commodity') existing.push(key);
    }
    const minersByRoom = commodityMinersByRoom();
    const seenResource = Object.create(null);
    for (const rName of names) {
        const intel = INTEL[rName];
        if (!intel || !intel.commodity) continue;
        if (!seenResource[intel.commodity]) seenResource[intel.commodity] = 1;
        const occupied = cache[rName] && cache[rName].type !== 'commodity';
        const powerHere = intel.power && intel.power > Game.time && isUncontestedPowerBank(intel);
        const blocked = !!(intel.hostile || occupied || powerHere || (banned && banned.includes(rName)));
        let ticksToDecay = null;
        if (intel.commodityUntil != null) ticksToDecay = intel.commodityUntil - Game.time;
        let pause = false;
        try {
            const was = !!((typeof Memory !== 'undefined' && Memory._commodityPause && Memory._commodityPause[rName])
                || (cache[rName] && cache[rName].netPause));
            const losses = commodityLossView(rName);
            let net = 0;
            let measured = false;
            try {
                const stat = require('remoteCpu').windowStats(rName);
                if (stat && stat.energyTicks >= 1500 && stat.energyIn > 0) {
                    measured = true;
                    net = stat.net;
                }
            } catch (e) { /* cpu ledger optional */
            }
            pause = commodityPause(was, {
                net: net,
                measured: measured,
                losses: losses.losses,
                prevLosses: losses.prevLosses,
            });
            if (typeof Memory !== 'undefined') {
                if (pause) {
                    if (!Memory._commodityPause) Memory._commodityPause = {};
                    Memory._commodityPause[rName] = 1;
                } else if (Memory._commodityPause) {
                    delete Memory._commodityPause[rName];
                    if (!Object.keys(Memory._commodityPause).length) delete Memory._commodityPause;
                }
            }
        } catch (e) { /* economics optional */
        }
        deposits.push({
            room: rName,
            resource: intel.commodity,
            cooldown: intel.commodityCooldown || 0,
            ticksToDecay,
            dist: nearestOwnedLinear(rName),
            minersLive: (minersByRoom[rName] || {}).live || 0,
            minersRecycling: (minersByRoom[rName] || {}).recycling || 0,
            blocked: blocked || pause,
        });
    }
    const stocks = Object.create(null);
    if (typeof getResourceTotal === 'function') {
        for (const resource in seenResource) stocks[resource] = getResourceTotal(resource) || 0;
    }
    const bucket = (Game.cpu && Game.cpu.bucket) || 0;
    const roomCount = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS.length) || 1;
    const decision = planTeams(deposits, existing, {
        bucket,
        roomCount,
        stocks,
        freezeAdds: !!freezeAdds,
    });
    for (let i = 0; i < decision.drop.length; i++) {
        const room = decision.drop[i];
        if (!cache[room] || cache[room].type !== 'commodity') continue;
        delete cache[room];
        log.a(`Commodity team stopped in ${roomLink(room)}`, 'HIGH COMMAND: ');
    }
    const opRooms = decision.keep.concat(freezeAdds ? [] : decision.add);
    noteCommodityStats(opRooms, minersByRoom);
    if (freezeAdds) return;
    const byRoom = Object.create(null);
    for (let i = 0; i < deposits.length; i++) byRoom[deposits[i].room] = deposits[i];
    for (let i = 0; i < decision.add.length; i++) {
        const room = decision.add[i];
        const row = byRoom[room];
        cache[room] = {tick: Game.time, type: 'commodity', level: 1, priority: PRIORITIES.medium};
        const avg = decision.sectorAvg[sectorKey(room)] || 0;
        const line = cooldownLine(avg, bucket, row && row.ticksToDecay);
        const cd = row ? row.cooldown : 0;
        log.a(`Commodity team for ${roomLink(room)} (${row && row.resource} cd ${cd}, sector ${avg.toFixed(0)}, line ${line.toFixed(0)})`, 'HIGH COMMAND: ');
    }
}

function auxiliaryOperations() {
    const cache = Memory.auxiliaryTargets || {};
    const auxLimit = state.AUXILIARY_LIMIT != null ? state.AUXILIARY_LIMIT : 3;
    const idx = global.getIntelIndexes ? global.getIntelIndexes() : {
        power: new Set(),
        commodity: new Set(),
        mineralCandidates: new Set(),
    };

    let activePowerOps = 0;
    for (const key in cache) {
        const op = cache[key];
        if (!op) continue;
        if (op.type === 'power' && !op.complete) activePowerOps++;
    }

    // Power is income, not a siege. Combat-ready / aux-ready / militaryCpuOk
    // froze banks in otherwise healthy RCL 8 rooms (energyState 0 is still
    // <250k at RCL 8). Only skip when the bucket is in emergency.
    const bucket = (typeof Game !== 'undefined' && Game.cpu && Game.cpu.bucket) || 0;
    const maxOps = powerMaxOps();
    const needsPower = empireNeedsPower();
    const canLaunchPower = anyPowerOrigin() && activePowerOps < maxOps && bucket >= 500 && needsPower;

    if (!canLaunchPower) {
        let why;
        if (bucket < 500) why = `bucket ${bucket}`;
        else if (!needsPower) why = `stock ${empirePowerStock()} (resume below ${POWER_STOCK_RESUME})`;
        else if (activePowerOps >= maxOps) why = `${activePowerOps}/${maxOps} ops already running`;
        else why = powerOriginSkipReason();
        logPowerSkip(why);
    } else {
        const slots = maxOps - activePowerOps;
        const candidates = [];
        let skipNote = null;
        let skipAmount = -1;
        forEachPowerRoom((rName, r) => {
            const skip = powerBankSkipReason(rName, r, cache);
            if (skip) {
                logBankSkipOnce(rName, r, skip);
                const amount = (r && r.powerAmount) || 0;
                if (amount >= skipAmount) {
                    skipAmount = amount;
                    skipNote = `${roomLink(rName)}: ${skip}`;
                }
                return;
            }
            const origin = closestPowerOrigin(rName);
            candidates.push({r, rName, linear: origin.linear, score: scorePowerBank(r, origin.linear)});
        });
        candidates.sort((a, b) => a.score - b.score);
        const take = Math.min(slots, candidates.length);
        for (let i = 0; i < take; i++) {
            const {r, rName, linear} = candidates[i];
            const team = planPowerTeam(rName, r, linear);
            if (!team) continue;
            const planTicks = powerTimeNeeded(rName, r, linear);
            const seats = powerSeatsFor(rName, r);
            const previous = cache[rName];
            cache[rName] = {
                tick: Game.time,
                type: 'power',
                level: 1,
                priority: PRIORITIES.urgent,
                // Open attacker seats. Healers step off a bank seat when this is > 1.
                space: seats,
                attackers: team.attackers,
                powerAmount: r.powerAmount,
                planTicks: planTicks,
                haulers: team.haulers,
                optionalBoosts: [ATTACK, HEAL],
            };
            const replaced = previous && previous.type && previous.type !== 'power'
                ? ` (replaced ${previous.type})` : '';
            log.a(`Power mining planned for ${roomLink(rName)} (${r.powerAmount} power, ${team.attackers} attackers / ${team.attackers * 2} healers / ${team.haulers} haulers, seats ${seats}) plan ${planTicks}t of ${r.power - Game.time}t${replaced}`, 'HIGH COMMAND: ');
        }
        if (!take) {
            const n = idx.power && (idx.power.size != null ? idx.power.size : 0);
            logPowerSkip(skipNote || (n ? 'no launchable banks' : 'no banks in intel'));
        }
    }

    if (MAX_LEVEL >= 4) {
        planCommodityTeams(cache, idx, !(auxLimit > 0 && state.ALLOW_NEW_OPS));
    }

    if (MAX_LEVEL >= 4 && auxLimit > 0 && state.ALLOW_NEW_OPS) {
        // Mineral
        let bestMineral = null, bestDist = Infinity;
        for (const rName of (idx.mineralCandidates || [])) {
            const r = INTEL[rName];
            if (!auxEntryEligible(r, cache, rName)) continue;
            if (MY_MINERALS[r.mineral]) continue;
            if (!myRoomInSectorCheck(rName)) continue;
            const dist = findClosestOwnedRoom(rName, true);
            if (dist <= 5 && dist < bestDist) {
                bestDist = dist;
                bestMineral = r;
            }
        }
        if (bestMineral) {
            cache[bestMineral.name] = {tick: Game.time, type: 'mineral', level: 1, priority: PRIORITIES.medium};
            log.a(`Mineral mining planned for ${roomLink(bestMineral.name)}`, 'HIGH COMMAND: ');
        }
    }

    // Rebuild — always allowed regardless of empire stress. Every baby room
    // gets its own mission so drones actually assign.
    for (const r of MY_ROOMS) {
        const room = Game.rooms[r];
        if (!room) continue;
        if (!room.memory.buildersNeeded && !rebuildArmedWithDrones(room)) continue;
        const existing = cache[r];
        if (existing && existing.type === 'rebuild') continue;
        cache[r] = {tick: Game.time, type: 'rebuild', level: 1, priority: PRIORITIES.priority};
        log.a(`Rebuild planned for ${roomLink(r)}`, 'HIGH COMMAND: ');
    }

    Memory.auxiliaryTargets = cache;
}

function powerDebug(roomName) {
    const bucket = (typeof Game !== 'undefined' && Game.cpu && Game.cpu.bucket) || 0;
    const stock = empirePowerStock();
    const needsPower = empireNeedsPower();
    const cache = Memory.auxiliaryTargets || {};
    let activePower = 0;
    for (const key in cache) {
        if (cache[key] && cache[key].type === 'power' && !cache[key].complete) activePower++;
    }
    const bucketOk = bucket >= 500;
    const maxOps = powerMaxOps();
    log.a(`t=${Game.time} maxRCL=${typeof MAX_LEVEL !== 'undefined' ? MAX_LEVEL : '?'} bucket=${bucket} stock=${stock} need=${needsPower} (pause>=${POWER_STOCK_TARGET} resume<${POWER_STOCK_RESUME}) origin=${countPowerOrigins()} plan=${powerPlanMult()}x stockTier=${powerBoostMultiplier()}x(not reserved) powerOps=${activePower}/${maxOps} canLaunch=${anyPowerOrigin() && activePower < maxOps && bucketOk && needsPower}`, 'POWER DEBUG: ');
    if (MY_ROOMS) {
        for (let i = 0; i < MY_ROOMS.length; i++) {
            const room = Game.rooms[MY_ROOMS[i]];
            if (!room || !room.controller || room.controller.level < 8) continue;
            log.a(`${roomLink(MY_ROOMS[i])} rcl=${room.controller.level} lvl=${room.level} cap=${room.energyCapacityAvailable} spawnOk=${roomCanSpawnPower(room)}`, 'POWER DEBUG: ');
        }
    }
    const idx = global.getIntelIndexes ? global.getIntelIndexes() : {power: new Set()};
    const indexed = idx.power ? [...idx.power] : [];
    log.a(`index ${indexed.length} [${indexed.join(',')}]`, 'POWER DEBUG: ');
    const names = [];
    if (roomName) names.push(roomName);
    forEachPowerRoom((n) => {
        if (!names.includes(n)) names.push(n);
    });
    if (!names.length) log.a('no power banks in intel/index', 'POWER DEBUG: ');
    for (let i = 0; i < names.length; i++) {
        const n = names[i];
        const r = INTEL[n];
        const skip = powerBankSkipReason(n, r, cache);
        const ttl = r && r.power ? r.power - Game.time : '?';
        const op = cache[n];
        const opTag = op ? ` op=${op.type}${op.complete ? '/complete' : ''}` : '';
        log.a(`${roomLink(n)} amount=${r && r.powerAmount} space=${r && r.powerSpace} ttl=${ttl} hits=${r && r.powerHits}${opTag} => ${skip || 'LAUNCHABLE'}`, 'POWER DEBUG: ');
    }
}

if (typeof global !== 'undefined') global.powerDebug = powerDebug;

module.exports = {

    auxiliaryOperations,
    powerDebug,
    rebuildIsSafe,
    rebuildSafeForDrones,
    rebuildNeedsEscortDispatch,
    rebuildArmedHostileCount,
    rebuildShouldAbandon,
    rebuildEscortCovered,
    rebuildEscortLiveIn,
    rebuildLacksDefense,
    rebuildIntelHostile,
    rebuildEscortLive,
    roomHasTowerDefense,
    REBUILD_TRIVIAL_HOSTILE,

};
