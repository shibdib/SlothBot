/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const {getShibMove, clearShibMove} = require('pathUtils');
const {findYieldDirection, markMoveBlocked, isTileWalkable} = require('pathTraffic');
const {pickOperatorRampart} = require('powerPlan');

const SHELTER_TILE_TTL = 8;

/**
 * Set the unit to idle-mode until recall tick
 *
 * @type {int}
 */
function powerIdleState(creep) {
    const heap = global.creepHeap ? global.creepHeap(creep.name) : {};
    if (creep.memory) {
        if (creep.memory.idle !== undefined) {
            heap.idle = creep.memory.idle;
            delete creep.memory.idle;
        }
        if (creep.memory.idleSet !== undefined) {
            heap.idleSet = creep.memory.idleSet;
            delete creep.memory.idleSet;
        }
    }
    return heap;
}

Object.defineProperty(PowerCreep.prototype, "idle", {
    configurable: true,
    get: function () {
        const heap = powerIdleState(this);
        // Renew is handled while idle (lead ticks, often 400). Clearing idle
        // at 2000 TTL parked nobody and jammed bunker roads.
        if (heap.idle === undefined) return 0;
        if (heap.idle <= Game.time) {
            delete heap.idle;
            delete heap.idleSet;
            return 0;
        }
        // parkIdle runs before the role. Dropping idle lets operate-tower
        // and operate-spawn run the same tick a fight starts.
        if (creepThreatWake(this)) {
            delete heap.idle;
            delete heap.idleSet;
            return 0;
        }
        if (this.pos.isExit && this.pos.isExit()) {
            delete heap.idleSet;
            return 0;
        }
        if (this.memory && this.memory.moveBlocked === Game.time) {
            return heap.idle;
        }
        if (heap._idleParkTick === Game.time) {
            this.say(_.sample([ICONS.wait23, ICONS.wait21, ICONS.wait19, ICONS.wait17, ICONS.wait13, ICONS.wait11, ICONS.wait7, ICONS.wait10, ICONS.wait3, ICONS.wait1]), true);
            return heap.idle;
        }
        heap._idleParkTick = Game.time;

        if (this.stepOffPowerSpawn()) {
            return heap.idle;
        }

        const repark = creepShouldRepark(this);
        if (!heap.idleSet || repark) {
            let shelter = 'none';
            try {
                shelter = this.parkOnOwnedRampart() || 'none';
            } catch (e) {
                shelter = 'none';
            }
            if (shelter === 'move') return heap.idle;
            if (shelter === 'stay') {
                if (!repark) heap.idleSet = true;
            } else if (this.parkOffBunkerTraffic && this.parkOffBunkerTraffic(true)) {
                return heap.idle;
            } else if (this.pos.checkForRoad && this.pos.checkForRoad()) {
                const dir = findYieldDirection(this, null, {improve: true});
                if (dir) {
                    this.move(dir);
                    markMoveBlocked(this);
                    return heap.idle;
                }
                heap.idleSet = true;
            } else {
                heap.idleSet = true;
            }
            // A tight tick may have skipped the tile build, so no shelter was
            // searched. Do not latch idleSet; retry the shelter on a later tick.
            if (shelter === 'none' && shelterCpuTight()) delete heap.idleSet;
        }

        this.say(_.sample([ICONS.wait23, ICONS.wait21, ICONS.wait19, ICONS.wait17, ICONS.wait13, ICONS.wait11, ICONS.wait7, ICONS.wait10, ICONS.wait3, ICONS.wait1]), true);
        return heap.idle;
    },
    set: function (val) {
        const heap = powerIdleState(this);
        if (!val) {
            delete heap.idle;
            delete heap.idleSet;
        } else heap.idle = val;
    }
});

Object.defineProperty(PowerCreep.prototype, 'ops', {
    get: function () {
        if (!this._ops) {
            this._ops = this.store[RESOURCE_OPS];
        }
        return this._ops;
    },
    enumerable: false,
    configurable: true
});

Object.defineProperty(PowerCreep.prototype, 'isFull', {
    get: function () {
        if (!this._isFull) {
            this._isFull = _.sum(this.store) >= this.store.getCapacity() * 0.95;
        }
        return this._isFull;
    },
    enumerable: false,
    configurable: true
});

/**
 * Go to room hub
 * @param destination
 * @returns {*|boolean|boolean|void|string}
 */
PowerCreep.prototype.hasActiveBodyparts = function () {
    return false;
};

PowerCreep.prototype.getActiveBodyparts = function () {
    return 0;
};

PowerCreep.prototype.goToHub = function (destination) {
    let hub = new RoomPosition(25, 25, destination);
    if (this.pos.getRangeTo(hub) <= 15) return this.idleFor(10);
    return this.shibMove(hub, {range: 15})
};

/**
 * Idle for x ticks
 * @param ticks
 */
PowerCreep.prototype.idleFor = function (ticks = 0) {
    if (ticks > 0) {
        this.idle = Game.time + ticks;
        clearShibMove(this);
        const heap = powerIdleState(this);
        delete heap.idleSet;
    } else {
        this.idle = 0;
    }
};

if (typeof Creep !== 'undefined' && Creep.prototype.parkOffBunkerTraffic) {
    PowerCreep.prototype.parkOffBunkerTraffic = Creep.prototype.parkOffBunkerTraffic;
}

function creepThreatWake(creep) {
    try {
        const room = creep.room;
        if (!room || typeof INTEL === 'undefined' || !INTEL) return false;
        const intel = INTEL[room.name];
        return !!(intel && (intel.threatLevel || 0) >= 2);
    } catch (e) {
        return false;
    }
}

function creepShouldRepark(creep) {
    try {
        const room = creep.room;
        if (!room) return false;
        if (creep.hitsMax && creep.hits < creep.hitsMax * 0.5) return true;
        if (typeof INTEL === 'undefined' || !INTEL) return false;
        const intel = INTEL[room.name];
        return !!(intel && (intel.threatLevel || 0) >= 2);
    } catch (e) {
        return false;
    }
}

function posKey(x, y) {
    return x + ',' + y;
}

function markList(list, into) {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
        const obj = list[i];
        if (obj && obj.pos) into[posKey(obj.pos.x, obj.pos.y)] = 1;
    }
}

function shelterHub(room) {
    if (room.hub && room.hub.x != null) return room.hub;
    if (room.storage && room.storage.pos) return room.storage.pos;
    if (room.terminal && room.terminal.pos) return room.terminal.pos;
    const spawns = room.spawns;
    if (spawns && spawns.length && spawns[0] && spawns[0].pos) return spawns[0].pos;
    return null;
}

function nearSpawnApron(room, x, y) {
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        const spawn = spawns[i];
        if (!spawn || !spawn.pos) continue;
        const dx = spawn.pos.x > x ? spawn.pos.x - x : x - spawn.pos.x;
        const dy = spawn.pos.y > y ? spawn.pos.y - y : y - spawn.pos.y;
        if ((dx > dy ? dx : dy) <= 2) return true;
    }
    return false;
}

// Below this much headroom a full tile rebuild is not started or continued.
// The check is re-run while scanning ramparts, so one park cannot time out the tick.
const SHELTER_BUILD_MIN_CPU = 40;

function shelterCpuTight() {
    const limit = (Game.cpu && Game.cpu.tickLimit) || 500;
    return limit - Game.cpu.getUsed() < SHELTER_BUILD_MIN_CPU;
}

// Room objects are rebuilt every tick, so the tile cache lives in this
// module-level map (global heap) keyed by room name. That is what lets the
// TTL and the tight-tick fallback work across ticks.
// Only complete scans are stored here; a tight tick never publishes a partial list.
const shelterCache = Object.create(null);

/**
 * Tile list for a room. One complete build per room per tick, even if the
 * TTL was zeroed. A tight tick reuses the last complete list and never
 * publishes a partial scan.
 */
function shelterTiles(room) {
    const hit = shelterCache[room.name];
    if (hit && hit.built === Game.time) return hit.tiles;
    if (hit && hit.until > Game.time) return hit.tiles;
    if (shelterCpuTight()) return hit ? hit.tiles : [];
    const tiles = buildShelterTiles(room);
    if (!tiles) return hit ? hit.tiles : [];
    shelterCache[room.name] = {
        tiles: tiles,
        built: Game.time,
        until: Game.time + SHELTER_TILE_TTL,
    };
    return tiles;
}

function buildShelterTiles(room) {
    // Do not start the structure-list walk on a tight tick; the caller reuses the last complete list.
    if (shelterCpuTight()) return null;
    const blocked = Object.create(null);
    const roads = Object.create(null);
    const walls = Object.create(null);
    markList(room.spawns, blocked);
    markList(room.extensions, blocked);
    markList(room.links, blocked);
    markList(room.towers, blocked);
    markList(room.labs, blocked);
    markList(room.observer ? [room.observer] : null, blocked);
    markList(room.nuker ? [room.nuker] : null, blocked);
    markList(room.factory ? [room.factory] : null, blocked);
    markList(room.powerSpawn ? [room.powerSpawn] : null, blocked);
    if (room.storage) blocked[posKey(room.storage.pos.x, room.storage.pos.y)] = 1;
    if (room.terminal) blocked[posKey(room.terminal.pos.x, room.terminal.pos.y)] = 1;
    markList(room.constructedWalls, walls);
    markList(room.roads, roads);
    const hub = shelterHub(room);
    const ramparts = room.ramparts || [];
    const tiles = [];
    for (let i = 0; i < ramparts.length; i++) {
        if ((i & 15) === 0 && shelterCpuTight()) return null;
        const rampart = ramparts[i];
        if (!rampart || !rampart.pos || !(rampart.hits > 0)) continue;
        try {
            if (!rampart.my) continue;
        } catch (e) {
            continue;
        }
        const x = rampart.pos.x;
        const y = rampart.pos.y;
        const key = posKey(x, y);
        let wallLine = false;
        for (let dy = -1; dy <= 1 && !wallLine; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!dx && !dy) continue;
                if (walls[posKey(x + dx, y + dy)]) {
                    wallLine = true;
                    break;
                }
            }
        }
        const hubBlock = !!(hub && Math.max(Math.abs(hub.x - x), Math.abs(hub.y - y)) <= 1);
        tiles.push({
            id: rampart.id,
            x: x,
            y: y,
            hits: rampart.hits,
            blocked: !!blocked[key],
            edge: x <= 2 || y <= 2 || x >= 47 || y >= 47,
            wallLine: wallLine,
            sealLine: wallLine,
            road: !!roads[key],
            apron: nearSpawnApron(room, x, y),
            hubBlock: hubBlock,
        });
    }
    return tiles;
}

function occupiedKeys(room, selfId) {
    const keys = Object.create(null);
    const add = (list) => {
        if (!list) return;
        for (let i = 0; i < list.length; i++) {
            const creep = list[i];
            if (!creep || !creep.pos || creep.id === selfId) continue;
            keys[posKey(creep.pos.x, creep.pos.y)] = 1;
        }
    };
    try {
        add(room.creeps);
        add(room.powerCreeps);
    } catch (e) { /* stand anyway */ }
    return keys;
}

function hostileSpots(room) {
    const list = room.hostileCreeps || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (hostile && hostile.pos) out.push({x: hostile.pos.x, y: hostile.pos.y});
    }
    return out;
}

function shelterGoal(room, selfId) {
    const tiles = shelterTiles(room);
    if (!tiles.length) return null;
    const occ = occupiedKeys(room, selfId);
    const list = [];
    for (let i = 0; i < tiles.length; i++) {
        const tile = tiles[i];
        if (occ[posKey(tile.x, tile.y)]) {
            list.push({
                id: tile.id, x: tile.x, y: tile.y, hits: tile.hits, blocked: true,
            });
        } else {
            list.push(tile);
        }
    }
    return pickOperatorRampart(list, hostileSpots(room));
}

/**
 * Remove tiles whose rampart is gone. Reuses the cached list, no new walk.
 */
function dropDeadShelterTiles(room) {
    const hit = shelterCache[room.name];
    if (!hit || !hit.tiles) return;
    const kept = [];
    for (let i = 0; i < hit.tiles.length; i++) {
        const tile = hit.tiles[i];
        if (tile && Game.getObjectById(tile.id)) kept.push(tile);
    }
    hit.tiles = kept;
}

/**
 * Idle, threatened, and damaged operators stand on an owned rampart.
 * Interior tiles beat the wall line. Roads, the spawn apron, and the hub
 * lose when another rampart is free. Returns 'move', 'stay', or 'none'.
 */
PowerCreep.prototype.parkOnOwnedRampart = function () {
    try {
        const room = this.room;
        if (!room || !room.controller || !room.controller.my || !this.pos) return 'none';
        let goal = shelterGoal(room, this.id);
        if (goal && typeof Game.getObjectById === 'function' && !Game.getObjectById(goal.id)) {
            dropDeadShelterTiles(room);
            goal = shelterGoal(room, this.id);
        }
        if (!goal) return 'none';
        if (this.pos.x === goal.x && this.pos.y === goal.y) return 'stay';
        if (this.fatigue > 0) return 'move';
        const opts = {range: 0};
        try {
            const intel = typeof INTEL !== 'undefined' && INTEL && INTEL[room.name];
            if ((intel && (intel.threatLevel || 0) >= 2) || (room.hostileCreeps && room.hostileCreeps.length)) {
                opts.avoidHostiles = true;
            }
        } catch (e) { /* walk without the hostile cost */ }
        this.shibMove(new RoomPosition(goal.x, goal.y, room.name), opts);
        return 'move';
    } catch (e) {
        return 'none';
    }
};

/**
 * Spawned operators land on the power spawn. Step off so the tile can spawn
 * again and hub/lab techs can fill it.
 */
PowerCreep.prototype.stepOffPowerSpawn = function () {
    const spawn = this.room && this.room.powerSpawn;
    if (!spawn || !this.pos.isEqualTo(spawn.pos)) return false;
    const dir = findYieldDirection(this, this.pos);
    if (dir) {
        this.move(dir);
        markMoveBlocked(this);
    } else {
        this.moveRandom();
    }
    return true;
};

/**
 * Move randomly
 */
PowerCreep.prototype.moveRandom = function () {
    const startIndex = Math.floor(Math.random() * 8);
    for (let i = 0; i < 8; i++) {
        const direction = ((startIndex + i) % 8) + 1;
        const pos = this.pos.getAdjacentPosition(direction);
        if (!pos || !isTileWalkable(pos, this.id)) continue;
        this.move(direction);
        return true;
    }
    return false;
};

/**
 * Handle border checks
 * @returns {*|boolean}
 */
PowerCreep.prototype.borderCheck = function () {
    const {x, y} = this.pos;
    if (x !== 0 && y !== 0 && x !== 49 && y !== 49) {
        this.memory.borderCountDown = undefined;
        return false;
    }
    if (this.memory.borderCountDown) this.memory.borderCountDown++; else this.memory.borderCountDown = 1;
    if (this.memory.borderCountDown < 5 && getShibMove(this)) return false;

    clearShibMove(this);
    this.memory.moveBlocked = Game.time;

    if (x === 0 && y === 0) this.move(BOTTOM_RIGHT);
    else if (x === 0 && y === 49) this.move(TOP_RIGHT);
    else if (x === 49 && y === 0) this.move(BOTTOM_LEFT);
    else if (x === 49 && y === 49) this.move(TOP_LEFT);
    else {
        let options;
        if (x === 49) options = [LEFT, TOP_LEFT, BOTTOM_LEFT];
        else if (x === 0) options = [RIGHT, TOP_RIGHT, BOTTOM_RIGHT];
        else if (y === 0) options = [BOTTOM, BOTTOM_LEFT, BOTTOM_RIGHT];
        else options = [TOP, TOP_LEFT, TOP_RIGHT];
        this.move(_.sample(options));
    }
    return true;
};

/**
 * Handle nuke fleeing
 * @returns {boolean}
 */
PowerCreep.prototype.fleeNukeRoom = function () {
    this.say('NUKE!', true);
    if (this.memory.fleeNukeTime <= Game.time) {
        this.memory.fleeNukeTime = undefined;
        this.memory.fleeNukeRoom = undefined;
        return false;
    }
    if (this.memory.fleeTo && this.room.name !== this.memory.fleeTo) this.shibMove(new RoomPosition(25, 25, this.memory.fleeTo), {range: 23}); else if (this.room.name !== this.memory.fleeTo) this.idleFor(this.memory.fleeNukeTime - Game.time);
    if (!this.memory.fleeTo) {
        const safe = MY_ROOMS.filter(r => {
            const room = Game.rooms[r];
            return room && !room.nukes.length;
        });
        if (safe.length) this.memory.fleeTo = _.sample(safe);
    }
};
