/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");

class RoleHauler {
    constructor(creep) {
        this.creep = creep;
        this.performRoleActions();
    }

    performRoleActions() {
        const t0 = Game.cpu.getUsed();
        this.housekeeping()
        let tag;
        if (this.creep.store.getUsedCapacity() > this.creep.store.getCapacity() * 0.2) {
            this.deliverResource();
            tag = 'ha.dl';
        } else {
            this.findResource();
            tag = 'ha.pk';
        }
        if (typeof noteHot === 'function') {
            const spent = Game.cpu.getUsed() - t0;
            if (spent >= 6) noteHot(tag, this.creep.room.name, spent);
        }
    }

    housekeeping() {
        this.creep.say(ICONS.haul, true);
        if (this.creep.store[RESOURCE_ENERGY]
            && this.creep.room.energyAvailable < this.creep.room.energyCapacityAvailable) {
            this.creep.opportunisticFill();
        }
    }

    deliverResource() {
        if (!this.creep.haulerDelivery() && this.creep.store.getUsedCapacity() > 0) {
            this.creep.idleFor(5);
        }
    }

    findResource() {
        if (this.creep.locateEnergy()) {
            this.creep.withdrawResource()
        } else {
            this.creep.idleFor(5);
        }
    }
}

profiler.registerClass(RoleHauler, 'Hauler');
module.exports = RoleHauler;
