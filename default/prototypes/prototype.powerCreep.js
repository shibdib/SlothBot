/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const {getShibMove, clearShibMove} = require('pathUtils');
const {findYieldDirection, markMoveBlocked} = require('pathTraffic');

/**
 * Set the unit to idle-mode until recall tick
 *
 * @type {int}
 */
function powerIdleState(creep) {
    const heap = global.creepHeap ? global.creepHeap(creep.name) : {};
    if (creep.memory && creep.memory.idle !== undefined) {
        heap.idle = creep.memory.idle;
        delete creep.memory.idle;
    }
    return heap;
}

const POWER_RENEW_WAKE_TTL = 2000;

Object.defineProperty(PowerCreep.prototype, "idle", {
    configurable: true,
    get: function () {
        const heap = powerIdleState(this);
        if (this.ticksToLive && this.ticksToLive <= POWER_RENEW_WAKE_TTL) {
            delete heap.idle;
            return 0;
        }
        if (heap.idle === undefined) return 0;
        if (heap.idle <= Game.time) {
            delete heap.idle;
            return 0;
        }
        this.say(_.sample([ICONS.wait23, ICONS.wait21, ICONS.wait19, ICONS.wait17, ICONS.wait13, ICONS.wait11, ICONS.wait7, ICONS.wait10, ICONS.wait3, ICONS.wait1]), true);
        if (this.memory && this.memory.moveBlocked === Game.time) {
            return heap.idle;
        }
        if (this.stepOffPowerSpawn()) {
            return heap.idle;
        } else if (this.pos.checkForRoad()) {
            const dir = findYieldDirection(this, this.pos);
            if (dir) {
                this.move(dir);
                markMoveBlocked(this);
            } else {
                this.moveRandom();
            }
            return heap.idle;
        } else if (global.roomMySpawns) {
            const spawns = global.roomMySpawns(this.room);
            const closestSpawn = spawns.length ? this.pos.findClosestByRange(spawns) : null;
            if (closestSpawn && this.pos.getRangeTo(closestSpawn) === 1) {
                this.moveRandom();
            }
            return heap.idle;
        } else if (this.room.spawns && this.room.spawns.length &&
            this.pos.getRangeTo(this.pos.findClosestByRange(this.room.spawns)) === 1) {
            this.moveRandom();
            return heap.idle;
        } else {
            return heap.idle;
        }
    },
    set: function (val) {
        const heap = powerIdleState(this);
        if (!val) delete heap.idle;
        else heap.idle = val;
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
    } else {
        this.idle = 0;
    }
};

/**
 * Spawned operators land on the power spawn. Step off so the tile can spawn
 * again and hub/lab techs can fill it.
 */
PowerCreep.prototype.stepOffPowerSpawn = function () {
    const spawn = this.room && this.room.powerSpawn;
    if (!spawn || !this.pos.isEqualTo(spawn.pos)) return false;
    this.moveRandom();
    return true;
};

/**
 * Move randomly
 */
PowerCreep.prototype.moveRandom = function () {
    let start = Math.ceil(Math.random() * 8);
    let direction = 0;
    for (let i = start; i < start + 8; i++) {
        direction = ((i - 1) % 8) + 1;
        let pos = this.pos.getAdjacentPosition(direction);
        if (!pos || pos.isExit() || pos.checkForWall() || pos.checkForObstacleStructure() || pos.checkForCreep()) {
            continue;
        }
        break;
    }
    this.move(direction);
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