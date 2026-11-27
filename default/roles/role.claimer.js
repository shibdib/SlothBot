/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");

class RoleClaimer {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        if (this.housekeeping()) {
            return true;
        } else if (!this.creep.memory.destination || this.room.name !== this.creep.memory.destination) {
            if (!this.creep.memory.destination) {
                return this.creep.recycleCreep();
            }
            this.travel();
        } else if (this.creep.memory.operation === 'claimClear') {
            this.claimClear();
        } else {
            this.claimRoom();
        }
    }

    housekeeping() {
        // If you lost your claim part... die
        if (!this.creep.hasActiveBodyparts(CLAIM)) this.creep.suicide();
        if (Game.gcl.level <= MY_ROOMS.length) {
            const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[this.creep.room.name];
            if (aux && aux.type !== 'rebuild') delete Memory.auxiliaryTargets[this.creep.room.name];
            return this.creep.recycleCreep();
        }
    }

    travel() {
        if (!this.creep.memory.destination) {
            this.creep.recycleCreep();
            return;
        }
        this.creep.shibMove(new RoomPosition(25, 25, this.creep.memory.destination), {range: 23});
    }

    claimRoom() {
        if (this.creep.room.controller.owner) {
            // destroy() needs ownership, so clean only once the room is ours.
            if (this.creep.room.controller.my) this.cleanRoom(this.room);
            return this.creep.recycleCreep();
        } else if (!this.creep.memory.signed) {
            switch (this.creep.signController(this.room.controller, _.sample(OWNED_ROOM_SIGNS))) {
                case ERR_NOT_IN_RANGE:
                    this.creep.shibMove(this.room.controller);
                    break;
                case OK:
                    this.creep.memory.signed = true;
            }
        } else {
            switch (this.creep.claimController(this.room.controller)) {
                case ERR_NOT_IN_RANGE:
                    this.creep.shibMove(this.room.controller);
                    break;
                case ERR_BUSY:
                    break;
                case ERR_NOT_FOUND:
                    break;
                case ERR_INVALID_TARGET:
                    break;
                case OK:
                    if (!Memory.auxiliaryTargets) Memory.auxiliaryTargets = {};
                    Memory.auxiliaryTargets[this.room.name] = {
                        tick: Game.time,
                        type: 'rebuild',
                        level: 1,
                        priority: PRIORITIES.priority
                    };
                    Memory.targetRooms[this.room.name] = undefined;
                    this.room.memory.buildersNeeded = true;
                    MY_ROOMS.push(this.room.name);
                    // No destroy here: the room is not ours until next tick, so every
                    // destroy() failed. cleanRoom runs next tick; drones and haulers
                    // drain what it keeps (prototype.creep hostileLootTargets).
                    this.room.memory.hostileLoot = Game.time;
            }
        }
    }

    cleanRoom() {
        // Keep anything still holding resources (storage, terminal, labs, factory,
        // nuker, links, spawns with energy) and every container. E43S9 lost 926k
        // energy and 163k minerals to ruins that decayed before anyone came.
        // Hostile ramparts go, so the kept stores become withdrawable.
        _.filter(this.room.structures, (s) => s.structureType !== STRUCTURE_CONTROLLER
            && s.structureType !== STRUCTURE_ROAD
            && s.structureType !== STRUCTURE_CONTAINER
            && !(s.store && s.store.getUsedCapacity() > 0)).forEach((s) => s.destroy());
        if (this.room.memory) this.room.memory.hostileLoot = this.room.memory.hostileLoot || Game.time;
        _.filter(this.room.constructionSites, (s) => {
            try {
                return s.owner && s.owner.username !== MY_USERNAME;
            } catch (e) {
                return false;
            }
        }).forEach((s) => s.remove());
    }

    claimClear() {
        if (!this.room.controller.owner) {
            switch (this.creep.claimController(this.room.controller)) {
                case ERR_NOT_IN_RANGE:
                    this.creep.shibMove(this.room.controller);
                    break;
                case OK:
                    this.creep.signController(this.creep.room.controller, 'Cleaning provided by SlothBot');
                    const oldClaim = INTEL[this.creep.room.name];
                    delete INTEL[this.creep.room.name];
                    if (global.updateIntelIndex) global.updateIntelIndex(this.creep.room.name, oldClaim, null);
            }
        } else {
            abandonRoom(this.room, false);
            if (Memory.auxiliaryTargets) delete Memory.auxiliaryTargets[this.room.name];
            this.creep.recycleCreep();
        }
    }
}

profiler.registerClass(RoleClaimer, 'Claimer');
module.exports = RoleClaimer;

