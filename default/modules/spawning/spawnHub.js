/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Hub-manager spawn geometry. Bunker and dynamic cores leave (0,0) empty
 * for the 0-MOVE manager: adjacent storage, hub link, and north spawn(s).
 * A terminal, if present, must also be adjacent — the 0-MOVE cannot walk.
 * Nuker / power spawn are optional. Only an adjacent spawn may create the
 * hub manager. Every other role excludes that spawn direction even before
 * the hub link is bound: the hub's eight neighbors are structures, so a
 * walker that hatches there (rebuild escort on the dojo bunker stamp) can
 * never issue a move.
 */

const DIR_BY_DELTA = {
    '0,-1': TOP,
    '1,-1': TOP_RIGHT,
    '1,0': RIGHT,
    '1,1': BOTTOM_RIGHT,
    '0,1': BOTTOM,
    '-1,1': BOTTOM_LEFT,
    '-1,0': LEFT,
    '-1,-1': TOP_LEFT,
};

const ALL_SPAWN_DIRS = [TOP, TOP_RIGHT, RIGHT, BOTTOM_RIGHT, BOTTOM, BOTTOM_LEFT, LEFT, TOP_LEFT];

function directionToAdjacent(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (dx < -1 || dx > 1 || dy < -1 || dy > 1 || (!dx && !dy)) return null;
    return DIR_BY_DELTA[dx + ',' + dy] || null;
}

function hubSlotSpawnDirection(spawn, room) {
    const hub = room && room.hub;
    if (!hub || !spawn || !spawn.pos) return null;
    return directionToAdjacent(spawn.pos, hub);
}

function isHubManagerSlotReady(room) {
    if (!room || !room.hub || !room.storage) return false;
    if (!room.storage.pos.isNearTo(room.hub)) return false;
    if (room.terminal && !room.terminal.pos.isNearTo(room.hub)) return false;
    let hubLink = Game.getObjectById(room.memory.hubLink);
    if (!hubLink || hubLink.structureType !== STRUCTURE_LINK || !hubLink.store) {
        try {
            require('planEconomy').bindHubLinkMemory(room);
        } catch (e) { /* planner optional at spawn time */
        }
        hubLink = Game.getObjectById(room.memory.hubLink);
    }
    if (!hubLink || hubLink.structureType !== STRUCTURE_LINK || !hubLink.store) return false;
    if (!hubLink.pos.isNearTo(room.hub)) return false;
    const spawns = room.spawns || [];
    let adjacentSpawn = false;
    for (let i = 0; i < spawns.length; i++) {
        if (hubSlotSpawnDirection(spawns[i], room)) {
            adjacentSpawn = true;
            break;
        }
    }
    if (!adjacentSpawn) return false;
    const pos = new RoomPosition(room.hub.x, room.hub.y, room.name);
    const structs = pos.lookFor(LOOK_STRUCTURES) || [];
    for (let i = 0; i < structs.length; i++) {
        const type = structs[i].structureType;
        if (type === STRUCTURE_RAMPART || type === STRUCTURE_ROAD) continue;
        if (OBSTACLE_OBJECT_TYPES.includes(type)) return false;
    }
    return true;
}

function spawnDirectionsForRole(spawn, room, role) {
    const hubDir = hubSlotSpawnDirection(spawn, room);
    if (role === 'hubManager') return hubDir ? [hubDir] : [];
    if (!hubDir) return undefined;
    return ALL_SPAWN_DIRS.filter(d => d !== hubDir);
}

/**
 * Spawn and extension tiles the 0-MOVE hub manager already fills.
 * A hauler walking those tiles spends a path on work the manager does in place.
 * Pure: tests pass the hub tile and whether the manager is standing on it.
 */
function seatCoversStructure(structure, seats) {
    if (!seats || !seats.length || !structure || !structure.pos) return false;
    const type = structure.structureType;
    // Only the tiles a stationary filler actually fills. Containers, links,
    // and storage stay on the hauler list so energy is dropped at the buffer.
    if (type !== STRUCTURE_EXTENSION && type !== STRUCTURE_SPAWN) return false;
    const x = structure.pos.x;
    const y = structure.pos.y;
    for (let i = 0; i < seats.length; i++) {
        const seat = seats[i];
        if (!seat || seat.x == null || seat.y == null) continue;
        if (Math.abs(x - seat.x) <= 1 && Math.abs(y - seat.y) <= 1) return true;
    }
    return false;
}

function energyOf(store) {
    if (!store) return 0;
    if (typeof RESOURCE_ENERGY !== 'undefined' && store[RESOURCE_ENERGY]) return store[RESOURCE_ENERGY] || 0;
    return store.energy || store[RESOURCE_ENERGY] || 0;
}

function energyFree(store) {
    if (!store) return 0;
    if (store.getFreeCapacity) {
        if (typeof RESOURCE_ENERGY !== 'undefined') return store.getFreeCapacity(RESOURCE_ENERGY) || 0;
        return store.getFreeCapacity('energy') || 0;
    }
    return 0;
}

function tickNow() {
    return (typeof Game !== 'undefined' && typeof Game.time === 'number') ? Game.time : 0;
}

function collectFastfillBufferStructures(room, positions) {
    if (!positions || !positions.length) return [];
    const want = Object.create(null);
    for (let i = 0; i < positions.length; i++) {
        const p = positions[i];
        if (!p || p.x == null || p.y == null) continue;
        want[p.x + ',' + p.y] = 1;
    }
    const found = [];
    const seen = Object.create(null);
    const push = (s) => {
        if (!s || !s.pos || s.pos.x == null) return;
        const key = s.pos.x + ',' + s.pos.y;
        if (!want[key] || seen[key]) return;
        seen[key] = 1;
        found.push(s);
    };
    const lists = [room.containers, room.links, room.structures];
    for (let l = 0; l < lists.length; l++) {
        const list = lists[l];
        if (!list) continue;
        for (let i = 0; i < list.length; i++) push(list[i]);
    }
    return found;
}

function bufferAdjacentToSeat(seat, buffers) {
    if (!seat || !buffers) return false;
    for (let i = 0; i < buffers.length; i++) {
        const b = buffers[i];
        if (!b || !b.pos) continue;
        if (Math.abs(b.pos.x - seat.x) <= 1 && Math.abs(b.pos.y - seat.y) <= 1) return true;
    }
    return false;
}

function seatedFillerAt(room, seat) {
    const creeps = (room && room.myCreeps) || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.pos || !c.memory || c.memory.role !== 'fastFiller') continue;
        if (c.pos.x === seat.x && c.pos.y === seat.y) return true;
    }
    return false;
}

let readySeatTick = -1;
const readySeatCache = Object.create(null);

/**
 * Seats a hauler may skip: a fastFiller is standing there AND an adjacent
 * buffer still holds energy. Empty seats or dry buffers stay on the haul list.
 */
function fastfillReadySeats(room) {
    if (!room || !room.memory || !room.memory.plan || room.memory.plan.mode !== 'fastfill') return null;
    const t = tickNow();
    if (readySeatTick !== t) {
        readySeatTick = t;
        for (const key in readySeatCache) delete readySeatCache[key];
    }
    if (room.name && readySeatCache[room.name] !== undefined) return readySeatCache[room.name];
    let seats = null;
    let positions = null;
    try {
        const templates = require('planTemplates');
        seats = templates.fastfillSeatsFromRoom(room);
        positions = templates.fastfillBuffersFromRoom(room);
    } catch (e) {
        const stored = room.memory.plan.anchors;
        seats = stored && stored.seats;
        positions = stored && stored.buffers;
    }
    if (!seats || !seats.length) {
        if (room.name) readySeatCache[room.name] = null;
        return null;
    }
    const buffers = collectFastfillBufferStructures(room, positions);
    const energized = [];
    for (let i = 0; i < buffers.length; i++) {
        if (energyOf(buffers[i].store) > 0) energized.push(buffers[i]);
    }
    const ready = [];
    for (let i = 0; i < seats.length; i++) {
        const seat = seats[i];
        if (!seat || seat.x == null) continue;
        if (!seatedFillerAt(room, seat)) continue;
        if (!bufferAdjacentToSeat(seat, energized)) continue;
        ready.push(seat);
    }
    const out = ready.length ? ready : null;
    if (room.name) readySeatCache[room.name] = out;
    return out;
}

function fastfillSeatsForHaul(room) {
    return fastfillReadySeats(room);
}

let hungryBufferTick = -1;
const hungryBufferCache = Object.create(null);

/**
 * Hungry fastfill containers (and the battery link) when the spawn bank is
 * short. One sink rule: same list haulerDelivery and storage-withdraw share.
 */
function hungryFastfillBuffers(room) {
    if (!room || !room.memory || !room.memory.plan || room.memory.plan.mode !== 'fastfill') return [];
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    if (cap > 0 && avail >= cap) return [];
    const t = tickNow();
    if (hungryBufferTick !== t) {
        hungryBufferTick = t;
        for (const key in hungryBufferCache) delete hungryBufferCache[key];
    }
    if (room.name && hungryBufferCache[room.name]) return hungryBufferCache[room.name];
    let positions = null;
    try {
        positions = require('planTemplates').fastfillBuffersFromRoom(room);
    } catch (e) {
        positions = room.memory.plan.anchors && room.memory.plan.anchors.buffers;
    }
    const found = collectFastfillBufferStructures(room, positions);
    const out = [];
    for (let i = 0; i < found.length; i++) {
        const s = found[i];
        if (energyFree(s.store) > 0) out.push(s);
    }
    if (room.name) hungryBufferCache[room.name] = out;
    return out;
}

function haulerFillTargets(room, spawnEnergyStructures) {
    const filtered = haulerEnergyStructures(room, spawnEnergyStructures);
    const buffers = hungryFastfillBuffers(room);
    if (!buffers.length) return filtered;
    if (!filtered.length) return buffers;
    return filtered.concat(buffers);
}

function filterStructuresCoveredByHub(structures, hub, managerOnHub, seats) {
    if (!structures || !structures.length) return [];
    const hubOn = !!(managerOnHub && hub && hub.x != null && hub.y != null);
    const seatList = seats && seats.length ? seats : null;
    if (!hubOn && !seatList) return structures;
    const out = [];
    for (let i = 0; i < structures.length; i++) {
        const s = structures[i];
        if (!s || !s.pos || s.pos.x == null || s.pos.y == null) {
            out.push(s);
            continue;
        }
        if (hubOn && Math.abs(s.pos.x - hub.x) <= 1 && Math.abs(s.pos.y - hub.y) <= 1) continue;
        if (seatCoversStructure(s, seatList)) continue;
        out.push(s);
    }
    return out;
}

let hubOnTick = -1;
const hubOnCache = Object.create(null);

function hubManagerOnHub(room) {
    if (!room) return false;
    if (hubOnTick !== Game.time) {
        hubOnTick = Game.time;
        for (const key in hubOnCache) delete hubOnCache[key];
    }
    if (hubOnCache[room.name] !== undefined) return hubOnCache[room.name];
    const hub = room.hub;
    let on = false;
    if (hub && hub.x != null && hub.y != null) {
        const creeps = room.myCreeps || [];
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (!c || c.spawning || !c.memory || c.memory.role !== 'hubManager') continue;
            if (c.pos && c.pos.x === hub.x && c.pos.y === hub.y) {
                on = true;
                break;
            }
        }
    }
    if (room.name) hubOnCache[room.name] = on;
    return on;
}

function haulerEnergyStructures(room, structures) {
    return filterStructuresCoveredByHub(
        structures,
        room && room.hub,
        hubManagerOnHub(room),
        fastfillSeatsForHaul(room)
    );
}

// A second hauler is a burst, not a staffing level. Idle rooms stay at one
// body. The hole has to be most of a mature spawn bank (about 60% empty and
// at least one fat load) before the extra CPU is worth it.
const HAULER_BURST_MIN_LEVEL = 6;
const HAULER_BURST_MIN_CAPACITY = 2000;
const HAULER_BURST_DEFICIT = 1000;
const HAULER_BURST_RATIO = 0.6;
// The burst deficit must hold this many ticks before a second body is ordered.
// Retire uses the live signal, so a short dip never spawns a body it cannot keep.
const HAULER_BURST_PERSIST = 25;
// Nearest-next pocket. Extensions in a bunker row are 1–2 tiles apart.
// A longer step is a different cluster, filled on a later pass.
const FILL_CLUSTER_GAP = 2;
const FILL_QUEUE_LIMIT = 8;

function chebyshev(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

/**
 * 1 in steady state, 2 while a mature room's spawn bank is actually lagging.
 * `energyRecovery` is Memory._energyRecovery (named 0-energy latch).
 * `recovery` is the collapsed spawn-reboot working set. Neither hires a
 * second body, and a full room (low power) keeps the single hauler.
 */
function haulerBurstCount(signals) {
    const s = signals || {};
    if (!s.hasStorage) return 1;
    if ((s.level || 0) < HAULER_BURST_MIN_LEVEL) return 1;
    if (s.recovery || s.energyRecovery || s.starved || s.lowPower) return 1;
    const cap = s.energyCapacityAvailable || 0;
    const avail = s.energyAvailable || 0;
    if (cap < HAULER_BURST_MIN_CAPACITY) return 1;
    if (avail >= cap) return 1;
    if ((cap - avail) < HAULER_BURST_DEFICIT) return 1;
    // avail/cap > 0.6. Integers, so the line does not flicker on a float.
    if (avail * 5 > cap * 3) return 1;
    return 2;
}

/**
 * Require the burst signal to persist before a second hauler is ordered.
 * Any tick without the signal clears the timer.
 */
function burstPersisted(room, raw) {
    const mem = room && room.memory;
    if (!mem || typeof Game === 'undefined') return raw;
    if (raw < 2) {
        delete mem._haulBurstSince;
        return raw;
    }
    if (mem._haulBurstSince === undefined) mem._haulBurstSince = Game.time;
    return Game.time - mem._haulBurstSince >= HAULER_BURST_PERSIST ? raw : 1;
}

function roomHaulerBurstCount(room) {
    if (!room) return 1;
    // Same rule as the recovery latch: do not freeze the answer before flow
    // spare exists, or a tick that starts at zero spare misses the exit.
    if (typeof Game !== 'undefined' && room.energyInfo
        && room._haulerBurstTick === Game.time && room._haulerBurst != null) {
        return room._haulerBurst;
    }
    let energyRecovery = false;
    try {
        energyRecovery = !!require('module.energyGovernor').roomInEnergyRecovery(room);
    } catch (e) { /* governor optional */
    }
    let recovery = false;
    try {
        recovery = !!require('bodyHelpers').roomInSpawnRecovery(room);
    } catch (e) { /* optional */
    }
    let lowPower = false;
    try {
        lowPower = !!require('module.lowPower').isOn(room);
    } catch (e) { /* optional */
    }
    let starved = false;
    try {
        starved = !!require('bodyHelpers').roomSpawnStarved(room);
    } catch (e) { /* optional */
    }
    const level = (room.controller && room.controller.level) || room.level || 0;
    const raw = haulerBurstCount({
        hasStorage: !!room.storage,
        level: level,
        energyAvailable: room.energyAvailable || 0,
        energyCapacityAvailable: room.energyCapacityAvailable || 0,
        recovery: recovery,
        energyRecovery: energyRecovery,
        starved: starved,
        lowPower: lowPower,
    });
    const count = burstPersisted(room, raw);
    if (typeof Game !== 'undefined' && room.energyInfo) {
        room._haulerBurstTick = Game.time;
        room._haulerBurst = count;
    }
    return count;
}

/**
 * Nearest-next tour of one extension pocket.
 * The first step may be far (walk to the pocket). Later steps stop when the
 * next hungry structure is outside FILL_CLUSTER_GAP, so the hauler does not
 * cross the room between transfers. Hub-covered tiles are not this function's
 * job; filter those first.
 */
function orderExtensionFill(origin, structures, limit) {
    if (!origin || origin.x == null || origin.y == null) return [];
    const cap = limit > 0 ? limit : FILL_QUEUE_LIMIT;
    const left = [];
    const list = structures || [];
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || !s.id || !s.pos || s.pos.x == null || s.pos.y == null) continue;
        left.push(s);
    }
    const order = [];
    let pos = origin;
    while (left.length && order.length < cap) {
        let best = 0;
        let bestR = chebyshev(pos, left[0].pos);
        for (let i = 1; i < left.length; i++) {
            const r = chebyshev(pos, left[i].pos);
            if (r < bestR) {
                bestR = r;
                best = i;
            }
        }
        if (order.length && bestR > FILL_CLUSTER_GAP) break;
        const next = left.splice(best, 1)[0];
        order.push(next.id);
        pos = next.pos;
    }
    return order;
}

/**
 * Keep a cached id list while its head is still hungry. Drop ids that are
 * full, gone, or no longer in the caller's set, then rebuild from `origin`
 * when nothing valid remains.
 */
function stepExtensionFill(origin, structures, queue) {
    const list = structures || [];
    const byId = Object.create(null);
    const open = [];
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || !s.id || byId[s.id]) continue;
        byId[s.id] = s;
        open.push(s);
    }
    const kept = [];
    const prev = queue || [];
    for (let i = 0; i < prev.length; i++) {
        if (byId[prev[i]]) kept.push(prev[i]);
    }
    const next = kept.length ? kept : orderExtensionFill(origin, open);
    return {target: next.length ? byId[next[0]] : null, queue: next};
}

function planHaulerFillStep(origin, structures, hub, managerOnHub, queue, seats) {
    const open = filterStructuresCoveredByHub(structures || [], hub, !!managerOnHub, seats);
    const stepped = stepExtensionFill(origin, open, queue);
    return {
        targetId: stepped.target ? stepped.target.id : null,
        queue: stepped.queue,
    };
}

function haulerSpawnTick(creep) {
    const born = creep && creep.memory && creep.memory._eb;
    return typeof born === 'number' ? born : 0;
}

/**
 * The newer of two live haulers is the tender. 'burst' keeps it working,
 * 'retire' sends it home once the bank has caught up, 'keep' is everyone else.
 * Spawn tick (`_eb`) is the age, so a renew does not swap who leaves.
 */
/**
 * Ticks before death at which the spawner queues this hauler's replacement
 * (spawnCounts.creepExpiringSoon). Inside that window the hauler is already
 * being replaced, so it is not a second body.
 */
function haulerReplaceLead(creep) {
    const bodyLen = (creep && creep.body && creep.body.length) || 1;
    try {
        const counts = require('spawnCounts');
        if (counts.replacementLeadTime) {
            const home = (creep.memory && creep.memory.colony) || (creep.room && creep.room.name);
            return counts.replacementLeadTime('hauler', bodyLen, home, undefined);
        }
    } catch (e) { /* harness / boot: same formula below */ }
    return 3 * bodyLen + 50 + 80;
}

function expiringHauler(creep) {
    const ttl = creep && creep.ticksToLive;
    return typeof ttl === 'number' && ttl <= haulerReplaceLead(creep);
}

function burstTenderRole(self, haulers, burstWanted) {
    if (!self) return 'keep';
    const live = [];
    const list = haulers || [];
    let seen = false;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || c.spawning) continue;
        if (c.memory && c.memory.recycling) continue;
        if (c.memory && c.memory.role && c.memory.role !== 'hauler') continue;
        // The veteran inside its replacement window is the one leaving. Counting
        // it made the prespawned replacement the "tender", and it recycled on
        // its first tick (E43S9: hau5811/hau5962 born and recycled 100 ticks
        // apart beside hau5728 at TTL 130, each leaving a 1499-energy tombstone).
        if (c !== self && c.name !== self.name && expiringHauler(c)) continue;
        live.push(c);
        if (c === self || (self.name && c.name === self.name)) seen = true;
    }
    if (!seen && !self.spawning && !(self.memory && self.memory.recycling)) live.push(self);
    if (live.length < 2) return 'keep';
    let tender = live[0];
    let tenderBorn = haulerSpawnTick(tender);
    for (let i = 1; i < live.length; i++) {
        const c = live[i];
        const born = haulerSpawnTick(c);
        if (born > tenderBorn || (born === tenderBorn && (c.name || '') > (tender.name || ''))) {
            tender = c;
            tenderBorn = born;
        }
    }
    if (tender !== self && tender.name !== self.name) return 'keep';
    return burstWanted ? 'burst' : 'retire';
}

function hasLiveHubManager(room) {
    if (!room) return false;
    if (room._hubMgrTick === Game.time) return room._hubMgrLive;
    room._hubMgrTick = Game.time;
    const creeps = room.myCreeps;
    let live = false;
    if (creeps) {
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (c && c.memory && c.memory.role === 'hubManager' && !c.spawning) {
                live = true;
                break;
            }
        }
    }
    room._hubMgrLive = live;
    return live;
}

/** Hub manager never walks, so it can only fill a structure it is standing next to. */
function hubManagerAdjacentTo(room, target) {
    if (!room || !target || !target.pos) return false;
    const creeps = room.myCreeps;
    if (!creeps) return false;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'hubManager') continue;
        if (c.pos.isNearTo(target)) return true;
    }
    return false;
}

function recycleHubSlotIntruder(room) {
    if (!room || !room.hub) return false;
    const pos = new RoomPosition(room.hub.x, room.hub.y, room.name);
    const creeps = pos.lookFor(LOOK_CREEPS) || [];
    const creep = creeps[0];
    if (!creep || !creep.my || (creep.memory && creep.memory.role === 'hubManager')) return false;
    const role = creep.memory && creep.memory.role;
    // Drones (and anything that can walk) stepped onto the hub while filling
    // spawn/storage. Recycle/suicide here is how early rooms lose builders.
    if (role === 'drone' || (creep.hasActiveBodyparts && creep.hasActiveBodyparts(MOVE))) {
        const dirs = [TOP, TOP_RIGHT, RIGHT, BOTTOM_RIGHT, BOTTOM, BOTTOM_LEFT, LEFT, TOP_LEFT];
        creep.move(dirs[(Game.time + creep.pos.x + creep.pos.y) % 8]);
        return false;
    }
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        const spawn = spawns[i];
        if (!spawn || spawn.spawning || !spawn.pos.isNearTo(creep)) continue;
        if (spawn.recycleCreep(creep) === OK) return true;
    }
    creep.suicide();
    return true;
}

module.exports = {
    hubSlotSpawnDirection,
    isHubManagerSlotReady,
    spawnDirectionsForRole,
    recycleHubSlotIntruder,
    hasLiveHubManager,
    hubManagerAdjacentTo,
    filterStructuresCoveredByHub,
    hubManagerOnHub,
    haulerEnergyStructures,
    fastfillReadySeats,
    hungryFastfillBuffers,
    haulerFillTargets,
    HAULER_BURST_MIN_LEVEL,
    HAULER_BURST_MIN_CAPACITY,
    HAULER_BURST_DEFICIT,
    HAULER_BURST_RATIO,
    FILL_CLUSTER_GAP,
    FILL_QUEUE_LIMIT,
    haulerBurstCount,
    roomHaulerBurstCount,
    orderExtensionFill,
    stepExtensionFill,
    planHaulerFillStep,
    burstTenderRole,
};
