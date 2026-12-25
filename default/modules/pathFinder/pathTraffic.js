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
    isOffAssignedRemote,
} = require('pathUtils');

function creepTrafficPriority(creep) {
    return PRIORITIES[creep.memory?.role] || 10;
}

// Heap until-tick. Do not read creep.idle — that getter steps off roads.
// Shuttles parked by role.shuttle waitIdle set this the same way as other idle waiters.
function isIdleWaiting(creep) {
    if (!creep) return false;
    const heap = typeof global.creepHeap === 'function' ? global.creepHeap(creep.name) : null;
    if (heap && heap._idleParkTick === Game.time) return true;
    let until;
    if (heap && heap.idle !== undefined) until = heap.idle;
    else if (creep.memory && creep.memory.idle !== undefined) until = creep.memory.idle;
    else return false;
    return until > Game.time;
}

// Off the assigned remote, harvesters/builders/reservers plug bunker
// corridors after fleeing home. Yield even with leftover pad/build locks.
// In the assigned remote they keep spawn priority (pad / controller / site).
function isYieldingRemoteHarvester(creep) {
    return isOffAssignedRemote(creep);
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
    // Only an OPEN claim pins the body to the labs. A finished body leaves
    // the ring via vacateBoostPad; yielding it too is a second move the same
    // tick as vacate or the assemble engine (dojo SB-24 r17 multi-move /
    // move-stuck on seeds 1/2/7/9/10).
    if (creep.memory.boosts && !creep.memory.boostAttempt
        && require('module.boostClaim').boostStillOpen(creep.memory)) return false;
    if (creep.memory.boostAttempt) return false;
    if (creep.memory.hasBoosted && creep.memory.hasBoosted.length) return false;
    // Unboosted forming waves yield. Committed ones are leaving the bunker —
    // haulers path around them instead of shoving them back onto the pad.
    if (creep.memory.initialFormUp || (creep.memory.misc && creep.memory.misc.sealed)) return false;
    const role = creep.memory.role || '';
    const old = creep.memory.oldRole || '';
    if (role !== 'longbowSquad' && role !== 'longbow'
        && old !== 'longbowSquad' && old !== 'longbow') return false;
    return !!(creep.memory.grouped || creep.memory.leader);
}

/**
 * Standing by on purpose (heap idle timer still running or parked this tick).
 * Stall detectors should treat these creeps as waiting, not stuck.
 */
function isDeliberateWaiter(creep) {
    return isIdleWaiting(creep);
}

function creepWinsTraffic(creep, other) {
    if (isIdleWaiting(other) && !isIdleWaiting(creep)) return true;
    if (isIdleWaiting(creep) && !isIdleWaiting(other)) return false;
    if (isYieldingRemoteHarvester(other) && !isYieldingRemoteHarvester(creep)) return true;
    if (isYieldingRemoteHarvester(creep) && !isYieldingRemoteHarvester(other)) return false;
    const myPriority = creepTrafficPriority(creep);
    const theirPriority = creepTrafficPriority(other);
    if (myPriority !== theirPriority) return myPriority < theirPriority;
    return creep.name.localeCompare(other.name) < 0;
}

function movementSortPriority(creep) {
    // Occupants include hostiles/allies with no memory (creepBumping).
    const mem = creep && creep.memory;
    // Tow trucks act before roles so pull + trailer follow stay coherent.
    if (mem && mem.trailer) return -1;
    // Active trailers last — they only request tow / wait for pull.
    if (mem && mem.towDestination && mem.towCreep) return 100;
    // Idle waiters skip the role. Run them after workers so a bump can
    // claim the tile before the idle getter parks or moveRandoms.
    if (isIdleWaiting(creep)) return 90;
    return creepTrafficPriority(creep);
}

// Decorate once: movementSortPriority walks memory and heap, so it runs one
// time per creep instead of once per comparator call. Same order as before:
// priority first, then name.
function sortCreepsForMovement(creeps) {
    const rows = new Array(creeps.length);
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        rows[i] = {creep, pri: movementSortPriority(creep), name: creep.name};
    }
    rows.sort((a, b) => (a.pri - b.pri) || a.name.localeCompare(b.name));
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = rows[i].creep;
    return out;
}

/**
 * Creeps we may ask to step aside: friendly, movable this tick, not parked for work/squad.
 */
function isBumperCandidate(creep) {
    return !!(creep &&
        creep.my &&
        (creep.className || !creep.fatigue) &&
        !isParkedWorkTile(creep) &&
        !creep.memory?.other?.stationary &&
        (!creep.memory?.grouped || isHomeRoomYieldingSquad(creep)) &&
        (creep.className || creep.hasActiveBodyparts(MOVE)));
}

function posIndex(x, y) {
    return x + y * 50;
}

function oppositeDirection(dir) {
    return ((dir + 3) % 8) + 1;
}

function intendedPos(creep) {
    if (!creep || !creep.room) return null;
    const t = roomTraffic(creep.room);
    const dest = t && t.byCreep[creep.id];
    if (dest && dest.x >= 0) {
        return {x: dest.x, y: dest.y, roomName: creep.room.name};
    }
    // Idle waiters skip the role, so a leftover path is not a move this tick.
    if (isIdleWaiting(creep)) return null;
    const bm = getShibMove(creep);
    if (!bm || !bm.path || !bm.path.length || !creep.pos) return null;
    const d = parseInt(bm.path[0], 10);
    if (!d) return null;
    return creep.pos.positionAtDirection(d) || null;
}

function alreadyRanThisTick(creep, mover) {
    if (!creep || !mover) return false;
    const theirPri = movementSortPriority(creep);
    const ourPri = movementSortPriority(mover);
    if (theirPri < ourPri) return true;
    if (theirPri === ourPri && creep.name.localeCompare(mover.name) < 0) return true;
    return false;
}

/** Standing creep whose intent or next path step leaves `tilePos`. */
function occupantIsLeaving(creep, tilePos, mover) {
    if (!creep || !creep.pos || !tilePos) return false;
    if (creep.pos.x !== tilePos.x || creep.pos.y !== tilePos.y) return false;
    const t = creep.room && roomTraffic(creep.room);
    const dest = t && t.byCreep[creep.id];
    if (dest) {
        if (dest.x < 0) return true;
        return dest.x !== tilePos.x || dest.y !== tilePos.y;
    }
    const next = intendedPos(creep);
    if (!next) return false;
    if (next.x === tilePos.x && next.y === tilePos.y && next.roomName === tilePos.roomName) return false;
    if (!creep.className && (creep.fatigue > 0 || creep.spawning)) return false;
    // Leftover path after they already ran this tick is not a leave.
    if (alreadyRanThisTick(creep, mover)) return false;
    return true;
}

function occupantWantsPos(creep, pos) {
    if (!creep || !pos) return false;
    const next = intendedPos(creep);
    return !!(next && next.x === pos.x && next.y === pos.y && next.roomName === pos.roomName);
}

function isOccupancyWallCreep(creep) {
    if (!creep || creep.spawning || creep.className) return false;
    if (isYieldingRemoteHarvester(creep)) return false;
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
        if (occupant && occupant.id !== ignoreCreepId && !(ignoreIds && ignoreIds.has(occupant.id))) {
            // Standing creep already stepping off this tick: yield can take the tile.
            const standing = occupant.pos.x === pos.x && occupant.pos.y === pos.y
                && occupant.pos.roomName === pos.roomName;
            if (!(standing && occupantIsLeaving(occupant, pos))) return false;
        }
    }
    return true;
}

function isRangedStationWork(creep) {
    const task = creep && creep.memory && creep.memory.task;
    return task === 'waller' || task === 'repair' || task === 'build';
}

function scoreYieldTile(pos, contestedPos, yielder) {
    let score = 0;
    const preferOffRoad = yielder && (isHomeRoomYieldingSquad(yielder)
        || isIdleWaiting(yielder) || isRangedStationWork(yielder));
    if (preferOffRoad) {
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
 * options.improve — only step if the tile scores better than staying (idle park)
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
    if (options.improve) {
        const stayScore = scoreYieldTile(creep.pos, contestedPos, creep);
        if (!(bestScore > stayScore)) return null;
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
    // Bump may have shoved them onto a road; re-evaluate idle parking next tick.
    const heap = typeof global.creepHeap === 'function' && creep ? global.creepHeap(creep.name) : null;
    if (heap) delete heap.idleSet;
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

/** Idle waiter has no third tile: swap onto the mover's tile. Last move() wins. */
function tryIdleSwap(mover, blocker, nextDirection) {
    if (!mover || !blocker || !nextDirection) return false;
    if (!isIdleWaiting(blocker)) return false;
    if (!isBumperCandidate(blocker)) return false;
    if (isParkedWorkTile(blocker) || isImmobileBlocker(blocker) || isPullSwapBlocker(blocker)) return false;
    if (!mover.pos.isNearTo(blocker)) return false;
    const backDir = blocker.pos.getDirectionTo(mover);
    if (!backDir) return false;
    const moved = blocker.move(backDir);
    if (moved !== OK && moved !== ERR_TIRED) return false;
    markMoveBlocked(blocker);
    mover.move(nextDirection);
    if (typeof ICONS !== 'undefined' && ICONS && ICONS.traffic) blocker.say(ICONS.traffic, true);
    return true;
}

// Spawn eggs and choke chains. Depth stops a loop; visited stops a cycle
// when two creeps only have each other's tiles.
const VACATE_MAX_DEPTH = 4;

const WORK_RANGE = {
    upgrader: 3,
    drone: 3,
    waller: 3,
    remoteBuilder: 3,
    stationaryHarvester: 1,
    remoteHarvester: 1,
    mineralHarvester: 1,
    commodityMiner: 1,
};

function chebyshev(a, b) {
    if (!a || !b || a.x == null || b.x == null) return Infinity;
    if (a.roomName && b.roomName && a.roomName !== b.roomName) return Infinity;
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function fastFillerSeat(creep) {
    const mem = creep && creep.memory;
    if (!mem) return null;
    if (mem.seat && mem.seat.x != null) return mem.seat;
    const other = mem.other;
    if (other && other.seatX != null && other.seatY != null) return {x: other.seatX, y: other.seatY};
    return null;
}

/** Stationary fastFiller on its reserved seat. Walking to the seat is not protected. */
function isFastFillerSeated(creep) {
    const mem = creep && creep.memory;
    if (!mem || mem.role !== 'fastFiller' || !creep.pos) return false;
    const seat = fastFillerSeat(creep);
    if (seat && creep.pos.x === seat.x && creep.pos.y === seat.y) return true;
    const plan = creep.room && creep.room.memory && creep.room.memory.plan;
    const seats = plan && plan.mode === 'fastfill' && plan.anchors && plan.anchors.seats;
    if (!seats || !seats.length) return false;
    if (!(mem.inPlace || (mem.other && mem.other.stationary))) return false;
    for (let i = 0; i < seats.length; i++) {
        const s = seats[i];
        if (s && creep.pos.x === s.x && creep.pos.y === s.y) return true;
    }
    return false;
}

/** 0-MOVE hub manager standing on the hub anchor. */
function isHubManagerSeated(creep) {
    const mem = creep && creep.memory;
    if (!mem || mem.role !== 'hubManager' || !creep.pos) return false;
    const hub = creep.room && creep.room.hub;
    if (hub && hub.x != null && hub.y != null) {
        return creep.pos.x === hub.x && creep.pos.y === hub.y;
    }
    return !!(mem.inPlace || (mem.other && mem.other.stationary));
}

/** Packed squad member. Unboosted forming waves at home still yield. */
function isPackedSquad(creep) {
    const mem = creep && creep.memory;
    if (!mem || !mem.grouped) return false;
    return !isHomeRoomYieldingSquad(creep);
}

function isVacateProtected(creep) {
    return isFastFillerSeated(creep) || isHubManagerSeated(creep) || isPackedSquad(creep);
}

function isMilitaryCreep(creep) {
    const mem = creep && creep.memory;
    if (!mem) return false;
    if (mem.military || mem.operation) return true;
    return typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.includes(mem.role);
}

/**
 * Working tile this creep should keep. Upgraders and builders use range 3;
 * miners use range 1 of the source. Null when the creep has no anchor.
 */
function workAnchor(creep) {
    const mem = creep && creep.memory;
    if (!mem) return null;
    const role = mem.role;
    if (role === 'upgrader' || mem.task === 'upgrade') {
        const controller = creep.room && creep.room.controller;
        if (controller && controller.pos) return {pos: controller.pos, range: 3};
        return null;
    }
    if (role === 'stationaryHarvester' || role === 'remoteHarvester'
        || role === 'mineralHarvester' || role === 'commodityMiner') {
        const id = mem.assignment || mem.source || (mem.other && mem.other.source);
        const src = id && typeof Game !== 'undefined' && Game.getObjectById && Game.getObjectById(id);
        if (src && src.pos) return {pos: src.pos, range: 1};
        return null;
    }
    const ranged = WORK_RANGE[role] === 3
        || mem.task === 'build' || mem.task === 'repair' || mem.task === 'waller';
    if (!ranged) return null;
    const id = mem.constructionSite || mem.target || mem.repairTarget;
    const obj = id && typeof Game !== 'undefined' && Game.getObjectById && Game.getObjectById(id);
    if (obj && obj.pos) return {pos: obj.pos, range: 3};
    return null;
}

function canVacate(creep, reason, requester) {
    if (!creep || !creep.my || creep.spawning) return false;
    if (isVacateProtected(creep)) return false;
    if (!creep.className && creep.fatigue > 0) return false;
    if (typeof creep.hasActiveBodyparts === 'function' && !creep.hasActiveBodyparts(MOVE)) return false;
    if (reason === 'spawn') return true;
    if (reason === 'choke') return !isMilitaryCreep(creep);
    if (isIdleWaiting(creep)) return true;
    if (requester && creepWinsTraffic(requester, creep)) return true;
    if (!requester && workAnchor(creep)) return true;
    return false;
}

function tileTerrainOk(pos) {
    if (!pos) return false;
    if (pos.isExit && pos.isExit()) return false;
    if (pos.checkForWall && pos.checkForWall()) return false;
    if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) return false;
    if (pos.checkIfOutOfBounds && pos.checkIfOutOfBounds()) return false;
    return true;
}

function vacateClaimKey(pos) {
    return pos.x + ',' + pos.y + ',' + pos.roomName;
}

function scoreVacateTile(pos, creep, contestedPos, anchor, requester) {
    let score = scoreYieldTile(pos, contestedPos, creep);
    if (anchor) {
        const dist = chebyshev(pos, anchor.pos);
        if (dist <= anchor.range) score += 50 + (anchor.range - dist) * 5;
        else score -= 80;
    }
    if (requester && requester.pos && pos.x === requester.pos.x && pos.y === requester.pos.y
        && pos.roomName === requester.pos.roomName) {
        score -= 40;
    }
    return score;
}

function pickBestVacate(creep, tiles, contestedPos, anchor, requester) {
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < tiles.length; i++) {
        const score = scoreVacateTile(tiles[i].pos, creep, contestedPos, anchor, requester);
        if (score > bestScore) {
            bestScore = score;
            best = tiles[i];
        }
    }
    return best;
}

function findVacateDirection(creep, contestedPos, options) {
    const ignoreIds = options.ignoreIds;
    const claimed = options.claimed;
    const forbidden = options.forbidden;
    const anchor = workAnchor(creep);
    const requester = options.requester;
    const room = creep.room;
    const free = [];
    const blocked = [];

    for (let dir = 1; dir <= 8; dir++) {
        const pos = creep.pos.getAdjacentPosition(dir);
        if (!pos || !tileTerrainOk(pos)) continue;
        const key = vacateClaimKey(pos);
        if (claimed && claimed.has(key)) continue;
        if (forbidden && forbidden.has(key)) continue;
        const occupant = room && findOccupyingCreep(room, pos, creep.id);
        if (occupant && occupant.id !== creep.id
            && !(ignoreIds && ignoreIds.has(occupant.id))
            && !occupantIsLeaving(occupant, pos, creep)) {
            blocked.push({dir, pos, occupant});
            continue;
        }
        free.push({dir, pos});
    }

    const inRange = (tiles) => {
        if (!anchor) return tiles;
        const kept = [];
        for (let i = 0; i < tiles.length; i++) {
            if (chebyshev(tiles[i].pos, anchor.pos) <= anchor.range) kept.push(tiles[i]);
        }
        return kept;
    };

    const preferFree = anchor ? inRange(free) : free;
    if (preferFree.length) {
        const best = pickBestVacate(creep, preferFree, contestedPos, anchor, requester);
        if (best && claimed) claimed.add(vacateClaimKey(best.pos));
        return best && best.dir;
    }

    let preferBlocked = anchor ? inRange(blocked) : blocked;
    if (!preferBlocked.length) {
        if (anchor && (options.reason === 'want')) return null;
        preferBlocked = blocked;
    }
    preferBlocked.sort((a, b) =>
        scoreVacateTile(b.pos, creep, contestedPos, anchor, requester)
        - scoreVacateTile(a.pos, creep, contestedPos, anchor, requester));

    for (let i = 0; i < preferBlocked.length; i++) {
        const tile = preferBlocked[i];
        const cleared = vacatePos(tile.pos, {
            depth: (options.depth || 0) + 1,
            maxDepth: options.maxDepth,
            visited: options.visited,
            claimed,
            ignoreIds,
            forbidden,
            reason: 'choke',
            requester: creep,
            room,
        });
        if (!cleared) continue;
        if (claimed) claimed.add(vacateClaimKey(tile.pos));
        return tile.dir;
    }
    return null;
}

/**
 * Push the occupant of `pos` onto another tile, recursively clearing that
 * tile first. Refuses fastFiller seats, the hub manager anchor, and packed
 * squads. `options.reason` is `spawn`, `choke`, or `want`.
 * @returns {boolean} true when the tile is clear or its occupant stepped off
 */
function vacatePos(pos, options = {}) {
    if (!pos) return false;
    const depth = options.depth || 0;
    const maxDepth = options.maxDepth != null ? options.maxDepth : VACATE_MAX_DEPTH;
    if (depth > maxDepth) return false;
    const room = options.room || (typeof Game !== 'undefined' && Game.rooms && Game.rooms[pos.roomName]);
    if (!room) return false;
    const occupant = findOccupyingCreep(room, pos, options.ignoreId);
    if (!occupant) return true;
    if (options.ignoreIds && options.ignoreIds.has(occupant.id)) return true;
    if (occupantIsLeaving(occupant, pos, options.requester)) return true;

    const visited = options.visited || (options.visited = new Set());
    if (visited.has(occupant.id)) return false;
    const reason = options.reason || 'want';
    if (!canVacate(occupant, reason, options.requester)) return false;

    const traffic = roomTraffic(room);
    const claimed = options.claimed || (traffic && traffic.claimed);
    visited.add(occupant.id);
    const dir = findVacateDirection(occupant, pos, {
        depth,
        maxDepth,
        visited,
        claimed,
        ignoreIds: options.ignoreIds,
        forbidden: options.forbidden,
        reason,
        requester: options.requester,
        room,
    });
    if (!dir) return false;
    const moved = occupant.move(dir);
    if (moved !== OK && moved !== ERR_TIRED) return false;
    markMoveBlocked(occupant);
    if (typeof occupant.say === 'function' && typeof ICONS !== 'undefined' && ICONS && ICONS.traffic) {
        occupant.say(ICONS.traffic, true);
    }
    if (options.ignoreIds) options.ignoreIds.add(occupant.id);
    return true;
}

// Screeps direction constants (TOP..TOP_LEFT = 1..8) as literals so this module
// loads without the game globals (offline harnesses, partial sandboxes).
const SPAWN_EXIT_DIRS = [1, 2, 3, 4, 5, 6, 7, 8];

function spawnExitTiles(spawn) {
    const spawning = spawn && spawn.spawning;
    const dirs = spawning && spawning.directions && spawning.directions.length
        ? spawning.directions
        : SPAWN_EXIT_DIRS;
    const tiles = [];
    for (let i = 0; i < dirs.length; i++) {
        const pos = spawn.pos && spawn.pos.getAdjacentPosition(dirs[i]);
        if (!pos || !tileTerrainOk(pos)) continue;
        tiles.push(pos);
    }
    return tiles;
}

/**
 * Last tick of an egg: if every spawn direction is occupied, push that
 * chain off the exit. Earlier ticks are left alone so a passing creep
 * is not shoved for the whole spawn time.
 */
function vacateSpawnExits(room) {
    if (!room) return false;
    const spawns = room.spawns;
    if (!spawns || !spawns.length) return false;
    let moved = false;
    for (let i = 0; i < spawns.length; i++) {
        const spawn = spawns[i];
        if (!spawn || !spawn.pos || !spawn.spawning) continue;
        if (spawn.my === false) continue;
        const remain = spawn.spawning.remainingTime;
        if (!(remain <= 1)) continue;
        const tiles = spawnExitTiles(spawn);
        let open = false;
        for (let t = 0; t < tiles.length; t++) {
            if (!findOccupyingCreep(room, tiles[t])) {
                open = true;
                break;
            }
        }
        if (open) continue;
        for (let t = 0; t < tiles.length; t++) {
            if (vacatePos(tiles[t], {reason: 'spawn', room})) {
                moved = true;
                break;
            }
        }
    }
    return moved;
}

/** One adjacent step around `blockedPos` toward `heading`. Clears the cached path. */
function tryStepAround(creep, blockedPos, heading) {
    if (!creep || !creep.pos) return false;
    const goal = heading && heading.pos ? heading.pos : heading;
    const fromRange = (goal && goal.roomName === creep.pos.roomName) ? creep.pos.getRangeTo(goal) : 0;
    const blockedDir = blockedPos ? creep.pos.getDirectionTo(blockedPos) : 0;
    const reverseDir = blockedDir ? oppositeDirection(blockedDir) : 0;
    let bestDir = null;
    let bestScore = -Infinity;

    for (let dir = 1; dir <= 8; dir++) {
        if (dir === reverseDir) continue;
        const pos = creep.pos.getAdjacentPosition(dir);
        if (!pos) continue;
        if (blockedPos && pos.x === blockedPos.x && pos.y === blockedPos.y && pos.roomName === blockedPos.roomName) continue;
        if (!isTileWalkable(pos, creep.id)) continue;
        let score = 0;
        if (goal && goal.roomName === pos.roomName) {
            const range = pos.getRangeTo(goal);
            // 1-wide tunnels only offer reverse; stepping farther from the goal
            // is the bounce (forward next tick, back this tick).
            if (range > fromRange) continue;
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
    isIdleWaiting,
    isDeliberateWaiter,
    isTileWalkable,
    markMoveBlocked,
    tryTrafficSwap,
    tryIdleSwap,
    tryStepAround,
    getOccupancyPaint,
    isOccupancyWallCreep,
    occupantIsLeaving,
    occupantWantsPos,
    vacatePos,
    vacateSpawnExits,
    isVacateProtected,
    workAnchor,
    canVacate,
    VACATE_MAX_DEPTH,
};
