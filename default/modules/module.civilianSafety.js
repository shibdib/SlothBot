/*
 * Civilian safety: tiles that unarmed workers should stay off while armed
 * hostiles can reach them. Shared by the waller, drone and hauler roles.
 *
 * Dangerous: within 3 of a hostile with active RANGED_ATTACK, or within 2 of
 * one with active ATTACK. Tiles under one of our standing ramparts are safe.
 * Nothing is dangerous when the room has no armed hostiles or our safe mode is on.
 */

const RANGED_REACH = 3;
const MELEE_REACH = 2;

let threatTick = -1;
const threatByRoom = {};

function hasActivePart(creep, type) {
    if (typeof creep.getActiveBodyparts === 'function') return creep.getActiveBodyparts(type) > 0;
    const body = creep.body || [];
    for (let i = 0; i < body.length; i++) {
        if (body[i].type === type && body[i].hits > 0) return true;
    }
    return false;
}

// Armed hostiles in a room, read once per tick.
function armedThreats(room) {
    if (threatTick !== Game.time) {
        threatTick = Game.time;
        for (const key in threatByRoom) delete threatByRoom[key];
    }
    const cached = threatByRoom[room.name];
    if (cached) return cached;
    const list = [];
    const safeMode = !!(room.controller && room.controller.my && room.controller.safeMode);
    if (!safeMode) {
        const hostiles = room.hostileCreeps || [];
        for (let i = 0; i < hostiles.length; i++) {
            const h = hostiles[i];
            const ranged = hasActivePart(h, RANGED_ATTACK);
            const melee = hasActivePart(h, ATTACK);
            if (ranged || melee) list.push({pos: h.pos, ranged, melee});
        }
    }
    threatByRoom[room.name] = list;
    return list;
}

function ownRampartAt(room, x, y) {
    const ram = room.ramparts || [];
    for (let i = 0; i < ram.length; i++) {
        const r = ram[i];
        if (r.my && r.pos.x === x && r.pos.y === y) return true;
    }
    return false;
}

function isDangerousTile(pos) {
    const room = Game.rooms[pos.roomName];
    if (!room) return false;
    const threats = armedThreats(room);
    if (!threats.length) return false;
    if (ownRampartAt(room, pos.x, pos.y)) return false;
    for (let i = 0; i < threats.length; i++) {
        const t = threats[i];
        const range = pos.getRangeTo(t.pos);
        if (t.ranged && range <= RANGED_REACH) return true;
        if (t.melee && range <= MELEE_REACH) return true;
    }
    return false;
}

// True when some non-wall tile within range of pos is safe for a civilian.
function hasSafeTileInRange(pos, range) {
    const room = Game.rooms[pos.roomName];
    if (!room || !armedThreats(room).length) return true;
    const terrain = room.getTerrain();
    for (let dx = -range; dx <= range; dx++) {
        for (let dy = -range; dy <= range; dy++) {
            const x = pos.x + dx;
            const y = pos.y + dy;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (!isDangerousTile(new RoomPosition(x, y, pos.roomName))) return true;
        }
    }
    return false;
}

// A civilian standing on a dangerous tile steps to an adjacent safe tile.
// Returns true when it moved.
function evacuate(creep) {
    if (!creep || creep.spawning || !creep.room) return false;
    if (!isDangerousTile(creep.pos)) return false;
    const room = creep.room;
    const terrain = room.getTerrain();
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = creep.pos.x + dx;
            const y = creep.pos.y + dy;
            if (x < 0 || x > 49 || y < 0 || y > 49) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            if (room.lookForAt(LOOK_CREEPS, x, y).length) continue;
            const spot = new RoomPosition(x, y, room.name);
            if (isDangerousTile(spot)) continue;
            if (creep.move(creep.pos.getDirectionTo(spot)) === OK) return true;
        }
    }
    return false;
}

module.exports = {
    isDangerousTile,
    hasSafeTileInRange,
    evacuate,
};
