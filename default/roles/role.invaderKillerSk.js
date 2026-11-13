/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Ranged follower for an SK invader wave. Adapted from geir role.invaderKillerSk:
 * stick to the keeper guard and shoot. With no guard, fight the wave in place.
 */

const profiler = require("tools.profiler");
const remoteMining = require("remoteMining");

class RoleInvaderKillerSk {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        const dest = this.creep.memory.destination;
        if (!dest) {
            this.creep.recycleCreep();
            return;
        }
        if (this.room.name !== dest) {
            this.creep.memory.arrived = undefined;
            this.healSelf();
            this.creep.shibMove(new RoomPosition(25, 25, dest), {range: 20});
            return;
        }
        if (!this.creep.memory.arrived && !this.creep.memory.skTravel) {
            remoteMining.noteSkArrival(this.creep);
        }
        if (this.playerSquad()) {
            this.healSelf();
            const colony = this.creep.memory.colony;
            if (colony && this.room.name !== colony) {
                this.creep.shibMove(new RoomPosition(25, 25, colony), {range: 15});
            }
            return;
        }
        const guard = this.findGuard(dest);
        if (guard && !this.creep.pos.isNearTo(guard)) {
            this.creep.shibMove(guard, {range: 1});
        }
        this.fight(guard);
        if (!guard && !this.armedInvader()) this.creep.recycleCreep();
    }

    playerSquad() {
        const hostiles = this.room.hostileCreeps || [];
        for (let i = 0; i < hostiles.length; i++) {
            const owner = hostiles[i] && hostiles[i].owner && hostiles[i].owner.username;
            if (owner && owner !== 'Invader' && owner !== 'Source Keeper') return true;
        }
        return false;
    }

    armedInvader() {
        const hostiles = this.room.hostileCreeps || [];
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            const owner = c && c.owner && c.owner.username;
            if (owner !== 'Invader') continue;
            if (c.hasActiveBodyparts(ATTACK) || c.hasActiveBodyparts(RANGED_ATTACK)) return true;
        }
        return false;
    }

    findGuard(dest) {
        const named = this.creep.memory.follow && Game.creeps[this.creep.memory.follow];
        if (named && named.memory && named.memory.role === 'SKAttacker' && named.memory.destination === dest) {
            return named;
        }
        const creeps = this.room.myCreeps || [];
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (!c || !c.my || !c.memory || c.memory.role !== 'SKAttacker') continue;
            if (c.memory.destination !== dest || c.spawning) continue;
            this.creep.memory.follow = c.name;
            return c;
        }
        return null;
    }

    fight(guard) {
        const hostiles = this.room.hostileCreeps || [];
        let target = null;
        let best = Infinity;
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            if (!c || !c.pos) continue;
            const range = this.creep.pos.getRangeTo(c);
            if (range < best) {
                best = range;
                target = c;
            }
        }
        if (target && best <= 3 && this.creep.hasActiveBodyparts(RANGED_ATTACK)) {
            this.creep.rangedAttack(target);
        }
        if (this.creep.hits < this.creep.hitsMax && this.creep.hasActiveBodyparts(HEAL)) {
            this.creep.heal(this.creep);
            return;
        }
        if (guard && guard.hits < guard.hitsMax && this.creep.pos.getRangeTo(guard) <= 1) {
            this.creep.heal(guard);
            return;
        }
        if (guard && guard.hits < guard.hitsMax && this.creep.pos.getRangeTo(guard) <= 3) {
            this.creep.rangedHeal(guard);
        }
    }

    healSelf() {
        if (this.creep.hits < this.creep.hitsMax && this.creep.hasActiveBodyparts(HEAL)) {
            this.creep.heal(this.creep);
        }
    }
}

profiler.registerClass(RoleInvaderKillerSk, 'invaderKillerSk');
module.exports = RoleInvaderKillerSk;
