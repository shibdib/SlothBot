/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {skGuardBlocksWork, civilianShouldFlee} = require("remoteMining");

class RoleCommodityMiner {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        if (this.housekeeping()) return;
        const carried = this.creep.store.getUsedCapacity();
        if (!this.creep.memory.deposit && this.room.name !== this.creep.memory.destination && !carried) {
            this.travelToDeposit();
        } else if (this.creep.memory.deposit && !this.creep.isFull && this.creep.ticksToLive > this.creep.memory.tickCutoff) {
            this.harvest();
        } else if (carried) {
            this.creep.memory.deposit = undefined;
            this.returnResource();
        } else {
            this.findDeposit();
        }
    }

    housekeeping() {
        // Boosting
        if (this.creep.tryToBoost()) return true;

        if (civilianShouldFlee(this.creep)) {
            this.creep.fleeHome(true);
            return true;
        }

        // SK Safety - Throttled
        if ((this.room.memory.sk || (INTEL[this.room.name] && INTEL[this.room.name].sk)) && this.creep.skSafety()) return true;

        if (!this.creep.store.getUsedCapacity()) {
            const dest = this.creep.memory.destination;
            if (dest && skGuardBlocksWork(this.creep.memory.colony, dest)) {
                if (this.room.name === this.creep.memory.colony) {
                    this.creep.idleFor(10);
                    return true;
                }
                this.creep.fleeHome(true);
                return true;
            }
        }

        // A creep with no destination cannot compute distances or be assigned work.
        // Recycle it before any room math touches destination (getRoomLinearDistance throws on undefined).
        if (!this.creep.memory.destination) {
            this.creep.recycleCreep();
            return true;
        }

        // Set dropoff, resolved from the destination so the value does not depend on the current room
        this.creep.memory.closestRoom = this.creep.memory.closestRoom || findClosestOwnedRoom(this.creep.memory.destination, false, 4) || this.creep.memory.colony;

        // Set tick cutoff. Without a resolvable dropoff room there is no distance to measure, so retire the creep first.
        if (!this.creep.memory.tickCutoff) {
            if (!this.creep.memory.closestRoom) {
                this.creep.recycleCreep();
                return true;
            }
            this.creep.memory.tickCutoff = (Game.map.getRoomLinearDistance(this.creep.memory.closestRoom, this.creep.memory.destination) + 3) * 50;
        }

        // Old age and work/carry part check. One retire rule: deliver a carried load, otherwise recycle.
        // The cutoff is inclusive. A creep with cargo but no active CARRY waits for the cutoff instead of being recycled early.
        const retireCargo = this.creep.store.getUsedCapacity();
        if (this.creep.ticksToLive <= this.creep.memory.tickCutoff || !this.creep.hasActiveBodyparts(WORK) || (!retireCargo && !this.creep.hasActiveBodyparts(CARRY))) {
            if (retireCargo && this.creep.hasActiveBodyparts(CARRY)) {
                this.creep.memory.deposit = undefined;
                this.returnResource();
                return true;
            }
            this.creep.recycleCreep();
            return true;
        }

        // Colony-local SK / sector-center mining does not use auxiliaryTargets.
        const localMineral = this.creep.memory.other && this.creep.memory.other.localMineral;
        if (localMineral) {
            const colony = this.creep.memory.colony;
            const skRoom = this.creep.memory.other.skRoom || this.creep.memory.destination;
            const targets = colony && ROOM_REMOTE_TARGETS[colony];
            // Empty targets after a global reset are a cache miss, not a drop.
            if (targets && targets.length) {
                let listed = false;
                for (let i = 0; i < targets.length; i++) {
                    if (targets[i] && targets[i].room === skRoom) {
                        listed = true;
                        break;
                    }
                }
                if (!listed) {
                    this.creep.recycleCreep();
                    return true;
                }
            }
        } else if (!Memory.auxiliaryTargets[this.creep.memory.destination]) {
            this.creep.recycleCreep();
            return true;
        }
    }

    travelToDeposit() {
        const destination = Game.getObjectById(this.creep.memory.deposit) || new RoomPosition(25, 25, this.creep.memory.destination);
        return this.creep.shibMove(destination, {range: 1});
    }

    harvest() {
        let deposit = Game.getObjectById(this.creep.memory.deposit);
        // Clear the deposit if needed
        if (!deposit || (!deposit.depositType && !deposit.mineralAmount)) return this.creep.memory.deposit = undefined;
        // Refresh the operation
        const aux = Memory.auxiliaryTargets[this.creep.memory.destination];
        if (aux && (!aux.tick || aux.tick + 10 < Game.time)) aux.tick = Game.time;
        switch (this.creep.harvest(deposit)) {
            case OK:
                if (!this.creep.memory.other) this.creep.memory.other = {};
                this.creep.memory.other.stationary = true;
                break;
            case ERR_NOT_IN_RANGE:
                this.creep.shibMove(deposit);
                break;
            case ERR_NOT_ENOUGH_RESOURCES:
                this.creep.memory.deposit = undefined;
                break;
            case ERR_NOT_FOUND:
                if (deposit.mineralType) {
                    const {tryCreateConstructionSite} = require('planUtils');
                    tryCreateConstructionSite(deposit.pos, STRUCTURE_EXTRACTOR);
                } else {
                    this.creep.memory.deposit = undefined;
                }
                break;
            case ERR_TIRED:
                // Cap the sleep to a short interval so the creep re-checks the deposit regularly; still bounded by the TTL.
                if (this.creep.pos.isNearTo(deposit)) this.creep.idleFor(Math.min(deposit.cooldown, 10, Math.max(0, this.creep.ticksToLive - this.creep.memory.tickCutoff)));
        }
    }

    returnResource() {
        if (this.creep.memory.other) this.creep.memory.other.stationary = undefined;
        this.creep.memory.closestRoom = this.creep.memory.closestRoom || findClosestOwnedRoom(this.creep.memory.destination, false, 4) || this.creep.memory.colony;
        if (this.room.name !== this.creep.memory.closestRoom) {
            return this.creep.shibMove(new RoomPosition(25, 25, this.creep.memory.closestRoom), {range: 23});
        }
        const colony = this.creep.memory.colony;
        const deliver = this.room.terminal || this.room.storage;
        // No delivery target here: fall back to the colony room's delivery target.
        if (!deliver) {
            if (colony && colony !== this.room.name) {
                this.creep.memory.closestRoom = colony;
                return this.creep.shibMove(new RoomPosition(25, 25, colony), {range: 23});
            }
            return;
        }
        for (let resourceType in this.creep.store) {
            switch (this.creep.transfer(deliver, resourceType)) {
                case OK:
                    this.creep.memory.hauling = undefined;
                    break;
                case ERR_NOT_IN_RANGE:
                    this.creep.shibMove(deliver);
                    break;
                case ERR_FULL:
                    // Target is full: retry delivery from the colony room instead.
                    if (colony && colony !== this.room.name) this.creep.memory.closestRoom = colony;
                    break;
            }
        }
    }

    findDeposit() {
        const deposits = this.room.deposits || [];
        let deposit = null;
        for (let i = 0; i < deposits.length; i++) {
            const d = deposits[i];
            if (d && (d.depositType || d.mineralAmount)) {
                deposit = d;
                break;
            }
        }
        // If no deposits check for a mineral in rooms without a controller (SK / sector center).
        if (!deposit && this.room.mineral && this.room.mineral.mineralAmount && !this.room.controller) {
            deposit = this.room.mineral;
            if (deposit) {
                return this.creep.memory.deposit = deposit.id;
            }
        } else if (!deposit) {
            const localMineral = this.creep.memory.other && this.creep.memory.other.localMineral;
            if (!localMineral) {
                if (INTEL[this.creep.memory.destination]) INTEL[this.creep.memory.destination].commodity = undefined;
                Memory.auxiliaryTargets[this.creep.memory.destination] = undefined;
            }
            this.creep.recycleCreep();
            return this.creep.memory.deposit = undefined;
        } else {
            // Choose a random deposit
            return this.creep.memory.deposit = deposit.id;
        }
    }
}

profiler.registerClass(RoleCommodityMiner, 'CommodityMiner');
module.exports = RoleCommodityMiner;
