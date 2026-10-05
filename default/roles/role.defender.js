/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");

class RoleDefender {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        if (this.housekeeping()) return;
        this.defenseActions();
    }

    housekeeping() {
        if (this.recycleUnderSafeMode()) return true;
        const sm = this.room.controller && this.room.controller.safeMode;
        if (sm > 750) return false;
        if (this.creep.tryToBoost()) return true;
    }

    defenseActions() {
        if (!INTEL[this.room.name].threatLevel && this.creep.ticksToLive <= 100) return this.creep.recycleCreep();
        if (!this.creep.handleMilitaryCreep() && this.creep.findDefensivePosition(this.creep)) this.creep.idleFor(5);
    }

    recycleUnderSafeMode() {
        const sm = this.room.controller && this.room.controller.safeMode;
        if (!(sm > 750)) return false;
        const mine = this.room.myCreeps || [];
        const defenders = [];
        for (let i = 0; i < mine.length; i++) {
            const c = mine[i];
            if (c.memory && c.memory.role === 'defender') defenders.push(c);
        }
        if (defenders.length <= 1) return false;
        let keep = defenders[0];
        for (let i = 1; i < defenders.length; i++) {
            const c = defenders[i];
            if (c.ticksToLive > keep.ticksToLive || (c.ticksToLive === keep.ticksToLive && c.name < keep.name)) keep = c;
        }
        if (this.creep.id === keep.id) return false;
        this.creep.recycleCreep();
        return true;
    }
}

profiler.registerClass(RoleDefender, 'Defender');
module.exports = RoleDefender;
