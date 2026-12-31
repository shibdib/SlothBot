/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Scoring, diplomacy, and siege launch helpers.

 */

function intelOwner(intel) {
    if (!intel) return undefined;
    return intel.owner || intel.user;
}

function warPriorityMap() {
    const map = {};
    if (typeof WAR_TARGETS === 'undefined' || !WAR_TARGETS) return map;
    for (let i = 0; i < WAR_TARGETS.length; i++) {
        const t = WAR_TARGETS[i];
        if (t && t.user) map[t.user] = t.priority;
    }
    return map;
}

function isSiegeCounted(op) {
    if (!op) return false;
    if (op.type === 'roomDenial') return true;
    // Nuke follow-up holds a siege slot. Safemode remoteDenial dDay does not.
    return !!(op.nukeLaunched && op.dDay);
}

function countActiveSieges(skipSectorCrush) {
    const targets = Memory.targetRooms;
    if (!targets) return 0;
    let n = 0;
    for (const key in targets) {
        const op = targets[key];
        if (skipSectorCrush && op && op.sectorCrush) continue;
        if (isSiegeCounted(op)) n++;
    }
    return n;
}

/** Room-level gates for opening a roomDenial. Capacity and ring are planner-side. */
function roomDenialLaunchOk(intel) {
    if (!require('siegePause').siegesEnabled()) return false;
    if (!intel || !intel.owner || !intel.towers) return false;
    if (FRIENDLIES.includes(intel.owner)) return false;
    if (NO_DIRECT_ATTACKS.includes(intel.owner)) return false;
    if (intel.safemode > Game.time) return false;
    if (!siegeLevel(intel.towers)) return false;
    if (!crushSkipsCooldown(intel) && (intel.lastSiege || 0) + ATTACK_COOLDOWN >= Game.time) return false;
    if (intel.denialUntil > Game.time) return false;
    try {
        if (require('playerIntel').blocked(intel.name, intel.owner, intel, Game.time)) return false;
    } catch (e) { /* intel optional */
    }
    return true;
}

const SIEGE_RING = 3;

function roomSiegeLaunchable(intel) {
    if (!roomDenialLaunchOk(intel)) return false;
    if (!crushSkipsCooldown(intel) && (intel.lastOperation || 0) + ATTACK_COOLDOWN >= Game.time) return false;
    return true;
}

function ownerSet(owners) {
    if (!owners) return null;
    if (typeof owners === 'string') return new Set([owners]);
    if (owners instanceof Set) return owners;
    if (Array.isArray(owners)) return new Set(owners);
    return null;
}

function warTargetUserSet() {
    const set = new Set();
    if (typeof WAR_TARGETS === 'undefined' || !WAR_TARGETS) return set;
    for (let i = 0; i < WAR_TARGETS.length; i++) {
        const t = WAR_TARGETS[i];
        if (t && t.user) set.add(t.user);
    }
    return set;
}

function isFreshSpawn(intel) {
    return !!intel && (intel.level || 0) <= 3;
}

/**
 * Non-friendly owner in a highway sector we occupy. Independent of WAR_TARGETS.
 */
function isSectorCrushRoom(intel, roomName) {
    if (typeof HOLD_SECTOR === 'undefined' || !HOLD_SECTOR) return false;
    if (!intel) return false;
    const name = roomName || intel.name;
    const owner = intel.owner;
    if (!name || !owner || owner === MY_USERNAME) return false;
    if (intel.sk) return false;
    if (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner)) return false;
    if (typeof NO_DIRECT_ATTACKS !== 'undefined' && NO_DIRECT_ATTACKS.includes(owner)) return false;
    if (checkForNap(owner)) return false;
    if (typeof myRoomInSectorCheck !== 'function' || !myRoomInSectorCheck(name)) return false;
    return true;
}

function isSectorCrushOp(op, roomName) {
    if (op && op.sectorCrush) return true;
    if (!roomName) return false;
    const intel = typeof INTEL !== 'undefined' ? INTEL[roomName] : null;
    return isSectorCrushRoom(intel, roomName);
}

/** Fresh RCL<=3: skip ATTACK_COOLDOWN in our sector, or globally when NEW_SPAWN_DENIAL. */
function crushSkipsCooldown(intel, roomName) {
    if (!isFreshSpawn(intel)) return false;
    if (typeof NEW_SPAWN_DENIAL !== 'undefined' && NEW_SPAWN_DENIAL) return true;
    return isSectorCrushRoom(intel, roomName);
}

function isCampaignUser(user) {
    const c = Memory._campaign;
    return !!(c && user && c.user === user);
}

function isCampaignTarget(owner, roomName) {
    const c = Memory._campaign;
    if (!c || !c.user) return false;
    if (owner && owner !== c.user) return false;
    if (!roomName) return true;
    if (c.sector && typeof getSectorKey === 'function') return getSectorKey(roomName) === c.sector;
    if (c.focus === roomName) return true;
    return !!(c.rooms && c.rooms.indexOf(roomName) !== -1);
}

/**
 * Keep a live op. A campaign holds its user+sector; leftover war-list raids
 * drop. Threats, in-sector police, and the defensive bubble still hold.
 * With no campaign, WAR_TARGETS still keep (pre-pick / peace leftover).
 */
function keepOffensiveOp(owner, roomName, warUsers) {
    if (!owner) return false;
    if (isCampaignTarget(owner, roomName)) return true;
    if (typeof THREATS !== 'undefined' && THREATS && THREATS.includes(owner)) return true;
    if (typeof HOLD_SECTOR !== 'undefined' && HOLD_SECTOR
        && roomName && typeof myRoomInSectorCheck === 'function' && myRoomInSectorCheck(roomName)) {
        return true;
    }
    const bubble = typeof DEFENSIVE_BUBBLE !== 'undefined' ? DEFENSIVE_BUBBLE : 1;
    const dist = empireDistance(roomName);
    if (Number.isFinite(dist) && dist <= bubble) return true;
    if (Memory._campaign && Memory._campaign.user) return false;
    return !!(warUsers && warUsers.has(owner));
}

function minEmpireDist(owners) {
    if (typeof INTEL === 'undefined') return Infinity;
    const set = ownerSet(owners);
    let min = Infinity;
    for (const name in INTEL) {
        const r = INTEL[name];
        if (!r || !r.owner) continue;
        if (set && !set.has(r.owner)) continue;
        const d = empireDistance(name);
        if (Number.isFinite(d) && d < min) min = d;
    }
    return min;
}

function inSiegeRing(roomName, dMin) {
    if (!Number.isFinite(dMin)) return true;
    const d = empireDistance(roomName);
    return Number.isFinite(d) && d <= dMin + SIEGE_RING;
}

function listAutoSieges(owners) {
    const out = [];
    const targets = Memory.targetRooms;
    if (!targets) return out;
    const set = ownerSet(owners);
    for (const key in targets) {
        const op = targets[key];
        if (!op || op.manual || op.type !== 'roomDenial') continue;
        const intel = typeof INTEL !== 'undefined' ? INTEL[key] : null;
        if (set && (!intel || !set.has(intel.owner))) continue;
        out.push({key, op, dist: empireDistance(key)});
    }
    return out;
}

function ringHasActiveSiege(owners, dMin) {
    const cap = dMin + SIEGE_RING;
    const sieges = listAutoSieges(owners);
    for (let i = 0; i < sieges.length; i++) {
        if (sieges[i].dist <= cap) return true;
    }
    return false;
}

function ringHasLaunchable(owners, dMin) {
    if (typeof INTEL === 'undefined') return false;
    const cap = dMin + SIEGE_RING;
    const set = ownerSet(owners);
    for (const name in INTEL) {
        const r = INTEL[name];
        if (!r || !r.owner || !r.name) continue;
        if (set && !set.has(r.owner)) continue;
        if (Memory.targetRooms && Memory.targetRooms[r.name]) continue;
        const d = empireDistance(r.name);
        if (!(d <= cap)) continue;
        if (roomSiegeLaunchable(r)) return true;
    }
    return false;
}

function countStretchSieges(owners, dMin) {
    const cap = dMin + SIEGE_RING;
    const sieges = listAutoSieges(owners);
    let n = 0;
    for (let i = 0; i < sieges.length; i++) {
        if (sieges[i].dist > cap) n++;
    }
    return n;
}

function allowSiegeStretch(owners, dMin) {
    if (!Number.isFinite(dMin)) return false;
    const set = ownerSet(owners);
    if (!set || !set.size) return false;
    if (ringHasActiveSiege(set, dMin) || ringHasLaunchable(set, dMin)) return false;
    return countStretchSieges(set, dMin) < 1;
}

function isClosestStretchDest(intel, dMin, owners) {
    if (!intel || !intel.name || !intel.owner) return false;
    const cap = dMin + SIEGE_RING;
    const d = empireDistance(intel.name);
    if (!(d > cap)) return false;
    const set = ownerSet(owners);
    for (const name in INTEL) {
        const r = INTEL[name];
        if (!r || !r.owner || !r.name || r.name === intel.name) continue;
        if (set && !set.has(r.owner)) continue;
        if (Memory.targetRooms && Memory.targetRooms[r.name]) continue;
        const rd = empireDistance(r.name);
        if (!(rd > cap) || rd >= d) continue;
        if (roomSiegeLaunchable(r)) return false;
    }
    return true;
}

function siegeLaunchAllowed(intel) {
    if (!roomDenialLaunchOk(intel) || !intel.name) return false;
    if (isCampaignTarget(intel.owner, intel.name)) return true;
    if (Memory._campaign && Memory._campaign.user) return false;
    const warUsers = warTargetUserSet();
    if (intel.owner && !warUsers.has(intel.owner)) return false;
    const dMin = minEmpireDist(warUsers);
    if (!Number.isFinite(dMin) || inSiegeRing(intel.name, dMin)) return true;
    return allowSiegeStretch(warUsers, dMin) && isClosestStretchDest(intel, dMin, warUsers);
}

 // Origin-room floor only; stronghold launch eligibility (flag, 1-3 tower
// cap, RCL 6/8 floors) lives in strongholdLaunchReason below.
function scoreOriginMinLevel(type, intel) {
    if (type === 'stronghold') return 7;
    if (type === 'roomDenial') {
        const towers = (intel && intel.towers) || 0;
        return towers >= 2 ? 7 : 6;
    }
    if (type === 'guard' || type === 'remoteDenial') {
        if (typeof MAX_LEVEL === 'undefined') return 4;
        return Math.max(4, MAX_LEVEL - 1);
    }
    return 1;
}

function scoreOriginDistance(roomName, type) {
    return empireDistance(roomName);
}

let combatAdapt;

function siegeEconomyAdjust(intel, type) {
    if (!combatAdapt) combatAdapt = require('hcCombatAdapt');
    return combatAdapt.siegeEconomyAdjust(intel, type, Game.time);
}

function scoreTarget(roomName, type) {
    const r = INTEL[roomName];
    if (!r) return Infinity;

    let score = 0;
    // Rank by Manhattan hops to the empire centroid. Rooms only connect
    // N/E/S/W, so Chebyshev (linear) distance skipped cardinally-closer dests.
    const distance = scoreOriginDistance(roomName, type);

    score += distance * 200;

    if (THREATS.includes(r.owner)) score -= 200;
    if (type === 'roomDenial') {
        score += (r.level || 0) * 10 + (r.towers || 0) * 100;
        // Prefer brittle siege targets. Curve spans real-world rampart depths:
        // 30M = +9, 100M = +30, 300M = +90 (cap). Among siegeable rooms, picks the thinner one.
        if (r.rampartMedHP) {
            score += Math.min(r.rampartMedHP / 10000000, 30) * 3;
        }
    } else {
        score += (r.level || 0) * 30 + (r.towers || 0) * 100;
    }

    // Strength gap × distance — strong distant targets become very unattractive,
    // strong close targets stay viable (they're real neighbors we need to manage).
    const strengthGap = userStrength(r.owner) - (global.MY_STRENGTH || MAX_LEVEL);
    if (strengthGap > 0) score += strengthGap * distance * 8;

    if (HOLD_SECTOR && myRoomInSectorCheck(roomName)) score -= 2000;
    score += Math.max(0, (Game.time - (r.cached || 0)) / 100);
    if (r.denialUntil > Game.time) score += 50000;
    // A room we have already failed to crack stays unattractive until their
    // safe mode is spent, the ramparts drop, or we can field the missing boosts.
    try {
        score += require('playerIntel').avoidScore(roomName, r.owner, r, Game.time);
    } catch (e) { /* intel optional */
    }
    // Low stored energy, a damaged rampart face, and a controller that cannot
    // safe mode soon. Lower score is the more attractive target.
    score += siegeEconomyAdjust(r, type);

    return score;
}

function getAllianceData() {
    if (typeof ALLIANCE_DATA === 'undefined' || !ALLIANCE_DATA) return null;
    if (typeof ALLIANCE_DATA === 'object') return ALLIANCE_DATA;
    try {
        return JSON.parse(ALLIANCE_DATA);
    } catch (e) {
        return null;
    }
}

function checkForNap(user) {
    if (!user || !global.LOAN_CHECK || !ALLIANCE_DATA) return false;
    if (ENEMIES && ENEMIES.includes(user)) return false;
    const avoidAll = !!AVOID_ATTACKING_ALLIANCES;
    if (!avoidAll && !(NAP_ALLIANCE && NAP_ALLIANCE.length)) return false;

    const LOANData = getAllianceData();
    if (!LOANData) return false;

    const keys = Object.keys(LOANData);
    for (let i = 0; i < keys.length; i++) {
        const allianceKey = keys[i];
        if (!avoidAll && !NAP_ALLIANCE.includes(allianceKey)) continue;
        const members = LOANData[allianceKey];
        if (Array.isArray(members) && members.includes(user)) return true;
    }
    return false;
}

function empirePriority(range) {
    const dist = Number.isFinite(range) ? range : 20;
    let p = PRIORITIES.priority + dist * 0.75;
    if (p > PRIORITIES.secondary) p = PRIORITIES.secondary;
    return Math.round(p * 10) / 10;
}

function getPriority(room, type) {
    if (typeof HOLD_SECTOR !== 'undefined' && HOLD_SECTOR
        && typeof myRoomInSectorCheck === 'function' && myRoomInSectorCheck(room)) {
        return PRIORITIES.priority;
    }
    return empirePriority(scoreOriginDistance(room, type));
}

function siegeLevel(towerCount) {
    if (towerCount >= 3) return MAX_LEVEL >= 8;
    if (towerCount >= 2) return MAX_LEVEL >= 7;
    return MAX_LEVEL >= 6;
}

function siegeOpLevel(towerCount) {
    const n = towerCount || 0;
    if (n >= 3) return 4;
    if (n === 2) return 3;
    if (n === 1) return 2;
    return 1;
}

/** Max towers a stronghold op will take. Four-plus (L4-L5) is held until dojo-tested. */
const STRONGHOLD_MAX_TOWERS = 3;

/** Single source for the STRONGHOLD_ATTACKS_ENABLED flag check. */
function strongholdAttacksEnabled() {
    return typeof global !== 'undefined' && global.STRONGHOLD_ATTACKS_ENABLED === true;
}

/**
 * Single launch gate for stronghold ops, used by target selection and setTarget.
 * Returns null when eligible, otherwise a short reason for the log.
 * Gates, in order: the enable flag, the tower cap (1-STRONGHOLD_MAX_TOWERS),
 * then the RCL floor (RCL 6+ for one tower, RCL 8 for two or three).
 * The floor reads the empire-wide MAX_LEVEL; undefined is treated as 0.
 */
function strongholdLaunchReason(intel) {
    if (!strongholdAttacksEnabled()) return 'attacks disabled until dojo-tested';
    const n = (intel && intel.towers) || 0;
    if (n < 1) return 'no towers';
    if (n > STRONGHOLD_MAX_TOWERS) return 'more than ' + STRONGHOLD_MAX_TOWERS + ' towers';
    const maxLevel = typeof MAX_LEVEL !== 'undefined' ? MAX_LEVEL : 0;
    if (n >= 2) {
        if (maxLevel < 8) return 'needs RCL 8 for ' + n + ' towers';
    } else if (maxLevel < 6) {
        return 'needs RCL 6 for one tower';
    }
    return null;
}

/** Boolean form of strongholdLaunchReason. */
function strongholdLaunchable(intel) {
    return strongholdLaunchReason(intel) === null;
}

/** Back-compat for callers that only have a tower count. Delegates to the single gate. */
function strongholdSiegeLevel(towerCount) {
    return strongholdLaunchable({towers: towerCount || 0});
}

/** World already grouped these this tick. Fallback walks Game.creeps only if World is missing. */
function getMilitaryCreeps() {
    const world = typeof global !== 'undefined' ? global.world : null;
    if (world && world.militaryCreeps) return world.militaryCreeps;
    const out = [];
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        if (c.my && (c.memory.military || !c.memory.colony)) out.push(c);
    }
    return out;
}

// Screeps world coords: W0 is adjacent to E0 (x = -1), N0 adjacent to S0 (y = -1).
const EMPIRE_CENTER_TTL = 3000;
const RCL8_ENERGY_CAPACITY = 12900;

function roomNameToWorld(name) {
    if (!name) return null;
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return null;
    let x = m[2] | 0;
    let y = m[4] | 0;
    if (m[1] === 'W') x = -x - 1;
    if (m[3] === 'N') y = -y - 1;
    return {x, y};
}

function ownedSpawnCounts() {
    const counts = {};
    for (const id in Game.spawns) {
        const s = Game.spawns[id];
        if (!s || !s.my) continue;
        const n = (s.room && s.room.name) || (s.pos && s.pos.roomName);
        if (!n) continue;
        counts[n] = (counts[n] || 0) + 1;
    }
    return counts;
}

// RCL is the base. Room power (spawns × energyCapacity vs a full RCL8 hub)
// scales it so a 3-spawn military room pulls harder than a same-RCL outpost.
function empireRoomWeight(room, spawnCount) {
    const rcl = (room.controller && room.controller.level) || room.level || 1;
    let spawns = spawnCount;
    if (spawns == null) {
        spawns = (room.spawns && room.spawns.length) || 0;
    }
    const cap = room.energyCapacityAvailable || 0;
    const roomPower = Math.max(1, spawns) * (1 + cap / RCL8_ENERGY_CAPACITY);
    return Math.max(1, rcl * roomPower);
}

function intelRoomWeight(intel) {
    const rcl = (intel && intel.level) || 1;
    const spawns = (intel && intel.spawns) || 1;
    return Math.max(1, rcl * Math.max(1, spawns));
}

function ownedRoomKey(names) {
    if (!names || !names.length) return '';
    const copy = names.slice();
    copy.sort();
    return copy.join(',');
}

function refreshEmpireCenter(force) {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const key = ownedRoomKey(names);
    const mem = Memory.empireCenter;
    if (!force && mem && mem.tick != null && mem.key === key
        && Game.time - mem.tick < EMPIRE_CENTER_TTL) {
        return mem;
    }

    if (!names.length) {
        Memory.empireCenter = {x: 0, y: 0, room: null, tick: Game.time, weight: 0, key: ''};
        return Memory.empireCenter;
    }

    const spawns = ownedSpawnCounts();
    let sumX = 0;
    let sumY = 0;
    let sumW = 0;
    const coords = [];
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const xy = roomNameToWorld(name);
        if (!xy) continue;
        const room = Game.rooms[name];
        const weight = room
            ? empireRoomWeight(room, spawns[name] || 0)
            : intelRoomWeight(typeof INTEL !== 'undefined' ? INTEL[name] : null);
        sumX += xy.x * weight;
        sumY += xy.y * weight;
        sumW += weight;
        coords.push({name, xy});
    }

    if (!sumW) {
        Memory.empireCenter = {x: 0, y: 0, room: names[0], tick: Game.time, weight: 0, key};
        return Memory.empireCenter;
    }

    const x = sumX / sumW;
    const y = sumY / sumW;
    let nearest = coords[0].name;
    let nearestD = Infinity;
    for (let i = 0; i < coords.length; i++) {
        const c = coords[i];
        const d = Math.abs(c.xy.x - x) + Math.abs(c.xy.y - y);
        if (d < nearestD) {
            nearestD = d;
            nearest = c.name;
        }
    }

    const prevRoom = mem && mem.room;
    Memory.empireCenter = {
        x: Math.round(x * 100) / 100,
        y: Math.round(y * 100) / 100,
        room: nearest,
        tick: Game.time,
        weight: Math.round(sumW * 10) / 10,
        key,
    };
    if (prevRoom !== nearest && typeof log !== 'undefined' && log.a) {
        const label = (typeof roomLink === 'function') ? roomLink(nearest) : nearest;
        log.a(`Empire center is ${label}.`, 'HIGH COMMAND: ');
    }
    return Memory.empireCenter;
}

function getEmpireCenter() {
    if (Memory.empireCenter && Memory.empireCenter.tick != null) return Memory.empireCenter;
    return refreshEmpireCenter(true);
}

function closestOwnedManhattan(roomName) {
    const xy = roomNameToWorld(roomName);
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    if (!xy || !names.length) return Infinity;
    let min = Infinity;
    for (let i = 0; i < names.length; i++) {
        const o = roomNameToWorld(names[i]);
        if (!o) continue;
        const d = Math.abs(xy.x - o.x) + Math.abs(xy.y - o.y);
        if (d < min) min = d;
    }
    return min;
}

// Rooms only connect via N/E/S/W exits, so hops from the centroid are
// Manhattan (|dx|+|dy|). Chebyshev (linear) treated a (3,3) diagonal as
// closer than a (4,0) cardinal even though the cardinal is 2 hops nearer.
function empireDistance(roomName) {
    const center = getEmpireCenter();
    const xy = roomNameToWorld(roomName);
    if (!center || !xy || !center.weight) return closestOwnedManhattan(roomName);
    return Math.abs(xy.x - center.x) + Math.abs(xy.y - center.y);
}

if (typeof global !== 'undefined') {
    global.empireCenter = function (force) {
        const c = refreshEmpireCenter(!!force);
        if (!c || !c.weight) {
            console.log('Empire center: no owned rooms');
            return c;
        }
        console.log(`Empire center: ${c.room}  world (${c.x}, ${c.y})  weight ${c.weight}  age ${Game.time - c.tick}`);
        return c;
    };
}

module.exports = {

    intelOwner,

    getMilitaryCreeps,

    roomDenialLaunchOk,

    countActiveSieges,

    warPriorityMap,

    scoreTarget,

    checkForNap,

    getPriority,

    siegeLevel,

    siegeOpLevel,

    scoreOriginMinLevel,

    scoreOriginDistance,

    empirePriority,

    strongholdSiegeLevel,

    roomNameToWorld,

    refreshEmpireCenter,

    getEmpireCenter,

    empireDistance,

    closestOwnedManhattan,

    SIEGE_RING,

    minEmpireDist,

    inSiegeRing,

    allowSiegeStretch,

    siegeLaunchAllowed,

    listAutoSieges,

    warTargetUserSet,
    isCampaignUser,
    isCampaignTarget,
    keepOffensiveOp,
    isSiegeCounted,
    isFreshSpawn,
    isSectorCrushRoom,
    isSectorCrushOp,
    crushSkipsCooldown,
    STRONGHOLD_MAX_TOWERS,
    strongholdAttacksEnabled,
    strongholdLaunchReason,
    strongholdLaunchable,

};
