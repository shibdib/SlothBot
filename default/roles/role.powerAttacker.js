/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {warehouseAmount} = require('termKeep');
const {powerBankGoneOutcome, powerOpAlive} = require('powerPlan');

const POWER_HIT_BACK = typeof POWER_BANK_HIT_BACK !== 'undefined' ? POWER_BANK_HIT_BACK : 0.5;
const POWER_HAULER_CARRY = 1250;
let readyHealerCache = {tick: -1, counts: null};

class RolePowerAttacker {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        if (this.housekeeping()) return;
        if (this.room.name !== this.creep.memory.destination) {
            this.travel();
        } else {
            this.extractResource();
        }
    }

    housekeeping() {
        this.alignAttackBoosts();
        if (this.creep.tryToBoost()) return true;
        const op = Memory.auxiliaryTargets[this.creep.memory.destination];
        if (!powerOpAlive(op) || op.complete) {
            this.creep.recycleCreep();
            return true;
        }
    }

    alignAttackBoosts() {
        if (this.creep.memory.boostAttempt) return;
        if (!this.creep.memory.misc) this.creep.memory.misc = {};
        const owned = this.room.controller && this.room.controller.my;
        // ATTACK is optional. Never MOVE. Hitback means we only apply ATTACK
        // at a tier the two healers can cover (including their HEAL boost).
        if (owned && powerAttackBoostsAvailable(this.room, this.creep)) {
            this.creep.memory.misc.boosts = [ATTACK];
        } else {
            this.creep.memory.misc.boosts = undefined;
        }
    }

    travel() {
        const dest = this.creep.memory.destination;
        if (!dest) {
            this.creep.recycleCreep();
            return;
        }
        if (this.room.controller && this.room.controller.my &&
            this.creep.ticksToLive > 1200 &&
            readyPowerHealers(dest) < 2) {
            this.creep.idleFor(3);
            return;
        }
        const bankPos = powerBankPos(dest);
        if (bankPos) this.creep.shibMove(bankPos, {range: 1});
        else this.creep.shibMove(new RoomPosition(25, 25, dest), {range: 23});
    }

    extractResource() {
        const dest = this.creep.memory.destination;
        const op = Memory.auxiliaryTargets[dest];
        if (!op) return;

        if (!this.creep.hasActiveBodyparts(ATTACK)) {
            this.creep.recycleCreep();
            return;
        }

        const powerBank = this.creep.memory.powerBank
            ? Game.getObjectById(this.creep.memory.powerBank)
            : _.find(this.room.impassibleStructures, (s) => s.structureType === STRUCTURE_POWER_BANK);

        if (!powerBank) {
            if (powerBankGoneOutcome(roomHasPowerLoot(this.room)) === 'complete') {
                this.finishMining(op);
            } else {
                log.a(`Power bank in ${roomLink(dest)} is gone with no power on the ground — ending op (decayed or looted).`, 'HIGH COMMAND: ');
                delete Memory.auxiliaryTargets[dest];
                global.POWER_DECAYED_OPS = (global.POWER_DECAYED_OPS || 0) + 1;
            }
            this.creep.recycleCreep();
            return;
        }

        this.creep.memory.powerBank = powerBank.id;
        if (!op.space) op.space = 1;

        if (this.nearbyThreat(powerBank)) {
            this.clearStationary();
            this.creep.handleMilitaryCreep(false, true, true, powerBank.pos, 4);
            return;
        }

        if (this.creep.hits < this.creep.hitsMax * 0.25) {
            this.clearStationary();
            return;
        }

        if (!this.creep.pos.isNearTo(powerBank)) {
            this.clearStationary();
            this.creep.shibMove(powerBank, {range: 1});
            return;
        }
        if (!this.healCovered()) {
            this.clearStationary();
            return;
        }

        if (!this.creep.memory.other) this.creep.memory.other = {};
        switch (this.creep.attack(powerBank)) {
            case OK:
                this.creep.memory.other.stationary = true;
                break;
            case ERR_NOT_IN_RANGE:
                this.clearStationary();
                this.creep.shibMove(powerBank, {range: 1});
                break;
        }
    }

    nearbyThreat(powerBank) {
        const hostiles = this.creep.room.hostileCreeps;
        for (let i = 0; i < hostiles.length; i++) {
            const c = hostiles[i];
            if (!c.hasActiveBodyparts(ATTACK) && !c.hasActiveBodyparts(RANGED_ATTACK)) continue;
            if (c.pos.getRangeTo(this.creep) <= 3) return true;
            if (powerBank && c.pos.getRangeTo(powerBank) <= 3) return true;
        }
        return false;
    }

    healCovered() {
        const reflected = (abilityPower(this.creep.body).meleeAttack || 0) * POWER_HIT_BACK;
        if (reflected <= 0) return true;
        let adjacentHeal = 0;
        const creeps = this.room.myCreeps || [];
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (!c.memory || c.memory.role !== 'powerHealer') continue;
            if (c.pos.getRangeTo(this.creep) > 1) continue;
            adjacentHeal += abilityPower(c.body).heal || 0;
        }
        return adjacentHeal >= reflected;
    }

    clearStationary() {
        if (this.creep.memory.other) this.creep.memory.other.stationary = undefined;
    }

    finishMining(op) {
        op.complete = true;
        op.completeTick = Game.time;
        if (!op.haulers) {
            const amount = op.powerAmount || 0;
            op.haulers = Math.max(1, Math.ceil(amount / POWER_HAULER_CARRY));
        }
    }
}

function roomHasPowerLoot(room) {
    const drops = room.droppedResources || [];
    for (let i = 0; i < drops.length; i++) {
        if (drops[i].resourceType === RESOURCE_POWER && drops[i].amount > 0) return true;
    }
    const piles = (room.tombstones || []).concat(room.ruins || []);
    for (let i = 0; i < piles.length; i++) {
        const store = piles[i].store;
        if (store && store[RESOURCE_POWER] > 0) return true;
    }
    return false;
}

function powerBankPos(roomName) {
    const intel = INTEL[roomName];
    if (!intel || intel.powerX == null || intel.powerY == null) return null;
    return new RoomPosition(intel.powerX, intel.powerY, roomName);
}

function powerAttackBoostsAvailable(room, creep) {
    if (typeof findAvailableBoostTier !== 'function' || !BOOST_USE || !BOOST_USE[ATTACK] || !BOOST_USE[HEAL]) {
        return false;
    }
    const attackNeed = (creep.getActiveBodyparts(ATTACK) || 25) * LAB_BOOST_MINERAL;
    const healNeed = 20 * LAB_BOOST_MINERAL * 2;
    const healTier = findAvailableBoostTier(room, HEAL, healNeed);
    if (!healTier) return false;
    const healIdx = BOOST_USE[HEAL].indexOf(healTier);
    if (healIdx < 0) return false;
    const attackTiers = BOOST_USE[ATTACK];
    for (let t = 0; t < attackTiers.length; t++) {
        if (t < healIdx) continue;
        if ((warehouseAmount(room, attackTiers[t]) || 0) >= attackNeed) return true;
    }
    return false;
}

/**
 * Ready power healers per destination, built once per game tick.
 * @returns {Object<string, number>} counts keyed by destination room
 */
function buildReadyHealerCounts() {
    const counts = Object.create(null);
    const list = global.world && Array.isArray(global.world.militaryCreeps)
        ? global.world.militaryCreeps
        : Object.values(Game.creeps);
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || !c.my || !c.memory || c.memory.role !== 'powerHealer') continue;
        if (c.spawning) continue;
        if (!c.memory.boostAttempt && c.memory.misc && c.memory.misc.boosts) continue;
        const d = c.memory.destination;
        counts[d] = (counts[d] || 0) + 1;
    }
    return counts;
}

/**
 * Count ready power healers heading to a destination (cached per tick).
 * @param {string} dest destination room name
 * @returns {number}
 */
function readyPowerHealers(dest) {
    if (readyHealerCache.tick !== Game.time || !readyHealerCache.counts) {
        readyHealerCache = {tick: Game.time, counts: buildReadyHealerCounts()};
    }
    return readyHealerCache.counts[dest] || 0;
}

profiler.registerClass(RolePowerAttacker, 'PowerAttacker');
module.exports = RolePowerAttacker;
module.exports.readyPowerHealers = readyPowerHealers;
module.exports._resetReadyHealerCache = () => {
    readyHealerCache = {tick: -1, counts: null};
};
