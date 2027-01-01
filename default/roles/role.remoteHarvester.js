/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {routeHasBuiltRoads, isSkRoom} = require('bodyHelpers');
const {
    haulWalkTicks,
    noteHaulPath,
    cachedHaulTicks,
    carryEnergyForRate,
    keeperTombstoneShare,
    getMiningRouteRooms,
    skGuardRoom,
    isKeeperYieldRoom,
    noteKeeperHarvest: noteKeeperHarvestPool,
    skGuardBlocksWork,
    remoteCombatBlocksMining,
    remoteEconomySuspended,
    remoteClosedToCivilians,
    civilianShouldFlee,
    obstaclesBlockMining,
    keeperSourceRate,
} = require('remoteMining');
const {travelRouteHops} = require('pathRoute');

function noteKeeperHarvest(creep) {
    if (!creep || !creep.memory) return;
    // Per-source staffing truth: every successful harvest refreshes the source.
    try {
        require('remoteBudget').noteSourceHarvest(creep.memory.other && creep.memory.other.source);
    } catch (e) { /* optional */
    }
    const dest = creep.memory.destination;
    if (!dest) return;
    try {
        const mining = require('remoteMining');
        if (!mining.isKeeperYieldRoom || !mining.isKeeperYieldRoom(dest)) return;
        const guard = skGuardRoom(creep.memory.colony, dest) || dest;
        if (!mining.hasSkAttackerOnSite(guard)) return;
        require('remoteBudget').noteSkHarvest(dest);
    } catch (e) { /* optional */
    }
}
const {
    findBestContainerPos,
    ensureSourceContainerSite,
} = require('planUtils');
const {isBumperCandidate} = require('pathTraffic');
const {getCreepCount} = require('spawnCounts');
const skThreat = require('skThreat');

class RoleRemoteHarvester {
    constructor(creep) {
        const t0 = Game.cpu.getUsed();
        this.creep = creep;
        this.room = creep.room;
        if (!this.creep.memory.other) this.creep.memory.other = {};
        this.source = this.resolveSource();
        const dest = this.creep.memory.destination;
        if (dest && this.creep.room.name !== dest) {
            setHarvestLock(this.creep, false, false);
        }
        const skGuarded = dest && skGuardRoom(this.creep.memory.colony, dest);
        // Corridor/travel: the pad is in dest. Resolving it here used to
        // findInRange(FIND_STRUCTURES) for every RH stacked in a hop room.
        // Cheap id check first: a resolving containerID is already the live
        // pad, so parked harvesters never need refreshContainerTarget()
        // (global resolve / site lookup) on maintenance ticks or when a
        // stale containerSite id is still stamped.
        const cachedContainer = this.creep.memory.containerID
            ? Game.getObjectById(this.creep.memory.containerID) : null;
        if (cachedContainer) {
            this.container = cachedContainer;
        } else if (dest && this.creep.room.name !== dest) {
            this.container = Game.getObjectById(this.creep.memory.containerID)
                || Game.getObjectById(this.creep.memory.containerSite);
        } else if (this.creep.memory.onContainer
            && !this.creep.memory.containerSite && !skGuarded) {
            this.container = Game.getObjectById(this.creep.memory.containerID)
                || Game.getObjectById(this.creep.memory.containerSite);
        } else {
            this.refreshContainerTarget();
        }
        const setupSpent = Game.cpu.getUsed() - t0;
        this.performRoleActions();
        if (setupSpent >= 6 && typeof noteHot === 'function') noteHot('rm.ct', this.room.name, setupSpent);
        if (this.isSkRoom()) skThreat.noteSkRoleCpu('remoteHarvester', Game.cpu.getUsed() - t0);
    }

    resolveSource() {
        const other = this.creep.memory.other;
        if (!other) return undefined;

        let source = other.source ? Game.getObjectById(other.source) : undefined;
        if (source) {
            if (!this.creep.memory.destination) this.creep.memory.destination = source.pos.roomName;
            return source;
        }

        const colony = this.creep.memory.colony;
        const destination = this.creep.memory.destination;
        if (!colony || !destination || !ROOM_REMOTE_TARGETS[colony]) return undefined;

        const inDest = this.creep.room.name === destination;
        const targets = ROOM_REMOTE_TARGETS[colony];
        const tryBind = (sourceId) => {
            if (!sourceId) return undefined;
            const obj = Game.getObjectById(sourceId);
            if (!obj) return undefined;
            other.source = sourceId;
            return obj;
        };

        if (!inDest) {
            if (other.source) return tryBind(other.source);
            const match = _.find(targets, s => s.room === destination);
            return match ? tryBind(match.source) : undefined;
        }

        // In dest a stale id is not coming back. Rebind to a live assigned source.
        if (other.source) {
            const preferred = tryBind(other.source);
            if (preferred) return preferred;
        }
        for (let i = 0; i < targets.length; i++) {
            const s = targets[i];
            if (s.room !== destination) continue;
            const obj = tryBind(s.source);
            if (obj) return obj;
        }
        return undefined;
    }

    refreshContainerTarget() {
        if (!this.source) {
            this.container = Game.getObjectById(this.creep.memory.containerID) || Game.getObjectById(this.creep.memory.containerSite);
            return;
        }
        const resolved = global.resolveSourceContainer(this.source, this.room);
        if (resolved) {
            this.container = resolved;
            this.creep.memory.containerID = resolved.id;
            delete this.creep.memory.containerSite;
            return;
        }
        const site = global.resolveSourceContainerSite(this.source);
        if (site) {
            this.container = site;
            this.creep.memory.containerSite = site.id;
            delete this.creep.memory.containerID;
            return;
        }
        this.container = Game.getObjectById(this.creep.memory.containerID) || Game.getObjectById(this.creep.memory.containerSite);
    }

    performRoleActions() {
        const t0 = Game.cpu.getUsed();
        // The park clock only measures a continuous wait at home. Leaving the
        // colony restarts it, so a stale stamp cannot recycle a working harvester.
        if (this.creep && this.creep.memory.parkedSince !== undefined
            && this.creep.room.name !== this.creep.memory.colony) {
            delete this.creep.memory.parkedSince;
        }
        // Armed for a few ticks after a spike/timeout only. Null (no getUsed) otherwise.
        // mark() returns undefined, so `(fs && fs.mark(..)) || pred()` still runs pred().
        const fs = typeof fineSampler === 'function' ? fineSampler(this.room.name) : null;
        let tag;
        let step;
        if (this.combatFlee()) {
            tag = 'rm.fl';
            step = 'rm.fl';
        } else if ((fs && fs.mark('rm.fl.chk')) || this.suspendedRemote()) {
            tag = 'rm.hk';
            step = 'rm.sus';
        } else if ((fs && fs.mark('rm.sus.chk')) || this.stationaryHarvest()) {
            tag = 'rm.sh';
            step = 'rm.sh';
        } else if ((fs && fs.mark('rm.sh.chk')) || this.housekeeping()) {
            tag = 'rm.hk';
            step = 'rm.hk';
        } else {
            if (fs) fs.mark('rm.hk.chk');
            // rm.hv covers everything harvestSource() does: corridor travelRouteHops,
            // moveToContainerSpot / shibMove in dest, harvestThenBuildPad, and the harvest intent.
            // Offline profiling: attribute rm.hv spikes to one of those branches
            // (corridor travel vs. dest move vs. pad build vs. native intent) before
            // changing any production logic here.
            this.harvestSource();
            tag = 'rm.hv';
            step = 'rm.hv';
        }
        if (fs) fs.mark(step);
        if (tag) {
            const spent = Game.cpu.getUsed() - t0;
            if (typeof noteSubStep === 'function') noteSubStep(tag, this.room.name, spent);
            if (spent >= 6 && typeof noteHot === 'function') noteHot(tag, this.room.name, spent);
        }
    }

    combatFlee() {
        if (!civilianShouldFlee(this.creep)) return false;
        // Clear before fleeHome/idleFor — the role does not run while idle,
        // so a leftover stationary lock would keep them unbumpable in the bunker.
        setHarvestLock(this.creep, false, false);
        this.creep.fleeHome(true);
        return true;
    }

    isSkRoom() {
        return !!((this.room.memory && this.room.memory.sk)
            || (INTEL[this.room.name] && INTEL[this.room.name].sk));
    }

    /**
     * On-container in a non-SK room: harvest/repair only.
     */
    stationaryHarvest() {
        if (!this.creep.memory.onContainer || !this.source) return false;
        if (this.isSkRoom()) return false;
        // Sector-center harvest sits behind an SK. Recheck the guard every tick
        // so an invader wave in the SK room pauses this room too.
        const dest = this.creep.memory.destination;
        if (dest && skGuardRoom(this.creep.memory.colony, dest)) return false;
        // A construction site has no hits. onContainer used to stay set and
        // this shortcut harvested for 49 ticks between build attempts.
        if (!this.container || !this.container.hits) {
            // Cheap id re-check only: a pad finished since the constructor
            // ran may already be stamped in containerID. Re-resolving here
            // keeps a valid parked harvester on the stationary path on
            // every tick (including %50 maintenance ticks) without the
            // global resolve/site lookup refreshContainerTarget() does.
            const cached = this.creep.memory.containerID
                ? Game.getObjectById(this.creep.memory.containerID) : null;
            if (cached && cached.hits) {
                this.container = cached;
            } else {
                setHarvestLock(this.creep, false, false);
                return false;
            }
        }
        if (!this.creep.pos.isEqualTo(this.container.pos)) {
            setHarvestLock(this.creep, false, false);
            return false;
        }
        setHarvestLock(this.creep, true, true);
        delete this.creep.memory.parkedSince;
        if (!this.source.energy) {
            if (this.handleContainer()) return true;
            this.onSourceEmpty();
            return true;
        }
        if (this.handleContainer()) return true;
        const result = this.creep.harvest(this.source);
        if (result === OK) noteKeeperHarvest(this.creep);
        noteKeeperHarvestResult(this.creep, this.source, result);
        if (result === ERR_NOT_IN_RANGE) {
            setHarvestLock(this.creep, false, false);
        } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
            this.onSourceEmpty();
        }
        return true;
    }

    suspendedRemote() {
        const dest = this.creep.memory.destination;
        if (!dest || !remoteEconomySuspended(dest)) return false;
        setHarvestLock(this.creep, false, false);
        this.creep.recycleCreep();
        return true;
    }

    housekeeping() {
        // SK Safety - Throttled
        if (this.isSkRoom() && this.creep.skSafety()) {
            setHarvestLock(this.creep, false, false);
            return true;
        }

        if (this.retargetOrRecycle()) return true;

        // Don't sit on keepers while the SKAttacker is queued, spawning, traveling, or dead.
        const dest = this.creep.memory.destination;
        if (dest && skGuardBlocksWork(this.creep.memory.colony, dest)) {
            setHarvestLock(this.creep, false, false);
            if (this.creep.room.name === this.creep.memory.colony) {
                waitOffSpawn(this.creep);
                return true;
            }
            this.creep.fleeHome(true);
            return true;
        }

        // Throttled viability check - recycle if the remote is no longer assigned to this colony
        if (Game.time % 50 === 0 && this.creep.memory.destination && INTEL[this.creep.memory.destination]) {
            const intel = INTEL[this.creep.memory.destination];
            const colony = Game.rooms[this.creep.memory.colony];
            const hostile = remoteClosedToCivilians(intel);
            const drop = Memory._cpuDrop && Memory._cpuDrop[this.creep.memory.destination];
            const dropped = (Memory.avoidRemotes && Memory.avoidRemotes.includes(this.creep.memory.destination))
                || !!(drop && (drop.until || drop) > Game.time);
            const destIsSk = intel.sk || (global.isSourceKeeperRoomName && global.isSourceKeeperRoomName(this.creep.memory.destination));
            const destIsCenter = global.isSectorCenterRoomName && global.isSectorCenterRoomName(this.creep.memory.destination);
            const skUnsafe = (destIsSk || destIsCenter) && (!SK_MINING || !colony || colony.level < SK_MINING_LEVEL);
            // Transient combat is not a recycle: stay assigned, flee only in range.
            if (hostile || obstaclesBlockMining(intel, this.creep.memory.colony, this.creep.memory.destination)
                || dropped || skUnsafe || !intel.sources) {
                if (hostile) this.room.cacheRoomIntel(true);
                return this.creep.recycleCreep();
            }
        }

        if (this.creep.memory.other && this.creep.memory.other.source) {
            const needInit = !this.creep.memory.other.haulingRequired;
            if (needInit || Game.time % 50 === 0) {
                const sourceInfo = _.find(ROOM_REMOTE_TARGETS[this.creep.memory.colony], (s) => s.source === this.creep.memory.other.source);
                if (sourceInfo) updateHaulingRequired(this.creep, sourceInfo, !needInit);
            }
        }

        // Periodically check the container
        if (this.creep.memory.onContainer && this.container && !this.creep.pos.isEqualTo(this.container.pos)) {
            setHarvestLock(this.creep, false, false);
        }
        return false;
    }

    /**
     * Source pruned from this colony: bind an unstaffed assigned source, else recycle.
     * Must run at home too — fled bodies used to wait for dest and fill the spawn cap.
     */
    retargetOrRecycle() {
        const colony = this.creep.memory.colony;
        if (!colony) return false;
        const atHome = this.creep.room.name === colony;
        if (!atHome && Game.time % 50 !== 0) return false;
        const targets = ROOM_REMOTE_TARGETS[colony];
        const postReset = global.isPostResetDangerWindow && global.isPostResetDangerWindow();
        // Empty list after a global reset is a cache miss. Funnel/steal empty is a drop.
        if (!targets || !targets.length) {
            if (postReset) return false;
            console.log('rm.recycle', colony, this.creep.name, 'reason=no-remote-targets');
            return this.creep.recycleCreep();
        }
        const sourceId = this.creep.memory.other && this.creep.memory.other.source;
        if (sourceId && targets.some(s => s.source === sourceId)) return false;
        const pick = pickRetargetSource(this.creep, targets);
        if (pick) {
            bindRemoteSource(this.creep, pick);
            this.source = Game.getObjectById(pick.source) || undefined;
            this.container = undefined;
            return false;
        }
        if (postReset) return false;
        return this.creep.recycleCreep();
    }

    harvestSource() {
        if (!this.source) {
            this.source = this.resolveSource();
            if (this.source) return this.harvestSource();

            const dest = this.creep.memory.destination;
            if (!dest || typeof dest !== 'string') return this.creep.recycleCreep();

            if (this.creep.room.name !== dest) {
                setHarvestLock(this.creep, false, false);
                delete this.creep.memory.parkedSince;
                const guardBlocks = skGuardBlocksWork(this.creep.memory.colony, dest);
                if (guardBlocks) skThreat.noteSkAvoid(dest, 1);
                if (remoteCombatBlocksMining(dest) || guardBlocks) {
                    if (this.creep.room.name === this.creep.memory.colony) {
                        waitOffSpawn(this.creep);
                        return;
                    }
                    this.creep.fleeHome(true);
                    return;
                }
                const colony = this.creep.memory.colony;
                const route = colony ? getMiningRouteRooms(colony, dest) : [];
                const inOwned = typeof MY_ROOM_SET !== 'undefined' && MY_ROOM_SET && MY_ROOM_SET.has
                    && MY_ROOM_SET.has(this.creep.room.name);
                return travelRouteHops(this.creep, dest, route, {
                    range: 23,
                    hopOps: inOwned ? 800 : 2000,
                    moveOptions: inOwned ? {ignoreCreeps: true} : undefined,
                });
            }
            // Assigned sources are visible in dest. Stale id / empty claim: recycle.
            return this.creep.recycleCreep();
        }

        if (!this.container || Game.time % 5 === 0) this.refreshContainerTarget();

        const built = this.container && this.container.hits;
        if (!built) {
            return this.harvestThenBuildPad();
        }

        if (!this.moveToContainerSpot()) return;

        // Build/repair consumes the work intent — do not harvest the same tick.
        if (this.handleContainer()) return;

        this.handleDroppedResources();

        if (this.source && !this.source.energy) {
            this.onSourceEmpty();
            return;
        }

        const result = this.creep.harvest(this.source);
        noteKeeperHarvestResult(this.creep, this.source, result);
        if (result === OK) {
            noteKeeperHarvest(this.creep);
            if (!this.creep.memory.other.haulingRequired) {
                const sourceInfo = _.find(ROOM_REMOTE_TARGETS[this.creep.memory.colony], (s) => s.source === this.creep.memory.other.source);
                if (sourceInfo) updateHaulingRequired(this.creep, sourceInfo);
            }
        } else if (result === ERR_NOT_IN_RANGE) {
            this.creep.shibMove(this.source);
        } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
            this.onSourceEmpty();
        }
    }

    switchSource(sourceId) {
        const src = Game.getObjectById(sourceId);
        if (!src) return false;
        const other = this.creep.memory.other;
        const prev = other.source;
        other.source = sourceId;
        if (prev && prev !== sourceId) other.pair = prev;
        this.creep.memory.onContainer = undefined;
        this.creep.memory.containerID = undefined;
        this.source = src;
        this.container = undefined;
        setHarvestLock(this.creep, false, false);
        return true;
    }

    sleepUntilRegen() {
        if (this.room.hostileCreeps && this.room.hostileCreeps.length) return;
        if (!this.source) return;
        // SK / SK-guarded: idle only until before the next spook, and only
        // while the guard is on site with no live keeper.
        if (this.isSkRoom() || skGuardRoom(this.creep.memory.colony, this.creep.memory.destination)) {
            skThreat.trySkIdle(this.creep, this.source);
            return;
        }
        const regen = this.source.ticksToRegeneration || 1;
        this.creep.idleFor(Math.max(1, regen));
    }

    /**
     * Stand on the container/site. A bumpable friendly (hauler on the pad) is
     * claimed with range 0 so traffic can shove them. Unbumpable occupants
     * (parked harvester, enemy): stay at range 1 and harvest.
     * Transfer into the pad if a friendly is sitting on it (does not consume WORK).
     */
    moveToContainerSpot() {
        if (this.creep.pos.isEqualTo(this.container.pos)) {
            setHarvestLock(this.creep, true, true);
            return true;
        }
        setHarvestLock(this.creep, false, false);
        const occupant = this.container.pos.checkForCreep();
        const blocked = occupant && occupant.id !== this.creep.id;
        const bumpable = blocked && occupant.my && isBumperCandidate(occupant);
        if (!blocked || bumpable) {
            this.creep.shibMove(this.container, {range: 0});
            if (!blocked) return false;
            if (!this.creep.pos.isNearTo(this.container)) return false;
        } else if (!this.creep.pos.isNearTo(this.container)) {
            this.creep.shibMove(this.container, {range: 1});
            return false;
        }
        if (occupant && occupant.my && this.creep.store[RESOURCE_ENERGY] && this.container.store
            && this.container.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            this.creep.transfer(this.container, RESOURCE_ENERGY);
        }
        return true;
    }

    onSourceEmpty() {
        const pair = this.creep.memory.other && this.creep.memory.other.pair;
        if (pair && !this.isSkRoom()) {
            const alt = Game.getObjectById(pair);
            if (alt && alt.energy > 0) {
                this.switchSource(pair);
                return;
            }
            if (alt && !alt.energy) {
                const here = (this.source && this.source.ticksToRegeneration) || 1;
                const there = alt.ticksToRegeneration || here;
                // Walk only when the other source refills well before this one.
                if (there + 5 < here) {
                    this.switchSource(pair);
                    this.sleepUntilRegen();
                    return;
                }
            }
        }
        const carry = this.creep.store[RESOURCE_ENERGY];
        const dropped = energyOnTile(this.creep.pos);
        // Repairing a road consumes carry, so skip the bounded lookup entirely
        // when empty. This avoids a findInRange scan on every idle tick.
        const road = carry ? decayingRoadInRange(this.creep, REPAIR_RANGE, PAD_REPAIR_RATIO) : null;
        const intent = pickPadIdleWork(carry, this.container, road, dropped);
        if (intent === 'repair-container') {
            this.creep.repair(this.container);
            return;
        }
        if (intent === 'build-container') {
            this.creep.build(this.container);
            return;
        }
        if (intent === 'pickup') {
            this.creep.pickup(dropped);
            return;
        }
        if (intent === 'repair-road') {
            this.creep.repair(road);
            return;
        }
        if (intent === 'wait-energy') {
            if (this.isSkRoom() || skGuardRoom(this.creep.memory.colony, this.creep.memory.destination)) {
                skThreat.trySkIdle(this.creep, this.source);
            } else {
                this.creep.idleFor(3);
            }
            return;
        }
        if (intent === 'short-idle') {
            if (this.isSkRoom() || skGuardRoom(this.creep.memory.colony, this.creep.memory.destination)) {
                // Wake before any spook so skSafety runs on the wake tick.
                skThreat.trySkIdle(this.creep, this.source);
                return;
            }
            const regen = this.source && this.source.ticksToRegeneration;
            this.creep.idleFor(Math.max(1, Math.min(5, regen || 1)));
            return;
        }
        this.sleepUntilRegen();
    }

    handleContainer() {
        if (!this.container || !this.container.hits) return false;
        const store = this.container.store;
        const containerStore = store ? store.getUsedCapacity() : 0;
        const damaged = hitsBelowRatio(this.container, PAD_REPAIR_RATIO);
        const sourceEmpty = !this.source || !this.source.energy;
        const full = store && !store.getFreeCapacity(RESOURCE_ENERGY);
        const carry = this.creep.store[RESOURCE_ENERGY];
        // Repair only on an empty source. Skipping harvest while the pad is
        // full left ~half the remote potential in the source until regen.
        // Stop at PAD_REPAIR_RATIO so we do not over-repair to hitsMax.
        if (damaged && sourceEmpty) {
            if (carry) {
                this.creep.repair(this.container);
                return true;
            }
            if (store && store[RESOURCE_ENERGY]) {
                this.creep.withdraw(this.container, RESOURCE_ENERGY);
                return true;
            }
        }
        if (carry && store && store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            this.creep.transfer(this.container, RESOURCE_ENERGY);
        }
        this.creep.memory.energyAmount = containerStore;
        this.creep.memory.energyId = this.container.id;
        if (full) this.handleDroppedResources();
        return false;
    }

    harvestThenBuildPad() {
        if (!this.container) {
            ensureSourceContainerSite(this.source, this.room);
            this.refreshContainerTarget();
        }
        const padPos = (this.container && this.container.pos) || findBestContainerPos(this.source);
        if (padPos) {
            if (!this.creep.pos.isEqualTo(padPos)) {
                setHarvestLock(this.creep, false, false);
                const occupant = padPos.checkForCreep && padPos.checkForCreep();
                const blocked = occupant && occupant.id !== this.creep.id;
                const bumpable = blocked && occupant.my && isBumperCandidate(occupant);
                if (!blocked || bumpable) {
                    this.creep.shibMove(padPos, {range: 0});
                    if (!blocked) return;
                    if (!this.creep.pos.isNearTo(padPos)) return;
                } else if (!this.creep.pos.isNearTo(padPos)) {
                    return this.creep.shibMove(padPos, {range: 1});
                }
            } else if (this.container && this.container.hits) {
                setHarvestLock(this.creep, true, true);
            } else {
                // Standing on the construction site: unbumpable, but not onContainer
                // (a site has no hits; the harvest shortcut must not skip build).
                setHarvestLock(this.creep, false, true);
            }
        } else if (!this.creep.pos.isNearTo(this.source)) {
            return this.creep.shibMove(this.source);
        }

        const site = this.container && this.container.progressTotal && !this.container.hits
            ? this.container : null;
        const sourceEnergy = this.source && this.source.energy;
        const carry = this.creep.store[RESOURCE_ENERGY] || 0;

        // Harvest every tick the source has energy so overflow drops for haulers
        // and builders. Build only as fallback: regen window, or carry-full with
        // no builder on the pad.
        if (site && carry && (!sourceEnergy || (!this.creep.store.getFreeCapacity() && !padBuilderActive(this.room, site.id)))) {
            this.creep.build(site);
            this.handleDroppedResources();
            return;
        }
        if (site && !sourceEnergy && !carry) {
            const dropped = energyOnTile(this.creep.pos);
            if (dropped) {
                this.creep.pickup(dropped);
                this.handleDroppedResources();
                return;
            }
        }

        this.handleDroppedResources();

        const result = this.creep.harvest(this.source);
        noteKeeperHarvestResult(this.creep, this.source, result);
        if (result === OK) {
            noteKeeperHarvest(this.creep);
            this.handleDroppedResources();
            if (!this.creep.memory.other.haulingRequired) {
                const sourceInfo = _.find(ROOM_REMOTE_TARGETS[this.creep.memory.colony], (s) => s.source === this.creep.memory.other.source);
                if (sourceInfo) updateHaulingRequired(this.creep, sourceInfo);
            }
        } else if (result === ERR_NOT_IN_RANGE) {
            this.creep.shibMove(this.source);
        } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
            this.onSourceEmpty();
        }
    }

    handleDroppedResources() {
        // Stamp only. Pickup would consume the harvest intent on a 1-CARRY body.
        const dropped = energyOnTile(this.creep.pos);
        if (dropped) {
            this.creep.memory.energyAmount = dropped.amount;
            this.creep.memory.energyId = dropped.id;
        } else {
            this.creep.memory.energyAmount = undefined;
            this.creep.memory.energyId = undefined;
        }
    }
}

const SPAWN_STEP = [
    [0, -1, TOP], [1, -1, TOP_RIGHT], [1, 0, RIGHT], [1, 1, BOTTOM_RIGHT],
    [0, 1, BOTTOM], [-1, 1, BOTTOM_LEFT], [-1, 0, LEFT], [-1, -1, TOP_LEFT],
];

function minSpawnRange(room, x, y) {
    const spawns = room.spawns || [];
    let min = 99;
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!s || !s.my || !s.pos) continue;
        const r = Math.max(Math.abs(s.pos.x - x), Math.abs(s.pos.y - y));
        if (r < min) min = r;
    }
    return min;
}

function onSpawnApron(creep, range) {
    return minSpawnRange(creep.room, creep.pos.x, creep.pos.y) <= (range || 1);
}

function tileWalkable(room, x, y) {
    if (x < 2 || x > 47 || y < 2 || y > 47) return false;
    if (room.getTerrain().get(x, y) === TERRAIN_MASK_WALL) return false;
    const hub = room.hub;
    if (hub && hub.x === x && hub.y === y) return false;
    return true;
}

let retargetClaimTick = -1;
const retargetClaimed = new Set();

function pickRetargetSource(creep, targets) {
    if (retargetClaimTick !== Game.time) {
        retargetClaimTick = Game.time;
        retargetClaimed.clear();
    }
    const colony = creep.memory.colony;
    const dest = creep.memory.destination;
    let fallback = null;
    for (let i = 0; i < targets.length; i++) {
        const s = targets[i];
        if (!s || !s.source || !s.room) continue;
        if (retargetClaimed.has(s.source)) continue;
        if (getCreepCount(undefined, 'remoteHarvester', s.room, undefined, undefined, s.source)) continue;
        if (skGuardBlocksWork(colony, s.room) || remoteCombatBlocksMining(s.room)) continue;
        if (s.room === dest) {
            retargetClaimed.add(s.source);
            return s;
        }
        if (!fallback) fallback = s;
    }
    if (fallback) retargetClaimed.add(fallback.source);
    return fallback;
}

function bindRemoteSource(creep, pick) {
    if (!creep.memory.other) creep.memory.other = {};
    creep.memory.destination = pick.room;
    creep.memory.other.source = pick.source;
    creep.memory.assignment = pick.source;
    creep.memory.other.skRoom = skGuardRoom(creep.memory.colony, pick.room) || undefined;
    creep.memory.onContainer = undefined;
    creep.memory.containerID = undefined;
    creep.memory.containerSite = undefined;
    retargetClaimed.add(pick.source);
    setHarvestLock(creep, false, false);
}

/** Idle remotes were parking on the spawn and blocking eggs. */
/** Ticks a harvester may park empty before it recycles. */
const PARK_LIMIT = 150;

/** Stamps the first park tick. Loaded creeps clear the stamp. True once the wait exceeds PARK_LIMIT. */
function parkedTooLong(creep) {
    const memory = creep.memory;
    // A harvester's store is pad energy, not a delivery run. Cargo must not reset the park clock.
    if (memory.parkedSince === undefined) memory.parkedSince = Game.time;
    return Game.time - memory.parkedSince > PARK_LIMIT;
}

function waitOffSpawn(creep) {
    if (parkedTooLong(creep)) {
        console.log('rm.recycle', creep.memory.colony, creep.name, 'reason=parked-too-long');
        return creep.recycleCreep();
    }
    if (creep.parkOffBunkerTraffic && creep.parkOffBunkerTraffic(true)) return true;
    const {x, y} = creep.pos;
    if (x <= 2 || x >= 47 || y <= 2 || y >= 47) {
        const nx = x <= 2 ? 4 : x >= 47 ? 45 : x;
        const ny = y <= 2 ? 4 : y >= 47 ? 45 : y;
        creep.shibMove(new RoomPosition(nx, ny, creep.room.name), {range: 0});
        return true;
    }
    if (onSpawnApron(creep, 2)) {
        if (stepOffSpawnApron(creep)) return true;
    }
    return creep.idleFor(10);
}

function stepOffSpawnApron(creep) {
    const room = creep.room;
    const {x, y} = creep.pos;
    for (let i = 0; i < SPAWN_STEP.length; i++) {
        const nx = x + SPAWN_STEP[i][0];
        const ny = y + SPAWN_STEP[i][1];
        if (minSpawnRange(room, nx, ny) <= 2) continue;
        if (!tileWalkable(room, nx, ny)) continue;
        if (creep.move(SPAWN_STEP[i][2]) === OK) return true;
    }
    let best = null;
    let bestScore = Infinity;
    for (let dx = -4; dx <= 4; dx++) {
        for (let dy = -4; dy <= 4; dy++) {
            if (!dx && !dy) continue;
            const nx = x + dx;
            const ny = y + dy;
            const spawnRange = minSpawnRange(room, nx, ny);
            if (spawnRange <= 2) continue;
            if (!tileWalkable(room, nx, ny)) continue;
            const score = dx * dx + dy * dy - spawnRange * 4;
            if (score < bestScore) {
                bestScore = score;
                best = {x: nx, y: ny};
            }
        }
    }
    if (!best) return false;
    creep.shibMove(new RoomPosition(best.x, best.y, room.name), {range: 0});
    return true;
}

function setHarvestLock(creep, onFinishedPad, onWorkTile) {
    if (!creep.memory.other) creep.memory.other = {};
    creep.memory.onContainer = onFinishedPad ? true : undefined;
    creep.memory.other.stationary = onWorkTile ? true : undefined;
}

function energyOnTile(pos) {
    if (!pos) return null;
    const looks = pos.lookFor(LOOK_RESOURCES);
    for (let i = 0; i < looks.length; i++) {
        if (looks[i].resourceType === RESOURCE_ENERGY && looks[i].amount > 0) return looks[i];
    }
    return null;
}

// Repair the pad / nearby roads below this ratio; constructionWork uses the
// same 0.75 stop. Topping a container to hitsMax spends haul energy for no yield.
const PAD_REPAIR_RATIO = 0.75;
const REPAIR_RANGE = 3;

function hitsBelowRatio(structure, ratio) {
    return !!(structure && structure.hits && structure.hitsMax
        && structure.hits < structure.hitsMax * ratio);
}

/**
 * What a parked remote harvester should do when the source is empty.
 * Harvest remains the caller's job while the source has energy.
 */
function pickPadIdleWork(carry, container, nearbyRoad, dropped) {
    // Built pad (hits) vs construction site (progressTotal, no hits).
    if (container && container.hits) {
        if (hitsBelowRatio(container, PAD_REPAIR_RATIO)) {
            if (carry) return 'repair-container';
            if (dropped) return 'pickup';
        }
        if (carry && nearbyRoad) return 'repair-road';
        return 'sleep';
    }
    if (container && container.progressTotal) {
        if (carry) return 'build-container';
        if (dropped) return 'pickup';
        return 'wait-energy';
    }
    if (carry && nearbyRoad) return 'repair-road';
    return 'short-idle';
}

function decayingRoadInRange(creep, range, ratio) {
    if (!creep || !creep.pos) return null;
    const pos = creep.pos;
    const r = typeof range === 'number' && isFinite(range) && range >= 0 ? Math.floor(range) : 3;
    const threshold = typeof ratio === 'number' && isFinite(ratio) ? ratio : 0.75;
    const roadType = typeof STRUCTURE_ROAD !== 'undefined' ? STRUCTURE_ROAD : 'road';
    const isRoad = (s) => {
        if (!s) return false;
        const t = s.structureType || s.type;
        return !t || t === roadType || t === 'road';
    };
    const normalize = (found) => {
        if (Array.isArray(found)) return found;
        if (!found || typeof found !== 'object') return null;
        if (found.hits !== undefined || found.structureType || found.type) return [found];
        const out = [];
        for (const key in found) {
            const v = found[key];
            if (Array.isArray(v)) out.push.apply(out, v);
            else if (v && typeof v === 'object' && (v.hits !== undefined || v.structureType || v.type)) out.push(v);
        }
        return out;
    };
    let found = null;
    // room.roads is the cached per-room road list, so filtering it by range
    // is a plain JS loop with no native lookup and no all-structure scan.
    // The bounded area lookup is the fallback when roads are unavailable;
    // findInRange(FIND_STRUCTURES) is the last resort.
    if (creep.room && Array.isArray(creep.room.roads)) {
        found = creep.room.roads;
    } else if (typeof pos.lookForAtArea === 'function'
        || (creep.room && typeof creep.room.lookForAtArea === 'function')) {
        if (typeof pos.x !== 'number' || typeof pos.y !== 'number') return null;
        const lookType = typeof LOOK_STRUCTURES !== 'undefined' ? LOOK_STRUCTURES : 'structures';
        const top = Math.max(0, pos.y - r);
        const bottom = Math.min(49, pos.y + r);
        const left = Math.max(0, pos.x - r);
        const right = Math.min(49, pos.x + r);
        found = typeof pos.lookForAtArea === 'function'
            ? pos.lookForAtArea(lookType, top, left, bottom, right, true)
            : creep.room.lookForAtArea(lookType, top, left, bottom, right, true);
    } else if (typeof pos.findInRange === 'function') {
        const findType = typeof FIND_STRUCTURES !== 'undefined' ? FIND_STRUCTURES : 1;
        found = pos.findInRange(findType, r, {
            filter: (s) => isRoad(s) && hitsBelowRatio(s, threshold),
        });
    } else {
        return null;
    }
    // Normalize array and coordinate-keyed object results before filtering.
    const candidates = normalize(found);
    if (!candidates || !candidates.length) return null;
    let best = null;
    let bestRatio = threshold;
    for (let i = 0; i < candidates.length; i++) {
        const road = candidates[i];
        if (!road || !isRoad(road)) continue;
        const roadPos = road.pos || road;
        if (!roadPos || typeof roadPos.x !== 'number' || typeof roadPos.y !== 'number'
            || typeof pos.x !== 'number' || typeof pos.y !== 'number') continue;
        // Range first: only in-range roads have their hits examined, so a
        // room full of structures/roads elsewhere costs no hits checks.
        // room.roads above is exclusive when available; lookForAtArea and
        // findInRange(FIND_STRUCTURES) are only fallbacks.
        if (Math.abs(roadPos.x - pos.x) > r || Math.abs(roadPos.y - pos.y) > r) continue;
        if (!hitsBelowRatio(road, threshold)) continue;
        const rr = road.hits / road.hitsMax;
        if (rr < bestRatio) {
            best = road;
            bestRatio = rr;
        }
    }
    return best;
}

function padBuilderActive(room, siteId) {
    if (!room) return false;
    if (room._padBuilderTick === Game.time && room._padBuilderSite === siteId) return room._padBuilderActive;
    room._padBuilderTick = Game.time;
    room._padBuilderSite = siteId;
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        const role = c.memory && c.memory.role;
        if (role !== 'remoteBuilder' && role !== 'roadBuilder') continue;
        if (siteId && c.memory.constructionSite === siteId) {
            room._padBuilderActive = true;
            return true;
        }
        if (c.store && c.store[RESOURCE_ENERGY]) {
            room._padBuilderActive = true;
            return true;
        }
    }
    room._padBuilderActive = false;
    return false;
}

function noteKeeperHarvestResult(creep, _source, result) {
    if (result !== OK || !creep || !creep.memory) return;
    const dest = creep.memory.destination;
    if (!dest || !isKeeperYieldRoom(dest)) return;
    const work = creep.getActiveBodyparts ? creep.getActiveBodyparts(WORK) : 0;
    const taken = work * ((typeof HARVEST_POWER === 'number' && HARVEST_POWER) || 2);
    if (taken > 0) noteKeeperHarvestPool(dest, taken);
}

function updateHaulingRequired(creep, sourceInfo, onlyIfChanged) {
    if (!creep || !creep.memory || !sourceInfo) return;
    if (!creep.memory.destination) {
        if (Game.time % 50 === 0) {
            console.log('rm.haulReq', creep.name, 'reason=no-destination');
        }
        return;
    }
    if (!creep.memory.other) creep.memory.other = {};
    const roadsBuilt = routeHasBuiltRoads(creep.memory.colony, creep.memory.destination);
    const sourceId = (creep.memory.other && creep.memory.other.source) || sourceInfo.source;
    const src = sourceId && Game.getObjectById(sourceId);
    if (src && src.pos) noteHaulPath(creep.memory.colony, sourceId, src.pos, roadsBuilt);
    const walk = haulWalkTicks(creep.memory.colony, creep.memory.destination, sourceInfo.score, {
        sourceId: sourceId,
        onRoads: roadsBuilt,
    });
    const power = creep.getActiveBodyparts(WORK) * HARVEST_POWER;
    const destIntel = INTEL[creep.memory.destination];
    const reserved = destIntel && destIntel.reservation === MY_USERNAME;
    const keeperYield = isSkRoom(creep.memory.destination)
        || !!(destIntel && destIntel.sk)
        || !!(global.isSectorCenterRoomName && global.isSectorCenterRoomName(creep.memory.destination));
    // Actual regen. Sizing for a future reservation doubled carry while the
    // source was still on the neutral 1500 cap.
    const sourceCap = keeperYield ? SOURCE_ENERGY_KEEPER_CAPACITY
        : (reserved ? SOURCE_ENERGY_CAPACITY : SOURCE_ENERGY_NEUTRAL_CAPACITY);
    const tombShare = power > 0 ? keeperTombstoneShare(creep.memory.destination) : 0;
    if (onlyIfChanged && creep.memory.other.haulingRequired
        && creep.memory.other.haulingLinkFed === undefined
        && creep.memory.other.haulingScore === sourceInfo.score
        && creep.memory.other.haulingWalk === walk
        && creep.memory.other.haulingRoads === roadsBuilt
        && creep.memory.other.haulingSourceCap === sourceCap
        && creep.memory.other.haulingPower === power
        && creep.memory.other.haulingTomb === tombShare) {
        return;
    }
    const rate = keeperSourceRate({sourceEnergy: sourceCap, power: power, tombShare: tombShare});
    const maxRate = rate.maxRate;
    const actualRate = rate.actualRate;
    creep.memory.other.haulingScore = sourceInfo.score;
    creep.memory.other.haulingWalk = walk;
    creep.memory.other.haulingRoads = roadsBuilt;
    creep.memory.other.haulingSourceCap = sourceCap;
    creep.memory.other.haulingPower = power;
    creep.memory.other.haulingTomb = tombShare;
    creep.memory.other.harvestRate = actualRate;
    delete creep.memory.other.haulingLinkFed;
    delete creep.memory.other.haulingEffectiveScore;
    // A measured path is storage-to-source ticks (swamp included). Carry has
    // to cover that round trip plus pickup/dropoff, with 12% margin.
    // Until the search lands, keep the hop-floor buffer.
    const measured = cachedHaulTicks(creep.memory.colony, sourceId, roadsBuilt) > 0;
    if (keeperYield) {
        // Same sizing path as the body builder and spawn-need count: the room's
        // saturation rate over the one-way walk, not this creep's current WORK.
        const avoid = Math.min(Math.max(0, skThreat.skAvoidTicks(creep.memory.destination) || 0),
            ENERGY_REGEN_TIME * 0.25);
        // Lazy require: only keeper-yield remotes need the SK sizing module.
        const carryParts = require('skSizing').skHaulerCarryTotal(avoid, sourceCap, walk, HARVEST_POWER);
        creep.memory.other.haulingRequired = carryParts * CARRY_CAPACITY;
    } else if (measured) {
        creep.memory.other.haulingRequired = carryEnergyForRate(actualRate, walk, {
            onRoads: roadsBuilt,
        });
    } else {
        const roundTripBuffer = roadsBuilt ? 1.25 : 1.4;
        creep.memory.other.haulingRequired = actualRate * walk * 2 * roundTripBuffer;
    }
}

profiler.registerClass(RoleRemoteHarvester, 'RemoteHarvester');
RoleRemoteHarvester.PAD_REPAIR_RATIO = PAD_REPAIR_RATIO;
RoleRemoteHarvester.pickPadIdleWork = pickPadIdleWork;
RoleRemoteHarvester.decayingRoadInRange = decayingRoadInRange;
module.exports = RoleRemoteHarvester;
