/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {getRemoteHarvesterForSource} = require('spawnCounts');
const {
    getMiningRouteRooms,
    skGuardBlocksWork,
    remoteCombatBlocksMining,
    civilianShouldFlee
} = require('remoteMining');
const {travelRouteHops} = require('pathRoute');
const {towerFillFloor, closestTowerUnder} = require('spawnFlow');
const {findYieldDirection, markMoveBlocked} = require('pathTraffic');
const {hasLiveHubManager} = require('spawnHub');

class RoleRemoteHauler {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.store = creep.store; // Cache store reference
        this.memory = creep.memory; // Cache memory reference
        this.performRoleActions();
    }

    performRoleActions() {
        if (this.combatFlee()) return;
        if (this.housekeeping()) return;
        if (shouldDeliver(this.creep)) {
            this.deliverResource();
        } else if (this.memory.operation) {
            this.specialDuty();
        } else {
            this.findResource();
        }
    }

    combatFlee() {
        if (!civilianShouldFlee(this.creep)) return false;
        this.creep.fleeHome(true);
        return true;
    }

    housekeeping() {
        if (this.room.memory.sk || (INTEL[this.room.name] && INTEL[this.room.name].sk)) {
            const carrying = this.store.getUsedCapacity() > 0;
            if (this.creep.skSafety({keepMoving: carrying})) return true;
        }
        const remoteRoom = this.memory.other && this.memory.other.remoteRoom;
        if (remoteRoom && skGuardBlocksWork(this.memory.colony, remoteRoom)) {
            const atColony = this.room.name === this.memory.colony;
            const atPickup = this.room.name === remoteRoom;
            // Empty, or still scooping at the SK/center pad: leave. Cargo already
            // on the road home keeps delivering (shouldDeliver is true off-dest).
            if (!this.store.getUsedCapacity() || atPickup) {
                if (atColony) return waitOffOwnedExit(this.creep);
                this.creep.fleeHome(true);
                return true;
            }
        }
        if (Game.time % 50 === 0 && safemodeGeneration(this.creep)) return true;
        // Recycle if the assigned remote is no longer viable (destination is the colony, not the remote).
        if (Game.time % 30 === 0 && remoteRoom && INTEL[remoteRoom]) {
            const intel = INTEL[remoteRoom];
            const hostile = intel.level || (intel.reservation && intel.reservation !== MY_USERNAME && intel.reservation !== 'Invader');
            const dropped = Memory.avoidRemotes && Memory.avoidRemotes.includes(remoteRoom);
            if (hostile || intel.obstacles || dropped) return this.creep.recycleCreep();
        }
        if (Game.time % 50 === 0 && this.memory.colony && this.memory.other && this.memory.other.source) {
            const targets = ROOM_REMOTE_TARGETS[this.memory.colony];
            const stillAssigned = targets && targets.some(s => s.source === this.memory.other.source);
            if (targets && targets.length && !stillAssigned && !this.store.getUsedCapacity()) {
                // Empty list is a cache miss. A short post-reset list is too —
                // vision re-papers one source before the rest are ingested.
                const postReset = global.isPostResetDangerWindow && global.isPostResetDangerWindow();
                if (!postReset && !getRemoteHarvesterForSource(this.memory.other.source)) {
                    return this.creep.recycleCreep();
                }
            }
        }
        if (!this.memory.exitLinkCheck && this.store.getUsedCapacity() > 0 && this.room.name === this.memory.colony) this.exitLinkCheck();
        if (this.store[RESOURCE_ENERGY]) repairRouteRoad(this.creep);
        this.creep.say(ICONS.haul2, true);
        return false;
    }

    deliverResource() {
        const storeSum = this.store.getUsedCapacity();
        if (!storeSum) {
            this.memory.storageDestination = undefined;
            return;
        }

        const colony = this.memory.colony;
        if (colony && this.room.name !== colony) {
            const remoteRoom = (this.memory.other && this.memory.other.remoteRoom) || this.room.name;
            const route = getMiningRouteRooms(colony, remoteRoom);
            return travelRouteHops(this.creep, colony, route, {range: 23});
        }

        // Early check for non-energy resources in container
        if (storeSum > this.store[RESOURCE_ENERGY] && this.memory.storageDestination) {
            const dest = Game.getObjectById(this.memory.storageDestination);
            if (dest instanceof StructureContainer) {
                this.memory.storageDestination = undefined;
            }
        }

        if (!Game.getObjectById(this.memory.energyDestination)) this.memory.energyDestination = undefined;

        const colonyRoom = Game.rooms[this.memory.colony] || this.room;
        if (this.memory.storageDestination) {
            const cached = Game.getObjectById(this.memory.storageDestination);
            const towerHasMinerals = cached && cached.structureType === STRUCTURE_TOWER
                && this.store.getUsedCapacity() > (this.store[RESOURCE_ENERGY] || 0);
            if (towerHasMinerals || !isRemoteDumpTarget(colonyRoom, cached, this.memory.exitLink)) {
                this.memory.storageDestination = undefined;
            }
        }
        if (!this.memory.storageDestination) dropOff(this.creep);
        let dest = Game.getObjectById(this.memory.storageDestination);
        if (dest && dumpTo(this.creep, dest)) return;
        if (!this.memory.storageDestination) dropOff(this.creep);
        dest = Game.getObjectById(this.memory.storageDestination);
        if (dest) dumpTo(this.creep, dest);
    }

    findResource() {
        vacateHarvestPad(this.creep);
        const other = this.memory.other || (this.memory.other = {});
        const remoteRoom = other.remoteRoom;
        if (remoteRoom && this.room.name !== remoteRoom) {
            if (remoteCombatBlocksMining(remoteRoom)
                || skGuardBlocksWork(this.memory.colony, remoteRoom)) {
                if (this.room.name === this.memory.colony) return waitOffOwnedExit(this.creep);
                this.creep.fleeHome(true);
                return true;
            }
            if (this.pickupColonyDroppedEnergy()) return true;
            const colony = this.memory.colony;
            const route = colony ? getMiningRouteRooms(colony, remoteRoom) : [];
            const pickup = pickupPosFor(other, remoteRoom);
            return travelRouteHops(this.creep, remoteRoom, route, {
                range: pickup ? 1 : 23,
                target: pickup,
            });
        }

        if (this.memory.energyDestination && this.creep.withdrawResource()) {
            return true;
        }

        const container = Game.getObjectById(this.memory.containerID);
        if (container && container.store) {
            stampPickup(other, container.pos);
            return pickupFromAssignedContainer(this.creep, container);
        }

        const harvester = refreshAssignedHarvester(other);
        if (harvester) {
            const pad = Game.getObjectById(harvester.memory.containerID);
            if (pad && pad.store) this.memory.containerID = pad.id;
            const fresh = Game.getObjectById(this.memory.containerID);
            if (fresh && fresh.store && fresh.store[RESOURCE_ENERGY]) {
                this.memory.energyDestination = fresh.id;
                return this.creep.withdrawResource();
            }
            if (harvester.memory.energyId) {
                const resource = Game.getObjectById(harvester.memory.energyId);
                if (resource) {
                    this.memory.energyDestination = resource.id;
                    return this.creep.withdrawResource();
                }
            }
            if (harvester.store[RESOURCE_ENERGY] > 0) {
                this.memory.energyDestination = harvester.id;
                return this.creep.withdrawResource();
            }
        }

        const padPile = pileAtAssignment(this.creep, other, harvester);
        if (padPile) {
            stampPickup(other, padPile.pos);
            this.memory.energyDestination = padPile.id;
            return this.creep.withdrawResource();
        }

        if (other.source) {
            return moveToPickupPad(this.creep, other, harvester);
        }

        if (this.randomLoot()) {
            return this.creep.withdrawResource();
        }

        return false;
    }

    specialDuty() {
        if (this.memory.destination !== this.room.name) {
            const dest = this.memory.destination;
            const colony = this.memory.colony;
            const route = colony ? getMiningRouteRooms(colony, dest) : [];
            return travelRouteHops(this.creep, dest, route, {range: 23});
        }
        this.findResource();
        return this.memory.energyDestination && this.creep.withdrawResource();
    }

    // Empty in colony: only grab a large pile already underfoot / adjacent.
    pickupColonyDroppedEnergy() {
        if (this.room.name !== this.memory.colony) return false;
        if (this.memory.energyDestination && this.creep.withdrawResource()) return true;

        const piles = this.room.droppedEnergy;
        if (!piles || !piles.length) return false;

        const minAmount = 500;
        const pos = this.creep.pos;
        for (let i = 0; i < piles.length; i++) {
            const r = piles[i];
            if (r.amount < minAmount) continue;
            if (pos.getRangeTo(r) > 1) continue;
            this.memory.energyDestination = r.id;
            return this.creep.withdrawResource();
        }
        return false;
    }

    randomLoot() {
        if (this.room.name === this.memory.colony) return false;
        const here = this.room.name;
        if ((INTEL[here] && INTEL[here].sk)
            || (global.isSourceKeeperRoomName && isSourceKeeperRoomName(here))
            || (global.isSectorCenterRoomName && isSectorCenterRoomName(here))) return false;

        const anchor = assignmentAnchor(this.memory.other, this.room);
        if (!anchor) return false;

        const loot = nearestInRange(this.room.droppedResources, anchor, 3);
        if (loot) {
            this.memory.energyDestination = loot.id;
            return true;
        }
        const energy = nearestInRange(this.room.droppedEnergy, anchor, 3, 100);
        if (energy) {
            this.memory.energyDestination = energy.id;
            return true;
        }
        return false;
    }

    exitLinkCheck() {
        this.memory.exitLinkCheck = true;
        const room = this.room;
        const pos = this.creep.pos;
        const storage = room.storage;
        const links = room.links || [];
        let best = null;
        let bestRange = 10;
        for (let i = 0; i < links.length; i++) {
            const l = links[i];
            if (!l || isHarvestDumpLink(room, l)) continue;
            const range = pos.getRangeTo(l);
            if (range > 9) continue;
            if (storage && range >= pos.getRangeTo(storage)) continue;
            if (range < bestRange) {
                bestRange = range;
                best = l;
            }
        }
        if (best) this.memory.exitLink = best.id;
    }
}

function isHarvestDumpLink(room, link) {
    if (!room || !link) return true;
    if (room.memory.hubLink && link.id === room.memory.hubLink) return true;
    if (room.memory.controllerLink && link.id === room.memory.controllerLink) return true;
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const mem = sources[i].memory;
        if (mem && mem.link === link.id) return true;
    }
    return false;
}

function shouldDeliver(creep) {
    const used = creep.store.getUsedCapacity();
    if (!used) return false;
    if (used > (creep.store[RESOURCE_ENERGY] || 0)) return true;
    if (creep.isFull) return true;
    const remoteRoom = creep.memory.other && creep.memory.other.remoteRoom;
    // Off dest (including SK flee): any cargo goes home. Do not scoop in the hallway.
    if (!remoteRoom || creep.room.name !== remoteRoom) return true;
    if (ttlTooLowToWait(creep)) return true;
    // Source empty / no pile: don't sit a regen cycle on a half load.
    return used >= CARRY_CAPACITY && !energyWaitingAtAssignment(creep);
}

function ttlTooLowToWait(creep) {
    const ttl = creep.ticksToLive;
    if (!ttl || ttl === Infinity) return false;
    const colony = creep.memory.colony;
    const remote = creep.memory.other && creep.memory.other.remoteRoom;
    let hops = 1;
    if (colony && remote) {
        hops = Game.map.getRoomLinearDistance(colony, remote) || 1;
        const route = getMiningRouteRooms(colony, remote);
        if (route && route.length) hops = Math.max(hops, route.length);
    }
    return ttl < hops * 50 + 20;
}

function pickupFromAssignedContainer(creep, container) {
    if (container.store && container.store[RESOURCE_ENERGY]) {
        creep.memory.energyDestination = container.id;
        return creep.withdrawResource();
    }
    if (creep.pos.getRangeTo(container) > 1) {
        return creep.shibMove(container, {range: 1});
    }
    const pile = nearestEnergyPile(container.pos, creep.room, 1)
        || energyPileAt(container.pos, creep.room);
    if (pile) {
        creep.memory.energyDestination = pile.id;
        return creep.withdrawResource();
    }
    return false;
}

function refreshAssignedHarvester(other) {
    let harvester = Game.getObjectById(other.harvester);
    if (harvester && !harvester.memory.recycling
        && (!harvester.memory.other || harvester.memory.other.source === other.source)) {
        return harvester;
    }
    harvester = getRemoteHarvesterForSource(other.source);
    other.harvester = harvester ? harvester.id : undefined;
    if (other.harvesterScan) delete other.harvesterScan;
    return harvester;
}

function stampPickup(other, pos) {
    if (!other || !pos) return;
    other.pickupX = pos.x;
    other.pickupY = pos.y;
}

function pickupPosFor(other, remoteRoom) {
    if (!other || !remoteRoom) return undefined;
    if (other.pickupX != null && other.pickupY != null) {
        return new RoomPosition(other.pickupX, other.pickupY, remoteRoom);
    }
    const src = other.source && Game.getObjectById(other.source);
    if (src && src.pos && src.pos.roomName === remoteRoom) return src.pos;
    return undefined;
}

function energyWaitingAtAssignment(creep) {
    const other = creep.memory.other || {};
    const container = Game.getObjectById(creep.memory.containerID);
    if (container && container.store && container.store[RESOURCE_ENERGY] > 0) return true;
    if (container && nearestEnergyPile(container.pos, creep.room, 1)) return true;
    const harvester = Game.getObjectById(other.harvester);
    if (harvester && harvester.store && harvester.store[RESOURCE_ENERGY] > 0) return true;
    const piles = creep.room.droppedEnergy;
    if (piles) {
        const anchor = (container && container.pos) || assignmentAnchor(other, creep.room)
            || (harvester && harvester.pos);
        for (let i = 0; i < piles.length; i++) {
            if (piles[i].amount < 20) continue;
            if (anchor) {
                if (piles[i].pos.getRangeTo(anchor) <= 3) return true;
            } else if (creep.pos.getRangeTo(piles[i]) <= 3) return true;
        }
    }
    return false;
}

function pileAtAssignment(creep, other, harvester) {
    const piles = creep.room.droppedEnergy;
    if (!piles || !piles.length) return null;
    if (harvester && harvester.pos && harvester.pos.roomName === creep.room.name) {
        const hit = nearestInRange(piles, harvester.pos, 1);
        if (hit) return hit;
    }
    const anchor = assignmentAnchor(other, creep.room);
    if (anchor) return nearestInRange(piles, anchor, 1);
    return null;
}

function nearestEnergyPile(pos, room, range) {
    if (!pos || !room) return null;
    const piles = pos.findInRange(FIND_DROPPED_RESOURCES, range, {
        filter: r => r.resourceType === RESOURCE_ENERGY && r.amount > 0,
    });
    if (!piles || !piles.length) return null;
    let best = null;
    let bestR = range + 1;
    for (let i = 0; i < piles.length; i++) {
        const d = pos.getRangeTo(piles[i]);
        if (d < bestR) {
            best = piles[i];
            bestR = d;
        }
    }
    return best;
}

function energyPileAt(pos, room) {
    if (!pos || !room) return null;
    const looks = pos.lookFor(LOOK_RESOURCES);
    for (let i = 0; i < looks.length; i++) {
        if (looks[i].resourceType === RESOURCE_ENERGY && looks[i].amount > 0) return looks[i];
    }
    return null;
}

function assignmentAnchor(other, room) {
    if (!other || !room) return undefined;
    if (other.pickupX != null && other.pickupY != null) {
        return new RoomPosition(other.pickupX, other.pickupY, room.name);
    }
    const src = other.source && Game.getObjectById(other.source);
    if (src && src.pos && src.pos.roomName === room.name) return src.pos;
    return undefined;
}

function nearestInRange(list, anchor, range, minAmount) {
    if (!list || !list.length || !anchor) return null;
    let best = null;
    let bestR = range + 1;
    for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (minAmount && !(r.amount > minAmount)) continue;
        const d = anchor.getRangeTo(r);
        if (d < bestR) {
            best = r;
            bestR = d;
        }
    }
    return best;
}

function harvestPadPos(creep) {
    const container = Game.getObjectById(creep.memory.containerID);
    if (container && container.pos) return container.pos;
    const other = creep.memory.other || {};
    if (other.pickupX != null && other.pickupY != null) {
        const roomName = other.remoteRoom || creep.room.name;
        return new RoomPosition(other.pickupX, other.pickupY, roomName);
    }
    const harvester = other.harvester && Game.getObjectById(other.harvester);
    if (harvester && harvester.memory && harvester.memory.onContainer
        && harvester.room && harvester.room.name === creep.room.name) {
        return harvester.pos;
    }
    return undefined;
}

/** Haulers pick up at range 1. Sitting on the pad blocks the harvester. */
function vacateHarvestPad(creep) {
    if (creep.memory && creep.memory.moveBlocked === Game.time) return false;
    const remote = creep.memory.other && creep.memory.other.remoteRoom;
    if (remote && creep.room.name !== remote) return false;
    const pad = harvestPadPos(creep);
    if (!pad || pad.roomName !== creep.room.name || !creep.pos.isEqualTo(pad)) return false;
    const dir = findYieldDirection(creep, pad);
    if (!dir) return false;
    creep.move(dir);
    markMoveBlocked(creep);
    return true;
}

function moveToPickupPad(creep, other, harvester) {
    const container = Game.getObjectById(creep.memory.containerID);
    if (container) {
        if (creep.pos.isEqualTo(container.pos)) return vacateHarvestPad(creep);
        if (creep.pos.getRangeTo(container) > 1) {
            creep.shibMove(container, {range: 1});
            return true;
        }
        return false;
    }
    // Park at the source/stamped pad. Do not follow a kiting SK miner.
    const park = assignmentAnchor(other, creep.room)
        || (harvester && harvester.memory.onContainer && harvester.pos);
    if (park) {
        if (creep.pos.isEqualTo(park)) return vacateHarvestPad(creep);
        if (creep.pos.getRangeTo(park) > 1) {
            creep.shibMove(park, {range: 1});
            return true;
        }
        return false;
    }
    return false;
}

function repairRouteRoad(creep) {
    if (!creep.hasActiveBodyparts(WORK) || !creep.store[RESOURCE_ENERGY]) return;
    const road = creep.pos.checkForRoad && creep.pos.checkForRoad();
    if (road && road.hits < road.hitsMax) creep.repair(road);
}

function liveColonyLink(id) {
    if (!id) return null;
    const obj = Game.getObjectById(id);
    if (!obj || obj.structureType !== STRUCTURE_LINK || !obj.store) return null;
    if (obj.isActive && !obj.isActive()) return null;
    return obj;
}

/** Controller pad is the dump until hub/controller links and a hub manager exist. */
function colonyControllerPadDump(colony) {
    if (!colony || !colony.controller || colony.controller.level >= 8) return null;
    if (liveColonyLink(colony.memory && colony.memory.controllerLink)) return null;
    if (liveColonyLink(colony.memory && colony.memory.hubLink) && hasLiveHubManager(colony)) return null;
    const pad = global.resolveControllerContainer && global.resolveControllerContainer(colony);
    if (!pad || !pad.store || pad.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) return null;
    return pad;
}

function isRemoteDumpTarget(colony, dest, exitLinkId) {
    if (!dest || !colony) return false;
    if (exitLinkId && dest.id === exitLinkId) return true;
    if (colony.storage && dest.id === colony.storage.id) return true;
    if (colony.terminal && dest.id === colony.terminal.id) return true;
    if (colony.protoStorage && dest.id === colony.protoStorage.id) return true;
    if (dest.structureType === STRUCTURE_TOWER && dest.my
        && (dest.store[RESOURCE_ENERGY] || 0) < towerFillFloor(colony)) return true;
    const pad = global.resolveControllerContainer && global.resolveControllerContainer(colony);
    if (pad && dest.id === pad.id) return true;
    return false;
}

function dumpTo(creep, dest) {
    if (!dest || !dest.store) {
        delete creep.memory.storageDestination;
        return false;
    }
    if (dest.store.getFreeCapacity(RESOURCE_ENERGY) <= 0) {
        delete creep.memory.storageDestination;
        return false;
    }
    for (const resourceType in creep.store) {
        const result = creep.transfer(dest, resourceType);
        if (result === OK) {
            delete creep.memory.storageDestination;
            creep.clearShibMove();
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) {
            creep.shibMove(dest);
            return true;
        }
        if (result === ERR_FULL) {
            delete creep.memory.storageDestination;
            return false;
        }
    }
    return false;
}

function waitOffOwnedExit(creep) {
    if (creep.parkOffBunkerTraffic && creep.parkOffBunkerTraffic(true)) return true;
    const {x, y} = creep.pos;
    if (x <= 2 || x >= 47 || y <= 2 || y >= 47) {
        const nx = x <= 2 ? 4 : x >= 47 ? 45 : x;
        const ny = y <= 2 ? 4 : y >= 47 ? 45 : y;
        creep.shibMove(new RoomPosition(nx, ny, creep.room.name), {range: 0});
        return true;
    }
    return creep.idleFor(10);
}

function dropOff(creep) {
    const memory = creep.memory;
    const storeSum = creep.store.getUsedCapacity();
    if (memory.resourceDelivery) {
        if (memory.resourceDelivery !== creep.room.name) {
            creep.shibMove(new RoomPosition(25, 25, memory.resourceDelivery), {range: 18});
        } else if (creep.room.terminal) {
            memory.storageDestination = creep.room.terminal.id;
        } else if (creep.room.storage) {
            memory.storageDestination = creep.room.storage.id;
        }
        return;
    }

    if (creep.memory.exitLink) {
        const link = Game.getObjectById(creep.memory.exitLink);
        if (!link || isHarvestDumpLink(creep.room, link)) {
            memory.exitLink = undefined;
            memory.exitLinkCheck = undefined;
        } else if (link.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            return memory.storageDestination = creep.memory.exitLink;
        }
        // Full exit link: dump to storage this tick.
    }

    const colony = Game.rooms[memory.colony];
    if (!colony) return;

    // Check for protoStorage
    if (colony.memory.protoStorage) colony.protoStorage = Game.getObjectById(colony.memory.protoStorage);

    if (storeSum > creep.store[RESOURCE_ENERGY]) {
        if (colony.terminal) memory.storageDestination = colony.terminal.id;
        else if (colony.storage) memory.storageDestination = colony.storage.id;
        else memory.resourceDelivery = findClosestOwnedRoom(creep.room.name, false, 4);
        return;
    }

    // No exit link (or it is full). Fill a low tower before the warehouse.
    if (creep.room.name === colony.name && creep.store[RESOURCE_ENERGY] > 0) {
        const tower = closestTowerUnder(creep.pos, colony, towerFillFloor(colony));
        if (tower) {
            memory.storageDestination = tower.id;
            return;
        }
    }

    const pad = colonyControllerPadDump(colony);
    if (memory.storageDestination) {
        const dest = Game.getObjectById(memory.storageDestination);
        const stickyWarehouse = dest && (
            (colony.storage && dest.id === colony.storage.id)
            || (colony.terminal && dest.id === colony.terminal.id)
            || (colony.protoStorage && dest.id === colony.protoStorage.id)
        );
        if (!(pad && stickyWarehouse)
            && isRemoteDumpTarget(colony, dest, memory.exitLink)
            && dest.store.getFreeCapacity(RESOURCE_ENERGY) > 0) return;
        memory.storageDestination = undefined;
    }
    if (pad) {
        memory.storageDestination = pad.id;
        return;
    }

    if (colony.storage && colony.storage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        memory.storageDestination = colony.storage.id;
    } else if (colony.terminal && colony.terminal.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        memory.storageDestination = colony.terminal.id;
    } else if (colony.protoStorage && colony.protoStorage.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
        memory.storageDestination = colony.protoStorage.id;
    } else {
        const dump = colony.storage || colony.terminal || colony.protoStorage;
        if (dump) creep.shibMove(dump, {range: 1});
    }
}

function safemodeGeneration(creep) {
    const memory = creep.memory;
    if (memory.safemodeCheck || creep.room.name !== memory.colony) return false;
    memory.safemodeCheck = true;

    const ghodiumHave = ((creep.room.storage && creep.room.storage.store[RESOURCE_GHODIUM]) || 0)
        + ((creep.room.terminal && creep.room.terminal.store[RESOURCE_GHODIUM]) || 0);
    if (creep.store.getFreeCapacity() < SAFE_MODE_COST ||
        ghodiumHave < SAFE_MODE_COST ||
        creep.room.controller.safeModeAvailable >= 2) {
        return false;
    }

    if (creep.store[RESOURCE_GHODIUM] < SAFE_MODE_COST) {
        const ghodiumStorage = (creep.room.storage && (creep.room.storage.store[RESOURCE_GHODIUM] || 0) >= SAFE_MODE_COST)
            ? creep.room.storage
            : (creep.room.terminal && (creep.room.terminal.store[RESOURCE_GHODIUM] || 0) >= SAFE_MODE_COST)
                ? creep.room.terminal
                : null;
        if (ghodiumStorage) {
            const result = creep.withdraw(ghodiumStorage, RESOURCE_GHODIUM, SAFE_MODE_COST);
            if (result === ERR_NOT_IN_RANGE) {
                creep.shibMove(ghodiumStorage);
            } else if (result === OK || result === ERR_FULL || result === ERR_NOT_ENOUGH_RESOURCES) {
                memory.storageDestination = undefined;
                creep.clearShibMove();
            }
            return true;
        }
    } else {
        const result = creep.generateSafeMode(creep.room.controller);
        if (result === ERR_NOT_IN_RANGE) {
            creep.shibMove(creep.room.controller);
            return true;
        }
        return result === OK;
    }
    return false;
}

profiler.registerClass(RoleRemoteHauler, 'RemoteHauler');
module.exports = RoleRemoteHauler;