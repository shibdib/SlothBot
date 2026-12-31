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
    bestEnergyPile,
    isKeeperYieldRoom,
    notePoolFill,
    peekPooledCarryNeed,
    poolTrimReady,
    notePoolTrim,
} = require('remoteMining');
const {getHaulersBySource, remoteSourcePadBuilt, haulerExpiringSoon} = require('bodyHelpers');
const {travelRouteHops} = require('pathRoute');
const {tryFixedHaul} = require('pathPathCache');
const {pathFlagOn} = require('pathState');
const {
    towerFillFloor, closestTowerUnder,
    colonyControllerPadDump, resolveColonyWarehouse, shouldPreferControllerPad,
} = require('spawnFlow');
const {findYieldDirection, markMoveBlocked} = require('pathTraffic');
const {stepInlandOffExit} = require('pathFormation');
const lootValue = require('lootValue');
const remoteCpu = require('remoteCpu');
const skThreat = require('skThreat');
// Stateless public-say gate (Memory.sayDebug only). Fall back to a no-op if a
// stubbed harness cannot resolve publicSay, so loading a role never throws.
let publicStatusSay;
try {
    publicStatusSay = require('publicSay');
} catch (e) {
    publicStatusSay = function () {};
}

class RoleRemoteHauler {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.store = creep.store; // Cache store reference
        this.memory = creep.memory; // Cache memory reference
        this.performRoleActions();
    }

    performRoleActions() {
        // A leftover from an earlier yield is not this tick's block.
        if (this.memory.moveBlocked != null && this.memory.moveBlocked !== Game.time) {
            delete this.memory.moveBlocked;
        }
        if (this.memory.borderCountDown != null && !this.creep.pos.isExit()) {
            this.memory.borderCountDown = undefined;
        }
        // The park clock only measures a continuous empty wait at home.
        // Any trip out or any cargo restarts it, so a stale stamp cannot
        // recycle a working hauler on its next short park.
        if (this.memory.parkedSince !== undefined
            && (this.room.name !== this.memory.colony || this.store.getUsedCapacity())) {
            delete this.memory.parkedSince;
        }
        // Measure before this tick's actions so the store delta is last tick's drop-offs.
        remoteCpu.measureHaulerDelivery(this.creep);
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
        if (tag) {
            const spent = Game.cpu.getUsed() - t0;
            if (typeof noteSubStep === 'function') noteSubStep(tag, this.room.name, spent);
            if (spent >= 6 && typeof noteHot === 'function') noteHot(tag, this.room.name, spent);
            if (roomIsSk(this.room)) {
                skThreat.noteSkRoleCpu('remoteHauler', spent);
            }
        }
    }

    combatFlee() {
        if (!civilianShouldFlee(this.creep)) return false;
        this.creep.fleeHome(true);
        return true;
    }

    housekeeping() {
        if (roomIsSk(this.room)) {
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
        if ((Game.time % 50 === 0 || (this.store[RESOURCE_GHODIUM] || 0) > 0) && safemodeGeneration(this.creep)) return true;
        // Recycle if the assigned remote is no longer viable (destination is the colony, not the remote).
        if (Game.time % 30 === 0 && remoteRoom && INTEL[remoteRoom]) {
            const intel = INTEL[remoteRoom];
            const hostile = remoteClosedToCivilians(intel);
            const drop = Memory._cpuDrop && Memory._cpuDrop[remoteRoom];
            const dropped = (Memory.avoidRemotes && Memory.avoidRemotes.includes(remoteRoom))
                || !!(drop && (drop.until || drop) > Game.time);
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
            console.log('rh.recycle', this.memory.colony, remoteRoom, this.creep.name, 'reason=surplus');
            return this.creep.recycleCreep();
        }
        if (this.colonyIdleExpired()) return this.creep.recycleCreep();
        if (!this.memory.exitLinkCheck && this.store.getUsedCapacity() > 0 && this.room.name === this.memory.colony) this.exitLinkCheck();
        if (this.store[RESOURCE_ENERGY] && this.room.name === this.memory.colony) {
            this.creep.opportunisticFill();
        }
        publicStatusSay(this.creep, ICONS.haul2);
        return false;
    }

    /**
     * Counts ticks an empty hauler spends in its colony with no pickup or trip out.
     * findResource clears the count when it travels, and aimWithdraw clears it on a pickup.
     */
    colonyIdleExpired() {
        const memory = this.memory;
        if (!memory.colony || this.room.name !== memory.colony || this.store.getUsedCapacity()) {
            delete memory.colonyIdle;
            return false;
        }
        if (memory.colonyIdle === undefined) memory.colonyIdle = Game.time;
        return Game.time - memory.colonyIdle >= COLONY_IDLE_LIMIT;
    }

    deliverResource() {
        const storeSum = this.store.getUsedCapacity();
        if (!storeSum) {
            this.memory.storageDestination = undefined;
            return;
        }

        // Armed for a few ticks after a spike/timeout only. Null (no getUsed) otherwise.
        const fs = typeof fineSampler === 'function' ? fineSampler(this.room.name) : null;
        const colony = this.memory.colony;
        if (colony && this.room.name !== colony) {
            const remoteRoom = (this.memory.other && this.memory.other.remoteRoom) || this.room.name;
            // C2 flow-field: same-tick fallback to tryFixedHaul when the flag is off
            // or fieldTravel returns false.
            if (pathFlagOn('PATH_FIELDS_RH')) {
                const {fieldTravel} = require('pathField');
                if (fieldTravel(this.creep, 'home')) {
                    if (fs) fs.mark('rh.dl.move');
                    return;
                }
            }
            if (tryFixedHaul(this.creep, 'home')) {
                if (fs) fs.mark('rh.dl.move');
                return;
            }
            const route = getMiningRouteRooms(colony, remoteRoom);
            const hopped = travelRouteHops(this.creep, colony, route, {range: 23});
            if (fs) fs.mark('rh.dl.move');
            return hopped;
        }

        // Single destination attempt per tick: resolve once, dump once.
        // A second call in the same tick (e.g. after dumpTo clears a full
        // destination) must not re-resolve or re-dump.
        if (this.memory._dropOffTick === Game.time) return;

        let dest = this.memory.storageDestination
            ? Game.getObjectById(this.memory.storageDestination)
            : null;
        if (this.memory.energyDestination && !Game.getObjectById(this.memory.energyDestination)) {
            this.memory.energyDestination = undefined;
        }

        // One validity rule for cached target and picker: mineral cargo only
        // goes to storage/terminal, and full targets are rejected immediately.
        const colonyRoom = Game.rooms[this.memory.colony] || this.room;
        if (this.memory.storageDestination
            && !validDumpTarget(colonyRoom, dest, this.store, this.memory.exitLink)) {
            this.memory.storageDestination = undefined;
            dest = null;
        }
        if (fs) fs.mark('rh.dl.pre');
        if (!this.memory.storageDestination) {
            dropOff(this.creep);
            dest = this.memory.storageDestination
                ? Game.getObjectById(this.memory.storageDestination)
                : null;
        } else {
            this.memory._dropOffTick = Game.time;
        }
        if (fs) fs.mark('rh.dl.drop');
        if (dest) dumpTo(this.creep, dest);
        if (fs) fs.mark('rh.dl.dump');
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
            return waitAtPickup(this.creep);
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
            delete this.memory.colonyIdle;
            delete this.memory.parkedSince;
            if (this.pickupColonyDroppedEnergy()) return true;
            if (pathFlagOn('PATH_FIELDS_RH')) {
                const {fieldTravel} = require('pathField');
                if (fieldTravel(this.creep, 'out')) return true;
            }
            if (tryFixedHaul(this.creep, 'out')) return true;
            const colony = this.memory.colony;
            const route = colony ? getMiningRouteRooms(colony, remoteRoom) : [];
            const pickup = pickupPosFor(other, remoteRoom);
            return travelRouteHops(this.creep, remoteRoom, route, {
                range: pickup ? 1 : 23,
                target: pickup,
            });
        }

        if (this.memory.energyDestination) {
            const dest = Game.getObjectById(this.memory.energyDestination);
            if (!pickupInRoom(dest, this.room.name)) {
                delete this.memory.energyDestination;
                delete this.memory.lootResource;
            } else {
                const resource = this.memory.lootResource || RESOURCE_ENERGY;
                const ok = this.creep.withdrawResource(undefined, resource);
                if (!this.memory.energyDestination) delete this.memory.lootResource;
                if (ok) return true;
            }
        }

        // Full loot scans cost CPU. An empty hauler waiting at its remote pad
        // skips them between scans (padLootScanDue). Every other case scans,
        // and the cheap pad path below always runs.
        // energyWaitingAtAssignment is a pure read, so it is computed up front.
        const energyWaiting = energyWaitingAtAssignment(this.creep);
        const padWait = this.padWaitingEmpty(this.creep, remoteRoom);
        const scanDue = !padWait || this.padLootScanDue(this.creep, energyWaiting);
        if (scanDue && this.lootAbandonedStores()) {
            this.notePadLootScan(this.creep, padWait, true);
            return true;
        }

        // Standing piles decay whether or not the container still holds a load.
        // Drain the largest (then the soonest to vanish) before the pad, unless
        // this creep is already on a container that has energy.
        if (remoteRoom && this.room.name === remoteRoom && drainStandingPile(this.creep)) return true;

        if (scanDue) {
            if (this.fieldLoot(energyWaiting)) {
                this.notePadLootScan(this.creep, padWait, true);
                return true;
            }
            this.notePadLootScan(this.creep, padWait, false);
        }

        const container = Game.getObjectById(this.memory.containerID);
        if (container && container.store) {
            if (!pickupInRoom(container, this.room.name)) {
                delete this.memory.containerID;
            } else {
                stampPickup(other, container.pos);
                return pickupFromAssignedContainer(this.creep, container);
            }
        }

        const harvester = refreshAssignedHarvester(other);
        if (harvester) {
            const pad = Game.getObjectById(harvester.memory.containerID);
            if (pad && pad.store && pickupInRoom(pad, this.room.name)) this.memory.containerID = pad.id;
            const fresh = Game.getObjectById(this.memory.containerID);
            if (fresh && fresh.store && fresh.store[RESOURCE_ENERGY]
                && pickupInRoom(fresh, this.room.name)) {
                aimWithdraw(this.creep, fresh.id);
                return this.creep.withdrawResource();
            }
            if (harvester.memory.energyId) {
                const resource = Game.getObjectById(harvester.memory.energyId);
                if (resource && pickupInRoom(resource, this.room.name)) {
                    aimWithdraw(this.creep, resource.id);
                    return this.creep.withdrawResource();
                }
            }
            if (harvester.store[RESOURCE_ENERGY] > 0 && pickupInRoom(harvester, this.room.name)) {
                aimWithdraw(this.creep, harvester.id);
                return this.creep.withdrawResource();
            }
        }

        const padPile = pileAtAssignment(this.creep, other, harvester);
        if (padPile) {
            stampPickup(other, padPile.pos);
            aimWithdraw(this.creep, padPile.id);
            return this.creep.withdrawResource();
        }

        if (other.source) {
            if (moveToPickupPad(this.creep, other, harvester)) return true;
        }

        return waitAtPickup(this.creep);
    }

    specialDuty() {
        if (this.memory.destination !== this.room.name) {
            const dest = this.memory.destination;
            const colony = this.memory.colony;
            const route = colony ? getMiningRouteRooms(colony, dest) : [];
            return travelRouteHops(this.creep, dest, route, {range: 23});
        }
        if (this.findResource()) {
            this.memory.lootIdle = undefined;
            return true;
        }
        if (this.store.getUsedCapacity()) return false;
        // Ramparted stronghold cargo: wait for the breach instead of recycling.
        if (sealedLootHere(this) && opStillLive(this.memory)) return this.creep.idleFor(8);
        this.memory.lootIdle = (this.memory.lootIdle || 0) + 1;
        if (this.memory.lootIdle < 8) return this.creep.idleFor(3);
        return this.creep.recycleCreep();
    }

    // Empty in colony: only grab a large pile already underfoot / adjacent.
    pickupColonyDroppedEnergy() {
        if (this.room.name !== this.memory.colony) return false;
        if (this.memory.energyDestination) {
            const dest = Game.getObjectById(this.memory.energyDestination);
            if (!pickupInRoom(dest, this.room.name)) {
                delete this.memory.energyDestination;
                delete this.memory.lootResource;
            } else {
                const ok = this.creep.withdrawResource(undefined, this.memory.lootResource || RESOURCE_ENERGY);
                if (!this.memory.energyDestination) delete this.memory.lootResource;
                if (ok) return true;
            }
        }

        const piles = this.room.droppedEnergy;
        if (!piles || !piles.length) return false;

        const minAmount = 500;
        const pos = this.creep.pos;
        for (let i = 0; i < piles.length; i++) {
            const r = piles[i];
            if (r.amount < minAmount) continue;
            if (pos.getRangeTo(r) > 1) continue;
            aimWithdraw(this.creep, r.id);
            return this.creep.withdrawResource();
        }
        return false;
    }

    lootAbandonedStores() {
        if (this.room.controller && this.room.controller.my) return false;
        const carry = (this.creep.store.getFreeCapacity && this.creep.store.getFreeCapacity()) || 50;
        let bestStruct = null;
        let bestResource = null;
        let bestScore = 0;
        const consider = (structure) => {
            if (!structure || structure.my || !structure.store) return;
            if (structure.id && structure.id === this.memory.containerID) return;
            if (!structure.store.getUsedCapacity()) return;
            if (!storeHasWalkableApproach(structure)) return;
            const resource = lootValue.bestResource(structure.store, carry);
            if (!resource) return;
            const score = lootValue.lootScore({
                resource,
                amount: structure.store[resource],
                carry,
                range: 0,
            });
            if (score > bestScore) {
                bestScore = score;
                bestStruct = structure;
                bestResource = resource;
            }
        };
        consider(this.room.storage);
        consider(this.room.terminal);
        // Stronghold and robbery cargo sits in containers, not storage.
        if (this.memory.operation) {
            const containers = this.room.containers || [];
            for (let i = 0; i < containers.length; i++) consider(containers[i]);
        }
        if (!bestStruct) return false;
        aimWithdraw(this.creep, bestStruct.id, bestResource);
        return this.creep.withdrawResource(bestStruct, bestResource);
    }

    /** Full scan interval for an empty hauler waiting at its pad (ticks). */
    static get PAD_LOOT_SCAN_INTERVAL() { return 5; }

    /** Assigned container energy fraction that forces an immediate re-scan. */
    static get PAD_NEAR_FULL() { return 0.8; }

    /** Chebyshev range from the assignment anchor that counts as waiting at the pad. */
    static get PAD_WAIT_RANGE() { return 5; }

    /**
     * Empty hauler at its remote pad, or within PAD_WAIT_RANGE of the assignment
     * (or adjacent to its container). Loaded haulers, haulers still in the
     * colony, and haulers further out are never pad-waiting.
     */
    padWaitingEmpty(creep, remoteRoom) {
        if (!creep || creep.spawning || !remoteRoom) return false;
        if (creep.room.name !== remoteRoom) return false;
        if (creep.store.getUsedCapacity()) return false;
        const anchor = assignmentAnchor(creep.memory.other, creep.room);
        if (anchor && chebyshev(creep.pos, anchor) <= RoleRemoteHauler.PAD_WAIT_RANGE) return true;
        const container = Game.getObjectById(creep.memory.containerID);
        return !!(container && container.pos && chebyshev(creep.pos, container.pos) <= 1);
    }

    /**
     * Whether the full loot scan (fieldLoot / lootAbandonedStores) runs this tick
     * for a pad-waiting hauler. Due when there is no recorded miss, energy is
     * waiting at the assignment, the interval has elapsed, or the assigned
     * container is near full. A hit clears the record (notePadLootScan), so the
     * next tick searches again instead of reusing a stale result.
     */
    padLootScanDue(creep, energyWaiting) {
        const scan = creep.memory.padLootScan;
        if (!scan || energyWaiting) return true;
        if (Game.time < scan.t || Game.time - scan.t >= RoleRemoteHauler.PAD_LOOT_SCAN_INTERVAL) return true;
        const container = Game.getObjectById(creep.memory.containerID);
        const cap = (typeof CONTAINER_CAPACITY === 'number' && CONTAINER_CAPACITY) || 2000;
        return !!(container && container.store
            && (container.store[RESOURCE_ENERGY] || 0) >= cap * RoleRemoteHauler.PAD_NEAR_FULL);
    }

    /** Record a miss (starts the interval) or clear on a hit so the next tick searches again. */
    notePadLootScan(creep, padWait, hit) {
        if (!padWait) return;
        if (hit) delete creep.memory.padLootScan;
        else creep.memory.padLootScan = {t: Game.time};
    }

    fieldLoot(energyWaiting) {
        const op = this.memory.operation;
        const here = this.room.name;
        const intel = typeof INTEL !== 'undefined' && INTEL ? INTEL[here] : null;
        if (lootValue.skipOpportunistic(here, op, intel && intel.sk)) return false;
        if (!op && here === this.memory.colony) return false;

        let anchor;
        let mode;
        if (op) {
            anchor = this.creep.pos;
            mode = 'operation';
        } else {
            anchor = assignmentAnchor(this.memory.other, this.room);
            if (!anchor) return false;
            // Don't scan the room on the walk in. Range 3 of the pad is the whole job.
            if (chebyshev(this.creep.pos, anchor) > 5) return false;
            mode = 'assigned';
        }
        const carry = (this.creep.store.getFreeCapacity && this.creep.store.getFreeCapacity()) || 50;
        const opts = {
            maxRange: mode === 'operation' ? 49 : lootValue.ASSIGNED_RANGE,
            carry,
            mode,
            energyWaiting: !!energyWaiting,
        };
        let best = null;
        const room = this.room;
        const drops = room.droppedResources;
        if (drops) {
            for (let i = 0; i < drops.length; i++) {
                const pile = drops[i];
                if (!pile || nearThreat(room, pile.pos)) continue;
                best = lootValue.betterLoot(best, {
                    id: pile.id,
                    resource: pile.resourceType,
                    amount: pile.amount,
                    range: chebyshev(anchor, pile.pos),
                    ticksLeft: lootValue.dropDecayTicks(pile.amount),
                }, opts);
            }
        }
        // energyWaiting used to skip every pile while the container held
        // anything, so overflow sat until it decayed. Rank those piles too.
        const energy = room.droppedEnergy;
        if (energy) {
            for (let i = 0; i < energy.length; i++) {
                const pile = energy[i];
                if (!pile) continue;
                best = lootValue.betterLoot(best, {
                    id: pile.id,
                    resource: pile.resourceType || RESOURCE_ENERGY,
                    amount: pile.amount,
                    range: chebyshev(anchor, pile.pos),
                    ticksLeft: lootValue.dropDecayTicks(pile.amount),
                }, Object.assign({}, opts, {energyWaiting: false}));
            }
        }
        best = considerStoredLoot(best, room.tombstones, anchor, opts);
        best = considerStoredLoot(best, room.ruins, anchor, opts);
        if (!best) return false;
        const target = Game.getObjectById(best.id);
        if (!target) return false;
        aimWithdraw(this.creep, best.id, best.resource);
        return this.creep.withdrawResource(target, best.resource);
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

function roomIsSk(room) {
    if (!room) return false;
    return !!((room.memory && room.memory.sk)
        || (typeof INTEL !== 'undefined' && INTEL[room.name] && INTEL[room.name].sk));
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

// Empty hauler idling in its colony this many ticks without a pickup or trip out is recycled.
const COLONY_IDLE_LIMIT = 75;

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

function poolHaulersFor(remote) {
    const bySource = getHaulersBySource();
    const out = [];
    for (const sid in bySource) {
        const list = bySource[sid] || [];
        for (let i = 0; i < list.length; i++) {
            const h = list[i];
            if (h && h.memory && h.memory.other && h.memory.other.remoteRoom === remote) out.push(h);
        }
    }
    return out;
}

function rankHaulersByCarry(list, dest) {
    const ranked = [];
    for (let i = 0; i < list.length; i++) {
        const peer = list[i];
        if (!peer || haulerExpiringSoon(peer, dest)) continue;
        ranked.push(peer);
    }
    ranked.sort((a, b) => {
        const d = bodyCarryEnergy(b) - bodyCarryEnergy(a);
        if (d) return d;
        if (a.name === b.name) return 0;
        return a.name < b.name ? -1 : 1;
    });
    return ranked;
}

function poolHaulUrgent(creep, remote) {
    const colony = creep.memory.colony;
    const targets = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[colony]) || [];
    for (let i = 0; i < targets.length; i++) {
        const entry = targets[i];
        if (!entry || entry.room !== remote || !entry.source) continue;
        const src = Game.getObjectById(entry.source);
        if (src && sourceHaulUrgent(src, 1000)) return true;
    }
    const src = creep.memory.other && creep.memory.other.source && Game.getObjectById(creep.memory.other.source);
    return !!(src && sourceHaulUrgent(src, 1000));
}

function rankPoolTrimVictims(list, dest) {
    const ranked = [];
    for (let i = 0; i < list.length; i++) {
        const peer = list[i];
        if (!peer || haulerExpiringSoon(peer, dest)) continue;
        ranked.push(peer);
    }
    ranked.sort((a, b) => {
        const aU = (a.getActiveBodyparts && a.getActiveBodyparts(CARRY) < USEFUL_CARRY_PARTS) ? 0 : 1;
        const bU = (b.getActiveBodyparts && b.getActiveBodyparts(CARRY) < USEFUL_CARRY_PARTS) ? 0 : 1;
        if (aU !== bU) return aU - bU;
        const d = bodyCarryEnergy(a) - bodyCarryEnergy(b);
        if (d) return d;
        const ta = a.ticksToLive || 0;
        const tb = b.ticksToLive || 0;
        if (ta !== tb) return ta - tb;
        if (a.name === b.name) return 0;
        return a.name < b.name ? -1 : 1;
    });
    return ranked;
}

/**
 * Keeper pool carry need from the shared skSizing formula, so trim and spawn
 * agree. Falls back to peekPooledCarryNeed until the harvester has a walk time.
 */
function poolCarryNeed(creep, remote) {
    const other = creep.memory.other || {};
    const harvester = other.source && getRemoteHarvesterForSource(other.source);
    const walk = harvester && harvester.memory && harvester.memory.other
        && harvester.memory.other.haulingWalk;
    if (!(walk > 0)) return peekPooledCarryNeed(remote);
    const avoid = skThreat.skAvoidTicks(remote) || 0;
    // Lazy require: only keeper pools reach this sizing path.
    return require('skSizing').skHaulerCarryTotal(avoid, SOURCE_ENERGY_KEEPER_CAPACITY, walk, HARVEST_POWER)
        * CARRY_CAPACITY;
}

/**
 * One keeper-pool trim. Spawn sizes from the shared skSizing need. Recycle the
 * lowest-ranked empty body only when the remainder still covers need plus
 * a margin (10% or one max body, whichever is larger), and only once per
 * HAUL_POOL_STEP window. A missing on-site harvester is not a dump-to-one.
 */
function shouldTrimPoolHauler(creep, remote) {
    if (poolHaulUrgent(creep, remote)) return false;
    const need = poolCarryNeed(creep, remote);
    if (!(need > 0)) return false;
    if (!poolTrimReady(remote)) return false;
    const ranked = rankPoolTrimVictims(poolHaulersFor(remote), remote);
    if (!ranked.length) return false;
    const victim = ranked[0];
    if (!victim || victim.id !== creep.id) return false;
    let have = 0;
    let maxBody = 0;
    for (let i = 0; i < ranked.length; i++) {
        const c = bodyCarryEnergy(ranked[i]);
        have += c;
        if (c > maxBody) maxBody = c;
    }
    const one = bodyCarryEnergy(victim);
    const h = Math.max(0.1, maxBody / need);
    if (have - one < need * (1 + h)) return false;
    notePoolTrim(remote);
    return true;
}

/**
 * Two max bodies were spawned for a neighbor that needs one. Once the stored
 * need drops, the empty extra recycles. Keep the largest lasting bodies that
 * still cover haulingRequired, margin included. With no miner covering the
 * source, keep at most one empty body for a pile.
 */
function shouldRecycleSurplusHauler(creep) {
    if (!creep || creep.spawning) return false;
    if (creep.store && creep.store.getUsedCapacity()) return false;
    const other = creep.memory.other || {};
    if (!other.source) return false;
    const remote = other.remoteRoom;
    if (remote && isKeeperYieldRoom(remote)) return shouldTrimPoolHauler(creep, remote);
    if (!sourceHasCoveringHarvester(creep)) return emptyHaulerIsSurplus(creep, other);
    // A full pad means the clock is short. Keep the extra body until it drains.
    const src = Game.getObjectById(other.source);
    if (src && sourceHaulUrgent(src, 1000)) return false;
    const harvester = getRemoteHarvesterForSource(other.source);
    const mem = harvester && harvester.memory.other;
    const need = mem && mem.haulingRequired;
    if (!(need > 0)) return false;
    const ranked = rankHaulersByCarry(getHaulersBySource()[other.source] || [], other.remoteRoom);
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
    const dest = other.remoteRoom;
    if (dest && isKeeperYieldRoom(dest)) return shouldTrimPoolHauler(creep, dest);
    const src = Game.getObjectById(other.source);
    if (src && sourceHaulUrgent(src, 1000)) return false;
    const colony = Game.rooms[creep.memory.colony];
    if (!colony || (colony.level || 0) < 7) return false;
    if (creep.getActiveBodyparts(CARRY) >= USEFUL_CARRY_PARTS) return false;
    if (!remoteSourcePadBuilt(other.source)) return false;
    const peers = getHaulersBySource()[other.source] || [];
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
    const need = mem && mem.haulingRequired;
    if (!(need > 0)) return true;
    return fatCarry >= need;
}

// Keeper pools: a hauler this far from the best pile, and already mostly full, leaves instead of crossing.
const POOL_CROSS_RANGE = 15;
const POOL_LEAVE_FILL = 0.7;

function pooledKeeperHauler(creep) {
    const remote = creep.memory.other && creep.memory.other.remoteRoom;
    return !!(remote && creep.room && creep.room.name === remote && isKeeperYieldRoom(remote));
}

function shouldDeliver(creep) {
    const used = creep.store.getUsedCapacity();
    if (!used) return false;
    const cap = (creep.store.getCapacity && creep.store.getCapacity()) || 0;
    const remoteRoom = creep.memory.other && creep.memory.other.remoteRoom;
    let leave = false;
    if (used > (creep.store[RESOURCE_ENERGY] || 0)) leave = true;
    else if (creep.isFull) leave = true;
    // isFull is 98%. A body a few units under that still leaves.
    else if (cap > 0 && used >= cap * 0.9) leave = true;
    // Off dest (including SK flee): any cargo goes home. Do not scoop in the hallway.
    else if (!remoteRoom || creep.room.name !== remoteRoom) leave = true;
    // The budget parked this remote (net or energy-per-CPU floor). Nothing
    // more is staffed here, so a part load does not wait for a pile to fill it.
    else if (remoteParkedByBudget(remoteRoom)) leave = true;
    else if (ttlTooLowToWait(creep)) leave = true;
    else {
        // Just entered / still walking to the pad: finish the approach before
        // dumping a trickle home from the portal. Nothing worth taking is not
        // a reason to keep walking.
        const pooled = pooledKeeperHauler(creep);
        let waiting;
        const waitingAt = () => {
            if (waiting === undefined) {
                waiting = pooled ? energyWaitingInPool(creep) : energyWaitingAtAssignment(creep);
            }
            return waiting;
        };
        if (!nearAssignment(creep) && waitingAt()) {
            if (pooled) retargetPoolPickup(creep);
            leave = false;
        } else if (pooled && waitingAt()) {
            const best = bestPoolEnergy(creep);
            const fill = cap > 0 ? used / cap : 1;
            const range = best && creep.pos && creep.pos.getRangeTo(best.pos);
            if (fill >= POOL_LEAVE_FILL && range > POOL_CROSS_RANGE) leave = true;
            else {
                retargetPoolPickup(creep, best);
                leave = false;
            }
        } else {
            // Source empty / no pile: don't sit a regen cycle on a half load.
            leave = used >= CARRY_CAPACITY && !waitingAt();
        }
    }
    if (leave) noteHaulerDepartFill(creep, used, cap);
    return leave;
}

function noteHaulerDepartFill(creep, used, cap) {
    const other = creep.memory.other;
    if (!other || other._df) return;
    const remote = other.remoteRoom;
    if (!remote || !creep.room || creep.room.name !== remote) return;
    other._df = 1;
    const fill = cap > 0 ? used / cap : 1;
    notePoolFill(remote, fill);
}

function remoteParkedByBudget(remoteRoom) {
    try {
        return !!require('remoteBudget').netHeld(remoteRoom);
    } catch (e) { /* budget module optional */
        return false;
    }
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

function drainStandingPile(creep) {
    const pile = bestEnergyPile(creep.room && creep.room.droppedEnergy);
    if (!pile || pile.amount < 50) return false;
    const container = Game.getObjectById(creep.memory.containerID);
    const onPad = container && pickupInRoom(container, creep.room && creep.room.name)
        && container.store
        && creep.pos.getRangeTo(container) <= 1
        && container.store[RESOURCE_ENERGY] > 0;
    if (onPad) return false;
    const other = creep.memory.other || (creep.memory.other = {});
    stampPickup(other, pile.pos);
    aimWithdraw(creep, pile.id);
    return creep.withdrawResource();
}

function pickupFromAssignedContainer(creep, container) {
    if (!pickupInRoom(container, creep.room && creep.room.name)) return false;
    if (container.store && container.store[RESOURCE_ENERGY]) {
        aimWithdraw(creep, container.id);
        return creep.withdrawResource();
    }
    const standing = bestEnergyPile(creep.room && creep.room.droppedEnergy);
    if (standing && standing.amount >= 50) {
        const other = creep.memory.other || (creep.memory.other = {});
        stampPickup(other, standing.pos);
        aimWithdraw(creep, standing.id);
        return creep.withdrawResource();
    }
    if (creep.pos.getRangeTo(container) > 1) {
        return creep.shibMove(container, {range: 1, maxRooms: 1, maxOps: 800});
    }
    const pile = nearestEnergyPile(container.pos, creep.room, 2);
    if (pile) {
        aimWithdraw(creep, pile.id);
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
    // One carry part. A scrap, or energy still in a miner out of reach,
    // is not a reason to stay.
    const worth = CARRY_CAPACITY || 50;
    const container = Game.getObjectById(creep.memory.containerID);
    if (container && container.store && container.store[RESOURCE_ENERGY] >= worth
        && pickupInRoom(container, creep.room && creep.room.name)) return true;
    const onPad = container && energyPileAt(container.pos, creep.room, 1, worth);
    if (onPad) return true;
    const harvester = Game.getObjectById(other.harvester);
    // Read the store once: it is a live getter on the game object.
    const harvesterStore = harvester && harvester.store;
    if (harvesterStore && harvesterStore[RESOURCE_ENERGY] >= worth
        && harvester.pos && harvester.pos.roomName === creep.room.name
        && creep.pos.getRangeTo(harvester) <= 3) return true;
    const anchor = (container && container.pos)
        || (other.pickupX != null ? {x: other.pickupX, y: other.pickupY, roomName: creep.room.name} : null)
        || (harvester && harvester.pos);
    if (anchor && energyPileAt(anchor, creep.room, 3, worth)) return true;
    return false;
}

let poolAnchorTick = -1;
const poolAnchorCache = Object.create(null);

function poolAnchorsFor(creep) {
    const colony = creep.memory.colony;
    const remote = creep.memory.other && creep.memory.other.remoteRoom;
    const room = creep.room;
    if (!colony || !remote || !room) return [];
    if (poolAnchorTick !== Game.time) {
        poolAnchorTick = Game.time;
        for (const k in poolAnchorCache) delete poolAnchorCache[k];
    }
    const key = colony + '|' + remote;
    let list = poolAnchorCache[key];
    if (list) return list;
    list = [];
    const targets = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[colony]) || [];
    for (let i = 0; i < targets.length; i++) {
        const entry = targets[i];
        if (!entry || entry.room !== remote || !entry.source) continue;
        const src = Game.getObjectById(entry.source);
        if (src && src.pos && src.pos.roomName === room.name) list.push(src.pos);
        const hid = src && src.memory && (src.memory.container || src.memory.containerID);
        const pad = hid && Game.getObjectById(hid);
        if (pad && pad.pos && pad.pos.roomName === room.name) list.push(pad.pos);
    }
    const other = creep.memory.other || {};
    if (other.pickupX != null && other.pickupY != null) {
        list.push({x: other.pickupX, y: other.pickupY, roomName: room.name});
    }
    poolAnchorCache[key] = list;
    return list;
}

function bestPoolEnergy(creep) {
    const room = creep.room;
    if (!room) return null;
    const worth = CARRY_CAPACITY || 50;
    const anchors = poolAnchorsFor(creep);
    let best = null;
    let bestAmount = -1;
    let bestRange = Infinity;
    let bestTtl = Infinity;
    const consider = (obj, amount, pos, ttl) => {
        if (!(amount >= worth) || !pos) return;
        const range = creep.pos && creep.pos.getRangeTo ? creep.pos.getRangeTo(pos) : 0;
        const life = ttl != null ? ttl : Infinity;
        if (amount > bestAmount
            || (amount === bestAmount && range < bestRange)
            || (amount === bestAmount && range === bestRange && life < bestTtl)) {
            best = obj;
            bestAmount = amount;
            bestRange = range;
            bestTtl = life;
        }
    };
    for (let i = 0; i < anchors.length; i++) {
        const pos = anchors[i];
        const pile = energyPileAt(pos, room, 3, worth);
        if (pile) consider(pile, pile.amount, pile.pos, pile.ticksToLive);
    }
    const targets = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[creep.memory.colony]) || [];
    const remote = creep.memory.other && creep.memory.other.remoteRoom;
    for (let i = 0; i < targets.length; i++) {
        const entry = targets[i];
        if (!entry || entry.room !== remote || !entry.source) continue;
        const src = Game.getObjectById(entry.source);
        const hid = src && src.memory && (src.memory.container || src.memory.containerID);
        const pad = hid && Game.getObjectById(hid);
        if (pad && pad.store && pickupInRoom(pad, room.name)) {
            consider(pad, pad.store[RESOURCE_ENERGY] || 0, pad.pos, Infinity);
        }
    }
    const assigned = Game.getObjectById(creep.memory.containerID);
    if (assigned && assigned.store && pickupInRoom(assigned, room.name)) {
        consider(assigned, assigned.store[RESOURCE_ENERGY] || 0, assigned.pos, Infinity);
    }
    return best;
}

function energyWaitingInPool(creep) {
    return !!bestPoolEnergy(creep);
}

function retargetPoolPickup(creep, best) {
    const hit = best || bestPoolEnergy(creep);
    if (!hit || !hit.pos) return false;
    const other = creep.memory.other || (creep.memory.other = {});
    stampPickup(other, hit.pos);
    if (hit.structureType === STRUCTURE_CONTAINER) {
        creep.memory.containerID = hit.id;
    } else if (hit.id) {
        if (creep.memory.containerID && creep.memory.containerID !== hit.id) {
            delete creep.memory.containerID;
        }
        aimWithdraw(creep, hit.id);
    }
    return true;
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

// Per-tick energy pile index: one raw room.find(FIND_DROPPED_RESOURCES) per room per Game.time.
let pileIndexTick = -1;
const pileIndex = Object.create(null);

function energyPilesFor(room) {
    // Non-SK rooms: droppedEnergy already holds every energy pile for this tick.
    // Only a room without that list (test harnesses) falls back to the per-tick find.
    if (!roomIsSk(room) && room.droppedEnergy) return room.droppedEnergy;
    if (pileIndexTick !== Game.time) {
        pileIndexTick = Game.time;
        for (const k in pileIndex) delete pileIndex[k];
    }
    let list = pileIndex[room.name];
    if (!list) {
        const raw = room.droppedRaw || room.find(FIND_DROPPED_RESOURCES);
        list = raw.filter(r => r.resourceType === RESOURCE_ENERGY);
        pileIndex[room.name] = list;
    }
    return list;
}

/** Pad overflow in SK rooms is filtered out of room.droppedEnergy. */
function energyPileAt(pos, room, range, minAmount) {
    if (!pos || !room) return null;
    const need = minAmount || 1;
    const roomName = pos.roomName || room.name;
    if (roomName !== room.name) return null;
    const x = pos.x;
    const y = pos.y;
    if (x == null || y == null) return null;
    const lookRange = range || 0;
    // Scans the per-tick energy pile index (not droppedEnergy) so SK pad overflow is still seen.
    const piles = energyPilesFor(room);
    let best = null;
    let bestD = lookRange + 1;
    for (let i = 0; i < piles.length; i++) {
        const r = piles[i];
        if (!(r.amount >= need)) continue;
        const px = r.pos.x;
        const py = r.pos.y;
        if (px < 0 || px > 49 || py < 0 || py > 49) continue;
        const d = Math.max(Math.abs(px - x), Math.abs(py - y));
        if (d > lookRange) continue;
        // Smallest distance wins; ties go to the smallest x, then smallest y.
        if (best === null || d < bestD
            || (d === bestD && (px < best.pos.x || (px === best.pos.x && py < best.pos.y)))) {
            best = r;
            bestD = d;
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

function aimWithdraw(creep, targetId, resource) {
    delete creep.memory.colonyIdle;
    delete creep.memory.parkedSince;
    creep.memory.energyDestination = targetId;
    if (resource && resource !== RESOURCE_ENERGY) creep.memory.lootResource = resource;
    else delete creep.memory.lootResource;
}

function chebyshev(a, b) {
    if (!a || !b || a.x == null || b.x == null) return 99;
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function nearThreat(room, pos) {
    if (!room || !pos) return false;
    const hostiles = room.hostileCreeps;
    if (!hostiles || !hostiles.length) return false;
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.pos) continue;
        if (chebyshev(pos, hostile.pos) <= 3) return true;
    }
    return false;
}

function considerStoredLoot(best, list, anchor, opts) {
    if (!list || !list.length) return best;
    const carry = opts && opts.carry;
    for (let i = 0; i < list.length; i++) {
        const obj = list[i];
        if (!obj || !obj.store || !obj.pos) continue;
        const resource = lootValue.bestResource(obj.store, carry);
        if (!resource) continue;
        best = lootValue.betterLoot(best, {
            id: obj.id,
            resource,
            amount: obj.store[resource],
            range: chebyshev(anchor, obj.pos),
            ticksLeft: obj.ticksToDecay,
        }, opts);
    }
    return best;
}

function opStillLive(memory) {
    const dest = memory && memory.destination;
    if (!dest || typeof Memory === 'undefined' || !Memory) return false;
    const target = Memory.targetRooms && Memory.targetRooms[dest];
    const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest];
    return !!(target || aux);
}

function sealedLootHere(role) {
    const room = role && role.room;
    if (!room) return false;
    const consider = (structure) => {
        if (!structure || !structure.store || !structure.store.getUsedCapacity()) return false;
        return !storeHasWalkableApproach(structure);
    };
    if (consider(room.storage) || consider(room.terminal)) return true;
    if (!role.memory || !role.memory.operation) return false;
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        if (consider(containers[i])) return true;
    }
    return false;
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

// Hauler road maintenance removed (no WORK on remoteHauler). remoteBuilder owns
// decay repair for roads and containers in remote work rooms. The parked
// harvester repairs the pad and nearby roads while the source is empty.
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

/**
 * One destination rule for both the cached target and the picker, so a target
 * the picker selects is never rejected by the cached-target check.
 */
function validDumpTarget(colony, dest, store, exitLinkId) {
    if (!dest || !dest.store || !isRemoteDumpTarget(colony, dest, exitLinkId)) return false;
    const mineralCargo = !lootValue.allowExitLink(store);
    if (mineralCargo && dest.structureType !== STRUCTURE_TERMINAL && dest.structureType !== STRUCTURE_STORAGE) {
        return false;
    }
    const energy = store[RESOURCE_ENERGY] || 0;
    if (dest.structureType === STRUCTURE_TOWER && store.getUsedCapacity() > energy) return false;
    // One validity rule for selector and cache: a full target is invalid, so
    // the picker never chooses a destination the cache check would reject.
    if (typeof dest.store.getFreeCapacity === 'function') {
        const free = mineralCargo
            ? dest.store.getFreeCapacity()
            : dest.store.getFreeCapacity(RESOURCE_ENERGY);
        if (!(free > 0)) return false;
    }
    return true;
}

function dumpTo(creep, dest) {
    if (!dest || !dest.store) {
        delete creep.memory.storageDestination;
        return false;
    }
    const mineralCargo = !lootValue.allowExitLink(creep.store);
    const free = mineralCargo
        ? dest.store.getFreeCapacity()
        : dest.store.getFreeCapacity(RESOURCE_ENERGY);
    if (free <= 0) {
        delete creep.memory.storageDestination;
        return false;
    }
    let blocked = false;
    for (const resourceType in creep.store) {
        const amount = creep.store[resourceType];
        if (typeof amount === 'number' && !(amount > 0)) continue;
        const result = creep.transfer(dest, resourceType);
        if (result === OK) {
            delete creep.memory.storageDestination;
            delete creep.memory.lootResource;
            creep.clearShibMove();
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) {
            creep.shibMove(dest, {range: 1, maxRooms: 1, maxOps: 800, honorMaxOps: true});
            return true;
        }
        // Energy can be full while the terminal still takes the boost.
        if (result === ERR_FULL) {
            blocked = true;
            continue;
        }
    }
    if (blocked) delete creep.memory.storageDestination;
    return false;
}

// BEGIN pickupInRoom
function pickupInRoom(obj, roomName) {
    return !!(obj && obj.pos && roomName && obj.pos.roomName === roomName);
}
// END pickupInRoom

function waitAtPickup(creep) {
    if (creep.pos && creep.pos.isExit && creep.pos.isExit()) {
        if (stepInlandOffExit(creep)) {
            markMoveBlocked(creep);
            return true;
        }
        const {x, y} = creep.pos;
        const nx = x <= 1 ? 3 : x >= 48 ? 46 : x;
        const ny = y <= 1 ? 3 : y >= 48 ? 46 : y;
        if (nx !== x || ny !== y) {
            creep.shibMove(new RoomPosition(nx, ny, creep.room.name), {range: 0, maxRooms: 1, maxOps: 800});
            return true;
        }
    }
    if (creep.room && creep.room.controller && creep.room.controller.my) {
        return waitOffOwnedExit(creep);
    }
    if (creep.pos && creep.pos.checkForRoad && creep.pos.checkForRoad()) {
        const dir = findYieldDirection(creep, null, {improve: true});
        if (dir) {
            creep.move(dir);
            markMoveBlocked(creep);
            return true;
        }
    }
    if (creep.room && ((creep.room.memory && creep.room.memory.sk)
        || (INTEL[creep.room.name] && INTEL[creep.room.name].sk))) {
        const sourceId = creep.memory.other && creep.memory.other.source;
        const source = sourceId && Game.getObjectById(sourceId);
        if (skThreat.trySkIdle(creep, source, 8)) return true;
    }
    return creep.idleFor(5);
}

/** Ticks a hauler may park empty at home before it recycles. */
const PARK_LIMIT = 150;

/** Stamps the first park tick. Loaded creeps clear the stamp. True once the wait exceeds PARK_LIMIT. */
function parkedTooLong(creep) {
    const memory = creep.memory;
    if (creep.store && creep.store.getUsedCapacity()) {
        delete memory.parkedSince;
        return false;
    }
    if (memory.parkedSince === undefined) memory.parkedSince = Game.time;
    return Game.time - memory.parkedSince > PARK_LIMIT;
}

function waitOffOwnedExit(creep) {
    if (parkedTooLong(creep)) {
        console.log('rh.recycle', creep.memory.colony, creep.name, 'reason=parked-too-long');
        return creep.recycleCreep();
    }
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
    // At most one destination resolution per tick, even if deliverResource
    // is re-entered after dumpTo clears a full/failed destination.
    if (memory._dropOffTick === Game.time) return memory.storageDestination;
    memory._dropOffTick = Game.time;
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

    const mineralCargo = !lootValue.allowExitLink(creep.store);

    if (!mineralCargo && creep.memory.exitLink) {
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

    if (mineralCargo) {
        if (colony.terminal && validDumpTarget(colony, colony.terminal, creep.store, memory.exitLink)) {
            memory.storageDestination = colony.terminal.id;
        } else if (colony.storage && validDumpTarget(colony, colony.storage, creep.store, memory.exitLink)) {
            memory.storageDestination = colony.storage.id;
        } else if (!colony.terminal && !colony.storage) {
            memory.resourceDelivery = findClosestOwnedRoom(creep.room.name, false, 4);
        }
        return;
    }

    // No exit link (or it is full). Fill a low tower before the warehouse.
    if (creep.room.name === colony.name && creep.store[RESOURCE_ENERGY] > 0) {
        const tower = closestTowerUnder(creep.pos, colony, towerFillFloor(colony));
        if (tower && validDumpTarget(colony, tower, creep.store, memory.exitLink)) {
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
            && validDumpTarget(colony, dest, creep.store, memory.exitLink)
            && !(destIsPad && !preferPad)
            && !(destIsWarehouse && preferPad);
        if (keep) return;
        memory.storageDestination = undefined;
    }
    if (preferPad && validDumpTarget(colony, pad, creep.store, memory.exitLink)) {
        memory.storageDestination = pad.id;
        return;
    }
    if (warehouse && validDumpTarget(colony, warehouse, creep.store, memory.exitLink)) {
        memory.storageDestination = warehouse.id;
        return;
    }
    // No valid warehouse/pad (e.g. full): fill spawn/extensions via haulerDelivery.
    if (creep.room.name === colony.name) creep.haulerDelivery();
}

function safemodeGeneration(creep) {
    const memory = creep.memory;
    if (memory.safemodeCheck || creep.room.name !== memory.colony) return false;

    // Ghodium already on the creep counts toward the charge.
    const held = creep.store[RESOURCE_GHODIUM] || 0;
    const need = Math.max(0, SAFE_MODE_COST - held);
    const ghodiumHave = held
        + ((creep.room.storage && creep.room.storage.store[RESOURCE_GHODIUM]) || 0)
        + ((creep.room.terminal && creep.room.terminal.store[RESOURCE_GHODIUM]) || 0);
    // The latch is set only when this room cannot do the job now. Otherwise a later % 50 tick may still finish it.
    if (creep.store.getFreeCapacity() < need ||
        ghodiumHave < SAFE_MODE_COST ||
        creep.room.controller.safeModeAvailable >= 2) {
        memory.safemodeCheck = true;
        return false;
    }

    if (held < SAFE_MODE_COST) {
        const ghodiumStorage = (creep.room.storage && (creep.room.storage.store[RESOURCE_GHODIUM] || 0) >= need)
            ? creep.room.storage
            : (creep.room.terminal && (creep.room.terminal.store[RESOURCE_GHODIUM] || 0) >= need)
                ? creep.room.terminal
                : null;
        if (ghodiumStorage) {
            const result = creep.withdraw(ghodiumStorage, RESOURCE_GHODIUM, need);
            if (result === ERR_NOT_IN_RANGE) {
                creep.shibMove(ghodiumStorage);
                return true;
            }
            // A successful withdraw leaves the latch open so the next tick generates.
            memory.storageDestination = undefined;
            creep.clearShibMove();
            if (result !== OK) memory.safemodeCheck = true;
            return true;
        }
        memory.safemodeCheck = true;
        return false;
    }

    const result = creep.generateSafeMode(creep.room.controller);
    if (result === ERR_NOT_IN_RANGE) {
        creep.shibMove(creep.room.controller);
        return true;
    }
    memory.safemodeCheck = true;
    return result === OK;
}

profiler.registerClass(RoleRemoteHauler, 'RemoteHauler');
module.exports = RoleRemoteHauler;
module.exports.pickupInRoom = pickupInRoom;
