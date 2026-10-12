/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const {getShibMove, clearShibMove} = require('pathUtils');
const {findYieldDirection, markMoveBlocked, isTileWalkable} = require('pathTraffic');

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

const POWER_RENEW_WAKE_TTL = 2000;

Object.defineProperty(PowerCreep.prototype, "idle", {
    configurable: true,
    get: function () {
        const heap = powerIdleState(this);
        if (this.ticksToLive && this.ticksToLive <= POWER_RENEW_WAKE_TTL) {
            delete heap.idle;
            delete heap.idleSet;
            return 0;
        }
        if (heap.idle === undefined) return 0;
        if (heap.idle <= Game.time) {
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

        if (!heap.idleSet) {
            if (this.parkOffBunkerTraffic && this.parkOffBunkerTraffic(true)) {
                return heap.idle;
            }
            if (this.pos.checkForRoad && this.pos.checkForRoad()) {
                const dir = findYieldDirection(this, null, {improve: true});
                if (dir) {
                    this.move(dir);
                    markMoveBlocked(this);
                    return heap.idle;
                }
            }
            heap.idleSet = true;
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