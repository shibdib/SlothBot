/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const lowPower = require('module.lowPower');
const {settleWaiter} = require('pathMove');
const {
    towerFillFloor, closestTowerUnder, lowestTowerUnder, TOWER_FILL_URGENT, roomTowerThreat,
    colonyControllerPadDump, resolveColonyWarehouse, shouldPreferControllerPad, spawnEnergyHungry,
} = require('spawnFlow');

// Per-room, per-tick policy memo. Every shuttle in a room asks the same
// warehouse / pad / tower questions on the same tick, and the answers only
// change when the tick changes. One snapshot per room per tick keeps the
// second and later shuttles from walking myCreeps or re-resolving the pad.
// The memo only caches what the helpers return; who gets energy does not change.
let policyTick = -1;
let policyByRoom = Object.create(null);

function roomPolicy(room) {
    if (policyTick !== Game.time) {
        policyTick = Game.time;
        policyByRoom = Object.create(null);
    }
    let memo = policyByRoom[room.name];
    if (!memo) memo = policyByRoom[room.name] = Object.create(null);
    return memo;
}

function memoOnce(memo, key, compute) {
    if (key in memo) return memo[key];
    const value = compute();
    memo[key] = value;
    return value;
}

function policyWarehouse(room) {
    return memoOnce(roomPolicy(room), 'warehouse', () => resolveColonyWarehouse(room));
}

function policyPad(room) {
    return memoOnce(roomPolicy(room), 'pad', () => colonyControllerPadDump(room));
}

// The pad check only runs when a pad exists, same as the inline version.
// Pad and warehouse come from the same per-tick memo, so this adds no extra walk.
function policyPreferPad(room) {
    return memoOnce(roomPolicy(room), 'preferPad', () => {
        const pad = policyPad(room);
        return !!(pad && shouldPreferControllerPad(room, policyWarehouse(room)));
    });
}

function policyHungry(room) {
    return memoOnce(roomPolicy(room), 'hungry', () => spawnEnergyHungry(room));
}

function policyTowerThreat(room) {
    return memoOnce(roomPolicy(room), 'threat', () => roomTowerThreat(room));
}

function policyTowerFloor(room) {
    return memoOnce(roomPolicy(room), 'floor', () => towerFillFloor(room));
}

function policyLowestTowerUnder(room, floor) {
    return memoOnce(roomPolicy(room), 'lowest:' + floor, () => lowestTowerUnder(room, floor));
}

// Ticks a shuttle may sit with no assigned pad before its assignment is cleared
// so the assignment logic can re-pick a container or source.
const NO_PAD_LIMIT = 5;

// Minimum energy a container must hold to be used as a fallback pad.
const FALLBACK_MIN_ENERGY = 100;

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
        if (this.deliverTower(this.roomUnderTowerThreat() ? policyTowerFloor(this.room) : TOWER_FILL_URGENT)) return;

        const warehouse = policyWarehouse(this.room);
        const pad = policyPad(this.room);
        const preferPad = policyPreferPad(this.room);

        // Spawn/extensions before pad or warehouse. Empty storage is famine for
        // the spawn even if energyState 0 is "below target" rather than empty.
        if (policyHungry(this.room) && this.creep.haulerDelivery()) return;

        if (preferPad) {
            const result = this.creep.transfer(pad, RESOURCE_ENERGY);
            if (result === OK || result === ERR_NOT_IN_RANGE) {
                if (result === ERR_NOT_IN_RANGE) this.creep.shibMove(pad);
                return;
            }
        }

        // Near-full towers still beat a storage dump.
        if (!this.roomUnderTowerThreat() && this.deliverTower(policyTowerFloor(this.room))) return;

        if (warehouse && !lowPower.isOn(this.room)) {
            for (const resourceType in this.creep.store) {
                const result = this.creep.transfer(warehouse, resourceType);
                if (result === OK) return;
                if (result === ERR_NOT_IN_RANGE) {
                    this.creep.shibMove(warehouse);
                    return;
                }
            }
            // ERR_FULL or another failure: fall through to explicit delivery or idle.
        }

        // Nothing delivered and nowhere to go: wait in position rather than in place.
        if (!this.creep.haulerDelivery()) {
            this.waitIdle(pad);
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

    findFallbackContainer() {
        const minEnergy = FALLBACK_MIN_ENERGY;
        const containers = this.room.containers;
        if (Array.isArray(containers) && containers.length) {
            let best;
            for (const container of containers) {
                if (!container || !container.store || container.store[RESOURCE_ENERGY] < minEnergy) continue;
                const source = this.adjacentSource(container);
                if (!source) continue;
                if (!best || container.store[RESOURCE_ENERGY] > best.container.store[RESOURCE_ENERGY]) {
                    best = {source: source, container: container};
                }
            }
            return best;
        }
        let best;
        for (const source of this.room.sources || []) {
            const found = source.pos.findInRange(FIND_STRUCTURES, 2, {
                filter: (s) => s.structureType === STRUCTURE_CONTAINER && s.store[RESOURCE_ENERGY] >= minEnergy,
            });
            for (const container of found) {
                if (!best || container.store[RESOURCE_ENERGY] > best.container.store[RESOURCE_ENERGY]) {
                    best = {source: source, container: container};
                }
            }
        }
        return best;
    }

    adjacentSource(container) {
        let best;
        let bestRange = 3;
        for (const source of this.room.sources || []) {
            const range = container.pos.getRangeTo(source.pos);
            if (range <= 2 && range < bestRange) {
                best = source;
                bestRange = range;
            }
        }
        return best;
    }

    roomUnderTowerThreat() {
        return policyTowerThreat(this.room);
    }

    idleView() {
        const creep = this.creep;
        const room = this.room;
        if (!lowPower.isOn(room)) return {lowPower: false};
        const energy = (creep.store && creep.store[RESOURCE_ENERGY]) || 0;
        const used = creep.store ? creep.store.getUsedCapacity() : 0;
        return {
            lowPower: lowPower.isOn(room),
            towerLow: !!(room && closestTowerUnder(creep.pos, room, policyTowerFloor(room))),
            spawnHungry: !!(room && policyHungry(room)),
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

        // No assigned pad (unassigned shuttle, or its source has no container yet):
        // re-pick a room container that holds energy on this tick, before idling.
        if (!container) {
            const early = this.findFallbackContainer();
            if (early) {
                this.creep.memory.assignment = early.source.id;
                this.creep.memory.noPadTicks = 0;
                this.creep.memory.energyDestination = early.container.id;
                this.creep.withdrawResource();
                return;
            }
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

        // Assigned pad is missing or empty: scan the room's containers for one
        // that holds energy and re-point the assignment at its adjacent source.
        // Scanning containers (not the source's range) covers the north/south
        // mismatch where the assigned pad sits on the far side of the source.
        const fallback = this.findFallbackContainer();
        if (fallback) {
            this.creep.memory.assignment = fallback.source.id;
            this.creep.memory.noPadTicks = 0;
            this.creep.memory.energyDestination = fallback.container.id;
            this.creep.withdrawResource();
            return;
        }

        // Assigned pad is missing or empty and no container in the room holds
        // energy. Do not locateEnergy — that claims hub/controller links and
        // walks them onto the bunker with a leftover path, so they never idle
        // and look "leaving" (unbumpable).
        // Only clear the assignment when no container with energy exists; a
        // missing or empty pad for several ticks in a row clears it so it is
        // re-picked (linked source, destroyed pad, etc.).
        this.creep.memory.noPadTicks = (this.creep.memory.noPadTicks || 0) + 1;
        if (this.creep.memory.noPadTicks >= NO_PAD_LIMIT) {
            this.creep.memory.assignment = undefined;
            this.creep.memory.noPadTicks = 0;
        }
        this.waitIdle(container);
    }

    assignedSource() {
        if (!this.creep.memory.assignment) return undefined;
        return Game.getObjectById(this.creep.memory.assignment) || undefined;
    }

    waitIdle(container) {
        this.creep.memory.energyDestination = undefined;
        // Wait adjacent to the pad (or the assigned source if there is no pad),
        // not wherever the creep last stopped.
        const anchor = container || this.assignedSource();
        if (anchor && !this.creep.pos.isNearTo(anchor)) {
            this.creep.shibMove(anchor, {range: 1});
            return;
        }
        // In position: drop the stale walk state so a parked shuttle does not
        // keep an old path/stuck counter while it deliberately waits.
        settleWaiter(this.creep);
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
    const floor = policyTowerThreat(room) ? policyTowerFloor(room) : TOWER_FILL_URGENT;
    return !!policyLowestTowerUnder(room, floor);
}

profiler.registerClass(RoleShuttle, 'Shuttle');
// Harness hooks: constants the regression test asserts against.
RoleShuttle.NO_PAD_LIMIT = NO_PAD_LIMIT;
RoleShuttle.FALLBACK_MIN_ENERGY = FALLBACK_MIN_ENERGY;
module.exports = RoleShuttle;
