/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {getRemoteHarvesterForSource, getColonyRemoteCreepScan} = require('spawnCounts');
const {
    getMiningRouteRooms,
    skGuardBlocksWork,
    remoteCombatBlocksMining,
    remoteEconomySuspended,
    remoteClosedToCivilians,
    harvesterCoversSource,
    civilianShouldFlee,
    obstaclesBlockMining,
    sourceHaulUrgent,
} = require('remoteMining');
const {getHaulersBySource, remoteSourcePadBuilt, haulerExpiringSoon} = require('bodyHelpers');
const {travelRouteHops} = require('pathRoute');
const {tryFixedHaul} = require('pathPathCache');
const {
    towerFillFloor, closestTowerUnder,
    colonyControllerPadDump, resolveColonyWarehouse, shouldPreferControllerPad,
} = require('spawnFlow');
const {findYieldDirection, markMoveBlocked} = require('pathTraffic');
const {stepInlandOffExit} = require('pathFormation');

class RoleRemoteHauler {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.store = creep.store; // Cache store reference
        this.memory = creep.memory; // Cache memory reference
        this.performRoleActions();
    }

    performRoleActions() {
        const t0 = Game.cpu.getUsed();
        let tag;
        if (this.combatFlee()) tag = 'rh.fl';
        else if (this.housekeeping()) tag = 'rh.hk';
        else if (shouldDeliver(this.creep)) {
            this.deliverResource();
            tag = 'rh.dl';
        } else if (this.memory.operation) {
            this.specialDuty();
            tag = 'rh.op';
        } else {
            this.findResource();
            tag = 'rh.pk';
        }
        if (tag && typeof noteHot === 'function') {
            const spent = Game.cpu.getUsed() - t0;
            if (spent >= 6) noteHot(tag, this.room.name, spent);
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
        if (remoteRoom && remoteEconomySuspended(remoteRoom)) {
            // One load still goes home. An empty body does not sit on a dead remote.
            if (this.store.getUsedCapacity()) {
                if (this.room.name !== this.memory.colony) {
                    this.creep.fleeHome(true);
                    return true;
                }
            } else {
                return this.creep.recycleCreep();
            }
        }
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
            const hostile = remoteClosedToCivilians(intel);
            const dropped = (Memory.avoidRemotes && Memory.avoidRemotes.includes(remoteRoom))
                || (Memory._cpuDrop && Memory._cpuDrop[remoteRoom] > Game.time);
            if (hostile || obstaclesBlockMining(intel, this.memory.colony, remoteRoom) || dropped) {
                return this.creep.recycleCreep();
            }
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
        if (Game.time % 50 === 0 && shouldRecycleUndersizedHauler(this.creep)) {
            return this.creep.recycleCreep();
        }
        if (Game.time % 50 === 0 && shouldRecycleSurplusHauler(this.creep)) {
            return this.creep.recycleCreep();
        }
        if (!this.memory.exitLinkCheck && this.store.getUsedCapacity() > 0 && this.room.name === this.memory.colony) this.exitLinkCheck();
        if (this.store[RESOURCE_ENERGY] && this.room.name === this.memory.colony) {
            this.creep.opportunisticFill();
        }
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
            if (tryFixedHaul(this.creep, 'home')) return;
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
        const other = this.memory.other || (this.memory.other = {});
        const remoteRoom = other.remoteRoom;
        // Portal tile in dest: PathFinder from 0/49 re-exits, and borderCheck
        // lets loaded haulers sit here because destination is the colony.
        if (remoteRoom && this.room.name === remoteRoom && this.creep.pos.isExit()) {
            if (stepInlandOffExit(this.creep)) {
                markMoveBlocked(this.creep);
                return true;
            }
        }
        vacateHarvestPad(this.creep);
        if (remoteRoom && this.room.name !== remoteRoom) {
            if (remoteCombatBlocksMining(remoteRoom)
                || remoteEconomySuspended(remoteRoom)
                || skGuardBlocksWork(this.memory.colony, remoteRoom)) {
                if (this.room.name === this.memory.colony) return waitOffOwnedExit(this.creep);
                this.creep.fleeHome(true);
                return true;
            }
            if (this.pickupColonyDroppedEnergy()) return true;
            if (tryFixedHaul(this.creep, 'out')) return true;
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

        if (this.lootAbandonedStores()) return true;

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

    lootAbandonedStores() {
        if (this.room.controller && this.room.controller.my) return false;
        const stores = [this.room.storage, this.room.terminal];
        for (let i = 0; i < stores.length; i++) {
            const s = stores[i];
            if (!s || s.my || !s.store || !s.store.getUsedCapacity()) continue;
            if (!storeHasWalkableApproach(s)) continue;
            let resource;
            if (s.store[RESOURCE_ENERGY]) resource = RESOURCE_ENERGY;
            else {
                for (const r in s.store) {
                    if (s.store[r] > 0) {
                        resource = r;
                        break;
                    }
                }
            }
            if (!resource) continue;
            this.memory.energyDestination = s.id;
            return this.creep.withdrawResource(s, resource);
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

function storeHasWalkableApproach(structure) {
    const room = structure.room;
    const pos = structure.pos;
    if (!room) return false;
    const terrain = room.getTerrain();
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = pos.x + dx;
            const y = pos.y + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
            const structs = room.lookForAt(LOOK_STRUCTURES, x, y);
            let blocked = false;
            for (let i = 0; i < structs.length; i++) {
                const s = structs[i];
                if (s.structureType === STRUCTURE_RAMPART && !s.my && !s.isPublic) {
                    blocked = true;
                    break;
                }
                if (typeof OBSTACLE_OBJECT_TYPES !== 'undefined' && OBSTACLE_OBJECT_TYPES.includes(s.structureType)) {
                    blocked = true;
                    break;
                }
            }
            if (!blocked) return true;
        }
    }
    return false;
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

const USEFUL_CARRY_PARTS = 16;

function bodyCarryEnergy(creep) {
    const body = creep && creep.body;
    if (!body) return 0;
    let parts = 0;
    for (let i = 0; i < body.length; i++) {
        if (body[i].type === CARRY) parts++;
    }
    return parts * CARRY_CAPACITY;
}

function sourceHasCoveringHarvester(creep) {
    const other = creep.memory.other || {};
    const sourceId = other.source;
    if (!sourceId) return false;
    const scan = getColonyRemoteCreepScan();
    const bucket = scan && scan[creep.memory.colony];
    const list = bucket && bucket.harvesters;
    if (list) {
        for (let i = 0; i < list.length; i++) {
            const h = list[i];
            const sid = h.memory && h.memory.other && h.memory.other.source;
            if (sid === sourceId && harvesterCoversSource(h)) return true;
        }
        return false;
    }
    return harvesterCoversSource(getRemoteHarvesterForSource(sourceId));
}

/** No miner on site: keep one empty body only while a pile is visible or unseen. */
function emptyHaulerIsSurplus(creep, other) {
    const src = other.source && Game.getObjectById(other.source);
    const keepOne = !src || sourceHaulUrgent(src, 50);
    if (!keepOne) return true;
    const peers = getHaulersBySource()[other.source] || [];
    let best = creep;
    let bestCarry = bodyCarryEnergy(creep);
    for (let i = 0; i < peers.length; i++) {
        const peer = peers[i];
        if (!peer || peer.spawning || peer.id === creep.id) continue;
        if (peer.store && peer.store.getUsedCapacity()) continue;
        const carry = bodyCarryEnergy(peer);
        if (carry > bestCarry || (carry === bestCarry && peer.name < best.name)) {
            best = peer;
            bestCarry = carry;
        }
    }
    return best.id !== creep.id;
}

/**
 * Two max bodies were spawned for a neighbor that needs one. Once the stored
 * need drops, the empty extra recycles. Keep the largest lasting bodies that
 * still cover regen in flight (the buffer is not a reason to keep a twin).
 * With no miner covering the source, keep at most one empty body for a pile.
 */
function shouldRecycleSurplusHauler(creep) {
    if (!creep || creep.spawning) return false;
    if (creep.store && creep.store.getUsedCapacity()) return false;
    const other = creep.memory.other || {};
    if (!other.source) return false;
    if (!sourceHasCoveringHarvester(creep)) return emptyHaulerIsSurplus(creep, other);
    // A full pad means the clock is short. Keep the extra body until it drains.
    const src = Game.getObjectById(other.source);
    if (src && sourceHaulUrgent(src, 1000)) return false;
    const harvester = getRemoteHarvesterForSource(other.source);
    const mem = harvester && harvester.memory.other;
    let need = mem && mem.haulingRequired;
    if (mem && mem.harvestRate > 0 && mem.haulingWalk > 0) {
        need = mem.harvestRate * mem.haulingWalk * 2;
    }
    if (!(need > 0)) return false;
    const peers = getHaulersBySource()[other.source] || [];
    const ranked = [];
    for (let i = 0; i < peers.length; i++) {
        const peer = peers[i];
        if (!peer || haulerExpiringSoon(peer, other.remoteRoom)) continue;
        ranked.push(peer);
    }
    ranked.sort((a, b) => {
        const d = bodyCarryEnergy(b) - bodyCarryEnergy(a);
        if (d) return d;
        if (a.name === b.name) return 0;
        return a.name < b.name ? -1 : 1;
    });
    let kept = 0;
    for (let i = 0; i < ranked.length; i++) {
        if (ranked[i].id === creep.id) return kept >= need;
        kept += bodyCarryEnergy(ranked[i]);
    }
    return false;
}

function shouldRecycleUndersizedHauler(creep) {
    if (!creep || creep.spawning) return false;
    if (creep.store && creep.store.getUsedCapacity()) return false;
    const other = creep.memory.other || {};
    if (!other.source) return false;
    const src = Game.getObjectById(other.source);
    if (src && sourceHaulUrgent(src, 1000)) return false;
    const colony = Game.rooms[creep.memory.colony];
    if (!colony || (colony.level || 0) < 7) return false;
    if (!remoteSourcePadBuilt(other.source)) return false;
    if (creep.getActiveBodyparts(CARRY) >= USEFUL_CARRY_PARTS) return false;
    const peers = getHaulersBySource()[other.source] || [];
    const dest = other.remoteRoom;
    let fatCarry = 0;
    let fat = false;
    for (let i = 0; i < peers.length; i++) {
        const p = peers[i];
        if (!p || p.id === creep.id) continue;
        if (haulerExpiringSoon(p, dest)) continue;
        if (p.getActiveBodyparts(CARRY) >= USEFUL_CARRY_PARTS) {
            fat = true;
            fatCarry += bodyCarryEnergy(p);
        }
    }
    if (!fat) return false;
    // A 8-CARRY top-up is the regen that did not fit in the big body.
    // Recycle it only once the fat peers cover that regen on their own.
    const harvester = getRemoteHarvesterForSource(other.source);
    const mem = harvester && harvester.memory.other;
    let need = mem && mem.haulingRequired;
    if (mem && mem.harvestRate > 0 && mem.haulingWalk > 0) {
        need = mem.harvestRate * mem.haulingWalk * 2;
    }
    if (!(need > 0)) return true;
    return fatCarry >= need;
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
    // Just entered / still walking to the pad: finish the approach before
    // dumping a trickle home from the portal.
    if (!nearAssignment(creep)) return false;
    // Source empty / no pile: don't sit a regen cycle on a half load.
    return used >= CARRY_CAPACITY && !energyWaitingAtAssignment(creep);
}

function nearAssignment(creep) {
    const other = creep.memory.other || {};
    const container = Game.getObjectById(creep.memory.containerID);
    if (container && container.pos && container.pos.roomName === creep.room.name
        && creep.pos.getRangeTo(container) <= 3) return true;
    if (other.pickupX != null && other.pickupY != null) {
        const d = Math.max(Math.abs(creep.pos.x - other.pickupX), Math.abs(creep.pos.y - other.pickupY));
        if (d <= 3) return true;
    }
    const harvester = other.harvester && Game.getObjectById(other.harvester);
    if (harvester && harvester.pos && harvester.pos.roomName === creep.room.name
        && creep.pos.getRangeTo(harvester) <= 3) return true;
    const src = other.source && Game.getObjectById(other.source);
    if (src && src.pos && src.pos.roomName === creep.room.name
        && creep.pos.getRangeTo(src) <= 3) return true;
    return false;
}

function ttlTooLowToWait(creep) {
    const ttl = creep.ticksToLive;
    if (!ttl || ttl === Infinity) return false;
    const other = creep.memory.other || {};
    let hops = other.haulHops;
    if (!hops) {
        hops = 1;
        const colony = creep.memory.colony;
        const remote = other.remoteRoom;
        if (colony && remote) {
            hops = Game.map.getRoomLinearDistance(colony, remote) || 1;
            const route = getMiningRouteRooms(colony, remote);
            if (route && route.length) hops = Math.max(hops, route.length);
        }
        other.haulHops = hops;
        creep.memory.other = other;
    }
    return ttl < hops * 50 + 20;
}

function pickupFromAssignedContainer(creep, container) {
    if (container.store && container.store[RESOURCE_ENERGY]) {
        creep.memory.energyDestination = container.id;
        return creep.withdrawResource();
    }
    if (creep.pos.getRangeTo(container) > 1) {
        return creep.shibMove(container, {range: 1, maxRooms: 1, maxOps: 800});
    }
    const pile = nearestEnergyPile(container.pos, creep.room, 2);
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
    if (container && energyPileAt(container.pos, creep.room, 1)) return true;
    const harvester = Game.getObjectById(other.harvester);
    if (harvester && harvester.store && harvester.store[RESOURCE_ENERGY] > 0) return true;
    const anchor = (container && container.pos)
        || (other.pickupX != null ? {x: other.pickupX, y: other.pickupY, roomName: creep.room.name} : null)
        || (harvester && harvester.pos);
    if (anchor && energyPileAt(anchor, creep.room, 3)) return true;
    return false;
}

function pileAtAssignment(creep, other, harvester) {
    if (harvester && harvester.pos && harvester.pos.roomName === creep.room.name) {
        const hit = energyPileAt(harvester.pos, creep.room, 2);
        if (hit) return hit;
    }
    if (other && other.pickupX != null && other.pickupY != null) {
        return energyPileAt({x: other.pickupX, y: other.pickupY, roomName: creep.room.name}, creep.room, 2);
    }
    const src = other && other.source && Game.getObjectById(other.source);
    if (src && src.pos && src.pos.roomName === creep.room.name) {
        return energyPileAt(src.pos, creep.room, 2);
    }
    return null;
}

/** Pad overflow in SK rooms is filtered out of room.droppedEnergy. */
function energyPileAt(pos, room, range) {
    if (!pos || !room) return null;
    const roomName = pos.roomName || room.name;
    if (roomName !== room.name) return null;
    const x = pos.x;
    const y = pos.y;
    if (x == null || y == null) return null;
    const lookRange = range || 0;
    let best = null;
    let bestR = lookRange + 1;
    for (let dx = -lookRange; dx <= lookRange; dx++) {
        for (let dy = -lookRange; dy <= lookRange; dy++) {
            const d = Math.max(Math.abs(dx), Math.abs(dy));
            if (d >= bestR) continue;
            const tx = x + dx;
            const ty = y + dy;
            if (tx < 0 || tx > 49 || ty < 0 || ty > 49) continue;
            const stuff = room.lookForAt(LOOK_RESOURCES, tx, ty);
            if (!stuff || !stuff.length) continue;
            for (let i = 0; i < stuff.length; i++) {
                const r = stuff[i];
                if (r.resourceType !== RESOURCE_ENERGY || !(r.amount > 0)) continue;
                best = r;
                bestR = d;
                break;
            }
        }
    }
    return best;
}

function nearestEnergyPile(pos, room, range) {
    return energyPileAt(pos, room, range);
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
    const ax = anchor.x;
    const ay = anchor.y;
    let best = null;
    let bestR = range + 1;
    for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (minAmount && !(r.amount > minAmount)) continue;
        const p = r.pos || r;
        const d = Math.max(Math.abs(p.x - ax), Math.abs(p.y - ay));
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
    const other = creep.memory.other;
    const remote = other && other.remoteRoom;
    if (remote && creep.room.name !== remote) return false;
    let pad;
    if (other && other.pickupX != null && other.pickupY != null) {
        if (creep.pos.x !== other.pickupX || creep.pos.y !== other.pickupY) return false;
        pad = {x: other.pickupX, y: other.pickupY, roomName: creep.room.name};
    } else {
        pad = harvestPadPos(creep);
        if (!pad || pad.roomName !== creep.room.name) return false;
        if (creep.pos.x !== pad.x || creep.pos.y !== pad.y) return false;
    }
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
            creep.shibMove(container, {range: 1, maxRooms: 1, maxOps: 800});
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
            creep.shibMove(park, {range: 1, maxRooms: 1, maxOps: 800});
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
            creep.shibMove(dest, {range: 1, maxRooms: 1, maxOps: 800});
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
        creep.shibMove(new RoomPosition(nx, ny, creep.room.name), {range: 0, maxRooms: 1, maxOps: 800});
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

    const warehouse = resolveColonyWarehouse(colony);
    const pad = colonyControllerPadDump(colony);
    const preferPad = !!(pad && shouldPreferControllerPad(colony, warehouse));

    if (memory.storageDestination) {
        const dest = Game.getObjectById(memory.storageDestination);
        const destIsPad = pad && dest && dest.id === pad.id;
        const destIsWarehouse = warehouse && dest && dest.id === warehouse.id;
        const keep = dest
            && dest.store
            && dest.store.getFreeCapacity(RESOURCE_ENERGY) > 0
            && isRemoteDumpTarget(colony, dest, memory.exitLink)
            && !(destIsPad && !preferPad)
            && !(destIsWarehouse && preferPad);
        if (keep) return;
        memory.storageDestination = undefined;
    }
    if (preferPad) {
        memory.storageDestination = pad.id;
        return;
    }
    if (warehouse) {
        memory.storageDestination = warehouse.id;
        return;
    }
    // No warehouse: fill spawn/extensions (then the pad via haulerDelivery).
    if (creep.room.name === colony.name) creep.haulerDelivery();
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