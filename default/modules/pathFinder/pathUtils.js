/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Shared pathfinding helpers and position utilities.
 */

const SHIB_MOVE_STATE = Object.create(null);

function getShibMove(creep) {
    return creep && creep.name ? SHIB_MOVE_STATE[creep.name] : undefined;
}

function setShibMove(creep, state) {
    if (!creep || !creep.name) return state;
    if (!state) delete SHIB_MOVE_STATE[creep.name];
    else SHIB_MOVE_STATE[creep.name] = state;
    if (creep.memory && creep.memory._shibMove !== undefined) delete creep.memory._shibMove;
    return state;
}

function ensureShibMove(creep) {
    let state = getShibMove(creep);
    if (!state) state = setShibMove(creep, {});
    else if (creep.memory && creep.memory._shibMove !== undefined) delete creep.memory._shibMove;
    return state;
}

function clearShibMove(creep) {
    setShibMove(creep, undefined);
}

const SHIB_SQUAD_MOVE = Object.create(null);

function getShibSquadMove(creep) {
    return creep && creep.name ? SHIB_SQUAD_MOVE[creep.name] : undefined;
}

function setShibSquadMove(creep, state) {
    if (!creep || !creep.name) return state;
    if (!state) delete SHIB_SQUAD_MOVE[creep.name];
    else SHIB_SQUAD_MOVE[creep.name] = state;
    if (creep.memory && creep.memory._shibSquadMove !== undefined) delete creep.memory._shibSquadMove;
    return state;
}

function ensureShibSquadMove(creep) {
    let state = getShibSquadMove(creep);
    if (!state) state = setShibSquadMove(creep, {});
    else if (creep.memory && creep.memory._shibSquadMove !== undefined) delete creep.memory._shibSquadMove;
    return state;
}

function clearShibSquadMove(creep) {
    setShibSquadMove(creep, undefined);
}

function sweepMoveHeap() {
    const creeps = typeof Game !== 'undefined' && Game.creeps ? Game.creeps : null;
    if (!creeps) return;
    const powers = Game.powerCreeps;
    for (const name in SHIB_MOVE_STATE) {
        if (!creeps[name] && !(powers && powers[name])) delete SHIB_MOVE_STATE[name];
    }
    for (const name in SHIB_SQUAD_MOVE) {
        if (!creeps[name] && !(powers && powers[name])) delete SHIB_SQUAD_MOVE[name];
    }
}

let strippedLegacyShib = false;

function stripLegacyShibMemory() {
    if (strippedLegacyShib) return;
    strippedLegacyShib = true;
    for (const name in Memory.creeps) {
        const mem = Memory.creeps[name];
        if (!mem) continue;
        if (mem._shibMove !== undefined) delete mem._shibMove;
        if (mem._shibSquadMove !== undefined) delete mem._shibSquadMove;
    }
    if (Memory.powerCreeps) {
        for (const name in Memory.powerCreeps) {
            const mem = Memory.powerCreeps[name];
            if (!mem) continue;
            if (mem._shibMove !== undefined) delete mem._shibMove;
            if (mem._shibSquadMove !== undefined) delete mem._shibSquadMove;
        }
    }
}

// Stall and handoff state. Kept off Memory — those writes were paid every tow tick.
const TOW_RUNTIME = Object.create(null);
// Plains ticks between steps while pulling. 15 let 1-MOVE drones crawl a
// 5W harvester and stall the bunker. 2 is a slow step, still a real truck.
const MAX_TOW_PLAINS_GAP = 2;

function forgetMem(mem, key) {
    if (mem && mem[key] !== undefined) mem[key] = undefined;
}

function towRuntime(truck) {
    if (!truck) return null;
    let state = TOW_RUNTIME[truck.id];
    if (state) return state;
    state = TOW_RUNTIME[truck.id] = {};
    const mem = truck.memory;
    if (!mem) return state;
    // Counters used to live on the creep. Drop them once so Memory shrinks.
    forgetMem(mem, 'towStart');
    forgetMem(mem, 'lastRangeToTrailer');
    forgetMem(mem, 'lastTowDist');
    forgetMem(mem, 'lastTowProgress');
    forgetMem(mem, 'pullFailStreak');
    forgetMem(mem, 'towAtRing');
    return state;
}

function clearTowRuntime(truck) {
    if (truck) delete TOW_RUNTIME[truck.id];
}

function sweepTowRuntime() {
    if ((Game.time % 50) !== 0) return;
    for (const id in TOW_RUNTIME) {
        if (!Game.getObjectById(id)) delete TOW_RUNTIME[id];
    }
}

function releaseTruckRef(truck) {
    if (!truck) return;
    clearTowRuntime(truck);
    const mem = truck.memory;
    forgetMem(mem, 'towStart');
    forgetMem(mem, 'lastRangeToTrailer');
    forgetMem(mem, 'lastTowDist');
    forgetMem(mem, 'lastTowProgress');
    forgetMem(mem, 'pullFailStreak');
    forgetMem(mem, 'towAtRing');
    forgetMem(mem, 'trailer');
}

function resetTrailerTowState(trailer) {
    if (!trailer) return;
    clearShibMove(trailer);
    trailer.memory.towCreep = undefined;
    trailer.memory.towDestination = undefined;
    trailer.memory.towDestinationPos = undefined;
    trailer.memory.towOptions = undefined;

}

function endTow(truck, trailer) {
    releaseTruckRef(truck);
    resetTrailerTowState(trailer);
}

function clearTrailerTowState(trailer) {
    if (!trailer) return;
    const truckId = trailer.memory.towCreep;
    resetTrailerTowState(trailer);
    if (!truckId) return;
    const truck = Game.getObjectById(truckId);
    if (truck && truck.memory.trailer === trailer.id) releaseTruckRef(truck);
}

function bodyMoveWeight(creep) {
    if (!creep) return 0;
    // Non-MOVE, non-CARRY parts never change. Dead parts still weigh, so
    // hits do not invalidate this.
    if (creep._bodyMoveWeight != null) return creep._bodyMoveWeight;
    const body = creep.body;
    if (!body) return 0;
    let weight = 0;
    for (let i = 0; i < body.length; i++) {
        const type = body[i].type;
        if (type !== MOVE && type !== CARRY) weight++;
    }
    creep._bodyMoveWeight = weight;
    return weight;
}

function carriedMoveWeight(creep) {
    const used = creep && creep.store ? creep.store.getUsedCapacity() : 0;
    return used ? Math.ceil(used / 50) : 0;
}

function getCreepMoveWeight(creep) {
    return bodyMoveWeight(creep) + carriedMoveWeight(creep);
}

// Plains ticks between steps. 0 means full speed. Dead parts still weigh.
function towPlainsGap(move, weight) {
    if (!move) return Infinity;
    if (move >= weight) return 0;
    return Math.ceil((weight - move) / move);
}

function towPullStats(truck, trailerWeight) {
    const move = truck.getActiveBodyparts(MOVE);
    const weight = getCreepMoveWeight(truck) + (trailerWeight || 0);
    const margin = move - weight;
    return {move, margin, gap: towPlainsGap(move, weight)};
}

function truckWeightForTow(creep, empty) {
    if (!creep) return 0;
    return empty ? bodyMoveWeight(creep) : getCreepMoveWeight(creep);
}

/** Spawn gate: body can pull this trailer weight when empty. */
function canHaulEmptyWeight(creep, trailerWeight) {
    return canMoveTrailerWeight(creep, trailerWeight, true);
}

/** Live pull: MOVE covers body + current cargo + trailer within MAX_TOW_PLAINS_GAP. */
function canMoveTrailerWeight(creep, trailerWeight, empty) {
    if (!creep || creep.spawning || creep.className) return false;
    if (!creep.getActiveBodyparts) return false;
    if (isCombatTowExempt(creep)) return false;
    const move = creep.getActiveBodyparts(MOVE);
    if (!move) return false;
    const weight = truckWeightForTow(creep, empty) + (trailerWeight || 0);
    return towPlainsGap(move, weight) <= MAX_TOW_PLAINS_GAP;
}

function canMoveTrailer(truck, trailer) {
    if (!truck || !trailer) return false;
    return canMoveTrailerWeight(truck, getCreepMoveWeight(trailer), false);
}

/**
 * Stationary harvester still travelling on too few MOVE parts. Only counts
 * before it reaches its work tile (same arrived flags as isParkedWorkTile).
 */
function isSlowStationaryHarvester(creep) {
    if (!creep || creep.className) return false;
    const mem = creep.memory;
    if (!mem || mem.role !== 'stationaryHarvester') return false;
    if (mem.onContainer || mem.inPlace || mem.inPosition) return false;
    if (typeof creep.getActiveBodyparts !== 'function' || typeof creep.hasActiveBodyparts !== 'function') return false;
    if (creep.hasActiveBodyparts(HEAL)) return false;
    const move = creep.getActiveBodyparts(MOVE);
    if (!move) return false;
    const body = creep.body;
    if (!body) return false;
    return move * 4 < body.length - move;
}

function needsTow(creep) {
    if (creep && !creep.className && !creep.hasActiveBodyparts(MOVE) && !creep.hasActiveBodyparts(HEAL)) return true;
    return isSlowStationaryHarvester(creep);
}

/**
 * Tow-scan gate. Memory is checked before any body part so creeps that never
 * asked for a tow skip hasActiveBodyparts. Power creeps never tow.
 */
function towNeedCandidate(creep) {
    if (!creep || !creep.memory || !creep.memory.towDestination) return false;
    if (creep.className) return false;
    return needsTow(creep);
}

function isPullSwapBlocker(creep) {
    if (!creep || creep.className) return false;
    if (typeof creep.hasActiveBodyparts === 'function' && !creep.hasActiveBodyparts(MOVE)) return true;
    const mem = creep.memory;
    if (!mem) return false;
    return !!(mem.towDestination && (needsTow(creep) || mem.towCreep));
}

const HOME_YIELD_REMOTE_ROLES = {
    remoteHarvester: true,
    remoteBuilder: true,
    roadBuilder: true,
    reserver: true,
};

/** In the colony or a hop room — not on the assigned remote work tile. */
function isOffAssignedRemote(creep) {
    const mem = creep && creep.memory;
    if (!mem || !HOME_YIELD_REMOTE_ROLES[mem.role]) return false;
    const room = creep.room;
    if (!room) return true;
    if (room.controller && room.controller.my) return true;
    const dest = mem.destination;
    if (dest && room.name === dest) return false;
    return true;
}

/**
 * Next room on a colony→remote mining route. `dest` is the remote when the
 * hauler is empty and the colony when it is carrying. A multi-room exit
 * leads here; the far room is not a neighbor, so borderCheck would pull
 * the creep back inland.
 */
function nextHaulRoom(here, dest, route) {
    if (!here || !dest || here === dest) return dest || undefined;
    if (route && route.length) {
        const idx = route.indexOf(here);
        if (idx >= 0) {
            // Routes are stored colony → remote.
            const forward = route[route.length - 1] === dest;
            if (forward && idx < route.length - 1) return route[idx + 1];
            if (!forward && idx > 0) return route[idx - 1];
        }
    }
    return closerNeighbor(here, dest);
}

function closerNeighbor(here, dest) {
    let exits;
    let distance;
    try {
        exits = Game.map.describeExits(here);
        distance = Game.map.getRoomLinearDistance;
    } catch (e) {
        return dest;
    }
    if (!exits || typeof distance !== 'function') return dest;
    let best = null;
    let bestD = distance(here, dest);
    const dirs = Object.keys(exits);
    for (let i = 0; i < dirs.length; i++) {
        const n = exits[dirs[i]];
        if (!n) continue;
        const d = distance(n, dest);
        if (d < bestD) {
            bestD = d;
            best = n;
        }
    }
    return best || dest;
}

/**
 * Room this creep is walking toward. Remote haulers store the colony in
 * memory.destination; empty ones are going to other.remoteRoom. Either
 * trip still has a room in between, so the walk target is that next hop.
 */
function creepTravelRoom(creep) {
    const mem = creep && creep.memory;
    if (!mem) return undefined;
    if (mem.role === 'remoteHauler') {
        const remote = mem.other && mem.other.remoteRoom;
        const home = mem.destination || mem.colony;
        const here = creep.room && creep.room.name;
        const carrying = !!(creep.store && creep.store.getUsedCapacity());
        if (remote && here && here !== (carrying ? home : remote)) {
            let route = null;
            try {
                route = require('remoteMining').getMiningRouteRooms(home, remote) || null;
            } catch (e) {
                route = null;
            }
            const next = nextHaulRoom(here, carrying ? home : remote, route);
            if (next) return next;
        }
        if (remote && !carrying) return remote;
    }
    // preHauler keeps the child room in destination for its whole life. Empty,
    // it is walking back to the colony to refill; reading destination made
    // borderCheck yank it inland on the child's exit and let it sit (and get
    // carried back) on the neighbor's exit that faces the child.
    if (mem.role === 'preHauler' && mem.colony) {
        const carrying = !!(creep.store && creep.store.getUsedCapacity && creep.store.getUsedCapacity());
        return carrying ? (mem.destination || mem.colony) : mem.colony;
    }
    return mem.destination;
}

function isParkedWorkTile(creep) {
    const mem = creep && creep.memory;
    if (!mem) return false;
    // Leftover pad/build locks after fleeing home used to make remotes
    // unbumpable walls on the hub ring.
    if (isOffAssignedRemote(creep)) return false;
    if (mem.onContainer || mem.inPlace || mem.role === 'hubManager') return true;
    return !!(mem.other && mem.other.stationary);
}

function canPullCreep(puller, pullee) {
    if (!puller || !pullee || puller.className || !puller.pos.isNearTo(pullee)) return false;
    if (pullee.memory?.trailer) return false;
    return canMoveTrailer(puller, pullee);
}

function isCombatTowExempt(creep) {
    if (!creep) return false;
    if (creep._towCombatTick === Game.time) return creep._towCombat;
    const body = creep.body;
    let exempt = false;
    if (body) {
        for (let i = 0; i < body.length; i++) {
            const part = body[i];
            if (!part.hits) continue;
            const t = part.type;
            if (t === ATTACK || t === RANGED_ATTACK || t === HEAL || t === CLAIM) {
                exempt = true;
                break;
            }
        }
    }
    creep._towCombatTick = Game.time;
    creep._towCombat = exempt;
    return exempt;
}

function padCapacity() {
    return (typeof CONTAINER_CAPACITY === 'number' && CONTAINER_CAPACITY) || 2000;
}

function sourcePadEnergy(source) {
    if (!source || !source.memory) return 0;
    const pad = source.memory.container && Game.getObjectById(source.memory.container);
    if (!pad || !pad.store) return 0;
    return pad.store[RESOURCE_ENERGY] || 0;
}

function roomHomePadsBacklogged(room) {
    if (!room) return false;
    if (room._padsBacklogTick === Game.time) return room._padsBacklog;
    const sources = room.sources || [];
    const urgent = padCapacity() * 0.5;
    let backlogged = false;
    for (let i = 0; i < sources.length; i++) {
        if (sourcePadEnergy(sources[i]) >= urgent) {
            backlogged = true;
            break;
        }
    }
    if (!backlogged) {
        const piles = room.droppedEnergy || [];
        for (let i = 0; i < piles.length; i++) {
            const r = piles[i];
            if (!r || !(r.amount >= urgent)) continue;
            for (let j = 0; j < sources.length; j++) {
                if (r.pos.getRangeTo(sources[j].pos) <= 2) {
                    backlogged = true;
                    break;
                }
            }
            if (backlogged) break;
        }
    }
    room._padsBacklogTick = Game.time;
    room._padsBacklog = backlogged;
    return backlogged;
}

function shuttlePadBacklogged(creep) {
    if (!creep || !creep.memory || creep.memory.role !== 'shuttle') return false;
    const sid = creep.memory.assignment || (creep.memory.other && creep.memory.other.source);
    if (!sid) return false;
    return sourcePadEnergy(Game.getObjectById(sid)) >= padCapacity() * 0.5;
}

function roomHaulerCount(room) {
    if (!room) return 0;
    if (room._towHaulerTick === Game.time) return room._towHaulerCount;
    const creeps = room.myCreeps;
    let n = 0;
    if (creeps) {
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (!c || c.spawning || !c.memory || c.memory.role !== 'hauler') continue;
            n++;
        }
    }
    room._towHaulerTick = Game.time;
    room._towHaulerCount = n;
    return n;
}

function lastHaulerInRoom(creep) {
    if (!creep || !creep.memory || creep.memory.role !== 'hauler') return false;
    const room = creep.room;
    if (!room || !room.myCreeps) return true;
    return roomHaulerCount(room) <= 1;
}

/** Shuttle on a full pad, or the last hauler while home pads are backing up. */
function haulReservedForPad(creep) {
    if (shuttlePadBacklogged(creep)) return true;
    return lastHaulerInRoom(creep) && roomHomePadsBacklogged(creep.room);
}

// Eligible to pull, including a truck already paired with `trailer`.
// A spawning creep still has its full body, and pull returns ERR_BUSY.
// Parked creeps do not reach runTowTruck unless the pair is cleared here.
// Cargo is allowed when MOVE still covers body + cargo + trailer.
// Pad-urgent shuttles/last hauler stay on drain duty (E57s11 / E49s21).
function towTruckBaseEligible(creep) {
    if (!creep) return false;
    if (creep._towEligTick === Game.time) return creep._towElig;
    let ok = false;
    if (creep.my && !creep.className && !creep.spawning) {
        const mem = creep.memory;
        if (mem
            && !isParkedWorkTile(creep)
            && !(needsTow(creep) && mem.towDestination)
            && creep.hasActiveBodyparts(MOVE)
            && !isCombatTowExempt(creep)
            && !haulReservedForPad(creep)) {
            ok = true;
        }
    }
    creep._towEligTick = Game.time;
    creep._towElig = ok;
    return ok;
}

function towTruckEligible(creep, trailer) {
    if (!towTruckBaseEligible(creep)) return false;
    if (trailer && creep.id === trailer.id) return false;
    const mem = creep.memory;
    if (mem.trailer && (!trailer || mem.trailer !== trailer.id)) return false;
    if (trailer && !canMoveTrailer(creep, trailer)) return false;
    return true;
}

function canActAsTowTruck(creep, trailer) {
    if (!towTruckEligible(creep, trailer)) return false;
    if (creep.memory.trailer) return false;
    return true;
}

function isImmobileBlocker(creep) {
    return creep && !creep.className && !creep.hasActiveBodyparts(MOVE);
}

function tryPullSwapThrough(mover, blocker, nextDirection) {
    if (!nextDirection || !mover || !blocker || !blocker.my) return false;
    if (!isPullSwapBlocker(blocker)) return false;
    if (isParkedWorkTile(blocker) || blocker.memory?.grouped) return false;
    if (!mover.pos.isNearTo(blocker)) return false;
    if (!canPullCreep(mover, blocker)) return false;

    const backDir = blocker.pos.getDirectionTo(mover);
    if (!backDir) return false;

    const pullResult = mover.pull(blocker);
    if (pullResult !== OK) return false;

    // Step onto the blocker's tile while dragging it back to ours (swap via pull).
    blocker.move(backDir);
    mover.move(nextDirection);
    const blockerMove = getShibMove(blocker);
    if (blockerMove) blockerMove.pathPosTime = 0;
    const moverMove = getShibMove(mover);
    if (moverMove) moverMove.pathPosTime = 0;
    return true;
}

function normalizePos(destination) {
    if (!(destination instanceof RoomPosition)) {
        return destination?.pos ?? undefined;
    }
    return destination;
}

// Opposite of a Screeps direction (1..8). (9 - dir) % 8 + 1 leaves TOP and
// BOTTOM unchanged, so a fixed haul home kept walking outbound.
const reverseDirection = dir => {
    const n = parseInt(dir, 10);
    if (!(n >= 1 && n <= 8)) return 0;
    return ((n + 3) % 8) + 1;
};

const getPathKey = (from, to, weight) => `${from.x},${from.y},${from.roomName}_${to.x},${to.y},${to.roomName}_${weight}`;

// Stable codes so a room's hash does not depend on which type was seen first.
const STRUCTURE_TYPE_CODE = Object.create(null);
let nextStructureTypeCode = 1;
(function seedStructureTypeCodes() {
    const known = [
        'spawn', 'extension', 'road', 'constructedWall', 'rampart', 'link', 'storage',
        'tower', 'observer', 'powerSpawn', 'extractor', 'lab', 'terminal', 'container',
        'nuker', 'factory', 'invaderCore', 'portal', 'controller', 'keeperLair', 'powerBank',
    ];
    for (let i = 0; i < known.length; i++) STRUCTURE_TYPE_CODE[known[i]] = nextStructureTypeCode++;
})();

function structureTypeCode(type) {
    if (!type) return 0;
    const known = STRUCTURE_TYPE_CODE[type];
    if (known) return known;
    const code = nextStructureTypeCode++;
    STRUCTURE_TYPE_CODE[type] = code;
    return code;
}

// Cache key only. Same multiset of (x, y, type) as the old sorted "x,y,type|..."
// string, packed into two 32-bit stamps. The string form was rebuilt once per
// room per tick and stored as a CostMatrix / path-cache key (kilobytes in a
// walled room). Collision of both stamps would reuse a stale matrix; the pair
// plus the count is the check.
function hashStructures(structs) {
    if (!structs || !structs.length) return '';
    const n = structs.length;
    const keys = new Array(n);
    for (let i = 0; i < n; i++) {
        const s = structs[i];
        const x = s.pos ? s.pos.x : s.x;
        const y = s.pos ? s.pos.y : s.y;
        keys[i] = structureTypeCode(s.structureType) * 2500 + ((x | 0) * 50) + (y | 0);
    }
    keys.sort(function (a, b) { return a - b; });
    let h1 = 5381;
    let h2 = 52711;
    for (let i = 0; i < n; i++) {
        const k = keys[i];
        h1 = ((h1 << 5) + h1) ^ k;
        h2 = ((h2 << 5) + h2) ^ (k >>> 8);
    }
    return n + '.' + (h1 >>> 0).toString(36) + '.' + (h2 >>> 0).toString(36);
}

let lookObstacleCache = {};

function useNativeLookObstacles() {
    return !!global.USE_NATIVE_LOOK_OBSTACLES;
}

function lookObstacleCacheTTL(roomName) {
    return INTEL[roomName]?.threatLevel ? 150 : 500;
}

function structureObstacleFingerprint(room) {
    const obstacles = [];
    for (const s of room.structures) {
        if (OBSTACLE_OBJECT_TYPES.includes(s.structureType)) obstacles.push(s);
    }
    for (const site of room.constructionSites) {
        if (OBSTACLE_OBJECT_TYPES.includes(site.structureType)) obstacles.push(site);
    }
    return hashStructures(obstacles);
}

function collectObstacleTilesFromStructures(room) {
    const obstacles = [];
    const tiles = [];
    const tileSeen = Object.create(null);
    const add = (s) => {
        obstacles.push(s);
        const x = s.pos.x;
        const y = s.pos.y;
        const tileKey = x + ',' + y;
        if (!tileSeen[tileKey]) {
            tileSeen[tileKey] = 1;
            tiles.push({x, y});
        }
    };

    for (const s of room.structures) {
        if (OBSTACLE_OBJECT_TYPES.includes(s.structureType)) add(s);
    }
    for (const site of room.constructionSites) {
        if (OBSTACLE_OBJECT_TYPES.includes(site.structureType)) add(site);
    }

    return {hash: hashStructures(obstacles), tiles};
}

function scanNativeLookObstacles(room) {
    const native = RoomPosition.prototype.__nativeLookFor;
    if (!native) return collectObstacleTilesFromStructures(room);

    const obstacles = [];
    const tiles = [];
    const tileSeen = Object.create(null);

    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            try {
                const structs = native.call(new RoomPosition(x, y, room.name), LOOK_STRUCTURES);
                for (const s of structs) {
                    if (!OBSTACLE_OBJECT_TYPES.includes(s.structureType)) continue;
                    obstacles.push({x: x, y: y, structureType: s.structureType});
                    const tileKey = x + ',' + y;
                    if (!tileSeen[tileKey]) {
                        tileSeen[tileKey] = 1;
                        tiles.push({x, y});
                    }
                }
            } catch (e) { /* corrupt tile */
            }
        }
    }

    return {hash: hashStructures(obstacles), tiles};
}

function getLookObstacleData(room) {
    if (!room) return {hash: '', tiles: []};

    const fingerprint = structureObstacleFingerprint(room);
    const cached = lookObstacleCache[room.name];
    const ttl = lookObstacleCacheTTL(room.name);

    if (cached && cached.fingerprint === fingerprint) {
        if (cached.tick === Game.time || Game.time - cached.tick < ttl) {
            return cached.data;
        }
    }

    const data = useNativeLookObstacles()
        ? scanNativeLookObstacles(room)
        : collectObstacleTilesFromStructures(room);

    lookObstacleCache[room.name] = {tick: Game.time, fingerprint, data};
    return data;
}

function lookObstacleHash(room) {
    return getLookObstacleData(room).hash;
}

/**
 * Extra obstacle pass from native lookFor — only when USE_NATIVE_LOOK_OBSTACLES is set
 * (private servers where room.structures disagrees with vision). On official servers
 * getBaseMatrix already marks OBSTACLE_OBJECT_TYPES from room.structures.
 */
function applyLookObstaclesToMatrix(matrix, room, impassibleCost = 256) {
    if (!matrix || !room || !useNativeLookObstacles()) return;
    for (const {x, y} of getLookObstacleData(room).tiles) {
        matrix.set(x, y, impassibleCost);
    }
}

let structureHashTick = -1;
const structureHashCache = Object.create(null);

function obstacleSites(room) {
    const sites = room.constructionSites || [];
    if (!sites.length) return [];
    const extra = [];
    for (let i = 0; i < sites.length; i++) {
        const site = sites[i];
        if (site && OBSTACLE_OBJECT_TYPES.includes(site.structureType)) extra.push(site);
    }
    return extra;
}

function hashRoomStructures(room) {
    if (!room) return lookObstacleHash(room);
    if (structureHashTick !== Game.time) {
        structureHashTick = Game.time;
        for (const key in structureHashCache) delete structureHashCache[key];
    }
    if (structureHashCache[room.name] !== undefined) return structureHashCache[room.name];
    // Paths must drop when an obstacle site appears, not only when it finishes.
    // room.structures does not include sites. Native look is a second source
    // and stays in the stamp only while that pass is enabled.
    const structs = room.structures || [];
    const extra = obstacleSites(room);
    const list = extra.length ? structs.concat(extra) : structs;
    let stamp = hashStructures(list) || '0';
    if (useNativeLookObstacles()) {
        const lookHash = lookObstacleHash(room);
        if (lookHash) stamp = `${stamp}|L:${lookHash}`;
    }
    let h = 5381;
    for (let i = 0; i < stamp.length; i++) h = ((h << 5) + h) ^ stamp.charCodeAt(i);
    const short = (h >>> 0).toString(36);
    structureHashCache[room.name] = short;
    return short;
}

// Per-creep, per-tick memo of the offRoad/ignoreRoads decision. The decision
// depends only on active MOVE parts, total weight (body non-MOVE/CARRY, carried,
// and trailer) and whether the role is a combat role, so that is the key. Carry
// or trailer changes in the same tick change the weight and recompute. Caller-set
// flags and power creeps are handled before the memo and are never memoized.
// The combat flag is part of the key, so military creeps are never throttled or
// skipped by a hit; the memo only reuses a decision made earlier this same tick.
function getMoveWeight(creep, options = {}) {
    if (options.offRoad || options.ignoreRoads) return options;
    if (!creep || typeof creep.getActiveBodyparts !== 'function') return options;

    if (creep.className) {
        options.offRoad = true;
        return options;
    }

    const move = creep.getActiveBodyparts(MOVE);
    let weight = getCreepMoveWeight(creep);

    if (creep.memory.trailer) {
        const trailer = Game.getObjectById(creep.memory.trailer);
        if (trailer) {
            weight += getCreepMoveWeight(trailer);
        } else {
            creep.memory.trailer = undefined;
        }
    }

    const combat = COMBAT_ROLES.includes(creep.memory.role) ? 1 : 0;
    // The key covers every input to the decision below, so a same-tick hit is exact.
    const key = move + '|' + weight + '|' + combat;
    const memo = creep._moveWeightMemo;
    if (memo && memo.tick === Game.time && memo.key === key) {
        options.offRoad = memo.offRoad;
        options.ignoreRoads = memo.ignoreRoads;
        return options;
    }

    if (move >= weight * 5) options.offRoad = true;
    else if (move >= weight || (move === weight && combat)) options.ignoreRoads = true;
    else {
        options.offRoad = undefined;
        options.ignoreRoads = undefined;
    }
    creep._moveWeightMemo = {
        tick: Game.time,
        key: key,
        offRoad: options.offRoad,
        ignoreRoads: options.ignoreRoads,
    };
    return options;
}

function findMultiHeadingPos(heading, range) {
    const positions = [];
    let goodPos;

    for (const target of heading) {
        const area = target.room.lookForAtArea(LOOK_TERRAIN,
            target.pos.y - range, target.pos.x - range,
            target.pos.y + range, target.pos.x + range, true);

        for (const tile of area) {
            const pos = new RoomPosition(tile.x, tile.y, heading[0].room.name);
            if (pos.checkForImpassible()) continue;

            const existing = positions.find(p => p.x === pos.x && p.y === pos.y && p.t !== target.id);
            if (existing) {
                goodPos = existing;
                break;
            }
            positions.push({x: pos.x, y: pos.y, t: target.id});
        }
        if (goodPos) break;
    }

    return goodPos ? new RoomPosition(goodPos.x, goodPos.y, heading[0].room.name) : undefined;
}

function getPosKey(pos) {
    return `${pos.x}x${pos.y}${pos.roomName}`;
}

function parsePosKey(key) {
    const match = key.match(/^(\d+)x(\d+)([EW]\d+[NS]\d+)$/);
    if (!match) throw new Error(`Invalid position key: ${key}`);
    const [, x, y, roomName] = match;
    return {x: parseInt(x, 10), y: parseInt(y, 10), roomName};
}

function gatherThreats(creep, fleeRange) {
    const threats = creep.room.hostileCreeps.filter(c =>
        (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK)) &&
        creep.pos.getRangeTo(c) <= fleeRange + 2
    );
    // hostileCreeps drops Source Keepers. Everyone except SKAttacker kites them.
    if (!(creep.memory && creep.memory.role === 'SKAttacker')) {
        const room = creep.room;
        if (room._skCreepsTick !== Game.time) {
            room._skCreeps = room.creeps.filter(c => c.owner && c.owner.username === 'Source Keeper');
            room._skCreepsTick = Game.time;
        }
        const sks = room._skCreeps || [];
        for (let i = 0; i < sks.length; i++) {
            if (creep.pos.getRangeTo(sks[i]) <= fleeRange + 2) threats.push(sks[i]);
        }
    }
    const lairs = creep.room.structures.filter(s =>
        s.structureType === STRUCTURE_KEEPER_LAIR &&
        s.ticksToSpawn && s.ticksToSpawn <= fleeRange + 2 &&
        creep.pos.getRangeTo(s) <= fleeRange + 2
    );
    return threats.concat(lairs);
}

function endpointInRange(endpointKey, target, range) {
    if (range === undefined) return false;
    let parsed;
    try {
        parsed = parsePosKey(endpointKey);
    } catch {
        return false;
    }
    if (parsed.roomName !== target.roomName) return false;
    return Math.max(Math.abs(parsed.x - target.x), Math.abs(parsed.y - target.y)) <= range;
}

/** Arrival checks must not use world-range across a portal. Edge roads sit
 *  at Chebyshev 1–3 from the neighbor landing, so range-3 build "arrived"
 *  in the wrong room and never walked back. */
function inRangeSameRoom(from, to, range) {
    if (!from || !to || range == null) return false;
    const fromRoom = from.roomName;
    const toRoom = to.roomName || (to.pos && to.pos.roomName);
    if (!fromRoom || !toRoom || fromRoom !== toRoom) return false;
    return from.getRangeTo(to) <= range;
}

function directionExitsRoom(pos, dir) {
    if (!pos || !dir) return false;
    const dx = (dir === 2 || dir === 3 || dir === 4) ? 1
        : (dir === 6 || dir === 7 || dir === 8) ? -1 : 0;
    const dy = (dir === 8 || dir === 1 || dir === 2) ? -1
        : (dir === 4 || dir === 5 || dir === 6) ? 1 : 0;
    const nx = pos.x + dx;
    const ny = pos.y + dy;
    return nx < 0 || nx > 49 || ny < 0 || ny > 49;
}

/** True when the live path is a same-room detour stepping out this exit. */
function pathLeavesForSameRoomTarget(creep) {
    if (!creep || !creep.pos) return false;
    const move = getShibMove(creep);
    if (!move || !move.path || !move.path.length) return false;
    const target = move.target;
    if (!target || target.roomName !== creep.pos.roomName) return false;
    const dir = parseInt(move.path[0], 10);
    return directionExitsRoom(creep.pos, dir);
}

// Edge ping-pong detector (heap only). Called by borderCheck for creeps on an
// exit tile. An arrival is an exit tick in a different room than the previous
// exit tick within EXIT_BOUNCE_WINDOW. EXIT_BOUNCE_ARRIVALS arrivals in a row
// flag the creep; the flag holds while it stays on the exit and for
// EXIT_BOUNCE_HOLD ticks after.
const EXIT_BOUNCE = Object.create(null);
const EXIT_BOUNCE_ARRIVALS = 4;
const EXIT_BOUNCE_WINDOW = 10;
const EXIT_BOUNCE_HOLD = 25;
let exitBounceSweep = 0;

function noteExitArrival(creep) {
    const name = creep && creep.name;
    const pos = creep && creep.pos;
    if (!name || !pos) return false;
    const now = Game.time;
    if (now - exitBounceSweep >= 500) {
        exitBounceSweep = now;
        for (const k in EXIT_BOUNCE) {
            if (now - EXIT_BOUNCE[k].tick > EXIT_BOUNCE_HOLD + EXIT_BOUNCE_WINDOW) delete EXIT_BOUNCE[k];
        }
    }
    let row = EXIT_BOUNCE[name];
    if (!row || now - row.tick > EXIT_BOUNCE_WINDOW) {
        row = EXIT_BOUNCE[name] = {tick: now, room: pos.roomName, n: 0, until: row ? row.until : 0};
    }
    if (row.room !== pos.roomName) {
        row.n++;
        row.room = pos.roomName;
    }
    row.tick = now;
    if (row.n >= EXIT_BOUNCE_ARRIVALS || row.until >= now) {
        row.n = 0;
        row.until = now + EXIT_BOUNCE_HOLD;
    }
    return row.until >= now;
}

function exitBounceActive(creep) {
    const row = creep && creep.name && EXIT_BOUNCE[creep.name];
    return !!(row && row.until >= Game.time);
}

function pathIsSameRoomDetour(creep) {
    const move = getShibMove(creep);
    return !!(move && move.sameRoomDetour);
}

// Search budgets for obstacle-room moves. An economy mover's exit hop starts at
// HOP_MAXOPS. A hop can still cross a maze, so one _mazeOpsRetry raises it to
// MAZE_MAXOPS. Economy main searches in an obstacle room start at
// ECON_MAZE_MAXOPS with the same single retry. Combat movers keep their budget,
// including distance scaling on hop searches.
// Rooms without obstacles are never capped by these constants. The retry flag
// is cleared when the destination changes, so escalation only follows a miss
// on the same search.
const HOP_MAXOPS = 2000;
const ECON_MAZE_MAXOPS = 3000;

function roomNeedsMazeOps(roomName) {
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel) return false;
    if (intel.obstacles) return true;
    if (intel.owner && typeof FRIENDLIES !== 'undefined' && !FRIENDLIES.includes(intel.owner)) return true;
    return false;
}

/**
 * Scope-aware maze-ops cap for shibPath. Applies only when the origin or
 * target room has obstacles. An economy mover's main search gets
 * ECON_MAZE_MAXOPS. An economy hop search gets 0 from this helper on its
 * first search, because its HOP_MAXOPS budget is already set by
 * applyLongDistanceHop; a hop can still be a maze crossing, so shibPath's
 * one _mazeOpsRetry escalation raises a retry (hop or main) to
 * MAZE_MAXOPS. Combat movers get fullMazeOps for hop and main searches.
 * Returns 0 when no maze raise applies.
 */
function mazeOpsCapForSearch(needsMaze, isEconomy, hopSearch, fullMazeOps) {
    if (!needsMaze) return 0;
    if (isEconomy) return hopSearch ? 0 : ECON_MAZE_MAXOPS;
    return fullMazeOps || 0;
}

module.exports = {
    getShibMove,
    setShibMove,
    ensureShibMove,
    clearShibMove,
    sweepMoveHeap,
    getShibSquadMove,
    setShibSquadMove,
    ensureShibSquadMove,
    clearShibSquadMove,
    stripLegacyShibMemory,
    clearTrailerTowState,
    endTow,
    releaseTruckRef,
    resetTrailerTowState,
    bodyMoveWeight,
    getCreepMoveWeight,
    towRuntime,
    clearTowRuntime,
    sweepTowRuntime,
    towPullStats,
    canHaulEmptyWeight,
    canMoveTrailer,
    canMoveTrailerWeight,
    MAX_TOW_PLAINS_GAP,
    towTruckEligible,
    towNeedCandidate,
    haulReservedForPad,
    roomHomePadsBacklogged,
    needsTow,
    isParkedWorkTile,
    isOffAssignedRemote,
    creepTravelRoom,
    nextHaulRoom,
    isPullSwapBlocker,
    isImmobileBlocker,
    canActAsTowTruck,
    isCombatTowExempt,
    canPullCreep,
    tryPullSwapThrough,
    normalizePos,
    reverseDirection,
    directionExitsRoom,
    inRangeSameRoom,
    pathLeavesForSameRoomTarget,
    pathIsSameRoomDetour,
    noteExitArrival,
    exitBounceActive,
    getPathKey,
    hashStructures,
    hashRoomStructures,
    lookObstacleHash,
    applyLookObstaclesToMatrix,
    getMoveWeight,
    findMultiHeadingPos,
    getPosKey,
    parsePosKey,
    endpointInRange,
    roomNeedsMazeOps,
    // Maze-ops budget helpers. pathMove.js imports these at load time, next
    // to the other pathUtils imports, so a harness stub missing one is visible
    // immediately.
    mazeOpsCapForSearch,
    HOP_MAXOPS,
    ECON_MAZE_MAXOPS,
    gatherThreats,
};
