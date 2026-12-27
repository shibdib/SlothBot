/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Hand a queued spawn to an idle creep when the body already exists.
 * The registry is a heap list updated from idleFor / recycleCreep.
 * A spawn request only walks that list, never Game.creeps.
 */

'use strict';

/** Idle must last this long. idleFor(5) is the gap between loads. */
const IDLE_SUSTAIN = 25;
/** Life still required after the trip. A body that dies on arrival is a spawn. */
const MIN_JOB_TICKS = 100;
/** Plains path, one room. Matches the rest of the spawn lead-time math. */
const TILES_PER_ROOM = 50;
/** Farthest room an idle creep may walk to take a job. Beyond this it spawns fresh. */
const IDLE_REUSE_MAX_ROOMS = 5;
/** Cap on candidates built per spawn request. Bounds CPU on large donor pools. */
const MAX_VIEWS = 24;
const REASSIGNED = 'reassigned';

// Best tier first, same order as global.BOOST_USE. Used when that global
// is not installed (harness). Live ticks read BOOST_USE.
const BOOST_FALLBACK = {
    attack: ['XUH2O', 'UH2O', 'UH'],
    upgrade: ['XGH2O', 'GH2O', 'GH'],
    tough: ['XGHO2', 'GHO2', 'GO'],
    ranged_attack: ['XKHO2', 'KHO2', 'KO'],
    heal: ['XLHO2', 'LHO2', 'LO'],
    build: ['XLH2O', 'LH2O', 'LH'],
    move: ['XZHO2', 'ZHO2', 'ZO'],
    harvest: ['XUHO2', 'UHO2', 'UO'],
    dismantle: ['XZH2O', 'ZH2O', 'ZH'],
};

// Fatigue removed per tick by one MOVE. Unboosted MOVE removes 2.
const MOVE_DRAIN = {XZHO2: 8, ZHO2: 6, ZO: 4};

// BOOST_USE is keyed by effect (build, upgrade), not by the WORK part.
const PART_BOOST_KEYS = {
    attack: ['attack'],
    ranged_attack: ['ranged_attack'],
    heal: ['heal'],
    tough: ['tough'],
    move: ['move'],
    work: ['build', 'upgrade', 'harvest', 'dismantle'],
};

// Request role -> creep roles that already know the job. Body match is
// still exact, so a small hauler cannot take a larger remote body.
// Upgraders and lab techs are left out: a short empty-link or empty-lab
// stretch would steal the creep that RCL and boosts still need.
// Remote miners and remote haulers are sized from yieldPerCPU. A colony
// hauler is not that body, so it cannot fill a remote haul.
const ACCEPT = {
    hauler: ['hauler'],
    remoteHauler: ['remoteHauler'],
    remoteHarvester: ['remoteHarvester'],
    shuttle: ['shuttle'],
    drone: ['drone'],
    waller: ['waller'],
    remoteBuilder: ['remoteBuilder', 'roadBuilder'],
    roadBuilder: ['roadBuilder', 'remoteBuilder'],
    mineralHarvester: ['mineralHarvester'],
    fuelTruck: ['fuelTruck', 'hauler'],
    miscHauler: ['miscHauler', 'hauler'],
    thoriumHauler: ['thoriumHauler', 'hauler'],
};

// Bodies whose part counts come from yieldPerCPU. A live source assignment
// is the burst: the miner sleeps until regen, and the hauler waits on the
// pad. That idle is the job, not a spare creep.
const YIELD_SIZED = {
    remoteHarvester: 1,
    remoteHauler: 1,
    stationaryHarvester: 1,
};

// Defense, squads, and creeps pinned to a tile. Not donors, and rejected
// again at claim time if one was listed before its memory changed.
const DENY = {
    attacker: 1, claimAttacker: 1, defender: 1, longbow: 1, longbowSquad: 1,
    siegeDuo: 1, SKAttacker: 1, invaderKillerSk: 1, powerAttacker: 1, powerHealer: 1, cleaner: 1,
    stationaryHarvester: 1, hubManager: 1, fastFiller: 1, preHauler: 1, reserver: 1, claimer: 1,
    reactorClaimer: 1, powerManager: 1, powerHauler: 1, scout: 1,
    test: 1, testSquad: 1,
};

const DONOR = Object.create(null);
for (const role in ACCEPT) {
    const list = ACCEPT[role];
    for (let i = 0; i < list.length; i++) DONOR[list[i]] = 1;
}

function donorRole(role) {
    return !!(role && DONOR[role]);
}

function deniedRole(role) {
    if (!role || DENY[role]) return true;
    if (typeof COMBAT_ROLES !== 'undefined' && COMBAT_ROLES.indexOf(role) !== -1) return true;
    return false;
}

function registry() {
    if (!global._idleReg) global._idleReg = Object.create(null);
    return global._idleReg;
}

function resetIdleRegistry() {
    global._idleReg = Object.create(null);
}

function heapOf(creep) {
    if (typeof global.creepHeap === 'function') return global.creepHeap(creep.name);
    if (!global.CREEP_HEAP) global.CREEP_HEAP = Object.create(null);
    return global.CREEP_HEAP[creep.name] || (global.CREEP_HEAP[creep.name] = {});
}

function unlist(role, name) {
    const list = registry()[role];
    if (!list) return;
    for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] !== name) continue;
        list[i] = list[list.length - 1];
        list.pop();
        return;
    }
}

function register(creep, role) {
    const heap = heapOf(creep);
    if (heap.idleListed && heap.idleRole === role) return;
    if (heap.idleListed && heap.idleRole) unlist(heap.idleRole, creep.name);
    const reg = registry();
    const list = reg[role] || (reg[role] = []);
    list.push(creep.name);
    heap.idleListed = true;
    heap.idleRole = role;
    if (list.length > 24) compactList(list);
}

function compactList(list) {
    const creeps = typeof Game !== 'undefined' && Game.creeps;
    for (let i = list.length - 1; i >= 0; i--) {
        if (creeps && creeps[list[i]]) continue;
        list[i] = list[list.length - 1];
        list.pop();
    }
}

function noteIdle(creep) {
    if (!creep || !creep.name || !creep.memory) return;
    const role = creep.memory.role;
    if (!donorRole(role)) return;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const heap = heapOf(creep);
    const prev = heap.idle;
    const continuous = prev > now || (heap.idleGap != null && now - heap.idleGap <= 1);
    if (!continuous || !heap.idleSince) heap.idleSince = now;
    if (heap.idleGap != null) delete heap.idleGap;
    register(creep, role);
}

function expireIdle(creep) {
    if (!creep || !creep.name) return;
    if (!creep.memory || !donorRole(creep.memory.role)) {
        clearIdle(creep);
        return;
    }
    const heap = heapOf(creep);
    heap.idleGap = (typeof Game !== 'undefined' && Game.time) || 0;
}

function clearIdle(creep) {
    if (!creep || !creep.name) return;
    const heap = heapOf(creep);
    delete heap.idleSince;
    delete heap.idleGap;
    if (!heap.idleListed) return;
    unlist(heap.idleRole, creep.name);
    heap.idleListed = false;
    delete heap.idleRole;
}

function noteRecycling(creep) {
    if (!creep || !creep.name || !creep.memory) return;
    if (!donorRole(creep.memory.role)) return;
    register(creep, creep.memory.role);
}

function boostList(part) {
    if (typeof BOOST_USE !== 'undefined' && BOOST_USE && BOOST_USE[part]) return BOOST_USE[part];
    return BOOST_FALLBACK[part];
}

function listsFor(part) {
    const keys = PART_BOOST_KEYS[part];
    if (!keys) return [];
    const lists = [];
    for (let i = 0; i < keys.length; i++) {
        const list = boostList(keys[i]);
        if (list) lists.push(list);
    }
    return lists;
}

// -1 if this mineral does not boost the part. Otherwise the tier index
// inside its own line (0 is the strongest).
function boostTier(part, resource) {
    if (!resource) return -1;
    const lists = listsFor(part);
    for (let i = 0; i < lists.length; i++) {
        const tier = lists[i].indexOf(resource);
        if (tier >= 0) return tier;
    }
    return -1;
}

// Same mineral line only. A stronger tier covers a weaker request.
// An upgrade boost does not cover a build request.
function boostCovers(part, haveResource, needResource) {
    if (!needResource) return boostTier(part, haveResource) >= 0;
    const lists = listsFor(part);
    for (let i = 0; i < lists.length; i++) {
        const needTier = lists[i].indexOf(needResource);
        if (needTier < 0) continue;
        const haveTier = lists[i].indexOf(haveResource);
        return haveTier >= 0 && haveTier <= needTier;
    }
    return false;
}

function partCounts(body) {
    const counts = Object.create(null);
    if (!body) return counts;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part) continue;
        const type = typeof part === 'string' ? part : part.type;
        if (!type) continue;
        if (typeof part === 'object' && part.hits === 0) continue;
        counts[type] = (counts[type] || 0) + 1;
    }
    return counts;
}

function countsEqual(have, need) {
    let haveKeys = 0;
    let needKeys = 0;
    for (const type in have) {
        haveKeys++;
        if (have[type] !== need[type]) return false;
    }
    for (const type in need) needKeys++;
    return haveKeys === needKeys;
}

function creepBoosts(body) {
    const byType = Object.create(null);
    let any = false;
    if (!body) return {byType, any};
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part || typeof part === 'string' || !part.boost) continue;
        if (part.hits === 0) continue;
        any = true;
        const list = byType[part.type] || (byType[part.type] = []);
        list.push(part.boost);
    }
    return {byType, any};
}

function boostSpec(requestBody, neededBoosts, miscBoosts) {
    const spec = Object.create(null);
    const counts = partCounts(requestBody);
    const pin = (part, resource, count) => {
        if (!part) return;
        spec[part] = {resource: resource || null, count: count > 0 ? count : (counts[part] || 0)};
    };
    const nb = neededBoosts;
    if (nb) {
        if (nb.boost && nb.boostPart) pin(nb.boostPart, nb.boost, nb.amount);
        if (nb.toughBoost) pin('tough', nb.toughBoost, nb.toughCount);
        if (nb.moveBoost) pin('move', nb.moveBoost, counts.move || 0);
    }
    if (miscBoosts && miscBoosts.length) {
        for (let i = 0; i < miscBoosts.length; i++) {
            const part = miscBoosts[i];
            if (!part || spec[part]) continue;
            pin(part, null, counts[part] || 0);
        }
    }
    return spec;
}

function boostsMatch(creepBody, requestBody, neededBoosts, miscBoosts) {
    const spec = boostSpec(requestBody, neededBoosts, miscBoosts);
    const have = creepBoosts(creepBody);
    let pinned = 0;
    for (const part in spec) {
        pinned++;
        const need = spec[part];
        if (!(need.count > 0)) return false;
        const got = have.byType[part];
        if (!got) return false;
        let ok = 0;
        for (let i = 0; i < got.length; i++) {
            if (boostCovers(part, got[i], need.resource)) ok++;
        }
        if (ok < need.count) return false;
    }
    if (!pinned) return !have.any;
    for (const part in have.byType) {
        if (!spec[part]) return false;
    }
    return true;
}

function bodyMatches(creepBody, requestBody, neededBoosts, miscBoosts) {
    if (!requestBody || !requestBody.length) return false;
    if (!countsEqual(partCounts(creepBody), partCounts(requestBody))) return false;
    return boostsMatch(creepBody, requestBody, neededBoosts, miscBoosts);
}

function roomCoords(roomName) {
    const match = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
    if (!match) return null;
    let x = parseInt(match[2], 10);
    let y = parseInt(match[4], 10);
    if (match[1] === 'W') x = -x - 1;
    if (match[3] === 'S') y = -y - 1;
    return {x, y};
}

function roomDistance(fromRoom, toRoom) {
    if (!fromRoom || !toRoom || fromRoom === toRoom) return 0;
    if (typeof Game !== 'undefined' && Game.map && typeof Game.map.getRoomLinearDistance === 'function') {
        return Game.map.getRoomLinearDistance(fromRoom, toRoom);
    }
    const from = roomCoords(fromRoom);
    const to = roomCoords(toRoom);
    if (!from || !to) return 1;
    const dx = from.x - to.x;
    const dy = from.y - to.y;
    return Math.max(dx < 0 ? -dx : dx, dy < 0 ? -dy : dy);
}

function travelTicks(fromRoom, toRoom, body) {
    const rooms = roomDistance(fromRoom, toRoom);
    if (!rooms) return 0;
    let drain = 0;
    let weight = 0;
    if (body) {
        for (let i = 0; i < body.length; i++) {
            const part = body[i];
            if (!part) continue;
            const type = typeof part === 'string' ? part : part.type;
            if (!type) continue;
            if (typeof part === 'object' && part.hits === 0) continue;
            if (type === 'move') {
                const boost = typeof part === 'object' ? part.boost : '';
                drain += (boost && MOVE_DRAIN[boost]) || 2;
            } else weight++;
        }
    }
    if (drain <= 0) return Infinity;
    const fatigue = weight * 2;
    const perTile = drain >= fatigue ? 1 : Math.ceil(fatigue / drain);
    return rooms * TILES_PER_ROOM * perTile;
}

function ticksNeeded(fromRoom, toRoom, body) {
    const travel = travelTicks(fromRoom, toRoom, body);
    if (travel === Infinity) return Infinity;
    const spawnTicks = (body && body.length || 0) * 3;
    const work = spawnTicks > MIN_JOB_TICKS ? spawnTicks : MIN_JOB_TICKS;
    return travel + work;
}

function roleCompatible(creepRole, requestRole) {
    const list = ACCEPT[requestRole];
    if (!list) return false;
    for (let i = 0; i < list.length; i++) {
        if (list[i] === creepRole) return true;
    }
    return false;
}

function dutyBlocks(creep) {
    if (!creep || creep.spawning) return true;
    if (deniedRole(creep.role)) return true;
    if (creep.operation || creep.military || creep.squad) return true;
    if (creep.threat || creep.stationary || creep.needsRenewal || creep.trailer) return true;
    return false;
}

function sustained(creep, now) {
    if (creep.recycling) return true;
    if (!(creep.idleUntil > now)) return false;
    if (!(creep.idleSince > 0)) return false;
    return now - creep.idleSince >= IDLE_SUSTAIN;
}

// Live local build or repair task in the room. Cached once per room per tick
// so a large donor pool does not repeat the find.
function localWorkIn(room) {
    if (!room || typeof room.find !== 'function') return false;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (room._reuseLocalWorkTick === now) return room._reuseLocalWork;
    let found = room.find(FIND_MY_CONSTRUCTION_SITES).length > 0;
    if (!found) {
        found = room.find(FIND_STRUCTURES, {
            filter: s => s.hitsMax > 0 && s.hits < s.hitsMax
                && s.structureType !== 'constructedWall' && s.structureType !== 'rampart'
        }).length > 0;
    }
    room._reuseLocalWorkTick = now;
    room._reuseLocalWork = found;
    return found;
}

// A builder carrying energy with live local work in its room is busy,
// whatever its destination marker says.
function builderLocalWork(role, room, energy) {
    if (!(energy > 0)) return false;
    if (role !== 'remoteBuilder' && role !== 'roadBuilder') return false;
    return localWorkIn(room);
}

// Room where this creep is actively spending carried energy on a job.
// reuseWorkRoom is the marker a previous reuse handoff left behind, so a
// builder already standing in its work room is never walked away again.
function activeWorkRoomOf(creep) {
    if (!creep || !creep.roomName) return '';
    if (creep.workActive || creep.roadJobActive) return creep.roomName;
    let energy = null;
    if (typeof creep.energy === 'number') energy = creep.energy;
    else if (typeof creep.storeEnergy === 'number') energy = creep.storeEnergy;
    else if (creep.store && typeof creep.store.energy === 'number') energy = creep.store.energy;
    const hasEnergy = energy !== null && energy > 0;
    if (energy !== null && !hasEnergy) return '';
    const builderRole = creep.role === 'remoteBuilder' || creep.role === 'roadBuilder';
    if (creep.constructionSite && hasEnergy) return creep.roomName;
    if (creep.siteRoom && creep.siteRoom === creep.roomName && hasEnergy) return creep.roomName;
    if (creep.roadRoom && creep.roadRoom === creep.roomName && hasEnergy) return creep.roomName;
    if (creep.reuseWorkRoom && creep.reuseWorkRoom === creep.roomName && hasEnergy) return creep.roomName;
    if (creep.destination && creep.destination === creep.roomName) {
        if (hasEnergy) return creep.roomName;
        if (builderRole && creep.working) return creep.roomName;
    }
    return '';
}

function yieldSourceLocked(creep, request) {
    if (!creep || !request) return false;
    // A full room parked this creep. Low power is the job. Recycling already
    // gave the body up, so that one can still take a spawn elsewhere.
    if (creep.lowPower && !creep.recycling) return true;
    // Local build or repair work with carried energy is the job, even when
    // destination or road-room markers no longer point here.
    if (creep.localWork) return true;
    // A remote builder already working its assigned room with energy is busy.
    // Partial energy counts, and a live road job in the current room
    // blocks reuse even for a recycling donor: walking it to the queued
    // room drops carried energy and abandons work that remains here.
    // Other roles keep the recycling bypass.
    const activeRoom = activeWorkRoomOf(creep);
    if (activeRoom) {
        const builderRole = creep.role === 'remoteBuilder' || creep.role === 'roadBuilder';
        if (!creep.recycling || builderRole) return true;
    }
    if (YIELD_SIZED[request.role] && creep.role !== request.role) return true;
    if (!YIELD_SIZED[creep.role]) return false;
    if (creep.recycling) return false;
    return !!(creep.assignment);
}

function alreadyFills(creep, request) {
    if (creep.recycling) return false;
    if (creep.role !== request.role) return false;
    if ((creep.destination || '') !== (request.destination || '')) return false;
    if ((creep.assignment || '') !== (request.assignment || '')) return false;
    if ((creep.operation || '') !== (request.operation || '')) return false;
    if (!request.destination && (creep.colony || '') !== (request.colony || '')) return false;
    return true;
}

function pickIdleCreep(candidates, request) {
    if (!candidates || !candidates.length || !request || !request.body) return null;
    if (request.operation || request.military || request.squad) return null;
    if (deniedRole(request.role) || !ACCEPT[request.role]) return null;
    const now = request.now != null ? request.now : ((typeof Game !== 'undefined' && Game.time) || 0);
    const jobRoom = request.jobRoom || request.destination || request.colony;
    let best = null;
    let bestTravel = Infinity;
    let bestRecycle = false;
    let bestTtl = -1;
    for (let i = 0; i < candidates.length; i++) {
        const creep = candidates[i];
        if (!creep || dutyBlocks(creep)) continue;
        if (!roleCompatible(creep.role, request.role)) continue;
        if (yieldSourceLocked(creep, request)) continue;
        if (!sustained(creep, now)) continue;
        if (alreadyFills(creep, request)) continue;
        if (!bodyMatches(creep.body, request.body, request.neededBoosts, request.miscBoosts)) continue;
        if (roomDistance(creep.roomName, jobRoom) > IDLE_REUSE_MAX_ROOMS) continue;
        // Travel uses the creep's boosts. The request body is unboosted parts.
        const travel = travelTicks(creep.roomName, jobRoom, creep.body);
        const need = ticksNeeded(creep.roomName, jobRoom, creep.body);
        if (!(creep.ticksToLive >= need)) continue;
        const recycle = !!creep.recycling;
        const better = travel < bestTravel
            || (travel === bestTravel && recycle && !bestRecycle)
            || (travel === bestTravel && recycle === bestRecycle && creep.ticksToLive > bestTtl);
        if (!better) continue;
        best = creep;
        bestTravel = travel;
        bestRecycle = recycle;
        bestTtl = creep.ticksToLive;
    }
    return best;
}

function roomThreat(creep) {
    const room = creep.room;
    if (room && room._Hostilecreeps && room._Hostilecreeps.length) return true;
    if (typeof INTEL === 'undefined' || !INTEL) return false;
    const here = room && INTEL[room.name];
    if (here && here.threatLevel) return true;
    const colony = creep.memory && creep.memory.colony;
    if (colony && (!room || colony !== room.name)) {
        const home = INTEL[colony];
        if (home && home.threatLevel) return true;
    }
    return false;
}

function colonyLowPower(creep) {
    const name = creep.memory && creep.memory.colony;
    if (!name || typeof Game === 'undefined' || !Game.rooms) return false;
    const room = Game.rooms[name];
    return !!(room && room.memory && room.memory.lowPower);
}

function toCandidate(creep, now) {
    const mem = creep.memory || {};
    const heap = heapOf(creep);
    const other = mem.other || {};
    const misc = mem.misc;
    const pos = creep.pos;
    const energy = (creep.store && typeof creep.store.energy === 'number') ? creep.store.energy : 0;
    return {
        ref: creep,
        name: creep.name,
        role: mem.role || '',
        body: creep.body,
        ticksToLive: creep.ticksToLive,
        roomName: (pos && pos.roomName) || (creep.room && creep.room.name) || '',
        recycling: !!mem.recycling,
        idleUntil: heap.idle || 0,
        idleSince: heap.idleSince || 0,
        threat: roomThreat(creep),
        colony: mem.colony || '',
        destination: mem.destination || '',
        assignment: mem.assignment || other.source || '',
        operation: mem.operation || '',
        military: !!mem.military,
        spawning: !!creep.spawning,
        stationary: !!(mem.onContainer || mem.inPlace || other.stationary),
        needsRenewal: !!mem.needsRenewal,
        trailer: !!mem.trailer,
        squad: !!((misc && (misc.waitFor > 1 || misc.sealed)) || mem.leader || mem.groupLeader
            || mem.squadMembers || mem.initialFormUp),
        lowPower: colonyLowPower(creep),
        energy,
        localWork: builderLocalWork(mem.role, creep.room, energy),
        working: !!mem.working,
        constructionSite: mem.constructionSite || '',
        roadRoom: other.roadRoom || '',
        siteRoom: (mem.sitePos && mem.sitePos.roomName) || '',
        reuseWorkRoom: mem._reuseWorkRoom || '',
        workActive: !!(pos && mem.destination && pos.roomName === mem.destination
            && creep.store && creep.store.energy > 0
            && (mem.working || mem.constructionSite
                || mem.role === 'remoteBuilder' || mem.role === 'roadBuilder')),
        roadJobActive: !!(creep.store && creep.store.energy > 0 && pos
            && ((other.roadRoom && pos.roomName === other.roadRoom)
                || (mem.constructionSite && mem.sitePos && pos.roomName === mem.sitePos.roomName)
                || ((mem.role === 'remoteBuilder' || mem.role === 'roadBuilder')
                    && mem.destination && pos.roomName === mem.destination))),
        now,
    };
}

function gather(role) {
    const list = registry()[role];
    if (!list || !list.length) return [];
    const creeps = typeof Game !== 'undefined' && Game.creeps;
    const out = [];
    for (let i = list.length - 1; i >= 0; i--) {
        const name = list[i];
        const creep = creeps && creeps[name];
        if (!creep || !creep.memory) {
            list[i] = list[list.length - 1];
            list.pop();
            continue;
        }
        const mem = creep.memory;
        const heap = heapOf(creep);
        const listed = mem.recycling || heap.idle > Game.time;
        if (!listed || (heap.idleRole && heap.idleRole !== mem.role)) {
            list[i] = list[list.length - 1];
            list.pop();
            heap.idleListed = false;
            delete heap.idleRole;
            continue;
        }
        out.push(creep);
    }
    return out;
}

function forgetPath(creep) {
    try {
        require('pathUtils').clearShibMove(creep);
    } catch (e) { /* harness, or pathing not loaded yet */
    }
}

function forgetCounts() {
    try {
        require('spawnCounts').invalidateCreepCountCache();
    } catch (e) { /* harness */
    }
}

function assignReuse(creep, spawnRoom, queued, body) {
    const mem = creep.memory;
    const colony = spawnRoom.name;
    const destination = queued.destination || '';
    const jobRoom = destination || colony;
    // Defense in depth: never hand off a remote builder standing in
    // its assigned work room with usable energy and a live road job.
    // The pick already blocks this; aborting here keeps a stale
    // _reuseTo from walking it away if a caller bypasses the pick.
    // A queued job in the same room is not walking away.
    const hereNow = (creep.pos && creep.pos.roomName) || (creep.room && creep.room.name) || '';
    const siteRoomNow = (mem.sitePos && mem.sitePos.roomName) || '';
    const activeHereNow = (mem.role === 'remoteBuilder' || mem.role === 'roadBuilder')
        && hereNow && creep.store && creep.store.energy > 0
        && (mem.destination === hereNow
            || (mem.other && mem.other.roadRoom === hereNow)
            || (mem.constructionSite && siteRoomNow === hereNow)
            || mem._reuseWorkRoom === hereNow);
    if (activeHereNow && jobRoom !== hereNow) return false;
    mem.role = queued.role;
    mem.colony = colony;
    // Single coherent handoff: an active job here keeps its work room as
    // destination and work mode, so the two can never disagree.
    if (activeHereNow) {
        mem.destination = hereNow;
        mem.working = true;
    } else if (destination) mem.destination = destination;
    else delete mem.destination;
    delete mem.operation;
    delete mem.military;
    if (queued.assignment) mem.assignment = queued.assignment;
    else delete mem.assignment;
    if (queued.assignedSource) mem.assignedSource = queued.assignedSource;
    else delete mem.assignedSource;
    mem.other = queued.other ? Object.assign({}, queued.other) : {};
    mem.misc = queued.misc ? Object.assign({}, queued.misc) : {};
    if (mem.misc.boosts) mem.misc.boosts = mem.misc.boosts.slice();
    let lifecycle = null;
    try {
        lifecycle = require('module.boostLifecycle');
    } catch (e) { /* bare node harness: no module resolver */
    }
    if (queued.neededBoosts) {
        if (lifecycle) lifecycle.open(creep, {neededBoosts: queued.neededBoosts});
        else mem.neededBoosts = Object.assign({}, queued.neededBoosts);
    } else if (mem.neededBoosts || mem.boosts) {
        if (lifecycle) lifecycle.close(creep, 'recycled', {force: true});
        else {
            mem.neededBoosts = undefined;
            mem.boosts = undefined;
        }
    }
    const counts = partCounts(body);
    const attack = (counts.attack || 0) + (counts.ranged_attack || 0);
    mem.canTow = (counts.move || 0) >= 2 && !attack && !counts.heal && !counts.claim;
    mem.recycling = undefined;
    mem.onContainer = undefined;
    mem.inPlace = undefined;
    mem.needsRenewal = undefined;
    mem.renewalLimit = undefined;
    delete mem._claimAbort;
    delete mem.leader;
    delete mem.groupLeader;
    delete mem.squadMembers;
    delete mem.initialFormUp;
    delete mem.oldRole;
    delete mem.storageDestination;
    // A reused creep keeps no pad pointer or empty-pad counter from its old job.
    // A stale energyDestination could send a shuttle to a pad that is gone.
    delete mem.energyDestination;
    delete mem.noPadTicks;
    const here = (creep.pos && creep.pos.roomName) || (creep.room && creep.room.name);
    delete mem._reuseWorkRoom;
    if (here && here !== jobRoom) mem._reuseTo = jobRoom;
    else delete mem._reuseTo;
    clearIdle(creep);
    const heap = heapOf(creep);
    delete heap.idle;
    delete heap.idleSet;
    forgetPath(creep);
    forgetCounts();
    if (typeof log !== 'undefined' && log.d) {
        log.d(colony + ' reassigned ' + creep.name + ' to ' + queued.role);
    }
}

// Mirrors the spawn gate in spawnBuild.pickQueueItem: a shuttle may be reused
// when harvesters cover every source, or when an existing room container
// already holds usable energy. Bounded to room.containers.
const SHUTTLE_MIN_HAUL_ENERGY = 100;

function shuttleReuseAllowed(room) {
    if (!room) return true;
    const sources = room.sources || [];
    const needed = sources.length;
    if (!needed) return true;
    let count = 0;
    try {
        count = require('spawnCounts').getCreepCount(room, 'stationaryHarvester');
    } catch (e) {
        return true;
    }
    if (count >= needed) return true;
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        const c = containers[i];
        if (c && c.store && (c.store.energy || 0) >= SHUTTLE_MIN_HAUL_ENERGY) return true;
    }
    return false;
}

function tryReassignIdle(spawnRoom, queued, body) {
    // The shuttle harvester-coverage gate lives in spawnBuild.pickQueueItem and
    // runs before this reuse path. Mirror it here so reuse cannot bypass it.
    if (!spawnRoom || !spawnRoom.name || !queued || !body || !body.length) return false;
    const role = queued.role;
    if (!role || !ACCEPT[role] || deniedRole(role)) return false;
    if (queued.operation || queued.military) return false;
    if (queued.misc && queued.misc.waitFor > 1) return false;
    if (role === 'shuttle' && !shuttleReuseAllowed(spawnRoom)) return false;
    const donors = ACCEPT[role];
    const live = [];
    for (let i = 0; i < donors.length; i++) {
        const found = gather(donors[i]);
        for (let n = 0; n < found.length; n++) live.push(found[n]);
    }
    if (!live.length) return false;
    const now = Game.time;
    const miscBoosts = queued.misc && queued.misc.boosts;
    // Cheap body check first. toCandidate does room and INTEL lookups, so
    // only build views for creeps that can actually match, and stop early.
    const views = [];
    for (let i = 0; i < live.length && views.length < MAX_VIEWS; i++) {
        if (!bodyMatches(live[i].body, body, queued.neededBoosts, miscBoosts)) continue;
        views.push(toCandidate(live[i], now));
    }
    if (!views.length) return false;
    const request = {
        role,
        body,
        destination: queued.destination || '',
        colony: spawnRoom.name,
        jobRoom: queued.destination || spawnRoom.name,
        assignment: queued.assignment || (queued.other && queued.other.source) || '',
        operation: '',
        military: false,
        squad: false,
        neededBoosts: queued.neededBoosts,
        miscBoosts,
        now,
    };
    const pick = pickIdleCreep(views, request);
    if (!pick || !pick.ref) return false;
    return assignReuse(pick.ref, spawnRoom, queued, body) !== false;
}

module.exports = {
    IDLE_SUSTAIN,
    MIN_JOB_TICKS,
    TILES_PER_ROOM,
    IDLE_REUSE_MAX_ROOMS,
    REASSIGNED,
    partCounts,
    bodyMatches,
    travelTicks,
    ticksNeeded,
    roomDistance,
    roleCompatible,
    dutyBlocks,
    yieldSourceLocked,
    pickIdleCreep,
    tryReassignIdle,
    noteIdle,
    expireIdle,
    clearIdle,
    noteRecycling,
    resetIdleRegistry,
};
