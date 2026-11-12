/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Hub-manager spawn geometry. Bunker and dynamic cores leave (0,0) empty
 * once the hub link is up: adjacent storage, hub link, and north spawn(s).
 * A terminal, if present, must also be adjacent — the 0-MOVE cannot walk.
 * Nuker / power spawn are optional. Only an adjacent spawn may create the
 * hub manager; other roles exclude that spawn direction as soon as the
 * hub link exists.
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
    const hubLink = room && room.memory && room.memory.hubLink && Game.getObjectById(room.memory.hubLink);
    if (!hubLink) return undefined;
    return ALL_SPAWN_DIRS.filter(d => d !== hubDir);
}

/**
 * Spawn and extension tiles the 0-MOVE hub manager already fills.
 * A hauler walking those tiles spends a path on work the manager does in place.
 * Pure: tests pass the hub tile and whether the manager is standing on it.
 */
function filterStructuresCoveredByHub(structures, hub, managerOnHub) {
    if (!structures || !structures.length) return [];
    if (!managerOnHub || !hub || hub.x == null || hub.y == null) return structures;
    const out = [];
    for (let i = 0; i < structures.length; i++) {
        const s = structures[i];
        if (!s || !s.pos || s.pos.x == null || s.pos.y == null) {
            out.push(s);
            continue;
        }
        if (Math.abs(s.pos.x - hub.x) <= 1 && Math.abs(s.pos.y - hub.y) <= 1) continue;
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
    return filterStructuresCoveredByHub(structures, room && room.hub, hubManagerOnHub(room));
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
};
