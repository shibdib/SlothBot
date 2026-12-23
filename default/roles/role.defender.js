/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const homeDefense = require('module.homeDefense');
const {assistStillNeeded, ASSIST_UNSEEN_TICKS} = require('module.threatDecay');

// Recycle refunds remaining life, so an idle defender goes back once the room has been quiet this long.
const DEFENDER_QUIET_RECYCLE = 300;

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
        // An active order is demand even when a duty below returns early.
        // Clear both holds so finishing the order starts a full quiet window.
        if (this.creep.memory.operation) {
            delete this.creep.memory.surplusSince;
            delete this.creep.memory.quietSince;
        }
        if (this.picketDuty()) return;
        if (this.standDownHome()) return;
        if (this.travelToAssist()) return;
        if (this.ramboFinished()) return;
        if (this.creep.memory.operation === 'picket' && !this.creep.memory.picket) {
            const intel = typeof INTEL !== 'undefined' ? INTEL[this.room.name] : null;
            if (!intel || !intel.threatLevel) {
                // Drop the assist order and let recycleWhenQuiet decide after a quiet window.
                // Demand was present while picketed, so the quiet hold must restart
                // from now, not from any timestamp left over from before the picket.
                this.creep.memory.operation = undefined;
                if (typeof this.creep.clearSurplusHold === 'function') this.creep.clearSurplusHold();
                else if (this.creep.memory.quietSince) delete this.creep.memory.quietSince;
            }
        }
        if (this.recycleWhenQuiet()) return;
        // Stationing is inside fightFromRampart / findDefensivePosition. A
        // defender's rampart is scored by threat, not by which one is closest.
        if (!this.creep.handleMilitaryCreep() && this.creep.findDefensivePosition(this.creep)) this.creep.idleFor(5);
    }

    // Recycle refunds remaining life. A neighbor blip must not park a 3490-energy
    // body for 1500 ticks, so an idle defender goes back after a quiet window.
    recycleWhenQuiet() {
        const creep = this.creep;
        if (creep.memory.operation) {
            // Demand is back: reset the quiet hold so it must run continuously
            // for DEFENDER_QUIET_RECYCLE ticks after the operation clears.
            if (typeof creep.clearSurplusHold === 'function') creep.clearSurplusHold();
            else {
                delete creep.memory.surplusSince;
                delete creep.memory.quietSince;
            }
            return false;
        }
        const intel = typeof INTEL !== 'undefined' ? INTEL[this.room.name] : null;
        const hold = (this.room.memory && this.room.memory.defenseCooldown || 0) > Game.time;
        let neighbor = false;
        try {
            neighbor = !!require('spawnEssential').neighborDefenseThreat(this.room);
        } catch (e) {
            // Fail safe: keep the defender if the neighbor check is unavailable.
            neighbor = true;
        }
        const busy = (intel && intel.threatLevel) || (this.room.hostileCreeps && this.room.hostileCreeps.length) || hold || neighbor;
        if (busy) {
            delete creep.memory.quietSince;
            return false;
        }
        if (creep.memory.quietSince === undefined) creep.memory.quietSince = Game.time;
        if (creep.ticksToLive > 100 && Game.time - creep.memory.quietSince < DEFENDER_QUIET_RECYCLE) return false;
        creep.recycleCreep();
        return true;
    }

    travelToAssist() {
        // A recalled creep walks home every tick until it is inside its colony.
        if (this.creep.memory.recall) return this.recallHome();
        const dest = this.creep.memory.destination;
        const op = this.creep.memory.operation;
        if (!dest || dest === this.room.name || (op !== 'rambo' && op !== 'nodeGuard')) return false;
        const destRoom = Game.rooms[dest];
        const intel = typeof INTEL !== 'undefined' ? INTEL[dest] : null;
        if (!destRoom && !intel) {
            // No visibility and no intel: nothing to assist, so do not walk blind.
            // Drop the order and let recycleWhenQuiet decide after a quiet window.
            console.log('defender', this.creep.name, 'assist dest=' + dest + ' reason=no-visibility-or-intel');
            this.creep.memory.operation = undefined;
            this.creep.memory.destination = undefined;
            return false;
        }
        // A visible room with no hostiles ends the assist now. The decay tail only
        // holds a room we cannot see, where the line is the only evidence left.
        const threatened = assistStillNeeded(destRoom, intel, Game.time, 3, ASSIST_UNSEEN_TICKS);
        if (!threatened) {
            console.log('defender', this.creep.name, 'assist dest=' + dest + ' reason=not-threatened');
            // Keep operation and destination while recalling so the creep still reads as an
            // assist creep (rambo counts stay accurate). recallHome clears them once home.
            this.creep.memory.recall = true;
            return this.recallHome();
        }
        this.creep.shibMove(new RoomPosition(25, 25, dest), {range: 22});
        return true;
    }

    recallHome() {
        const home = this.creep.memory.colony;
        if (!home) {
            this.clearRecall();
            this.creep.recycleCreep();
            return true;
        }
        if (this.room.name === home) {
            // Home: clear the recall and fall through to recycleWhenQuiet / normal defense.
            this.clearRecall();
            return false;
        }
        this.creep.shibMove(new RoomPosition(25, 25, home), {range: 22});
        return true;
    }

    clearRecall() {
        this.creep.memory.recall = undefined;
        this.creep.memory.operation = undefined;
        this.creep.memory.destination = undefined;
    }

    standDownHome() {
        if (!this.creep.memory.standDown) return false;
        const home = this.creep.memory.colony;
        if (!home) {
            this.creep.memory.standDown = undefined;
            this.creep.recycleCreep();
            return true;
        }
        if (this.room.name === home) {
            // Back home: fall through to recycleWhenQuiet / normal defense.
            this.creep.memory.standDown = undefined;
            return false;
        }
        this.creep.shibMove(new RoomPosition(25, 25, home), {range: 22});
        return true;
    }

    ramboFinished() {
        const op = this.creep.memory.operation;
        if (op !== 'rambo' && op !== 'nodeGuard') return false;
        if (this.room.name !== this.creep.memory.destination) return false;
        const intel = typeof INTEL !== 'undefined' ? INTEL[this.room.name] : null;
        if (assistStillNeeded(this.room, intel, Game.time, 3, ASSIST_UNSEEN_TICKS)) return false;
        // Drop the order and let recycleWhenQuiet decide after a quiet window.
        this.creep.memory.operation = undefined;
        return false;
    }

    picketDuty() {
        const order = this.picketOrder();
        if (!order) return false;
        if (order.home && this.homeBreached(order.home)) {
            delete this.creep.memory.picket;
            if (this.room.name !== order.home) {
                this.creep.shibMove(new RoomPosition(order.hx || 25, order.hy || 25, order.home), {range: 2});
                return true;
            }
            return false;
        }
        if (this.creep.hits < this.creep.hitsMax * 0.65 && order.home) {
            this.selfHeal();
            this.creep.shibMove(new RoomPosition(order.hx, order.hy, order.home), {range: 0});
            return true;
        }
        const decision = homeDefense.picketOrder(this.selfSummary(), this.visibleCampers(order), order);
        if (!decision || decision.action === 'clear') {
            delete this.creep.memory.picket;
            return false;
        }
        this.selfHeal();
        if (decision.action === 'hold') {
            const hold = new RoomPosition(decision.x, decision.y, decision.room || order.home);
            if (!this.creep.pos.isEqualTo(hold)) this.creep.shibMove(hold, {range: 0});
            this.shootNear(order);
            return true;
        }
        const roomName = decision.room || order.room;
        const spot = new RoomPosition(decision.x, decision.y, roomName);
        if (this.creep.room.name !== roomName || this.creep.pos.getRangeTo(spot) > decision.range) {
            this.creep.shibMove(spot, {range: decision.range || 3});
        }
        this.shootId(decision.id);
        return true;
    }

    picketOrder() {
        let order = this.creep.memory.picket;
        if (order && order.until && order.until < Game.time) order = null;
        if (!order && this.creep.memory.operation === 'picket') {
            const homeName = this.creep.memory.colony || (order && order.home);
            const home = homeName && Game.rooms[homeName];
            if (!home && this.creep.memory.colony) {
                order = null;
            } else if (home && home.memory && home.memory._picketOrder) {
                order = home.memory._picketOrder;
            }
        }
        if (!order || (order.until && order.until < Game.time)) {
            if (this.creep.memory.picket) delete this.creep.memory.picket;
            return null;
        }
        this.creep.memory.picket = order;
        return order;
    }

    homeBreached(roomName) {
        const room = Game.rooms[roomName];
        if (!room || !room.hostileCreeps) return false;
        for (let i = 0; i < room.hostileCreeps.length; i++) {
            const hostile = room.hostileCreeps[i];
            if (!hostile || !hostile.pos) continue;
            const x = hostile.pos.x;
            const y = hostile.pos.y;
            if (x === 0 || x === 49 || y === 0 || y === 49) continue;
            if (!hostile.hasActiveBodyparts) continue;
            if (hostile.hasActiveBodyparts(ATTACK) || hostile.hasActiveBodyparts(RANGED_ATTACK) || hostile.hasActiveBodyparts(WORK)) {
                return true;
            }
        }
        return false;
    }

    visibleCampers(order) {
        const out = [];
        const names = [];
        if (order.home) names.push(order.home);
        if (order.room && order.room !== order.home) names.push(order.room);
        for (let n = 0; n < names.length; n++) {
            const room = Game.rooms[names[n]];
            if (!room || !room.hostileCreeps) continue;
            for (let i = 0; i < room.hostileCreeps.length; i++) {
                const hostile = room.hostileCreeps[i];
                if (!hostile || !hostile.pos) continue;
                const x = hostile.pos.x;
                const y = hostile.pos.y;
                const exit = x === 0 || x === 49 || y === 0 || y === 49;
                const outside = room.name !== order.home;
                const onTheirEdge = x <= 2 || x >= 47 || y <= 2 || y >= 47;
                if (outside && !onTheirEdge) continue;
                if (!exit && !outside) continue;
                const threat = homeDefense.combatThreat({id: hostile.id, x, y, room: room.name, parts: hostile.body});
                out.push({
                    id: hostile.id,
                    room: room.name,
                    x, y,
                    outside,
                    exitX: order.x,
                    exitY: order.y,
                    attack: threat.attack,
                    ranged: threat.ranged,
                    heal: threat.heal,
                    work: threat.work,
                    boosted: threat.boosted,
                    power: threat.dps + threat.dismantle + threat.healPower,
                });
            }
        }
        return out;
    }

    selfSummary() {
        const threat = homeDefense.combatThreat({parts: this.creep.body});
        return {
            id: this.creep.id,
            x: this.creep.pos.x,
            y: this.creep.pos.y,
            room: this.room.name,
            attack: threat.attack,
            ranged: threat.ranged,
            heal: threat.heal,
            power: threat.dps + threat.healPower,
        };
    }

    selfHeal() {
        if (this.creep.hits < this.creep.hitsMax && this.creep.hasActiveBodyparts(HEAL)) this.creep.heal(this.creep);
    }

    shootNear(order) {
        if (!this.creep.hasActiveBodyparts(RANGED_ATTACK) && !this.creep.hasActiveBodyparts(ATTACK)) return;
        const id = order && order.id;
        this.shootId(id);
    }

    shootId(id) {
        if (!id || !Game.getObjectById) return;
        const target = Game.getObjectById(id);
        if (!target || !target.pos) return;
        const range = this.creep.pos.roomName === target.pos.roomName ? this.creep.pos.getRangeTo(target) : Infinity;
        if (range <= 3 && this.creep.hasActiveBodyparts(RANGED_ATTACK)) this.creep.rangedAttack(target);
        if (range <= 1 && this.creep.hasActiveBodyparts(ATTACK)) this.creep.attack(target);
    }

    recycleUnderSafeMode() {
        const creep = this.creep;
        // Only the safe-mode surplus timer is cleared here; quietSince is
        // recycleWhenQuiet's timer and must keep accumulating in parallel.
        const clearHold = () => {
            if (creep.memory && creep.memory.surplusSince) delete creep.memory.surplusSince;
        };
        const sm = this.room.controller && this.room.controller.safeMode;
        if (!(sm > 750)) {
            clearHold();
            return false;
        }
        const mine = this.room.myCreeps || [];
        const defenders = [];
        for (let i = 0; i < mine.length; i++) {
            const c = mine[i];
            if (c.memory && c.memory.role === 'defender') defenders.push(c);
        }
        if (defenders.length <= 1) {
            clearHold();
            return false;
        }
        let keep = defenders[0];
        for (let i = 1; i < defenders.length; i++) {
            const c = defenders[i];
            if (c.ticksToLive > keep.ticksToLive || (c.ticksToLive === keep.ticksToLive && c.name < keep.name)) keep = c;
        }
        if (creep.id === keep.id) {
            clearHold();
            return false;
        }
        // One rule for demand-driven recycles: a surplus defender is recycled
        // only after the surplus holds continuously for DEFENDER_QUIET_RECYCLE
        // ticks. Until then it stays on duty instead of dying at the spawn
        // with most of its life left. Near death, recycle at once for the refund.
        if (creep.ticksToLive > 100) {
            if (typeof creep.surplusHoldElapsed === 'function') {
                if (!creep.surplusHoldElapsed(DEFENDER_QUIET_RECYCLE)) return false;
            } else if (creep.memory) {
                if (!creep.memory.surplusSince) creep.memory.surplusSince = Game.time;
                if (Game.time - creep.memory.surplusSince < DEFENDER_QUIET_RECYCLE) return false;
                delete creep.memory.surplusSince;
            }
        }
        creep.recycleCreep();
        return true;
    }
}

profiler.registerClass(RoleDefender, 'Defender');
module.exports = RoleDefender;
