/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const lowPower = require('module.lowPower');
const {towerFillFloor, closestTowerUnder, spawnEnergyHungry} = require('spawnFlow');
const {roomHaulerBurstCount, burstTenderRole} = require('spawnHub');
const RoleLabTech = require('role.labTech');
// Stateless public-say gate (Memory.sayDebug only). Fall back to a no-op if a
// stubbed harness cannot resolve publicSay, so loading a role never throws.
let publicStatusSay;
try {
    publicStatusSay = require('publicSay');
} catch (e) {
    publicStatusSay = function () {};
}

const templePolicy = require('temple');

// Same-tick "no energy" share for owned-room locateEnergy misses.
// Claims only grow within a tick, so a hauler with at least as much free
// capacity as one that already found nothing would also find nothing.
let noEnergyTick = -1;
const noEnergyFloor = Object.create(null);

function resetNoEnergyShare() {
    if (noEnergyTick === Game.time) return;
    noEnergyTick = Game.time;
    for (const k in noEnergyFloor) delete noEnergyFloor[k];
}

function knownNoEnergy(room, free) {
    if (!room || typeof free !== 'number') return false;
    resetNoEnergyShare();
    const floor = noEnergyFloor[room.name];
    return floor !== undefined && free >= floor;
}

function noteNoEnergy(room, free) {
    if (!room || typeof free !== 'number') return;
    resetNoEnergyShare();
    const prev = noEnergyFloor[room.name];
    if (prev === undefined || free < prev) noEnergyFloor[room.name] = free;
}

// BEGIN haulerAwayFromColony
function haulerAwayFromColony(roomName, memory) {
    return !!(memory && memory.colony && roomName && roomName !== memory.colony &&
        !memory.safeModeJob && !memory.breachLoad && !memory.destination);
}
// END haulerAwayFromColony

// BEGIN haulerShouldWalkToHub
function haulerShouldWalkToHub(range) {
    return range > 8;
}
// END haulerShouldWalkToHub

// One myCreeps walk per room per tick. Each hauler used to rebuild this list.
function roomBurstHaulerSnapshot(room) {
    if (room._burstHaulerTick === Game.time && room._burstHaulerSnap) {
        return room._burstHaulerSnap;
    }
    const haulers = [];
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.memory && c.memory.role === 'hauler') haulers.push(c);
    }
    let burst = false;
    try {
        burst = roomHaulerBurstCount(room) > 1;
    } catch (e) {
        burst = false;
    }
    const snap = {haulers: haulers, burst: burst};
    room._burstHaulerTick = Game.time;
    room._burstHaulerSnap = snap;
    return snap;
}

// hau5728 (TTL 6) withdrew 867 from a tombstone and died holding 950 beside
// the E43S9 spawn: a load picked up this late is a load lost.
const HAULER_PICKUP_MIN_TTL = 30;

// A burst tender is recycled only after its surplus holds this long.
const HAULER_SURPLUS_HOLD = 300;

function haulerTooOldToPickup(creep) {
    return !!(creep && typeof creep.ticksToLive === 'number'
        && creep.ticksToLive < HAULER_PICKUP_MIN_TTL
        && creep.store && !creep.store.getUsedCapacity());
}

class RoleHauler {
    constructor(creep) {
        this.creep = creep;
        this.performRoleActions();
    }

    performRoleActions() {
        const t0 = Game.cpu.getUsed();
        this.housekeeping()
        // A colony hauler stranded in a remote room cannot deliver or locate
        // energy there (both only look at creep.room). Walk it home instead.
        if (haulerAwayFromColony(this.creep.room.name, this.creep.memory)) {
            const colony = this.creep.memory.colony;
            delete this.creep.memory.energyDestination;
            // A lab duty is tied to the room it was planned in; drop it so it
            // does not stay pinned while the hauler walks home.
            if (this.creep.memory.labDuty) this.creep.memory.labDuty = undefined;
            const colonyRoom = Game.rooms[colony];
            if (colonyRoom && colonyRoom.storage) {
                this.creep.shibMove(colonyRoom.storage, {range: 1});
            } else {
                this.creep.shibMove(new RoomPosition(25, 25, colony), {range: 22});
            }
            return;
        }
        // The newer body is the tender. Once the bank catches up it
        // recycles instead of idling beside the veteran for a full life.
        // A temple hauler is the room's dedicated tender: never burst-recycled,
        // and it runs its own storage/terminal -> upgrader pad loop.
        const temple = templePolicy.isTempleRoom(this.creep.room);
        if (!temple && this.retireBurstTender()) return;
        if (temple && this.runTempleLoop()) return;
        // Towers and an empty spawn still get this creep. A full room does
        // not spend it scanning pads to pack more energy into storage.
        if (lowPower.workerShouldIdle(this.idleView())) {
            if (this.creep.store.getUsedCapacity() > 0) {
                this.deliverResource();
                return;
            }
            this.idleNoWork();
            return;
        }
        if (this.runLabDuty()) return;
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
        publicStatusSay(this.creep, ICONS.haul);
        if (this.creep.store[RESOURCE_ENERGY]
            && this.creep.room.energyAvailable < this.creep.room.energyCapacityAvailable) {
            this.creep.opportunisticFill();
        }
    }

    deliverResource() {
        if (this.creep.memory.energyDestination) delete this.creep.memory.energyDestination;
        if (!this.creep.haulerDelivery() && this.creep.store.getUsedCapacity() > 0) {
            this.idleNoWork();
        }
    }

    idleView() {
        const creep = this.creep;
        const room = creep.room;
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

    findResource() {
        const creep = this.creep;
        const room = creep.room;
        // Too close to death to carry a new load anywhere. Not a room miss, so
        // it skips noteNoEnergy and leaves the pile for the next hauler.
        if (haulerTooOldToPickup(creep)) {
            if (creep.memory.energyDestination) delete creep.memory.energyDestination;
            this.idleNoWork();
            return;
        }
        // Owned rooms only: locateEnergy has side effects (hostile loot
        // destroy) elsewhere. The final pick is claim-weighted, so it is
        // not shared — only a search that found nothing is.
        const shareable = !!(room && room.controller && room.controller.my
            && !creep.memory.energyDestination);
        const free = creep.store.getFreeCapacity();
        // A shared miss is just a cheaper answer to the same search: it
        // skips locateEnergy, never the outcome. Found -> withdraw; not
        // found (fresh or shared) -> the one idle exit below.
        const found = !(shareable && knownNoEnergy(room, free)) && creep.locateEnergy();
        if (found) {
            creep.withdrawResource();
            return;
        }
        if (shareable) noteNoEnergy(room, free);
        this.idleNoWork();
    }

    // The one owner of "this hauler has nothing to do this tick". Every
    // no-work path calls this; none calls parkIdle() directly, so a new early
    // return cannot add another park site.
    idleNoWork() {
        return this.parkIdle();
    }

    // Empty, or loaded with nowhere to stand: off the exit, then off-road
    // near the hub. Never sit on an exit or a road chokepoint. An empty
    // hauler that found no energy idles where it stands instead.
    parkIdle() {
        const creep = this.creep;
        const pos = creep.pos;
        if (pos && pos.isExit && pos.isExit()) {
            return creep.idleFor(5);
        }
        const room = creep.room;
        const hub = room && (room.hub
            || (room.storage && room.storage.pos)
            || (room.terminal && room.terminal.pos)
            || (room.spawns && room.spawns[0] && room.spawns[0].pos));
        const range = hub && pos && pos.getRangeTo ? pos.getRangeTo(hub) : 0;
        // Walking an empty hauler to the hub only re-runs the same empty
        // search on arrival. A loaded hauler still needs a spot near the hub.
        if (hub && haulerShouldWalkToHub(range) && creep.store.getUsedCapacity() > 0) {
            creep.shibMove(hub, {range: 4, offRoad: true});
            return true;
        }
        return creep.idleFor(5);
    }

    // Lab-side duties moved off labTech (power feed, factory, ghodium, cleanup,
    // overflow, ally energy). Hauled through here, not haulerDelivery, so
    // non-energy loads are not dumped into storage.
    runLabDuty() {
        const creep = this.creep;
        const room = creep.room;
        if (!room) return false;
        let duty = creep.memory.labDuty;
        if (duty && !this.labDutyLive(duty)) {
            creep.memory.labDuty = undefined;
            duty = undefined;
        }
        if (!duty) {
            if (creep.store.getUsedCapacity() > 0) return false;
            if (this.emergencyEnergyNeed(room)) return false;
            const planned = RoleLabTech.planHaulerDuty(room, creep);
            if (!planned) return false;
            duty = creep.memory.labDuty = {
                withdrawTarget: planned.withdrawTarget,
                deliveryTarget: planned.deliveryTarget,
                resource: planned.resource,
                amount: planned.amount,
                pickedUp: false,
            };
            RoleLabTech.noteEdCount('dutyHauler');
        }
        return this.stepLabDuty(duty);
    }

    emergencyEnergyNeed(room) {
        return !!(closestTowerUnder(this.creep.pos, room, towerFillFloor(room)) || spawnEnergyHungry(room));
    }

    labDutyLive(duty) {
        const dest = Game.getObjectById(duty.deliveryTarget);
        if (!dest || !dest.store) return false;
        if (duty.pickedUp) return (this.creep.store[duty.resource] || 0) > 0;
        const src = Game.getObjectById(duty.withdrawTarget);
        if (!src) return false;
        if (!src.store) return (src.amount || 0) > 0;
        return (src.store[duty.resource] || 0) > 0;
    }

    stepLabDuty(duty) {
        const creep = this.creep;
        if (!duty.pickedUp) {
            const src = Game.getObjectById(duty.withdrawTarget);
            if (!src) {
                creep.memory.labDuty = undefined;
                return false;
            }
            if (!creep.pos.isNearTo(src)) {
                creep.shibMove(src);
                return true;
            }
            const free = creep.store.getFreeCapacity(duty.resource);
            const have = src.store ? (src.store[duty.resource] || 0) : (src.amount || 0);
            const amount = Math.min(duty.amount || have, free, have);
            if (!(amount > 0)) {
                creep.memory.labDuty = undefined;
                return false;
            }
            const result = src.store ? creep.withdraw(src, duty.resource, amount) : creep.pickup(src);
            if (result !== OK) {
                creep.memory.labDuty = undefined;
                return false;
            }
            duty.pickedUp = true;
            return true;
        }
        const dest = Game.getObjectById(duty.deliveryTarget);
        if (!dest || !dest.store) {
            creep.memory.labDuty = undefined;
            return false;
        }
        if (!creep.pos.isNearTo(dest)) {
            creep.shibMove(dest);
            return true;
        }
        const carried = creep.store[duty.resource] || 0;
        const amount = Math.min(carried, dest.store.getFreeCapacity(duty.resource) || 0);
        if (amount > 0) creep.transfer(dest, duty.resource, amount);
        creep.memory.labDuty = undefined;
        return true;
    }

    // Temple loop: storage/terminal energy to the controller pad (container or
    // link). Returns false to fall through to the generic path for tower/spawn
    // emergencies, loaded non-energy cargo, or a room with no pad at all.
    // A pad that exists but is full idles instead of scanning for remote energy.
    // Temple haulers are never burst-recycled (see performRoleActions): this
    // loop is the room's only tender for the controller pad.
    runTempleLoop() {
        const creep = this.creep;
        const room = creep.room;
        if (this.emergencyEnergyNeed(room)) return false;
        const pads = templePolicy.templeFeedPads(room);
        if (!pads.length) return false;
        let pad = null;
        for (let i = 0; i < pads.length; i++) {
            if ((pads[i].store.getFreeCapacity(RESOURCE_ENERGY) || 0) > 0) {
                pad = pads[i];
                break;
            }
        }
        const carried = creep.store[RESOURCE_ENERGY] || 0;
        if (carried > 0) {
            const target = pad || pads[0];
            if (!creep.pos.isNearTo(target)) {
                creep.shibMove(target, {range: 1});
                return true;
            }
            if (!pad) {
                this.idleNoWork();
                return true;
            }
            creep.transfer(pad, RESOURCE_ENERGY);
            return true;
        }
        if (creep.store.getUsedCapacity() > 0) return false;
        if (!pad || haulerTooOldToPickup(creep)) {
            this.idleNoWork();
            return true;
        }
        const source = templePolicy.templeEnergySource(room);
        if (!source) {
            this.idleNoWork();
            return true;
        }
        if (!creep.pos.isNearTo(source)) {
            creep.shibMove(source, {range: 1});
            return true;
        }
        // Take only what the pad can still accept, so the load is not left
        // stranded in the hauler when the pad is nearly full.
        const amount = Math.min(
            creep.store.getFreeCapacity(RESOURCE_ENERGY),
            source.store[RESOURCE_ENERGY] || 0,
            pad.store.getFreeCapacity(RESOURCE_ENERGY));
        creep.withdraw(source, RESOURCE_ENERGY, amount);
        return true;
    }

    retireBurstTender() {
        const creep = this.creep;
        const room = creep.room;
        if (!creep.memory || creep.spawning || !room) return false;
        // One rule: a demand-driven recycle needs the surplus to hold
        // continuously for HAULER_SURPLUS_HOLD ticks. Reset on returned demand.
        const clearHold = () => {
            if (typeof creep.clearSurplusHold === 'function') creep.clearSurplusHold();
            if (creep.memory) {
                delete creep.memory.surplusSince;
                delete creep.memory.quietSince;
            }
        };
        if (creep.memory.colony && room.name !== creep.memory.colony) {
            clearHold();
            return false;
        }
        const snap = roomBurstHaulerSnapshot(room);
        const duty = burstTenderRole(creep, snap.haulers, snap.burst);
        if (duty === 'keep') {
            if (creep.memory.tender) delete creep.memory.tender;
            clearHold();
            return false;
        }
        creep.memory.tender = 1;
        if (duty !== 'retire') {
            // Burst (or any non-retire duty): demand is back, reset the hold.
            clearHold();
            return false;
        }
        // Keep working while the surplus holds. Recycle only after the timer runs out.
        // Real creeps always carry the shared hold helper (prototype.creep.js).
        // A bare stand-in without it has no hold timer and recycles at once.
        if (typeof creep.surplusHoldElapsed === 'function'
            && !creep.surplusHoldElapsed(HAULER_SURPLUS_HOLD)) return false;
        if (typeof creep.recycleCreep === 'function') creep.recycleCreep();
        return true;
    }
}

profiler.registerClass(RoleHauler, 'Hauler');
module.exports = RoleHauler;
module.exports.haulerAwayFromColony = haulerAwayFromColony;
module.exports.haulerShouldWalkToHub = haulerShouldWalkToHub;
module.exports.knownNoEnergy = knownNoEnergy;
module.exports.noteNoEnergy = noteNoEnergy;
module.exports.roomBurstHaulerSnapshot = roomBurstHaulerSnapshot;
module.exports.haulerTooOldToPickup = haulerTooOldToPickup;
