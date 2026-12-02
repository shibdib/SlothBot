/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const lowPower = require('module.lowPower');
const {
    towerFillFloor, closestTowerUnder, lowestTowerUnder, TOWER_FILL_URGENT, roomTowerThreat,
    colonyControllerPadDump, resolveColonyWarehouse, shouldPreferControllerPad, spawnEnergyHungry,
} = require('spawnFlow');

class RoleShuttle {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        const t0 = Game.cpu.getUsed();
        this.housekeeping();
        if (lowPower.workerShouldIdle(this.idleView())) {
            this.creep.idleFor(10);
            return;
        }
        let tag;
        if (this.creep.store[RESOURCE_ENERGY]) {
            this.hauling();
            tag = 'st.dl';
        } else {
            this.pickup();
            tag = 'st.pk';
        }
        if (typeof noteHot === 'function') {
            const spent = Game.cpu.getUsed() - t0;
            if (spent >= 6) noteHot(tag, this.room.name, spent);
        }
    }

    housekeeping() {
        this.creep.say(ICONS.haul, true);
        if (this.creep.store[RESOURCE_ENERGY]) this.creep.opportunisticFill();
    }

    hauling() {
        // If we're somehow outside of the colony room, path back in
        if (this.room.name !== this.creep.memory.colony) {
            return this.creep.shibMove(new RoomPosition(25, 25, this.creep.memory.colony), {range: 23});
        }

        // Half-empty (or any gap while under attack) beats the controller pad.
        if (this.deliverTower(this.roomUnderTowerThreat() ? towerFillFloor(this.room) : TOWER_FILL_URGENT)) return;

        const warehouse = resolveColonyWarehouse(this.room);
        const pad = colonyControllerPadDump(this.room);
        const preferPad = !!(pad && shouldPreferControllerPad(this.room, warehouse));

        // Spawn/extensions before pad or warehouse. Empty storage is famine for
        // the spawn even if energyState 0 is "below target" rather than empty.
        if (spawnEnergyHungry(this.room) && this.creep.haulerDelivery()) return;

        if (preferPad) {
            const result = this.creep.transfer(pad, RESOURCE_ENERGY);
            if (result === OK || result === ERR_NOT_IN_RANGE) {
                if (result === ERR_NOT_IN_RANGE) this.creep.shibMove(pad);
                return;
            }
        }

        // Near-full towers still beat a storage dump.
        if (!this.roomUnderTowerThreat() && this.deliverTower(towerFillFloor(this.room))) return;

        if (warehouse && !lowPower.isOn(this.room)) {
            for (const resourceType in this.creep.store) {
                const result = this.creep.transfer(warehouse, resourceType);
                if (result === OK) break;
                if (result === ERR_NOT_IN_RANGE) {
                    this.creep.shibMove(warehouse);
                    break;
                }
            }
            return;
        }

        if (!this.creep.haulerDelivery()) {
            this.creep.idleFor(this.creep.room.level);
        }
    }

    resolveAssignedContainer() {
        if (!this.creep.memory.assignment) return undefined;
        const source = Game.getObjectById(this.creep.memory.assignment);
        if (!source) return undefined;
        if (source.memory.container) {
            const pad = Game.getObjectById(source.memory.container);
            if (pad) return pad;
            source.memory.container = undefined;
        }
        return global.resolveSourceContainer(source, this.room);
    }

    findContainerOverflowDrop(container) {
        if (!container) return undefined;
        let best;
        const track = (resource) => {
            if (!resource || resource.resourceType !== RESOURCE_ENERGY || resource.amount <= 0) return;
            if (!best || resource.amount > best.amount) best = resource;
        };

        for (const resource of container.pos.lookFor(LOOK_RESOURCES)) track(resource);

        for (const resource of this.room.droppedEnergy) {
            if (resource.pos.getRangeTo(container.pos) <= 1) track(resource);
        }

        return best;
    }

    roomUnderTowerThreat() {
        return roomTowerThreat(this.room);
    }

    idleView() {
        const creep = this.creep;
        const room = this.room;
        if (!lowPower.isOn(room)) return {lowPower: false};
        const energy = (creep.store && creep.store[RESOURCE_ENERGY]) || 0;
        const used = creep.store ? creep.store.getUsedCapacity() : 0;
        return {
            lowPower: lowPower.isOn(room),
            towerLow: !!(room && closestTowerUnder(creep.pos, room, towerFillFloor(room))),
            spawnHungry: !!(room && spawnEnergyHungry(room)),
            carriedOther: used > energy,
            job: !!(creep.memory && (creep.memory.safeModeJob || creep.memory.breachLoad)),
        };
    }

    deliverTower(floor) {
        if (!(this.creep.store[RESOURCE_ENERGY] > 0) || !this.room.controller || !this.room.controller.my) return false;
        const tower = closestTowerUnder(this.creep.pos, this.room, floor);
        if (!tower) return false;
        const result = this.creep.transfer(tower, RESOURCE_ENERGY);
        if (result === ERR_NOT_IN_RANGE) this.creep.shibMove(tower);
        return result === OK || result === ERR_NOT_IN_RANGE;
    }

    pickup() {
        const container = this.resolveAssignedContainer();

        if (this.creep.memory.energyDestination) {
            const dest = Game.getObjectById(this.creep.memory.energyDestination);
            if (dest && isAssignedPadPickup(dest, container) && this.creep.withdrawResource()) return;
            this.creep.memory.energyDestination = undefined;
        }

        // Attack, or a tower under half: pull storage instead of waiting on the source pad.
        if (shuttleShouldRefillTowers(this.room)) {
            const result = this.creep.withdraw(this.room.storage, RESOURCE_ENERGY);
            if (result === ERR_NOT_IN_RANGE) this.creep.shibMove(this.room.storage);
            return;
        }

        const overflow = this.findContainerOverflowDrop(container);
        if (overflow) {
            this.creep.memory.energyDestination = overflow.id;
            this.creep.withdrawResource();
            return;
        }

        if (container && container.store[RESOURCE_ENERGY] > 0) {
            this.creep.memory.energyDestination = container.id;
            this.creep.withdrawResource();
            return;
        }

        // Assigned pad is empty. Do not locateEnergy — that claims hub/controller
        // links and walks them onto the bunker with a leftover path, so they
        // never idle and look "leaving" (unbumpable).
        this.waitIdle();
    }

    waitIdle() {
        this.creep.memory.energyDestination = undefined;
        this.creep.idleFor(Math.max(5, this.creep.room.level || 1));
    }
}

function isAssignedPadPickup(dest, container) {
    if (!dest || !container) return false;
    if (dest.id === container.id) return true;
    if (dest.resourceType === RESOURCE_ENERGY && dest.pos && dest.pos.getRangeTo(container) <= 1) return true;
    return false;
}

function shuttleShouldRefillTowers(room) {
    if (!room || !room.storage || !(room.storage.store[RESOURCE_ENERGY] > 0)) return false;
    const floor = roomTowerThreat(room) ? towerFillFloor(room) : TOWER_FILL_URGENT;
    return !!lowestTowerUnder(room, floor);
}

profiler.registerClass(RoleShuttle, 'Shuttle');
module.exports = RoleShuttle;