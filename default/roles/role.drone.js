/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const ExpansionControl = require('module.expansion');
const {
    isCriticalBuildStructureType, roomHasCriticalBuildSites, roomMissingUpgradePad,
    isSourcePadConstructionSite, droneDefersSourcePadSites,
    roomBootstrapping, bootstrapDefersStructure,
} = require('bodyHelpers');
const {towerFillFloor, closestTowerUnder, lowestTowerUnder, TOWER_FILL_URGENT} = require('spawnFlow');
const {rebuildIsSafe} = require('hcAuxiliaryOps');

class RoleDrone {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        this.creep.say('🤖', true);
        if (this.houseKeeping()) return;
        if (this.creep.memory.idleRecycle && this.recycleSelf()) return;
        const flags = droneRoomFlags(this.room);
        if (flags.harvestSitters && flags.harvestSitters[this.creep.id]) {
            this.creep.memory.working = undefined;
            this.energyCollection();
            return;
        }
        const energy = this.creep.store.getUsedCapacity(RESOURCE_ENERGY) || 0;
        if (energy === 0) {
            this.creep.memory.working = undefined;
            this.energyCollection();
            return;
        }
        if (!this.creep.memory.working) {
            if (this.creep.isFull) this.creep.memory.working = true;
            else {
                this.energyCollection();
                return;
            }
        }
        this.jobManager();
    }

    houseKeeping() {
        // SK Safety - Throttled
        if ((this.room.memory.sk || (INTEL[this.room.name] && INTEL[this.room.name].sk)) && this.creep.skSafety()) return true;

        // Boosting
        if (this.creep.tryToBoost()) return true;

        // Rebuild drones step away from an armed hostile, staying in this room.
        // Start at REBUILD_HOSTILE_RANGE and keep going until the larger
        // REBUILD_FLEE_RANGE is clear or an escort is adjacent.
        // Armed-hostile list is cached per tick and shared by every drone in the room.
        // Skip the bootstrap check and range checks entirely when the room is clear.
        // CPU: the armed-hostile list is read from the per-tick room cache. Do not
        // add a per-drone FIND_HOSTILE_CREEPS scan here (PR #607 rollback).
        const isRebuild = isRebuildBootstrap(this.creep, this.room);
        const armedInRoom = isRebuild ? rebuildArmedHostiles(this.room).length > 0 : false;
        if (isRebuild && (armedInRoom || this.creep.memory.retreating)) {
            const near = armedInRoom ? rebuildArmedWithin(this.creep, REBUILD_HOSTILE_RANGE) : [];
            const threats = near.length ? near
                : (this.creep.memory.retreating ? rebuildArmedWithin(this.creep, REBUILD_FLEE_RANGE) : []);
            if (threats.length && !rebuildEscortCovering(this.creep, threats)) {
                clearRebuildWorkForRetreat(this.creep);
                // Last tick an armed threat was in flee range. The quiet timer
                // counts from here, so the drone keeps retreating while threats persist.
                this.creep.memory.retreatSeen = Game.time;
                // Start the retreat once. Re-stamping every tick kept the hard
                // ceiling from ever being reached while a threat stayed visible.
                if (!this.creep.memory.retreating) {
                    this.creep.memory.retreating = true;
                    this.creep.memory.retreatTick = Game.time;
                    this.creep.memory.retreatRoom = this.room.name;
                }
                this.creep.say('Retreat!', true);
                // Cheap step first: it avoids a PathFinder search on most ticks
                // (the per-drone flee searches in the rolled-back PR cost bucket).
                if (rebuildStepAway(this.creep, threats)) return true;
                if (rebuildFlee(this.creep, threats)) return true;
                // Flee blocked: go to the hub only if the hub is clear of the threat.
                // If a threat is within flee range of the hub, hold instead of
                // walking the drone into the hostile.
                const hub = this.room.spawns && this.room.spawns[0];
                if (hub && threats.some((t) => t.pos.getRangeTo(hub) <= REBUILD_FLEE_RANGE)) {
                    this.creep.idleFor(1);
                    return true;
                }
                return this.creep.goToHub();
            } else if (this.creep.memory.retreating) {
                // Keep retreating until the hold expires AND the drone is at the hub.
                // Clearing the flag earlier re-enters the room while still exposed.
                // The retreat is bounded by REBUILD_RETREAT_MAX so one unreachable
                // hub cannot park the drone forever; on expiry it clears the state
                // and any stale rebuild work, then rejoins when the room is safe.
                const held = Game.time - (this.creep.memory.retreatTick || 0);
                const quiet = Game.time - (this.creep.memory.retreatSeen || this.creep.memory.retreatTick || 0);
                const hub = this.room.spawns && this.room.spawns[0];
                const awayFromHub = !!hub && this.creep.pos.getRangeTo(hub) > 3;
                const expired = held >= REBUILD_RETREAT_MAX;
                // Staying out is not recovery while an armed hostile is still in
                // the room: keep moving to the hub until the room is clear.
                const hostileStill = rebuildArmedHostiles(this.room).length > 0;
                if (!expired && (quiet < REBUILD_RETREAT_HOLD || awayFromHub || hostileStill)) {
                    return this.creep.goToHub();
                }
                // Recovered or ceiling reached: clear retreat state and stale
                // work, then fall through so the drone is redispatched normally.
                delete this.creep.memory.retreating;
                delete this.creep.memory.retreatTick;
                delete this.creep.memory.retreatRoom;
                delete this.creep.memory.retreatSeen;
                clearRebuildWorkForRetreat(this.creep);
            }
        } else if (!isRebuild && this.creep.memory.retreating) {
            // The room is no longer a rebuild (aux target removed or room
            // lost): clear stale retreat state so the drone is not stuck.
            delete this.creep.memory.retreating;
            delete this.creep.memory.retreatTick;
            delete this.creep.memory.retreatRoom;
            delete this.creep.memory.retreatSeen;
        }

        const flags = droneRoomFlags(this.room);
        const sitter = flags.harvestSitters && flags.harvestSitters[this.creep.id];
        const usedCapacity = this.creep.store.getUsedCapacity();
        if (usedCapacity === 0) {
            delete this.creep.memory.working;
            // Keep task / constructionSite / currentTarget across refills.
        } else if (this.creep.isFull && !sitter) {
            delete this.creep.memory.energyDestination;
            delete this.creep.memory.source;
            delete this.creep.memory.harvest;
            delete this.creep.memory.remoteMining;
            this.creep.memory.working = true;
        }

        // Adjacent spawn/extension fill. Do not return — transfer and move are
        // the same tick; returning here glued drones to the bunker.
        // RCL1 praise dumps into the controller; walking past spawn used to
        // siphon every harvest into the unused 300 pool.
        // Builders skip this: hub extensions sit next to spawn, so a drip
        // emptied them before jobManager could spend the cargo on the site.
        // Feeders and a dry spawn still drip so replacements can form.
        const feeder = flags.spawnFeeders && flags.spawnFeeders[this.creep.id];
        const mayDrip = !flags.hasBuilderWork || flags.hasHauler || flags.spawnNeedsFill || feeder
            || this.creep.memory.task === 'haul';
        if (this.creep.store[RESOURCE_ENERGY] && !flags.rcl1Praise && !sitter && mayDrip) {
            this.creep.opportunisticFill();
        }

        // If damaged move to safety
        if (this.creep.hits < this.creep.hitsMax && (!this.creep.hasActiveBodyparts(WORK) || !this.creep.hasActiveBodyparts(CARRY))) return this.creep.goToHub();
        
        // Handle returning to overlord
        if (this.creep.memory.destination && this.room.name !== this.creep.memory.destination && !this.creep.memory.remoteMining && !this.creep.memory.energyDestination) {
            if (rebuildDronesBlocked(this.creep.memory.destination) || rebuildDestGone(this.creep.memory.destination)) {
                this.creep.memory.destination = undefined;
                return this.creep.goToHub();
            }
            const destination = new RoomPosition(25, 25, this.creep.memory.destination);
            this.creep.shibMove(destination, {range: 20});
            return true;
        }
        // Drones already inside a rebuild room withdraw when it is no longer safe
        // to work (flee flag, or an unescorted armed threat).
        if (this.creep.memory.destination === this.room.name
            && (rebuildDronesShouldFlee(this.room.name) || rebuildDronesBlocked(this.room.name))) {
            this.creep.memory.destination = undefined;
            return this.creep.goToHub();
        }

        // Handle case of carry something besides energy
        if (usedCapacity > this.creep.store[RESOURCE_ENERGY]) {
            const dropOff = this.room.storage || this.room.terminal;
            if (dropOff) {
                for (let resourceType in this.creep.store) {
                    if (resourceType === RESOURCE_ENERGY) continue;
                    const result = this.creep.transfer(dropOff, resourceType);
                    if (result === OK) return true;
                    if (result === ERR_NOT_IN_RANGE) {
                        this.creep.shibMove(dropOff);
                        return true;
                    }
                }
            }
        }
        return false;
    }

    jobManager() {
        const flags = droneRoomFlags(this.room);
        const energy = this.creep.store.getUsedCapacity(RESOURCE_ENERGY) || 0;

        if (flags.downgradeUrgent && energy > 0) {
            if (this.creep.memory.task && this.creep.memory.task !== 'upgrade') clearDroneTaskForUpgrade(this.creep);
            if (this.upgrading(true)) return;
        }

        if (flags.criticalBuild && !flags.downgradeUrgent) {
            if (this.creep.memory.task === 'upgrade') {
                delete this.creep.memory.task;
            }
            // Extension dumps must not yank a live road/container/site every tick.
            // Only spawn/tower sites beat upkeep.
            if (flags.spawnTowerSites && this.creep.memory.constructionSite) {
                const current = Game.getObjectById(this.creep.memory.constructionSite);
                if (current && !isCriticalBuildStructureType(current.structureType)
                    && !shouldKeepInfrastructureWork(this.creep, current)) {
                    delete this.creep.memory.constructionSite;
                    delete this.creep.memory.task;
                    delete this.creep.memory.sitePos;
                }
            }
        }

        if (!flags.rcl1Praise && !flags.hasHauler && energy > 0 && (flags.spawnNeedsFill || flags.towerUrgent
            || (flags.spawnFeeders && flags.spawnFeeders[this.creep.id]))) {
            const task = this.creep.memory.task;
            if (task === 'build' || task === 'repair' || task === 'upgrade' || task === 'waller') {
                delete this.creep.memory.task;
                delete this.creep.memory.constructionSite;
                delete this.creep.memory.sitePos;
                delete this.creep.memory.currentTarget;
                delete this.creep.memory.targetWallHits;
            }
        }

        if (isRebuildBootstrap(this.creep, this.room) && energy > 0) {
            const hasSpawn = this.room.spawns && this.room.spawns.length;
            const spawnSite = roomHasSpawnSite(this.room);
            if (!hasSpawn && !spawnSite && this.room.controller.level < 2) {
                if (this.creep.memory.task && this.creep.memory.task !== 'upgrade') clearDroneTaskForUpgrade(this.creep);
                if (this.upgrading(true)) return;
            } else if (needsSpawnAnchorRampart(this.room)) {
                const task = this.creep.memory.task;
                if (task && task !== 'build' && task !== 'repair') {
                    delete this.creep.memory.task;
                    delete this.creep.memory.constructionSite;
                    delete this.creep.memory.sitePos;
                }
                if (spawnAnchorRampartWork(this.creep, this.room)) return;
            }
        }

        // RCL1 extras dump into the controller. Harvest sitters stay on the
        // source so regen is not missed while the pack praises.
        if (flags.rcl1Praise && energy > 0) {
            if (this.creep.memory.task && this.creep.memory.task !== 'upgrade') clearDroneTaskForUpgrade(this.creep);
            if (this.upgrading(true)) return;
        }

        const buildTask = this.creep.memory.task;
        if (this.creep.memory.constructionSite && (!buildTask || buildTask === 'build' || buildTask === 'repair')) {
            const current = Game.getObjectById(this.creep.memory.constructionSite);
            if (current) {
                if (this.continueBuild()) return;
            } else {
                delete this.creep.memory.constructionSite;
                delete this.creep.memory.sitePos;
                if (buildTask === 'build' || buildTask === 'repair') {
                    delete this.creep.memory.task;
                }
            }
        }

        if (this.creep.memory.task === 'upgrade' && !droneMayPraise(this.creep, flags)) {
            delete this.creep.memory.task;
        }

        if (this.creep.memory.task && this.taskedOut()) return;

        // Fill spawn/extensions before sites until a live shuttle or hauler exists.
        if (this.hauling()) return;

        if (flags.hasBuilderWork && energy > 0 && this.building()) return;

        if ((flags.threatLevel || this.creep.memory.currentTarget) && (!this.room.controller || !this.room.controller.safeMode) && this.walling()) return;
        if (this.building()) return;
        if (this.upgrading()) return;
        if ((flags.leftoverUpgrade || this.creep.memory.destination) && this.upgrading(true)) return;
        this.creep.memory.task = undefined;
        this.idleOutcome();
    }

    // Terminal idle state. Never park forever: deposit carried energy, and
    // after a sustained idle streak in a safe RCL8 room with storage, release
    // the drone for recycling.
    idleOutcome() {
        const creep = this.creep;
        if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0) {
            const dropOff = this.room.storage || this.room.terminal;
            if (dropOff) {
                const result = creep.transfer(dropOff, RESOURCE_ENERGY);
                if (result === OK) return true;
                if (result === ERR_NOT_IN_RANGE) {
                    creep.shibMove(dropOff);
                    return true;
                }
            } else if (this.praiseIdleFull()) {
                return true;
            }
        }

        const now = Game.time;
        const lastIdle = creep.memory.idleTick || 0;
        creep.memory.idleStreak = (now - lastIdle <= 12 ? (creep.memory.idleStreak || 0) : 0) + 1;
        creep.memory.idleTick = now;

        if (creep.memory.idleStreak >= IDLE_RELEASE_STREAK) {
            if (this.canReleaseIdle()) {
                creep.memory.idleRecycle = true;
                if (this.recycleSelf()) return true;
                // Too young to release: keep working on the spot below.
            } else {
                // Not releasable here: stop parking in place and return to the hub.
                delete creep.memory.destination;
                creep.goToHub();
                return true;
            }
        }

        creep.idleFor(5);
        return true;
    }

    // No storage or terminal: a drone that is still full upgrades the controller
    // instead of parking. Bypasses the praise cap on purpose.
    praiseIdleFull() {
        const creep = this.creep;
        const controller = this.room.controller;
        if (!controller || !controller.my || controller.upgradeBlocked) return false;
        if (!droneMayUpgrade(controller)) return false;
        if (!creep.store.getUsedCapacity(RESOURCE_ENERGY)) return false;
        if (!creep.memory.other) creep.memory.other = {};
        creep.memory.task = 'upgrade';
        creep.say('Praise!', true);
        const result = creep.upgradeController(controller);
        if (result === OK) {
            creep.memory.other.stationary = true;
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) {
            creep.shibMove(controller, {range: 3});
            return true;
        }
        delete creep.memory.task;
        return false;
    }

    canReleaseIdle() {
        const room = this.room;
        if (!room || !room.controller || !room.controller.my || room.controller.level !== 8) return false;
        if (!room.storage) return false;
        if (room.constructionSites && room.constructionSites.length) return false;
        if (controllerDowngradeUrgent(room)) return false;
        if (INTEL[room.name] && INTEL[room.name].threatLevel) return false;
        return true;
    }

    recycleSelf() {
        const creep = this.creep;
        if (!this.canReleaseIdle()) {
            delete creep.memory.idleRecycle;
            delete creep.memory.idleStreak;
            return false;
        }
        // Same age rule as every voluntary recycle: a healthy body is kept.
        if (!creep.memory.recycling && creep.ticksToLive > RECYCLE_MIN_LIFE) return false;
        const spawn = this.room.spawns && this.room.spawns[0];
        if (!spawn) {
            delete creep.memory.idleRecycle;
            return false;
        }
        const result = spawn.recycleCreep(creep);
        if (result === ERR_NOT_IN_RANGE) creep.shibMove(spawn);
        return true;
    }

    taskedOut() {
        switch (this.creep.memory.task) {
            case 'upgrade':
                return this.continueUpgrade();
            case 'build':
            case 'repair':
                return this.continueBuild();
            case 'haul':
                return this.continueHaul();
            case 'waller':
                return this.continueWall();
        }
        return false;
    }

    continueBuild() {
        return this.creep.builderFunction();
    }

    continueHaul() {
        const storageItem = Game.getObjectById(this.creep.memory.storageDestination);
        if (!storageItem) {
            delete this.creep.memory.storageDestination;
            delete this.creep.memory.task;
            return false;
        }
        const result = this.creep.transfer(storageItem, RESOURCE_ENERGY);
        if (result === OK) {
            delete this.creep.memory.storageDestination;
            this.creep.clearShibMove();
            return false;
        }
        if (result === ERR_NOT_IN_RANGE) {
            this.creep.shibMove(storageItem);
            return true;
        }
        delete this.creep.memory.storageDestination;
        return false;
    }

    continueUpgrade() {
        const controller = this.room.controller;
        if (!controller || !controller.my || controller.upgradeBlocked || !droneMayUpgrade(controller)
            || !droneMayPraise(this.creep, droneRoomFlags(this.room))) {
            delete this.creep.memory.task;
            return false;
        }
        if (!this.creep.memory.other) this.creep.memory.other = {};
        this.creep.say('Praise!', true);
        const result = this.creep.upgradeController(controller);
        if (result === OK) {
            this.creep.memory.other.stationary = true;
        } else if (result === ERR_NOT_IN_RANGE) {
            this.creep.shibMove(controller, {range: 3});
        } else {
            delete this.creep.memory.task;
            return false;
        }
        return true;
    }

    continueWall() {
        const target = Game.getObjectById(this.creep.memory.currentTarget);
        if (!target) {
            delete this.creep.memory.currentTarget;
            delete this.creep.memory.targetWallHits;
            delete this.creep.memory.task;
            return false;
        }

        this.creep.memory.task = 'waller';
        if (!this.creep.memory.targetWallHits) {
            this.creep.memory.targetWallHits = Math.min(target.hits + 50000, RAMPART_HITS_MAX[this.room.controller.level] || 300000000);
        }

        this.creep.say(ICONS.castle, true);
        const result = this.creep.repair(target);
        if (result === OK) {
            if (target.hits >= this.creep.memory.targetWallHits) {
                this.creep.clearShibMove();
                delete this.creep.memory.currentTarget;
                delete this.creep.memory.targetWallHits;
                delete this.creep.memory.task;
                return false;
            }
            this.creep.holdRangedWork(target, 3);
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) {
            this.creep.shibMove(target, {range: 3});
            return true;
        }
        delete this.creep.memory.currentTarget;
        delete this.creep.memory.targetWallHits;
        delete this.creep.memory.task;
        return false;
    }

    energyCollection() {
        if (!this.creep.memory.other) this.creep.memory.other = {};
        this.creep.memory.other.stationary = undefined;
        this.creep.memory.working = undefined;

        const flags = droneRoomFlags(this.room);
        const sitterSourceId = flags.harvestSitters && flags.harvestSitters[this.creep.id];

        // Always re-validate via locateEnergy — a cached id can point at an emptied store.
        // Sitters keep mining (overflow drops) so extras can pick up.
        if (!sitterSourceId && this.creep.locateEnergy()) {
            this.creep.say('Energy!', true);
            return this.creep.withdrawResource();
        }

        // Emergency harvesting if no storage or low on energy
        if (!this.room.storage || this.room.storage.store.getUsedCapacity(RESOURCE_ENERGY) < 1000) {
            let source = Game.getObjectById(sitterSourceId || this.creep.memory.source);
            const sources = this.room.sources;
            const assigned = droneSourceCounts(this.room, this.creep.id);

            if (sitterSourceId) {
                noteDroneAssigned(this.room, this.creep, sitterSourceId);
                this.creep.memory.source = sitterSourceId;
                source = Game.getObjectById(sitterSourceId) || source;
            } else {
                const activelyHarvesting = source && source.energy > 0 && this.creep.pos.isNearTo(source);
                const slots = source ? sourceHarvestSlots(source) : 0;
                const overstacked = source && !activelyHarvesting && (assigned[source.id] || 0) >= slots;
                const needsReeval = !source
                    || source.energy === 0
                    || overstacked;

                if (needsReeval) {
                    source = selectBestDroneSource(this.creep, sources, assigned);
                    noteDroneAssigned(this.room, this.creep, source ? source.id : undefined);
                    this.creep.memory.source = source ? source.id : undefined;
                }
            }

            const intel = INTEL[this.room.name];
            if (source && (!intel?.owner || intel.owner === MY_USERNAME)) {
                this.creep.memory.harvest = true;
                this.creep.say('Harvest!', true);
                const result = this.creep.harvest(source);
                if (result === OK) {
                    this.creep.memory.other.stationary = true;
                } else if (result === ERR_NOT_IN_RANGE) {
                    this.creep.shibMove(source, {range: 1});
                } else if (result === ERR_NOT_ENOUGH_RESOURCES) {
                    if (sitterSourceId) {
                        this.creep.memory.other.stationary = true;
                        if (!this.creep.pos.isNearTo(source)) this.creep.shibMove(source, {range: 1});
                    } else {
                        delete this.creep.memory.source;
                        // Don't path onto an empty source — that stacked the pack waiting.
                        const regen = source.ticksToRegeneration || 5;
                        this.creep.idleFor(Math.min(regen, 15));
                    }
                }
                return true;
            }
        }

        if (!sitterSourceId && parkNearSelfHarvest(this.creep, this.room)) return true;

        // Remote mining ONLY if the room literally has 0 sources (e.g. corridors)
        if (this.room.sources.length === 0) {
            if (this.creep.memory.remoteMining || (Game.time % 20 === 0 && findRemoteSource(this.creep))) {
                this.creep.say('Remote!', true);
                if (this.creep.memory.remoteMining !== this.room.name) {
                    return this.creep.shibMove(new RoomPosition(25, 25, this.creep.memory.remoteMining), {range: 15});
                }
            }
        }

        this.idleOutcome();
    }

    hauling() {
        if (this.creep.memory.task && this.creep.memory.task !== 'haul') return false;
        if (!this.room.controller || !this.room.controller.my) return false;
        if (hasLiveHauler(this.room)) {
            if (this.creep.memory.task === 'haul') {
                delete this.creep.memory.task;
                delete this.creep.memory.storageDestination;
            }
            return false;
        }
        if (!this.creep.store.getUsedCapacity(RESOURCE_ENERGY)) return false;
        const flags = droneRoomFlags(this.room);
        const isFeeder = flags.spawnFeeders && flags.spawnFeeders[this.creep.id];
        if (!flags.spawnNeedsFill && !isFeeder && !closestTowerUnder(this.creep.pos, this.room, towerFillFloor(this.room))) {
            if (this.creep.memory.task === 'haul') {
                delete this.creep.memory.task;
                delete this.creep.memory.storageDestination;
            }
            return false;
        }

        const target = pickSpawnFillTarget(this.creep);
        if (!target) {
            delete this.creep.memory.task;
            delete this.creep.memory.storageDestination;
            return false;
        }

        this.creep.memory.task = 'haul';
        this.creep.say('Haul!', true);
        const result = this.creep.transfer(target, RESOURCE_ENERGY);
        if (result === OK) {
            delete this.creep.memory.storageDestination;
            this.creep.clearShibMove();
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) {
            this.creep.shibMove(target);
            return true;
        }
        delete this.creep.memory.storageDestination;
        return false;
    }

    upgrading(force) {
        if (!force && this.creep.memory.task && this.creep.memory.task !== 'upgrade') return false;

        const controller = this.room.controller;
        if (!controller || !controller.my || controller.upgradeBlocked || !droneMayUpgrade(controller)) return false;
        if (!droneMayPraise(this.creep, droneRoomFlags(this.room))) {
            if (this.creep.memory.task === 'upgrade') delete this.creep.memory.task;
            return false;
        }

        if (!force) {
            if (!controllerDowngradeUrgent(this.room) && !this.creep.memory.task) return false;

            // Ignore reboot / 1W upgraders — they starve the 405k RCL4→5 dump.
            if (hasDedicatedUpgrader(this.room)) {
                if (this.creep.memory.task === 'upgrade') delete this.creep.memory.task;
                return false;
            }
        }

        if (!this.creep.store.getUsedCapacity(RESOURCE_ENERGY)) {
            delete this.creep.memory.task;
            delete this.creep.memory.working;
            return false;
        }
        this.creep.memory.task = 'upgrade';
        this.creep.say('Praise!', true);
        if (!this.creep.memory.other) this.creep.memory.other = {};
        const result = this.creep.upgradeController(this.room.controller);
        if (result === OK) {
            this.creep.memory.other.stationary = true;
        } else if (result === ERR_NOT_IN_RANGE) {
            this.creep.shibMove(this.room.controller, {range: 3});
        } else if (result === ERR_NOT_ENOUGH_ENERGY) {
            delete this.creep.memory.task;
            delete this.creep.memory.working;
            return false;
        }
        return true;
    }

    building() {
        if (this.creep.memory.task && this.creep.memory.task !== 'build' && this.creep.memory.task !== 'repair') return false;
        if (this.creep.memory.constructionSite) {
            const current = Game.getObjectById(this.creep.memory.constructionSite);
            if (current) return this.continueBuild();
            delete this.creep.memory.constructionSite;
            delete this.creep.memory.sitePos;
        }
        if (this._constructionScanTried) return false;
        this._constructionScanTried = true;
        return !!(this.creep.constructionWork() && this.creep.builderFunction());
    }

    walling() {
        const threatLevel = (INTEL[this.room.name] && INTEL[this.room.name].threatLevel) || 0;
        if (!threatLevel && !this.creep.memory.currentTarget) return false;
        if (!this.room.controller || !this.room.controller.my) return false;

        if (this.creep.memory.currentTarget && Game.getObjectById(this.creep.memory.currentTarget)) {
            return this.continueWall();
        }

        const sites = this.room.constructionSites || [];
        for (let i = 0; i < sites.length; i++) {
            const t = sites[i].structureType;
            if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) {
                this.creep.memory.task = 'build';
                this.creep.memory.constructionSite = sites[i].id;
                return this.continueBuild();
            }
        }

        delete this.creep.memory.currentTarget;
        delete this.creep.memory.targetWallHits;

        const target = pickDroneWallTarget(this.creep, this.room, threatLevel);
        if (!target) return false;
        this.creep.memory.currentTarget = target.id;
        this.creep.memory.task = 'waller';
        return this.continueWall();
    }
}

profiler.registerClass(RoleDrone, 'Drone');
module.exports = RoleDrone;

let droneFlagsTick = -1;
const droneFlagsCache = {};
let droneWallTick = -1;
const droneWallByRoom = {};

function droneWallState(room) {
    if (droneWallTick !== Game.time) {
        droneWallTick = Game.time;
        for (const key in droneWallByRoom) delete droneWallByRoom[key];
    }
    if (droneWallByRoom[room.name]) return droneWallByRoom[room.name];

    const mem = room.memory || {};
    const quadTrapWalls = new Set();
    const traps = mem.quadTrapWalls || [];
    for (let i = 0; i < traps.length; i++) {
        const p = traps[i];
        if (p) quadTrapWalls.add(`${p.x},${p.y}`);
    }
    const combatFaces = new Set();
    const faces = mem.quadTrapCombatFaces || [];
    for (let i = 0; i < faces.length; i++) {
        const p = faces[i];
        if (p) combatFaces.add(`${p.x},${p.y}`);
    }

    const pool = [];
    const barriers = room.barriers || [];
    for (let i = 0; i < barriers.length; i++) {
        const s = barriers[i];
        const trapKey = `${s.pos.x},${s.pos.y}`;
        const tripwire = s.structureType === STRUCTURE_WALL
            && quadTrapWalls.has(trapKey)
            && !combatFaces.has(trapKey);
        if (s.hits < (tripwire ? 20000 : 100000)) pool.push(s);
    }

    const claimed = new Set();
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.memory && c.memory.currentTarget) claimed.add(c.memory.currentTarget);
    }

    const state = {pool, claimed};
    droneWallByRoom[room.name] = state;
    return state;
}

function pickDroneWallTarget(creep, room, threatLevel) {
    const state = droneWallState(room);
    const pool = state.pool;
    if (!pool.length) return null;
    const claimed = state.claimed;
    const myId = creep.memory.currentTarget;

    if (threatLevel) {
        const critical = [];
        for (let i = 0; i < pool.length; i++) {
            if (pool[i].hits < 5000) critical.push(pool[i]);
        }
        const pickFrom = critical.length ? critical : pool;
        let best = null;
        for (let i = 0; i < pickFrom.length; i++) {
            const s = pickFrom[i];
            if (claimed.has(s.id) && s.id !== myId) continue;
            if (!best || s.hits < best.hits) best = s;
        }
        if (!best && critical.length) {
            for (let i = 0; i < critical.length; i++) {
                if (!best || critical[i].hits < best.hits) best = critical[i];
            }
        }
        if (best) claimed.add(best.id);
        return best;
    }

    const available = [];
    for (let i = 0; i < pool.length; i++) {
        const s = pool[i];
        if (!claimed.has(s.id) || s.id === myId) available.push(s);
    }
    const pickFrom = available.length ? available : pool;
    let minHits = pickFrom[0].hits;
    for (let i = 1; i < pickFrom.length; i++) {
        if (pickFrom[i].hits < minHits) minHits = pickFrom[i].hits;
    }
    const candidates = [];
    for (let i = 0; i < pickFrom.length; i++) {
        if (pickFrom[i].hits <= minHits + 25000) candidates.push(pickFrom[i]);
    }
    const target = creep.pos.findClosestByRange(candidates);
    if (target) claimed.add(target.id);
    return target;
}

// One myCreeps walk per room per tick. Every drone-side helper that used to
// walk the list on its own (hauler present, dedicated upgrader, drone count,
// feeders, sitters, praise cap) reads this instead. Built on the first call in
// a tick and kept for the rest of it; a new Game.time recomputes.
let droneCensusTick = -1;
const droneCensusCache = {};

function droneCensus(room) {
    if (droneCensusTick !== Game.time) {
        droneCensusTick = Game.time;
        for (const key in droneCensusCache) delete droneCensusCache[key];
    }
    const hit = droneCensusCache[room.name];
    if (hit) return hit;
    const drones = [];
    const upgraders = [];
    let droneCount = 0;
    let hasHauler = false;
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.memory) continue;
        const role = c.memory.role;
        if (role === 'drone') {
            droneCount++;
            if (!c.spawning) drones.push(c);
            continue;
        }
        if (c.spawning) continue;
        if (role === 'shuttle' || role === 'hauler') {
            hasHauler = true;
        } else if (role === 'upgrader' && !c.memory.recycling) {
            const work = c.getActiveBodyparts ? c.getActiveBodyparts(WORK) : 0;
            if (work >= 5) upgraders.push(c);
        }
    }
    const census = {drones, upgraders, droneCount, hasHauler, dedicatedUpgrader: undefined};
    droneCensusCache[room.name] = census;
    return census;
}

RoleDrone.droneCensus = droneCensus;
RoleDrone.droneRoomFlags = droneRoomFlags;
RoleDrone.hasLiveHauler = hasLiveHauler;
RoleDrone.hasDedicatedUpgrader = hasDedicatedUpgrader;
RoleDrone.countRoomDrones = countRoomDrones;
RoleDrone.rcl1PraiseReady = rcl1PraiseReady;
RoleDrone.pickSpawnFeeders = pickSpawnFeeders;
RoleDrone.pickRcl2PraiseDrone = pickRcl2PraiseDrone;
RoleDrone.assignHarvestSitters = assignHarvestSitters;

function droneRoomFlags(room) {
    if (droneFlagsTick !== Game.time) {
        droneFlagsTick = Game.time;
        for (const key in droneFlagsCache) delete droneFlagsCache[key];
    }
    if (droneFlagsCache[room.name]) return droneFlagsCache[room.name];
    let hasBuilderWork = false;
    let spawnTowerSites = false;
    const sites = room.constructionSites || [];
    const deferSourcePads = droneDefersSourcePadSites(room);
    const bootstrap = roomBootstrapping(room);
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER) spawnTowerSites = true;
        if (t === STRUCTURE_WALL || t === STRUCTURE_RAMPART) continue;
        // Bootstrap: a container/road site is not builder work yet.
        if (bootstrap && bootstrapDefersStructure(room, t)) continue;
        if (deferSourcePads && isSourcePadConstructionSite(room, sites[i])) continue;
        hasBuilderWork = true;
    }
    const harvestSitters = assignHarvestSitters(room);
    const praiseCapId = pickRcl2PraiseDrone(room, hasBuilderWork, harvestSitters);
    const flags = {
        downgradeUrgent: controllerDowngradeUrgent(room),
        criticalBuild: roomHasCriticalBuildSites(room) || roomMissingUpgradePad(room),
        spawnTowerSites,
        hasHauler: hasLiveHauler(room),
        spawnNeedsFill: spawnEnergyNeedsFill(room, hasBuilderWork),
        spawnFeeders: pickSpawnFeeders(room, harvestSitters, praiseCapId, hasBuilderWork),
        towerUrgent: !!lowestTowerUnder(room, TOWER_FILL_URGENT),
        threatLevel: (INTEL[room.name] && INTEL[room.name].threatLevel) || 0,
        leftoverUpgrade: shouldLeftoverUpgrade(room),
        hasBuilderWork,
        rcl1Praise: rcl1PraiseReady(room),
        harvestSitters,
        praiseCapId,
    };
    droneFlagsCache[room.name] = flags;
    return flags;
}

function isRebuildBootstrap(creep, room) {
    if (!room) return false;
    if (creep.memory.destination && creep.memory.destination !== room.name) return false;
    // An active rebuild aux target counts even before the claim lands:
    // drones dispatched to the room must retreat from an armed hostile
    // whether or not the controller is ours yet.
    const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[room.name];
    if (aux && aux.type === 'rebuild') return true;
    if (!room.controller || !room.controller.my) return false;
    return !!room.memory.buildersNeeded;
}

const REBUILD_HOSTILE_RANGE = 5;
const REBUILD_FLEE_RANGE = 8;
// Ticks a retreating drone keeps moving to the hub after the armed threat
// leaves flee range. Cached armed-hostile reads only; no per-drone room find.
const REBUILD_RETREAT_HOLD = 20;
// Hard ceiling on a retreat. A drone that cannot reach the hub (or keeps
// seeing threats) stops retreating after this many ticks and rejoins the
// rebuild, instead of holding in limbo indefinitely.
const REBUILD_RETREAT_MAX = 60;
const REBUILD_FLEE_MAX_OPS = 800;
// Flee PathFinder searches allowed per tick across all rebuild drones. Drones
// over the cap take the hub fallback in houseKeeping instead.
const REBUILD_FLEE_MAX_SEARCHES = 3;
let rebuildFleeTick = -1;
let rebuildFleeSearches = 0;

let rebuildHostileTick = -1;
const rebuildHostileByRoom = {};

// Armed hostiles (ATTACK or RANGED_ATTACK) in a room. Read once per tick and
// shared by every rebuild drone in that room, so the scan does not repeat per drone.
// Do not add per-drone FIND_HOSTILE_CREEPS scans in houseKeeping: that cost
// rolled back PR #607 on the CPU bucket floor. Use this cache instead.
function rebuildArmedHostiles(room) {
    if (!room) return [];
    const cacheable = !!room.name;
    if (cacheable) {
        if (rebuildHostileTick !== Game.time) {
            rebuildHostileTick = Game.time;
            for (const key in rebuildHostileByRoom) delete rebuildHostileByRoom[key];
        }
        const cached = rebuildHostileByRoom[room.name];
        if (cached) return cached;
    }
    const armed = [];
    const cachedHostiles = room.hostileCreeps;
    const hostiles = Array.isArray(cachedHostiles) ? cachedHostiles
        : (typeof room.find === 'function' && typeof FIND_HOSTILE_CREEPS !== 'undefined' ? room.find(FIND_HOSTILE_CREEPS) : []);
    for (let i = 0; i < hostiles.length; i++) {
        const body = hostiles[i].body || [];
        for (let j = 0; j < body.length; j++) {
            const p = body[j];
            if (p.hits > 0 && (p.type === ATTACK || p.type === RANGED_ATTACK)) {
                armed.push(hostiles[i]);
                break;
            }
        }
    }
    if (cacheable) rebuildHostileByRoom[room.name] = armed;
    return armed;
}

// Armed hostiles within range of the drone.
function rebuildArmedWithin(creep, range) {
    const armed = rebuildArmedHostiles(creep.room);
    const near = [];
    for (let i = 0; i < armed.length; i++) {
        if (creep.pos.getRangeTo(armed[i]) <= range) near.push(armed[i]);
    }
    return near;
}

let rebuildEscortTick = -1;
const rebuildEscortByRoom = {};

// Friendly armed creeps in a room, read once per tick and shared by every
// rebuild drone there (same pattern as rebuildArmedHostiles).
function rebuildArmedFriendlies(room) {
    if (!room) return [];
    const cacheable = !!room.name;
    if (cacheable) {
        if (rebuildEscortTick !== Game.time) {
            rebuildEscortTick = Game.time;
            for (const key in rebuildEscortByRoom) delete rebuildEscortByRoom[key];
        }
        const cached = rebuildEscortByRoom[room.name];
        if (cached) return cached;
    }
    const armed = [];
    const creeps = Array.isArray(room.myCreeps) ? room.myCreeps
        : (typeof room.find === 'function' && typeof FIND_MY_CREEPS !== 'undefined' ? room.find(FIND_MY_CREEPS) : []);
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.recycling) continue;
        if (c.memory.role !== 'longbow' && c.memory.role !== 'longbowSquad') continue;
        // Match rebuildEscortLive: badly damaged escorts and non-ranged creeps
        // cannot provide range-3 cover for the drones.
        if (c.hits < c.hitsMax * 0.5) continue;
        if (c.hasActiveBodyparts(RANGED_ATTACK)) armed.push(c);
    }
    if (cacheable) rebuildEscortByRoom[room.name] = armed;
    return armed;
}

// Armed escort in ranged-attack reach of a threat: it can actually engage
// that hostile this tick. Range 5 was not cover — ranged attack reaches 3,
// so a drone resuming work on a range-5 escort was still exposed.
const REBUILD_ESCORT_RANGE = 3;

function rebuildEscortCovering(creep, threats) {
    if (!threats || !threats.length) return false;
    // A hostile already in attack range of the drone can hit it this tick
    // before any escort shot lands; the drone must move out first.
    for (let j = 0; j < threats.length; j++) {
        if (creep.pos.getRangeTo(threats[j].pos) <= REBUILD_ESCORT_RANGE) return false;
    }
    const armed = rebuildArmedFriendlies(creep.room);
    for (let i = 0; i < armed.length; i++) {
        const c = armed[i];
        if (c.id === creep.id) continue;
        for (let j = 0; j < threats.length; j++) {
            if (c.pos.getRangeTo(threats[j].pos) <= REBUILD_ESCORT_RANGE) return true;
        }
    }
    return false;
}

// Drop the active build/repair/waller target so a retreating drone cannot resume
// work against the hostile on its next tick.
function clearRebuildWorkForRetreat(creep) {
    delete creep.memory.task;
    delete creep.memory.energyDestination;
    delete creep.memory.constructionSite;
    delete creep.memory.sitePos;
    delete creep.memory.currentTarget;
    delete creep.memory.targetWallHits;
}

// Step away from the threats, limited to the current room.
function rebuildFlee(creep, threats) {
    if (rebuildFleeTick !== Game.time) {
        rebuildFleeTick = Game.time;
        rebuildFleeSearches = 0;
    }
    if (rebuildFleeSearches >= REBUILD_FLEE_MAX_SEARCHES) return false;
    rebuildFleeSearches++;
    const goals = [];
    for (let i = 0; i < threats.length; i++) {
        goals.push({pos: threats[i].pos, range: REBUILD_FLEE_RANGE});
    }
    const result = PathFinder.search(creep.pos, goals, {
        flee: true,
        maxRooms: 1,
        maxOps: REBUILD_FLEE_MAX_OPS,
    });
    if (!result.path || !result.path.length) return false;
    return creep.move(creep.pos.getDirectionTo(result.path[0])) === OK;
}

function rebuildStepAway(creep, threats) {
    if (!creep || !creep.pos || !threats || !threats.length) return false;
    let currentMin = 99;
    for (let i = 0; i < threats.length; i++) {
        const r = creep.pos.getRangeTo(threats[i].pos);
        if (r < currentMin) currentMin = r;
    }
    let bestDir = 0;
    let bestScore = -Infinity;
    for (let dir = 1; dir <= 8; dir++) {
        const pos = creep.pos.getAdjacentPosition(dir);
        if (!pos) continue;
        if (pos.x <= 0 || pos.x >= 49 || pos.y <= 0 || pos.y >= 49) continue;
        if (pos.checkForWall && pos.checkForWall()) continue;
        if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) continue;
        let minRange = 99;
        for (let i = 0; i < threats.length; i++) {
            const r = pos.getRangeTo(threats[i].pos);
            if (r < minRange) minRange = r;
        }
        if (minRange > bestScore) {
            bestScore = minRange;
            bestDir = dir;
        }
    }
    // Only spend the cheap step when it actually gains range; otherwise let
    // the PathFinder flee (or hub fallback) find a route out.
    if (!bestDir || bestScore <= currentMin) return false;
    return creep.move(bestDir) === OK;
}


function rebuildAux(roomName) {
    const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[roomName];
    return aux && aux.type === 'rebuild' ? aux : null;
}

function claimTravelAux(roomName) {
    const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[roomName];
    return ExpansionControl.claimSupportLive(aux) ? aux : null;
}

function rebuildDronesBlocked(roomName) {
    if (!rebuildAux(roomName)) return false;
    return !rebuildIsSafe(roomName);
}

function rebuildDronesShouldFlee(roomName) {
    const aux = rebuildAux(roomName);
    return !!(aux && aux.cannotHold);
}

function rebuildDestGone(roomName) {
    if (claimTravelAux(roomName)) return false;
    return !!(typeof MY_ROOMS !== 'undefined' && MY_ROOMS && !MY_ROOMS.includes(roomName));
}

// RCL dumps spawn extension sites that used to yank drones off decaying
// roads/containers. Yield only for spawn/tower — those still beat upkeep.
function shouldKeepInfrastructureWork(creep, site) {
    if (!site) return false;
    const type = site.structureType;
    if (type !== STRUCTURE_ROAD && type !== STRUCTURE_CONTAINER && type !== STRUCTURE_LINK) return false;
    if (site.hits != null && site.hitsMax && site.hits < site.hitsMax * 0.5) return true;
    const sites = (creep.room && creep.room.constructionSites) || [];
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER) return false;
    }
    return true;
}

function spawnAnchorHelpers() {
    try {
        return require('planActors');
    } catch (e) {
        return null;
    }
}

function roomHasSpawnSite(room) {
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i].structureType === STRUCTURE_SPAWN) return true;
    }
    return false;
}

function needsSpawnAnchorRampart(room) {
    const actors = spawnAnchorHelpers();
    if (!actors || !actors.getSpawnAnchor) return false;
    const pos = actors.getSpawnAnchor(room);
    if (!pos) return false;
    // Finish the 1-hit seal so spawn can land (or sit on an RCL1 spawn at RCL2).
    // Do not thicken to 10k — that delayed the 15k spawn.
    return !!actors.spawnTileRampartSite(pos);
}

function spawnAnchorRampartWork(creep, room) {
    const actors = spawnAnchorHelpers();
    if (!actors || !actors.getSpawnAnchor) return false;
    const pos = actors.getSpawnAnchor(room);
    if (!pos) return false;
    const site = actors.spawnTileRampartSite(pos);
    if (site) {
        creep.memory.task = 'build';
        creep.memory.constructionSite = site.id;
        creep.memory.sitePos = {x: site.pos.x, y: site.pos.y, roomName: site.pos.roomName};
        return creep.builderFunction();
    }
    return false;
}

function hasLiveHauler(room) {
    return droneCensus(room).hasHauler;
}

function spawnEnergyNeedsFill(room, hasBuilderWork) {
    // RCL1 praise dumps into the controller. Parking spawn energy
    // blocked the 200-energy RCL1→2 upgrade.
    if (rcl1PraiseReady(room)) return false;
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    if (cap <= SPAWN_ENERGY_CAPACITY) return avail < cap;
    // Yank the whole pack only when a 300 body cannot form. Feeders (below)
    // keep topping the extra extension energy so the next drone can spawn.
    if (hasBuilderWork) return avail < SPAWN_ENERGY_CAPACITY;
    // Opportunistic fill tops off while walking. Only pull every drone off
    // build/upgrade when the spawn cannot form a real body.
    return avail < Math.max(SPAWN_ENERGY_CAPACITY + 50, cap * 0.35);
}

function pickSpawnFeeders(room, harvestSitters, praiseCapId, hasBuilderWork) {
    const assigned = Object.create(null);
    if (!hasBuilderWork || !room || !room.controller || !room.controller.my) return assigned;
    if (hasLiveHauler(room) || rcl1PraiseReady(room)) return assigned;
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    if (cap <= 0 || avail >= cap) return assigned;

    const sitters = harvestSitters || {};
    const pickups = [];
    const censusDrones = droneCensus(room).drones;
    for (let i = 0; i < censusDrones.length; i++) {
        const c = censusDrones[i];
        if (sitters[c.id]) continue;
        if (praiseCapId && c.id === praiseCapId) continue;
        pickups.push(c);
    }
    if (!pickups.length) return assigned;

    let want = 1;
    if (pickups.length >= 3 && avail < SPAWN_ENERGY_CAPACITY + 50) want = 2;
    if (avail >= SPAWN_ENERGY_CAPACITY) want = Math.min(want, Math.max(0, pickups.length - 1));
    want = Math.min(want, pickups.length);
    if (!want) return assigned;

    const spawn = room.spawns && room.spawns[0];
    pickups.sort((a, b) => {
        const aHaul = a.memory.task === 'haul' ? 0 : 1;
        const bHaul = b.memory.task === 'haul' ? 0 : 1;
        if (aHaul !== bHaul) return aHaul - bHaul;
        const aBuild = (a.memory.task === 'build' || a.memory.task === 'repair') ? 1 : 0;
        const bBuild = (b.memory.task === 'build' || b.memory.task === 'repair') ? 1 : 0;
        if (aBuild !== bBuild) return aBuild - bBuild;
        const aRange = spawn ? a.pos.getRangeTo(spawn) : 25;
        const bRange = spawn ? b.pos.getRangeTo(spawn) : 25;
        if (aRange !== bRange) return aRange - bRange;
        return a.id < b.id ? -1 : 1;
    });
    for (let i = 0; i < want; i++) assigned[pickups[i].id] = 1;
    return assigned;
}

function pickSpawnFillTarget(creep) {
    const floor = towerFillFloor(creep.room);
    const destId = creep.memory.storageDestination;
    if (destId) {
        const dest = Game.getObjectById(destId);
        if (dest && dest.structureType === STRUCTURE_TOWER && dest.store
            && (dest.store[RESOURCE_ENERGY] || 0) < floor
            && dest.store.getFreeCapacity(RESOURCE_ENERGY) > 0) {
            return dest;
        }
    }
    const tower = closestTowerUnder(creep.pos, creep.room, floor);
    if (tower) {
        creep.memory.storageDestination = tower.id;
        return tower;
    }
    if (destId) {
        const dest = Game.getObjectById(destId);
        if (dest && dest.store && dest.store.getFreeCapacity(RESOURCE_ENERGY) > 0
            && (dest.structureType === STRUCTURE_SPAWN || dest.structureType === STRUCTURE_EXTENSION)) {
            return dest;
        }
        delete creep.memory.storageDestination;
    }
    const sinks = (creep.room.spawns || []).concat(creep.room.extensions || []);
    const open = [];
    for (let i = 0; i < sinks.length; i++) {
        const s = sinks[i];
        if (s && s.my && s.store && s.store.getFreeCapacity(RESOURCE_ENERGY) > 0) open.push(s);
    }
    if (!open.length) return null;
    const closest = creep.pos.findClosestByRange(open);
    if (closest) creep.memory.storageDestination = closest.id;
    return closest;
}


const IDLE_RELEASE_STREAK = 30;
// Same age rule as the prototype recycleCreep gate.
const RECYCLE_MIN_LIFE = 1350;
const RCL1_PRAISE_DRONES = 3;

function countRoomDrones(room) {
    return droneCensus(room).droneCount;
}

function rcl1PraiseReady(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (room.controller.level !== 1) return false;
    return countRoomDrones(room) >= RCL1_PRAISE_DRONES;
}

function pickRcl2PraiseDrone(room, hasBuilderWork, harvestSitters) {
    if (!hasBuilderWork || !room.controller || room.controller.level !== 2) return undefined;
    const sitters = harvestSitters || {};
    const censusDrones = droneCensus(room).drones;
    let best = null;
    for (let i = 0; i < censusDrones.length; i++) {
        const c = censusDrones[i];
        if (sitters[c.id]) continue;
        if (!best) {
            best = c;
            continue;
        }
        const cUp = c.memory.task === 'upgrade';
        const bUp = best.memory.task === 'upgrade';
        if (cUp !== bUp) {
            if (cUp) best = c;
            continue;
        }
        if (c.id < best.id) best = c;
    }
    return best ? best.id : undefined;
}

function droneMayPraise(creep, flags) {
    if (!flags || !flags.praiseCapId) return true;
    if (flags.downgradeUrgent) return true;
    return creep.id === flags.praiseCapId;
}

function shouldLeftoverUpgrade(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (room.controller.level >= 8) return false;
    // Missing pad: drones rebuild container/link, they do not become moving upgraders.
    if (roomMissingUpgradePad(room)) return false;
    // Storage used to kill leftover the tick it finished, while energyState 0
    // also starved the 0-MOVE upgrader. Dump until a fed upgrader exists.
    if (hasDedicatedUpgrader(room)) return false;
    return true;
}

function hasDedicatedUpgrader(room) {
    const container = global.resolveControllerContainer && global.resolveControllerContainer(room);
    const link = room.memory && room.memory.controllerLink && Game.getObjectById(room.memory.controllerLink);
    const census = droneCensus(room);
    if (census.dedicatedUpgrader !== undefined) return census.dedicatedUpgrader;
    let found = false;
    if (container || link) {
        const upgraders = census.upgraders;
        for (let i = 0; i < upgraders.length; i++) {
            const c = upgraders[i];
            const fed = (c.store && c.store[RESOURCE_ENERGY] > 0)
                || (container && container.store && container.store[RESOURCE_ENERGY] > 0)
                || (link && link.store && link.store[RESOURCE_ENERGY] > 0);
            if (fed) {
                found = true;
                break;
            }
        }
    }
    census.dedicatedUpgrader = found;
    return found;
}

function controllerDowngradeUrgent(room) {
    const controller = room.controller;
    if (!controller || !controller.my) return false;
    const ticks = controller.ticksToDowngrade;
    if (typeof ticks !== 'number') return false;
    return ticks < CONTROLLER_DOWNGRADE[controller.level] * 0.9;
}

// RCL8 is not a drone GCL dump. Drones only praise there when the downgrade
// timer is already in the same danger band the link policy treats as risk.
function droneMayUpgrade(controller) {
    if (!controller || controller.level !== 8) return true;
    const ticks = controller.ticksToDowngrade;
    if (typeof ticks !== 'number') return false;
    const max = typeof CONTROLLER_DOWNGRADE !== 'undefined' ? CONTROLLER_DOWNGRADE[8] : 200000;
    return ticks < max * 0.25;
}

function clearDroneTaskForUpgrade(creep) {
    delete creep.memory.task;
    delete creep.memory.constructionSite;
    delete creep.memory.currentTarget;
    delete creep.memory.targetWallHits;
    delete creep.memory.storageDestination;
}

function sourceHarvestSlots(source) {
    if (!source || !source.pos || !source.pos.countOpenTerrainAround) return 1;
    return Math.max(1, source.pos.countOpenTerrainAround(false, true));
}

function parkNearSelfHarvest(creep, room) {
    if (!creep || !room || room.storage) return false;
    const sources = room.sources || [];
    let best = null, bestRange = Infinity;
    for (let i = 0; i < sources.length; i++) {
        const source = sources[i];
        if (!source || sourceHasStationaryHarvester(room, source)) continue;
        const range = creep.pos.getRangeTo(source);
        if (range < bestRange) {
            bestRange = range;
            best = source;
        }
    }
    if (!best || bestRange <= 2) return false;
    creep.shibMove(best, {range: 2});
    return true;
}

// Keep as many drones on open source tiles as pickups can haul. Extra drones
// grab the overflow; sitters harvest even when full so regen is not skipped.
function assignHarvestSitters(room) {
    const assigned = Object.create(null);
    if (!room || room.storage) return assigned;
    const drones = droneCensus(room).drones;
    let workSum = 0;
    for (let i = 0; i < drones.length; i++) {
        const c = drones[i];
        workSum += c.getActiveBodyparts ? c.getActiveBodyparts(WORK) : 1;
    }
    if (drones.length < 2) return assigned;

    const sources = room.sources || [];
    const open = [];
    let slotsTotal = 0;
    for (let i = 0; i < sources.length; i++) {
        const source = sources[i];
        if (!source || sourceHasStationaryHarvester(room, source)) continue;
        const slots = sourceHarvestSlots(source);
        if (!slots) continue;
        open.push({source, slots});
        slotsTotal += slots;
    }
    if (!slotsTotal) return assigned;

    const work = Math.max(1, Math.round(workSum / drones.length));
    const harvestRate = work * ((typeof HARVEST_POWER === 'number' && HARVEST_POWER) || 2);
    const praise = room.controller && room.controller.level === 1;
    const building = !praise && room.constructionSites && room.constructionSites.length;
    const pickupRate = building ? 2 : 0.7;
    const balanced = Math.floor(drones.length * pickupRate / (harvestRate + pickupRate));
    let remaining = Math.min(slotsTotal, drones.length - 1, Math.max(1, balanced));
    if (remaining < 1) return assigned;

    const used = Object.create(null);
    for (let s = 0; s < open.length && remaining > 0; s++) {
        const source = open[s].source;
        const take = Math.min(open[s].slots, remaining);
        for (let k = 0; k < take; k++) {
            let best = null, bestScore = Infinity;
            for (let i = 0; i < drones.length; i++) {
                const d = drones[i];
                if (used[d.id]) continue;
                const near = d.pos.isNearTo(source) ? 0 : 1;
                const already = d.memory.source === source.id ? 0 : 1;
                const score = near * 1000 + already * 100 + d.pos.getRangeTo(source);
                if (score < bestScore) {
                    bestScore = score;
                    best = d;
                }
            }
            if (!best) break;
            used[best.id] = 1;
            assigned[best.id] = source.id;
            remaining--;
        }
    }
    return assigned;
}

function droneHarvestIndex(room) {
    if (room._droneHarvestTick === Game.time) return room._droneHarvestIndex;
    const counts = Object.create(null);
    const droneSource = Object.create(null);
    const stationary = Object.create(null);
    const sources = room.sources || [];
    const sourceById = Object.create(null);
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (s && s.id) sourceById[s.id] = s;
    }
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.memory) continue;
        if (c.memory.role === 'drone' && !c.spawning && c.memory.source) {
            const sid = c.memory.source;
            counts[sid] = (counts[sid] || 0) + 1;
            droneSource[c.id] = sid;
        }
        if (c.memory.role !== 'stationaryHarvester') continue;
        const assigned = (c.memory.other && c.memory.other.source) || c.memory.source;
        if (!assigned) continue;
        if (c.memory.onContainer) {
            stationary[assigned] = true;
            continue;
        }
        const src = sourceById[assigned];
        if (src && c.pos && c.pos.isNearTo(src)) {
            stationary[assigned] = true;
            continue;
        }
        // 0-MOVE inbound: leave the drone free to tow instead of sitting.
        if (!c.hasActiveBodyparts(MOVE)) stationary[assigned] = true;
    }
    const idx = {counts, droneSource, stationary};
    room._droneHarvestTick = Game.time;
    room._droneHarvestIndex = idx;
    return idx;
}

// A drone that picks a source this tick must be visible to the drones that run
// after it, as the old per-call recount allowed. Keep this tick's index in step
// with the assignment (counts and the per-creep source) instead of rebuilding it.
function noteDroneAssigned(room, creep, newSourceId) {
    if (!room || !creep || room._droneHarvestTick !== Game.time) return;
    const idx = room._droneHarvestIndex;
    if (!idx) return;
    const old = idx.droneSource[creep.id];
    if (old === newSourceId) return;
    if (old) {
        if (idx.counts[old] > 1) idx.counts[old]--;
        else delete idx.counts[old];
        delete idx.droneSource[creep.id];
    }
    if (newSourceId) {
        idx.counts[newSourceId] = (idx.counts[newSourceId] || 0) + 1;
        idx.droneSource[creep.id] = newSourceId;
    }
}

function droneSourceCounts(room, exceptId) {
    const idx = droneHarvestIndex(room);
    if (!exceptId) return idx.counts;
    const src = idx.droneSource[exceptId];
    if (!src || !idx.counts[src]) return idx.counts;
    const counts = {};
    for (const id in idx.counts) counts[id] = idx.counts[id];
    counts[src]--;
    if (!counts[src]) delete counts[src];
    return counts;
}

function sourceHasStationaryHarvester(room, source) {
    if (!source) return false;
    return !!droneHarvestIndex(room).stationary[source.id];
}

// Prefers sources with energy and a free harvest tile. Counts drones already
// walking there, not only those standing adjacent — otherwise the pack all
// picks the closest source from spawn and stacks in traffic.
function sitterCountBySource(room) {
    const flags = droneRoomFlags(room);
    const sitters = flags && flags.harvestSitters;
    const counts = {};
    if (!sitters) return counts;
    for (const id in sitters) {
        const sourceId = sitters[id];
        if (sourceId) counts[sourceId] = (counts[sourceId] || 0) + 1;
    }
    return counts;
}

function selectBestDroneSource(creep, sources, assignedCounts) {
    if (!sources.length) return null;
    const assigned = assignedCounts || droneSourceCounts(creep.room, creep.id);
    const sitterTaken = sitterCountBySource(creep.room);
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < sources.length; i++) {
        const source = sources[i];
        if (!source.energy) continue;
        if (sourceHasStationaryHarvester(creep.room, source)) continue;
        const slots = sourceHarvestSlots(source);
        const taken = Math.max(assigned[source.id] || 0, sitterTaken[source.id] || 0);
        if (taken >= slots) continue;
        const distance = creep.pos.getRangeTo(source);
        const score = (slots - taken) * 80 - distance * 4;
        if (score > bestScore) {
            bestScore = score;
            best = source;
        }
    }
    return best;
}

function findRemoteSource(creep) {
    // roomExits is the cached map lookup (stable map data, already cached);
    // raw Game.map.describeExits is only the fallback when it is unavailable.
    const exits = typeof roomExits === 'function' ? roomExits(creep.pos.roomName) : Game.map.describeExits(creep.pos.roomName);
    let adjacent = _.filter(exits, (r) => INTEL[r] &&
        ((!INTEL[r].owner || INTEL[r].owner === MY_USERNAME)
            && (!INTEL[r].reservation || INTEL[r].reservation === MY_USERNAME)
            && !INTEL[r].sk && INTEL[r].sources));
    if (adjacent.length) {
        creep.memory.remoteMining = _.sample(adjacent);
        return true;
    }
}

RoleDrone.droneSourceCounts = droneSourceCounts;
RoleDrone.noteDroneAssigned = noteDroneAssigned;
RoleDrone.sourceHasStationaryHarvester = sourceHasStationaryHarvester;
RoleDrone.selectBestDroneSource = selectBestDroneSource;
