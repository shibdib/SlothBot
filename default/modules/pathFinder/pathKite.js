/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Kiting and hide behavior for creeps and squads.

 */


const {FLEE_RANGE} = require('pathState');

const {getMoveWeight, gatherThreats} = require('pathUtils');

const {getMatrix} = require('pathMatrix');

// Room exits never change. Read them through the lifetime roomExits cache
// (globals.Helpers) so describeExits runs once per room, not every search.
function cachedExits(roomName) {
    return typeof global.roomExits === 'function' ? global.roomExits(roomName) : Game.map.describeExits(roomName);
}

Creep.prototype.shibKite = function (fleeRange = FLEE_RANGE) {
    if (this.memory && (this.memory.squadMembers || this.memory.grouped)) return false;

    if (!this.hasActiveBodyparts(MOVE) || (this.room.controller?.safeMode) || this.pos.checkForRampart()) return false;

    const threats = gatherThreats(this, fleeRange);
    if (!threats.length) return false;

    const options = getMoveWeight(this);
    options.flee = true;

    const currentRoom = this.pos.roomName;
    const fleeGoals = threats.map(a => {
        const pureMelee = a instanceof Creep && a.hasActiveBodyparts(ATTACK) && !a.hasActiveBodyparts(RANGED_ATTACK);
        return {pos: a.pos, range: pureMelee ? fleeRange + 3 : fleeRange + 2};
    });

    const dest = this.memory && this.memory.destination;
    const denyDest = this.memory.operation === 'remoteDenial' ? dest : undefined;
    const allowedRooms = (dest && dest === currentRoom)
        ? [currentRoom]
        : [currentRoom].concat(Object.values(cachedExits(currentRoom)));

    const result = pfSearch(this.pos, fleeGoals, {
        flee: true,
        maxRooms: allowedRooms.length + 1,
        roomCallback: (roomName) => {
            if (allowedRooms.length && !allowedRooms.includes(roomName)) return false;
            if (denyDest && roomName === denyDest && roomName !== currentRoom) return false;
            if (roomName !== currentRoom && INTEL[roomName]?.owner && !FRIENDLIES.includes(INTEL[roomName].owner)) return false;
            return getMatrix(roomName, this, options);
        }
    });

    if (result.path.length) {
        this.move(this.pos.getDirectionTo(result.path[0]));
        return true;
    }
    return false;
};

Creep.prototype.hide = function () {
    if (!this.hasActiveBodyparts(MOVE)) return false;

    // Armed hostiles / keepers / lairs only. Fleeing every road and wall was
    // hundreds of PathFinder goals and billed ~80 CPU as scouts in one room.
    const threats = gatherThreats(this, 5);
    const towers = this.room.towers || [];
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        if (t && !t.my && t.store && (t.store[RESOURCE_ENERGY] || 0) >= TOWER_ENERGY_COST) {
            threats.push(t);
        }
    }
    if (!threats.length) return false;

    const options = getMoveWeight(this);
    const goals = [];
    for (let i = 0; i < threats.length; i++) {
        goals.push({pos: threats[i].pos, range: 5});
    }

    const result = pfSearch(this.pos, goals, {
        flee: true,
        maxRooms: 1,
        roomCallback: (roomName) => {
            if (roomName !== this.pos.roomName) return false;
            return getMatrix(roomName, this, options);
        }
    });

    if (result.path.length) {
        this.move(this.pos.getDirectionTo(result.path[0]));
        return true;
    }
    return greedyKiteEscape(this, threats);
};

function greedyKiteEscape(creep, threats) {
    const terrain = Game.map.getRoomTerrain(creep.room.name);
    const directions = [
        [TOP, 0, -1], [TOP_RIGHT, 1, -1], [RIGHT, 1, 0], [BOTTOM_RIGHT, 1, 1],
        [BOTTOM, 0, 1], [BOTTOM_LEFT, -1, 1], [LEFT, -1, 0], [TOP_LEFT, -1, -1]
    ];

    let bestScore = -Infinity;
    let bestDir;

    for (const [dir, dx, dy] of directions) {
        const nx = creep.pos.x + dx;
        const ny = creep.pos.y + dy;
        if (nx < 1 || nx > 48 || ny < 1 || ny > 48) continue;
        if (terrain.get(nx, ny) === TERRAIN_MASK_WALL) continue;

        const pos = new RoomPosition(nx, ny, creep.room.name);
        if (pos.checkForObstacleStructure()) continue;

        const minThreatDist = Math.min(...threats.map(t => pos.getRangeTo(t)));
        let openness = 0;
        for (let ddx = -1; ddx <= 1; ddx++) {
            for (let ddy = -1; ddy <= 1; ddy++) {
                if (ddx === 0 && ddy === 0) continue;
                const px = nx + ddx, py = ny + ddy;
                if (px >= 0 && px <= 49 && py >= 0 && py <= 49 && terrain.get(px, py) !== TERRAIN_MASK_WALL) openness++;
            }
        }

        const score = minThreatDist * 10 + openness;
        if (score > bestScore) {
            bestScore = score;
            bestDir = dir;
        }
    }

    if (bestDir !== undefined) {
        creep.move(bestDir);
        return true;
    }
    return false;
}
