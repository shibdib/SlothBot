/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Traffic: movement ordering, occupancy/intents, yield, and local step-around.
 * Stuck PathFinder recovery lives in pathMove.creepBumping / repathAroundCreeps.
 */

const {
    getShibMove,
    clearShibMove,
    isParkedWorkTile,
    isImmobileBlocker,
    isPullSwapBlocker,
} = require('pathUtils');

function creepTrafficPriority(creep) {
    return PRIORITIES[creep.memory?.role] || 10;
}

// Off the harvest pad a remoteHarvester still has spawn priority 4, which
// beats remoteHauler (4.5). Without this they plug bunker corridors after
// fleeing home and haulers cannot shove them. In the assigned remote they
// keep that priority so a hauler sitting on the pad yields.
function isYieldingRemoteHarvester(creep) {
    if (!creep || !creep.memory || creep.memory.role !== 'remoteHarvester') return false;
    if (creep.memory.onContainer) return false;
    if (creep.memory.other && creep.memory.other.stationary) return false;
    const dest = creep.memory.destination;
    if (dest && creep.room && creep.room.name === dest) return false;
    return true;
}

// WaitFor longbows parked in their spawn colony should step aside for
// economy traffic. Do not yield while renewing or standing at a boost lab.
function isHomeRoomYieldingSquad(creep) {
    if (!creep || !creep.my || !creep.memory) return false;
    const waitFor = creep.memory.misc && creep.memory.misc.waitFor;
    if (!(waitFor > 1)) return false;
    const home = (creep.memory.misc && creep.memory.misc.formColony) || creep.memory.colony;
    if (!home || creep.room.name !== home) return false;
    if (creep.memory.needsRenewal) return false;
    if (creep.memory.boosts && !creep.memory.boostAttempt) return false;
    // Forming waves yield. Committed ones are leaving the bunker — haulers
    // path around them instead of shoving them back onto the pad.
    if (creep.memory.initialFormUp || (creep.memory.misc && creep.memory.misc.sealed)) return false;
    const role = creep.memory.role || '';
    const old = creep.memory.oldRole || '';
    if (role !== 'longbowSquad' && role !== 'longbow'
        && old !== 'longbowSquad' && old !== 'longbow') return false;
    return !!(creep.memory.grouped || creep.memory.leader);
}

function creepWinsTraffic(creep, other) {
    if (isYieldingRemoteHarvester(other) && !isYieldingRemoteHarvester(creep)) return true;
    if (isYieldingRemoteHarvester(creep) && !isYieldingRemoteHarvester(other)) return false;
    const myPriority = creepTrafficPriority(creep);
    const theirPriority = creepTrafficPriority(other);
    if (myPriority !== theirPriority) return myPriority < theirPriority;
    return creep.name.localeCompare(other.name) < 0;
}

function movementSortPriority(creep) {
    // Tow trucks act before roles so pull + trailer follow stay coherent.
    if (creep.memory.trailer) return -1;
    // Active trailers last — they only request tow / wait for pull.
    if (creep.memory.towDestination && creep.memory.towCreep) return 100;
    return creepTrafficPriority(creep);
}

function sortCreepsForMovement(creeps) {
    return creeps.slice().sort((a, b) => {
        const diff = movementSortPriority(a) - movementSortPriority(b);
        if (diff) return diff;
        return a.name.localeCompare(b.name);
    });
}

/**
 * Creeps we may ask to step aside: friendly, movable this tick, not parked for work/squad.
 */
function isBumperCandidate(creep) {
    return !!(creep &&
        creep.my &&
        (creep.className || !creep.fatigue) &&
        !creep.memory?.other?.stationary &&
        (!creep.memory?.grouped || isHomeRoomYieldingSquad(creep)) &&
        (creep.className || creep.hasActiveBodyparts(MOVE)));
}

function posIndex(x, y) {
    return x + y * 50;
}

function isOccupancyWallCreep(creep) {
    if (!creep || creep.spawning || creep.className) return false;
    if (isParkedWorkTile(creep) || isImmobileBlocker(creep)) return true;
    if (creep.memory && creep.memory.other && creep.memory.other.stationary) return true;
    if (creep.memory && creep.memory.grouped && !isHomeRoomYieldingSquad(creep)) return true;
    if (creep.memory && creep.memory.towDestination && (isImmobileBlocker(creep) || creep.memory.towCreep)) return true;
    return false;
}

let trafficTick = -1;
const ROOM_TRAFFIC = Object.create(null);

function roomTraffic(room) {
    if (!room) return null;
    if (trafficTick !== Game.time) {
        trafficTick = Game.time;
        for (const key in ROOM_TRAFFIC) delete ROOM_TRAFFIC[key];
    }
    let t = ROOM_TRAFFIC[room.name];
    if (t) return t;

    const here = Object.create(null);
    const walls = [];
    const all = [];
    const add = (c) => {
        if (!c || !c.pos || c.pos.roomName !== room.name) return;
        here[posIndex(c.pos.x, c.pos.y)] = c;
        all.push({x: c.pos.x, y: c.pos.y, id: c.id});
        if (c.my && isOccupancyWallCreep(c)) walls.push({x: c.pos.x, y: c.pos.y});
    };
    const creeps = room.creeps;
    for (let i = 0; i < creeps.length; i++) add(creeps[i]);
    const pcs = room.powerCreeps;
    for (let i = 0; i < pcs.length; i++) add(pcs[i]);

    t = ROOM_TRAFFIC[room.name] = {
        here,
        intent: Object.create(null),
        byCreep: Object.create(null),
        claimed: new Set(),
        walls,
        all,
    };
    return t;
}

function getOccupancyPaint(room) {
    const t = roomTraffic(room);
    if (!t) return {walls: [], all: []};
    return t;
}

function registerMoveIntent(creep, target) {
    if (!creep || !creep.pos || !creep.room) return;
    let dir;
    if (typeof target === 'number') dir = target;
    else if (target) dir = creep.pos.getDirectionTo(target);
    if (!dir) return;

    const t = roomTraffic(creep.room);
    const prev = t.byCreep[creep.id];
    if (prev && prev.x >= 0) {
        const pk = posIndex(prev.x, prev.y);
        if (t.intent[pk] === creep) delete t.intent[pk];
    }

    const next = creep.pos.getAdjacentPosition(dir);
    if (!next || next.roomName !== creep.room.name) {
        t.byCreep[creep.id] = {x: -1, y: -1};
        return;
    }
    t.intent[posIndex(next.x, next.y)] = creep;
    t.byCreep[creep.id] = {x: next.x, y: next.y};
}

function wrapMovePrototype(proto) {
    if (!proto || proto._slothTrafficMove) return;
    const native = proto.move;
    if (typeof native !== 'function') return;
    proto._slothTrafficMove = native;
    proto.move = function (target) {
        const result = native.call(this, target);
        if (result === OK) registerMoveIntent(this, target);
        return result;
    };
}

if (typeof Creep !== 'undefined') wrapMovePrototype(Creep.prototype);
if (typeof PowerCreep !== 'undefined') wrapMovePrototype(PowerCreep.prototype);

/** Creep currently standing on `pos` (engine position, ignores intents). */
function findOccupyingCreep(room, pos, excludeId) {
    if (!room || !pos || pos.roomName !== room.name) return null;
    const t = roomTraffic(room);
    const here = t.here[posIndex(pos.x, pos.y)];
    if (here && here.id !== excludeId) return here;
    return null;
}

/**
 * Who blocks a step onto `pos` this tick: an incoming reservation, or a
 * creep still standing there who has not reserved a different tile.
 */
function tileOccupant(room, pos, excludeId) {
    if (!room || !pos || pos.roomName !== room.name) return null;
    const t = roomTraffic(room);
    const k = posIndex(pos.x, pos.y);
    const incoming = t.intent[k];
    if (incoming && incoming.id !== excludeId) return incoming;

    const here = t.here[k];
    if (here && here.id !== excludeId) {
        const dest = t.byCreep[here.id];
        if (!dest || (dest.x === pos.x && dest.y === pos.y)) return here;
    }
    return null;
}

/**
 * Yield tiles must be free of walls, obstacle structures, exits, and any creep.
 * `ignoreIds` treats those occupants as already leaving (squad tiles being vacated).
 */
function isTileWalkable(pos, ignoreCreepId, ignoreIds) {
    if (!pos || pos.isExit() || pos.checkForWall()) return false;
    if (pos.checkForObstacleStructure()) return false;
    if (pos.checkIfOutOfBounds && pos.checkIfOutOfBounds()) return false;

    const room = Game.rooms[pos.roomName];
    if (room) {
        const occupant = tileOccupant(room, pos, ignoreCreepId);
        if (occupant && occupant.id !== ignoreCreepId && !(ignoreIds && ignoreIds.has(occupant.id))) return false;
    }
    return true;
}

function scoreYieldTile(pos, contestedPos, yielder) {
    let score = 0;
    if (yielder && isHomeRoomYieldingSquad(yielder)) {
        if (pos.checkForRoad()) score -= 8;
    } else if (pos.checkForRoad()) {
        score += 5;
    }
    // Prefer leaving the contested corridor rather than sliding along it.
    if (contestedPos) score += pos.getRangeTo(contestedPos);
    return score;
}

/**
 * Pick a free adjacent direction for `creep` to step off `contestedPos` (or away from it).
 * Returns a direction constant or null if no safe tile exists.
 * options.ignoreIds — occupants that are vacating this tick
 * options.forbidden — "x,y,roomName" tiles the 2×2 is about to occupy
 * options.claimed — same-tick yield tiles already taken; mutated on pick
 */
function findYieldDirection(creep, contestedPos, options = {}) {
    const blockedDir = contestedPos && !creep.pos.isEqualTo(contestedPos)
        ? creep.pos.getDirectionTo(contestedPos)
        : 0;
    const ignoreIds = options.ignoreIds;
    const forbidden = options.forbidden;
    const claimed = options.claimed || (creep.room && roomTraffic(creep.room).claimed);
    let bestDir = null;
    let bestScore = -Infinity;

    for (let dir = 1; dir <= 8; dir++) {
        if (dir === blockedDir) continue;
        const pos = creep.pos.getAdjacentPosition(dir);
        if (!pos) continue;
        const key = `${pos.x},${pos.y},${pos.roomName}`;
        if (forbidden && forbidden.has(key)) continue;
        if (claimed && claimed.has(key)) continue;
        if (!isTileWalkable(pos, creep.id, ignoreIds)) continue;
        const score = scoreYieldTile(pos, contestedPos, creep);
        if (score > bestScore) {
            bestScore = score;
            bestDir = dir;
        }
    }
    if (bestDir && claimed) {
        const pos = creep.pos.getAdjacentPosition(bestDir);
        if (pos) claimed.add(`${pos.x},${pos.y},${pos.roomName}`);
    }
    return bestDir;
}

/** Issue a yield move so `blocker` leaves `contestedPos`. False if they cannot. */
function yieldOccupant(blocker, contestedPos, options = {}) {
    if (!blocker || !isBumperCandidate(blocker)) return false;
    const dir = findYieldDirection(blocker, contestedPos, options);
    if (!dir) return false;
    blocker.move(dir);
    markMoveBlocked(blocker);
    if (typeof ICONS !== 'undefined' && ICONS && ICONS.traffic) blocker.say(ICONS.traffic, true);
    if (options.ignoreIds) options.ignoreIds.add(blocker.id);
    return true;
}

/** Mark a creep so later role logic cannot overwrite this tick's yield/bump move. */
function markMoveBlocked(creep) {
    if (creep?.memory) creep.memory.moveBlocked = Game.time;
}

/**
 * Head-on swap: blocker wants our tile (intent already issued, or next path step).
 */
function tryTrafficSwap(mover, blocker, nextDirection) {
    if (!mover || !blocker || !nextDirection) return false;
    if (!blocker.my) return false;
    if (!isBumperCandidate(blocker)) return false;
    if (isParkedWorkTile(blocker) || isImmobileBlocker(blocker) || isPullSwapBlocker(blocker)) return false;
    if (blocker.memory && blocker.memory.grouped && !isHomeRoomYieldingSquad(blocker)) return false;
    if (!mover.pos.isNearTo(blocker)) return false;

    const backDir = blocker.pos.getDirectionTo(mover);
    if (!backDir) return false;

    const t = roomTraffic(mover.room);
    const intended = t.byCreep[blocker.id];
    const wantsOurTile = !!(intended && intended.x === mover.pos.x && intended.y === mover.pos.y);

    if (!wantsOurTile) {
        if (intended) return false;
        const bm = getShibMove(blocker);
        if (!bm || !bm.path || !bm.path.length) return false;
        const d = parseInt(bm.path[0], 10);
        if (!d) return false;
        const np = blocker.pos.positionAtDirection(d);
        if (!np || np.x !== mover.pos.x || np.y !== mover.pos.y || np.roomName !== mover.pos.roomName) return false;
        const moved = blocker.move(backDir);
        if (moved !== OK && moved !== ERR_TIRED) return false;
        markMoveBlocked(blocker);
        if (bm) bm.pathPosTime = 0;
    }

    mover.move(nextDirection);
    return true;
}

/** One adjacent step around `blockedPos` toward `heading`. Clears the cached path. */
function tryStepAround(creep, blockedPos, heading) {
    if (!creep || !creep.pos) return false;
    const goal = heading && heading.pos ? heading.pos : heading;
    const fromRange = (goal && goal.roomName === creep.pos.roomName) ? creep.pos.getRangeTo(goal) : 0;
    let bestDir = null;
    let bestScore = -Infinity;

    for (let dir = 1; dir <= 8; dir++) {
        const pos = creep.pos.getAdjacentPosition(dir);
        if (!pos) continue;
        if (blockedPos && pos.x === blockedPos.x && pos.y === blockedPos.y && pos.roomName === blockedPos.roomName) continue;
        if (!isTileWalkable(pos, creep.id)) continue;
        let score = 0;
        if (goal && goal.roomName === pos.roomName) {
            const range = pos.getRangeTo(goal);
            score += (fromRange - range) * 10;
            score -= range;
        }
        if (pos.checkForRoad && pos.checkForRoad()) score += 3;
        if (blockedPos) score -= pos.getRangeTo(blockedPos);
        if (score > bestScore) {
            bestScore = score;
            bestDir = dir;
        }
    }
    if (!bestDir) return false;
    const result = creep.move(bestDir);
    if (result !== OK && result !== ERR_TIRED) return false;
    markMoveBlocked(creep);
    clearShibMove(creep);
    return true;
}

module.exports = {
    creepTrafficPriority,
    creepWinsTraffic,
    sortCreepsForMovement,
    findOccupyingCreep,
    tileOccupant,
    findYieldDirection,
    yieldOccupant,
    isBumperCandidate,
    isHomeRoomYieldingSquad,
    isTileWalkable,
    markMoveBlocked,
    tryTrafficSwap,
    tryStepAround,
    getOccupancyPaint,
    isOccupancyWallCreep,
};
