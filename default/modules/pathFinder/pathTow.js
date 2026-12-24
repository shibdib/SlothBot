/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Towing for immobile creeps (0 active MOVE). Truck pulls; trailer follows.
 */

const {
    getCreepMoveWeight,
    needsTow,
    towNeedCandidate,
    canActAsTowTruck,
    towTruckEligible,
    isCombatTowExempt,
    towPullStats,
    towRuntime,
    sweepTowRuntime,
    endTow,
    releaseTruckRef,
    clearTrailerTowState,
    clearShibMove,
    inRangeSameRoom,
} = require('pathUtils');
const {exitDirToNeighbor, cardinalToward} = require('pathRoute');

const STALL_LIMIT = 30;
const TOW_PICKUP_RANGE = 20;
const EXIT_DIR_CACHE = Object.create(null);

function getTowDestination(trailer) {
    const td = trailer.memory.towDestination;
    if (!td) {
        trailer._towDest = null;
        return null;
    }
    if (trailer._towDestTick === Game.time && trailer._towDest) return trailer._towDest;
    let pos = null;
    if (typeof td === 'object' && td.x !== undefined) {
        pos = new RoomPosition(td.x, td.y, td.roomName);
    } else {
        const obj = Game.getObjectById(td);
        if (obj) pos = obj.pos;
        else if (trailer.memory.towDestinationPos) {
            const p = trailer.memory.towDestinationPos;
            pos = new RoomPosition(p.x, p.y, p.roomName);
        }
    }
    trailer._towDestTick = Game.time;
    trailer._towDest = pos;
    return pos;
}

function invalidateTowDestCache(trailer) {
    trailer._towDestTick = undefined;
    trailer._padTruckTick = undefined;
}

function trailerAtTowRange(trailer, towDestination) {
    const opts = trailer.memory.towOptions;
    if (!opts || !towDestination) return false;
    if (opts.range === 0) {
        return trailer.pos.x === towDestination.x
            && trailer.pos.y === towDestination.y
            && trailer.pos.roomName === towDestination.roomName;
    }
    return trailer.pos.getRangeTo(towDestination) <= opts.range;
}

function edgeStepsToward(pos, destRoom) {
    const key = pos.roomName + '>' + destRoom;
    let dir = EXIT_DIR_CACHE[key];
    if (dir === undefined) {
        // Adjacent rooms match findExit. Farther rooms use the map axis so
        // scoring a tow does not run findRoute.
        dir = exitDirToNeighbor(pos.roomName, destRoom) || cardinalToward(pos.roomName, destRoom) || -1;
        if (Object.keys(EXIT_DIR_CACHE).length > 400) {
            for (const k in EXIT_DIR_CACHE) delete EXIT_DIR_CACHE[k];
        }
        EXIT_DIR_CACHE[key] = dir;
    }
    if (dir === FIND_EXIT_TOP) return pos.y;
    if (dir === FIND_EXIT_BOTTOM) return 49 - pos.y;
    if (dir === FIND_EXIT_LEFT) return pos.x;
    if (dir === FIND_EXIT_RIGHT) return 49 - pos.x;
    return Math.min(pos.x, pos.y, 49 - pos.x, 49 - pos.y);
}

// Same-room Chebyshev. Across rooms, linear room distance plus steps to the
// exit — getRangeTo is Infinity off-room and never counted as progress.
function towSeparation(from, to) {
    if (!from || !to) return Infinity;
    if (from.roomName === to.roomName) return from.getRangeTo(to);
    const rooms = Game.map.getRoomLinearDistance(from.roomName, to.roomName, false);
    return rooms * 50 + edgeStepsToward(from, to.roomName);
}

function shouldEndTow(truck, trailer, towDestination) {
    const rt = towRuntime(truck);
    const lastProgress = rt.lastTowProgress || rt.towStart || Game.time;
    if (lastProgress + STALL_LIMIT < Game.time) return true;
    if (!towDestination || !trailer.memory.towOptions) return true;
    return trailerAtTowRange(trailer, towDestination);
}

function snapshotTowDestination(heading) {
    if (heading instanceof RoomPosition) {
        return {x: heading.x, y: heading.y, roomName: heading.roomName};
    }
    if (heading?.pos) {
        return {x: heading.pos.x, y: heading.pos.y, roomName: heading.pos.roomName};
    }
    return undefined;
}

function serializableTowDestination(heading) {
    if (!heading) return undefined;
    if (typeof heading === 'string') return heading;
    if (heading.id) return heading.id;
    return snapshotTowDestination(heading);
}

function sameTowDest(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    if (typeof a === 'object' && typeof b === 'object') {
        return a.x === b.x && a.y === b.y && a.roomName === b.roomName;
    }
    return false;
}

function refreshTowDestination(trailer, heading, options) {
    const mem = trailer.memory;
    const dest = serializableTowDestination(heading);
    const range = options && options.range;
    const nextRange = range == null ? 1 : range;
    let changed = false;
    if (!sameTowDest(mem.towDestination, dest)) {
        mem.towDestination = dest;
        changed = true;
    }
    if (!mem.towOptions || mem.towOptions.range !== nextRange) {
        mem.towOptions = {range: nextRange};
        changed = true;
    }
    const snap = snapshotTowDestination(heading);
    if (snap && !sameTowDest(mem.towDestinationPos, snap)) {
        mem.towDestinationPos = snap;
        changed = true;
    }
    if (changed) invalidateTowDestCache(trailer);
}

function requestTow(trailer, heading, options) {
    if (!needsTow(trailer)) {
        if (trailer.memory.towDestination) clearTrailerTowState(trailer);
        return false;
    }

    const range = options.range ?? 1;
    if (inRangeSameRoom(trailer.pos, heading, range)) {
        clearTrailerTowState(trailer);
        return false;
    }

    refreshTowDestination(trailer, heading, options);
    if (rangeZeroPadBlocked(trailer, getTowDestination(trailer))) {
        releasePadWait(trailer);
        return true;
    }

    const existingId = trailer.memory.towCreep;
    if (existingId) {
        const truck = Game.getObjectById(existingId);
        if (pairStillGood(truck, trailer)) return true;
    }

    assignTowForTrailer(trailer);
    return true;
}

function isPairedTow(truck, trailer) {
    return truck && trailer
        && truck.memory.trailer === trailer.id
        && trailer.memory.towCreep === truck.id
        && truck.pos.roomName === trailer.pos.roomName;
}

function truckOnHandoffTile(truck, trailer) {
    const opts = trailer.memory && trailer.memory.towOptions;
    if (!truck || !opts || opts.range !== 0) return false;
    const dest = getTowDestination(trailer);
    return !!(dest && truck.pos.isEqualTo(dest) && truck.pos.isNearTo(trailer));
}

// MOVE creep on a range-0 pad is the swap partner, including when it is carrying.
function padOccupantTruck(trailer) {
    if (trailer._padTruckTick === Game.time) return trailer._padTruck;
    let occ = null;
    const opts = trailer.memory && trailer.memory.towOptions;
    if (opts && opts.range === 0) {
        const dest = getTowDestination(trailer);
        if (dest && dest.roomName === trailer.pos.roomName && trailer.pos.isNearTo(dest)) {
            const found = dest.checkForCreep && dest.checkForCreep();
            if (found && found.id !== trailer.id && found.my && !found.spawning
                && found.hasActiveBodyparts && found.hasActiveBodyparts(MOVE)
                && !isCombatTowExempt(found)
                && !(found.memory && found.memory.trailer && found.memory.trailer !== trailer.id)) {
                occ = found;
            }
        }
    }
    trailer._padTruckTick = Game.time;
    trailer._padTruck = occ;
    return occ;
}

function pairStillGood(truck, trailer) {
    if (!isPairedTow(truck, trailer)) return false;
    if (truckOnHandoffTile(truck, trailer)) return true;
    return towTruckEligible(truck, trailer) || weakTowTruckOk(truck, trailer);
}

// Per-room, per-tick pool of creeps that are not already paired and pass the
// trailer-free tow checks. Built from one myCreeps walk per tick. Each trailer
// in the room this tick filters this list instead of walking myCreeps again.
// Trucks freed later in the tick are still re-checked live per trailer.
function roomTowTruckPool(room) {
    if (room._towPoolTick === Game.time) return room._towPool;
    const pool = [];
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (canActAsTowTruck(creep, null)) pool.push(creep);
    }
    room._towPoolTick = Game.time;
    room._towPool = pool;
    return pool;
}

function gatherTowTruckCandidates(room, trailer, busyTrucks) {
    if (!room) return [];
    const pinned = padOccupantTruck(trailer);
    if (pinned) return [pinned];
    const pool = roomTowTruckPool(room);
    const candidates = [];
    for (let i = 0; i < pool.length; i++) {
        const creep = pool[i];
        if (busyTrucks.has(creep.id)) continue;
        if (!canActAsTowTruck(creep, trailer)) continue;
        candidates.push(creep);
    }
    return candidates;
}

// Weak tier: strength is a preference, not a requirement. Safety checks only.
// A creep with no active MOVE is never chosen.
function weakTowTruckOk(truck, trailer) {
    if (!truck || !trailer || !truck.my || truck.spawning) return false;
    if (truck.id === trailer.id) return false;
    if (truck.pos.roomName !== trailer.pos.roomName) return false;
    if (!truck.getActiveBodyparts || truck.getActiveBodyparts(MOVE) < 1) return false;
    if (isCombatTowExempt(truck)) return false;
    if (truck.memory.towDestination) return false;
    if (truck.memory.trailer && truck.memory.trailer !== trailer.id) return false;
    return true;
}

// Within the weak tier prefer more MOVE, then emptier carry, then nearer.
function pickWeakTowTruck(room, trailer, busyTrucks) {
    const creeps = room.myCreeps || [];
    let best = null;
    let bestMove = -1;
    let bestUsed = Infinity;
    let bestRange = Infinity;
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (busyTrucks.has(creep.id)) continue;
        if (!weakTowTruckOk(creep, trailer)) continue;
        const range = trailer.pos.getRangeTo(creep);
        if (range > TOW_PICKUP_RANGE) continue;
        const move = creep.getActiveBodyparts(MOVE);
        const used = creep.store ? creep.store.getUsedCapacity() : 0;
        if (move > bestMove
            || (move === bestMove && used < bestUsed)
            || (move === bestMove && used === bestUsed && range < bestRange)) {
            best = creep;
            bestMove = move;
            bestUsed = used;
            bestRange = range;
        }
    }
    return best;
}

function scoreTowTruck(truck, trailerWeight, range) {
    const stats = towPullStats(truck, trailerWeight);
    return range * 100 + stats.gap * 10 - Math.max(-20, Math.min(stats.margin, 20));
}

function pickTowTruck(trailer, candidates) {
    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];

    const trailerWeight = getCreepMoveWeight(trailer);
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < candidates.length; i++) {
        const truck = candidates[i];
        const range = trailer.pos.getRangeTo(truck);
        if (range > TOW_PICKUP_RANGE) continue;
        const score = scoreTowTruck(truck, trailerWeight, range);
        if (score < bestScore) {
            best = truck;
            bestScore = score;
        }
    }
    if (best) return best;

    for (let i = 0; i < candidates.length; i++) {
        const truck = candidates[i];
        const range = trailer.pos.getRangeTo(truck);
        const score = scoreTowTruck(truck, trailerWeight, range);
        if (score < bestScore) {
            best = truck;
            bestScore = score;
        }
    }
    return best;
}

function adjustMovement(truck, trailer) {
    const range = trailer.pos.getRangeTo(truck);
    const rt = towRuntime(truck);
    if (rt.lastRangeToTrailer && rt.lastRangeToTrailer < 5 && rt.lastRangeToTrailer < range) {
        clearShibMove(truck);
    }
    rt.lastRangeToTrailer = range;
}

// Range 0 needs the truck on the tile, then a swap. A 0-MOVE creep already
// standing there is the blocker. A MOVE creep on the tile is the swap partner.
function rangeZeroPadBlocked(trailer, towDestination) {
    const opts = trailer.memory.towOptions;
    if (!opts || opts.range !== 0 || !towDestination) return false;
    if (towDestination.roomName !== trailer.pos.roomName) return false;
    if (!trailer.pos.isNearTo(towDestination)) return false;
    const occupant = towDestination.checkForCreep && towDestination.checkForCreep();
    if (!occupant || occupant.id === trailer.id) return false;
    if (trailer.memory.towCreep && occupant.id === trailer.memory.towCreep) return false;
    if (padOccupantTruck(trailer)) return false;
    return true;
}

function releasePadWait(trailer) {
    const truckId = trailer.memory.towCreep;
    if (!truckId) return;
    const truck = Game.getObjectById(truckId);
    if (truck && truck.memory.trailer === trailer.id) releaseTruckRef(truck);
    trailer.memory.towCreep = undefined;
}

function tryTowHandoff(truck, trailer, towDestination, targetRange) {
    const trailerDist = trailer.pos.getRangeTo(towDestination);
    const truckDist = truck.pos.getRangeTo(towDestination);

    if (trailerDist <= targetRange) return false;
    if (!truck.pos.isNearTo(trailer)) return false;

    const onHandoffTile = targetRange === 0
        ? truck.pos.isEqualTo(towDestination)
        : truckDist <= targetRange;

    if (!onHandoffTile) return false;

    // Swap this tick. A pause left the truck sitting on the pad while the
    // harvester, running later, cancelled the tow and blocked the exit.
    towRuntime(truck).towAtRing = undefined;
    const dir = truck.pos.getDirectionTo(trailer);
    if (dir) truck.move(dir);
    return true;
}

function moveToTowDestination(truck, trailer, towDestination) {
    const opts = trailer.memory.towOptions || {range: 1};
    const targetRange = opts.range ?? 1;

    if (tryTowHandoff(truck, trailer, towDestination, targetRange)) return;

    towRuntime(truck).towAtRing = undefined;
    clearShibMove(trailer);
    truck.shibMove(towDestination, {...opts, range: targetRange});
}


const TOW_LINK_STYLE = {
    active: {line: '#f39c12', truck: '#e67e22', trailer: '#fdebd0', badge: '#d35400', glyph: '⇄'},
    handoff: {line: '#f1c40f', truck: '#f39c12', trailer: '#fcf3cf', badge: '#b7950b', glyph: '↻'},
    pending: {line: '#5dade2', truck: '#3498db', trailer: '#d6eaf8', badge: '#2874a6', glyph: '…'},
};

function towPairKey(a, b) {
    return a < b ? a + ':' + b : b + ':' + a;
}

function towLinkVisualState(truck, trailer) {
    if (!isPairedTow(truck, trailer)) return 'pending';
    if (towRuntime(truck).towAtRing) return 'handoff';
    return 'active';
}

function drawTowLink(room, truck, trailer) {
    if (!room?.visual || !truck?.pos || !trailer?.pos) return;
    if (truck.pos.roomName !== room.name || trailer.pos.roomName !== room.name) return;

    const state = towLinkVisualState(truck, trailer);
    const style = TOW_LINK_STYLE[state];
    const dashed = state !== 'active';

    room.visual.line(truck.pos.x, truck.pos.y, trailer.pos.x, trailer.pos.y, {
        color: style.line,
        opacity: dashed ? 0.55 : 0.9,
        width: dashed ? 0.09 : 0.14,
        lineStyle: dashed ? 'dashed' : undefined,
    });

    room.visual.circle(truck.pos, {
        radius: 0.28,
        fill: style.truck,
        opacity: 0.75,
        stroke: '#ffffff',
        strokeWidth: 0.06,
    });
    room.visual.circle(trailer.pos, {
        radius: 0.22,
        fill: style.trailer,
        opacity: 0.85,
        stroke: style.line,
        strokeWidth: 0.05,
    });

    const mx = (truck.pos.x + trailer.pos.x) / 2;
    const my = (truck.pos.y + trailer.pos.y) / 2 - 0.05;
    room.visual.text(style.glyph, mx, my, {
        color: '#ffffff',
        font: 'bold 0.42 Arial',
        opacity: 0.95,
        backgroundColor: style.badge,
        backgroundPadding: 0.1,
    });
}

function drawTowLinksForRoom(room) {
    if (!room?.myCreeps?.length) return;
    const drawn = new Set();

    for (const trailer of room.myCreeps) {
        const truckId = trailer.memory.towCreep;
        if (!truckId) continue;
        const truck = Game.getObjectById(truckId);
        if (!truck) continue;
        const key = towPairKey(truck.id, trailer.id);
        if (drawn.has(key)) continue;
        drawn.add(key);
        drawTowLink(room, truck, trailer);
    }
}


function freeBusySlot(truck, busyTrucks) {
    if (!busyTrucks || !truck) return;
    if (truck.memory && truck.memory.trailer) return;
    busyTrucks.delete(truck.id);
}

function releaseArrivedTrailer(trailer, busyTrucks) {
    const truckId = trailer.memory.towCreep;
    const truck = truckId && Game.getObjectById(truckId);
    if (truck && truck.memory.trailer === trailer.id) endTow(truck, trailer);
    else clearTrailerTowState(trailer);
    freeBusySlot(truck, busyTrucks);
}

// Already working: leftover range-0 dest still ranked a truck ahead of
// spawn waiters, so extras sat until the incumbent died.
function trailerSettledOnWorkTile(trailer) {
    const mem = trailer && trailer.memory;
    if (!mem) return false;
    return !!(mem.inPosition || mem.onContainer || mem.inPlace);
}

// Arrived first so their truck is free before later trailers pick.
// Range-0 pad handoff, then boosters, then everyone else.
function trailerAssignRank(trailer) {
    const dest = getTowDestination(trailer);
    if (dest && trailerAtTowRange(trailer, dest)) return 0;
    if (trailer.memory.towOptions && trailer.memory.towOptions.range === 0) return 1;
    if (trailer.memory.boosts) return 2;
    return 3;
}

function assignTowForTrailer(trailer, busyTrucks) {
    const room = trailer.room;
    if (!room || !needsTow(trailer) || !trailer.memory.towDestination) return false;

    const dest = getTowDestination(trailer);
    if (dest && trailerAtTowRange(trailer, dest)) {
        releaseArrivedTrailer(trailer, busyTrucks);
        return false;
    }

    if (!busyTrucks) {
        busyTrucks = new Set();
        const creeps = room.myCreeps;
        for (let i = 0; i < creeps.length; i++) {
            if (creeps[i].memory.trailer) busyTrucks.add(creeps[i].id);
        }
    }

    if (rangeZeroPadBlocked(trailer, dest)) {
        const truckId = trailer.memory.towCreep;
        const truck = truckId && Game.getObjectById(truckId);
        releasePadWait(trailer);
        freeBusySlot(truck, busyTrucks);
        return false;
    }

    const existingId = trailer.memory.towCreep;
    const existing = existingId ? Game.getObjectById(existingId) : null;
    if (pairStillGood(existing, trailer)) return true;

    if (existing) {
        if (existing.memory.trailer === trailer.id) releaseTruckRef(existing);
        trailer.memory.towCreep = undefined;
        freeBusySlot(existing, busyTrucks);
    }

    let truck = pickTowTruck(trailer, gatherTowTruckCandidates(room, trailer, busyTrucks));
    if (!truck) truck = pickWeakTowTruck(room, trailer, busyTrucks);
    if (!truck) return false;

    trailer.memory.towCreep = truck.id;
    truck.memory.trailer = trailer.id;
    busyTrucks.add(truck.id);
    // Trailer roles often run after the truck. Start the pull this tick.
    runTowTruck(truck);
    freeBusySlot(truck, busyTrucks);
    return true;
}

function assignTowsForRoom(room) {
    sweepTowRuntime();
    if (!room?.myCreeps?.length) return;

    const creeps = room.myCreeps;
    const busyTrucks = new Set();
    const trailers = [];
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (creep.memory.trailer) busyTrucks.add(creep.id);
        // Memory gate first: body checks only run for creeps that asked for a tow.
        if (!towNeedCandidate(creep)) continue;
        if (trailerSettledOnWorkTile(creep)) {
            releaseArrivedTrailer(creep, busyTrucks);
            continue;
        }
        trailers.push(creep);
    }
    if (!trailers.length) return;

    trailers.sort((a, b) => trailerAssignRank(a) - trailerAssignRank(b));
    for (let i = 0; i < trailers.length; i++) {
        assignTowForTrailer(trailers[i], busyTrucks);
    }

    if (typeof PATHING_DEBUG !== 'undefined' && PATHING_DEBUG) drawTowLinksForRoom(room);
}

function boosterWaitingOffLab(trailer) {
    const boosts = trailer && trailer.memory && trailer.memory.boosts;
    if (!boosts || !boosts.labs) return false;
    for (const key in boosts.labs) {
        const lab = Game.getObjectById(boosts.labs[key]);
        if (lab && trailer.pos.getRangeTo(lab) > 1) return true;
    }
    return false;
}

function dropTruck(truck, trailer) {
    releaseTruckRef(truck);
    if (trailer && trailer.memory.towCreep === truck.id) trailer.memory.towCreep = undefined;
}

function runTowTruck(truck) {
    if (!truck.memory.trailer) return false;
    if (truck._towRanTick === Game.time) return true;
    const trailer = Game.getObjectById(truck.memory.trailer);
    if (!trailer) {
        endTow(truck, null);
        return false;
    }

    if (trailer.pos.roomName !== truck.pos.roomName) {
        dropTruck(truck, trailer);
        return false;
    }

    if (!pairStillGood(truck, trailer)) {
        dropTruck(truck, trailer);
        return false;
    }

    // labTech filling the booster's lab beats towing them back onto the pad.
    if (truck.memory.role === 'labTech' && boosterWaitingOffLab(trailer)) {
        endTow(truck, trailer);
        return false;
    }

    const towDestination = getTowDestination(trailer);
    if (!towDestination) {
        endTow(truck, trailer);
        return false;
    }

    if (rangeZeroPadBlocked(trailer, towDestination)) {
        dropTruck(truck, trailer);
        return false;
    }

    const rt = towRuntime(truck);
    if (!rt.towStart) {
        rt.towStart = Game.time;
        rt.lastTowProgress = Game.time;
    }

    // Fatigue is the wait between steps. Counting it as a stall ended the
    // haul on the tick the truck could move again.
    if (truck.fatigue) {
        rt.lastTowProgress = Game.time;
        truck._towRanTick = Game.time;
        return true;
    }

    const currentDist = towSeparation(trailer.pos, towDestination);
    const posKey = trailer.pos.x + ',' + trailer.pos.y + ',' + trailer.pos.roomName;
    if (rt.lastTowDist === undefined || currentDist < rt.lastTowDist) {
        rt.lastTowDist = currentDist;
        rt.lastTowProgress = Game.time;
    } else if (towDestination.roomName !== trailer.pos.roomName
        && rt.lastPosKey && rt.lastPosKey !== posKey) {
        // A detour can walk away from the exit without being stuck.
        rt.lastTowProgress = Game.time;
    }
    rt.lastPosKey = posKey;

    if (shouldEndTow(truck, trailer, towDestination)) {
        endTow(truck, trailer);
        return false;
    }

    const pullResult = truck.pull(trailer);
    if (pullResult === ERR_NOT_IN_RANGE) {
        adjustMovement(truck, trailer);
        truck.shibMove(trailer, {range: 1});
        truck._towRanTick = Game.time;
        return true;
    }

    if (pullResult === OK) {
        trailer.move(truck);
        moveToTowDestination(truck, trailer, towDestination);
        truck._towRanTick = Game.time;
        return true;
    }

    if (pullResult === ERR_BUSY) {
        // Truck already used its action this tick (new pair from requestTow).
        // Keep the pair so the next tick's early truck run can pull.
        truck._towRanTick = Game.time;
        return true;
    }

    // INVALID_TARGET / NOT_OWNER / etc. Re-pairing these used to loop forever.
    endTow(truck, trailer);
    return false;
}

module.exports = {
    needsTow,
    requestTow,
    assignTowsForRoom,
    runTowTruck,
};
