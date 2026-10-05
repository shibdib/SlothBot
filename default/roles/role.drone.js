/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {isCriticalBuildStructureType, roomHasCriticalBuildSites, roomMissingUpgradePad} = require('bodyHelpers');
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

        const usedCapacity = this.creep.store.getUsedCapacity();
        if (usedCapacity === 0) {
            delete this.creep.memory.working;
            // Keep task / constructionSite / currentTarget across refills.
        } else if (this.creep.isFull) {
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
        if (this.creep.store[RESOURCE_ENERGY] && !droneRoomFlags(this.room).rcl1Praise) {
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
        if (this.creep.memory.destination === this.room.name && rebuildDronesShouldFlee(this.room.name)) {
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

        if (!flags.rcl1Praise && !flags.hasHauler && energy > 0 && (flags.spawnNeedsFill || flags.towerUrgent)) {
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

        // Three RCL1 drones are the upgrade crew. Praise before spawn-fill and
        // roads so the room hits RCL2 (other roles unlock there).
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

        if (this.creep.memory.task && this.taskedOut()) return;

        // Fill spawn/extensions before sites until a live shuttle or hauler exists.
        if (this.hauling()) return;

        if (flags.hasBuilderWork && energy > 0 && this.building()) return;

        if ((flags.threatLevel || this.creep.memory.currentTarget) && (!this.room.controller || !this.room.controller.safeMode) && this.walling()) return;
        if (this.building()) return;
        if (this.upgrading()) return;
        if ((flags.leftoverUpgrade || this.creep.memory.destination) && this.upgrading(true)) return;
        this.creep.memory.task = undefined;
        this.creep.idleFor(5);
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
        if (!controller || !controller.my || controller.upgradeBlocked || !droneMayUpgrade(controller)) {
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
                delete this.creep.memory.currentTarget;
                delete this.creep.memory.targetWallHits;
                delete this.creep.memory.task;
                return false;
            }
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

        // Always re-validate via locateEnergy — a cached id can point at an emptied store.
        if (this.creep.locateEnergy()) {
            this.creep.say('Energy!', true);
            return this.creep.withdrawResource();
        }

        // Emergency harvesting if no storage or low on energy
        if (!this.room.storage || this.room.storage.store.getUsedCapacity(RESOURCE_ENERGY) < 1000) {
            let source = Game.getObjectById(this.creep.memory.source);
            const sources = this.room.sources;
            const assigned = droneSourceCounts(this.room, this.creep.id);

            const activelyHarvesting = source && source.energy > 0 && this.creep.pos.isNearTo(source);
            const slots = source ? sourceHarvestSlots(source) : 0;
            const overstacked = source && !activelyHarvesting && (assigned[source.id] || 0) >= slots;
            const needsReeval = !source
                || source.energy === 0
                || overstacked;

            if (needsReeval) {
                source = selectBestDroneSource(this.creep, sources, assigned);
                this.creep.memory.source = source ? source.id : undefined;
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
                    delete this.creep.memory.source;
                    // Don't path onto an empty source — that stacked the pack waiting.
                    const regen = source.ticksToRegeneration || 5;
                    this.creep.idleFor(Math.min(regen, 15));
                }
                return true;
            }
        }

        // Remote mining ONLY if the room literally has 0 sources (e.g. corridors)
        if (this.room.sources.length === 0) {
            if (this.creep.memory.remoteMining || (Game.time % 20 === 0 && findRemoteSource(this.creep))) {
                this.creep.say('Remote!', true);
                if (this.creep.memory.remoteMining !== this.room.name) {
                    return this.creep.shibMove(new RoomPosition(25, 25, this.creep.memory.remoteMining), {range: 15});
                }
            }
        }

        this.creep.idleFor(5);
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
        if (!spawnEnergyNeedsFill(this.room) && !closestTowerUnder(this.creep.pos, this.room, towerFillFloor(this.room))) {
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

        if (this.room.constructionSites.length) {
            const rampartSite = _.find(this.room.constructionSites, (s) => s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL);
            if (rampartSite && rampartSite.id) {
                this.creep.memory.task = 'build';
                this.creep.memory.constructionSite = rampartSite.id;
                return this.continueBuild();
            }
        }

        delete this.creep.memory.currentTarget;
        delete this.creep.memory.targetWallHits;

        const quadTrapWalls = new Set((this.room.memory.quadTrapWalls || []).map(p => `${p.x},${p.y}`));
        const combatFaces = new Set((this.room.memory.quadTrapCombatFaces || []).map(p => `${p.x},${p.y}`));
        const barrierStructures = this.room.barriers.filter(s => {
            const trapKey = `${s.pos.x},${s.pos.y}`;
            const tripwire = s.structureType === STRUCTURE_WALL
                && quadTrapWalls.has(trapKey)
                && !combatFaces.has(trapKey);
            const cap = tripwire ? 20000 : 100000;
            return s.hits < cap;
        });

        if (!barrierStructures.length) return false;

        let target;
        if (threatLevel) {
            target = _.min(barrierStructures, 'hits');
        } else {
            const available = barrierStructures.filter(s =>
                !this.room.myCreeps.some(c => c.memory.currentTarget === s.id && c.id !== this.creep.id)
            );
            if (available.length) {
                const minHits = _.min(available, 'hits').hits;
                const candidates = available.filter(s => s.hits <= minHits + 25000);
                target = this.creep.pos.findClosestByRange(candidates);
            } else {
                target = _.min(barrierStructures, 'hits');
            }
        }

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

function droneRoomFlags(room) {
    if (droneFlagsTick !== Game.time) {
        droneFlagsTick = Game.time;
        for (const key in droneFlagsCache) delete droneFlagsCache[key];
    }
    if (droneFlagsCache[room.name]) return droneFlagsCache[room.name];
    let hasBuilderWork = false;
    let spawnTowerSites = false;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t !== STRUCTURE_WALL && t !== STRUCTURE_RAMPART) hasBuilderWork = true;
        if (t === STRUCTURE_SPAWN || t === STRUCTURE_TOWER) spawnTowerSites = true;
    }
    const flags = {
        downgradeUrgent: controllerDowngradeUrgent(room),
        criticalBuild: roomHasCriticalBuildSites(room) || roomMissingUpgradePad(room),
        spawnTowerSites,
        hasHauler: hasLiveHauler(room),
        spawnNeedsFill: spawnEnergyNeedsFill(room),
        towerUrgent: !!lowestTowerUnder(room, TOWER_FILL_URGENT),
        threatLevel: (INTEL[room.name] && INTEL[room.name].threatLevel) || 0,
        leftoverUpgrade: shouldLeftoverUpgrade(room),
        hasBuilderWork,
        rcl1Praise: rcl1PraiseReady(room),
    };
    droneFlagsCache[room.name] = flags;
    return flags;
}

function isRebuildBootstrap(creep, room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (creep.memory.destination && creep.memory.destination !== room.name) return false;
    const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[room.name];
    if (aux && aux.type === 'rebuild') return true;
    return !!room.memory.buildersNeeded;
}

function rebuildAux(roomName) {
    const aux = Memory.auxiliaryTargets && Memory.auxiliaryTargets[roomName];
    return aux && aux.type === 'rebuild' ? aux : null;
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
    if (rebuildAux(roomName)) return false;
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
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory) continue;
        if (c.memory.role === 'shuttle' || c.memory.role === 'hauler') return true;
    }
    return false;
}

function spawnEnergyNeedsFill(room) {
    // Three RCL1 drones dump into the controller. Parking spawn energy
    // blocked the 200-energy RCL1→2 upgrade.
    if (rcl1PraiseReady(room)) return false;
    const cap = room.energyCapacityAvailable || 0;
    const avail = room.energyAvailable || 0;
    if (cap <= SPAWN_ENERGY_CAPACITY) return avail < cap;
    // Opportunistic fill tops off while walking. Only pull every drone off
    // build/upgrade when the spawn cannot form a real body.
    return avail < Math.max(SPAWN_ENERGY_CAPACITY + 50, cap * 0.35);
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

function shouldInterruptForSpawnFill(creep, room) {
    if (hasLiveHauler(room)) return false;
    if (!creep.store.getUsedCapacity(RESOURCE_ENERGY)) return false;
    if (!spawnEnergyNeedsFill(room)) return false;
    const task = creep.memory.task;
    return task === 'build' || task === 'repair' || task === 'upgrade' || task === 'waller';
}

const RCL1_PRAISE_DRONES = 3;

function countRoomDrones(room) {
    const creeps = room.myCreeps || [];
    let n = 0;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.memory && c.memory.role === 'drone') n++;
    }
    return n;
}

function rcl1PraiseReady(room) {
    if (!room || !room.controller || !room.controller.my) return false;
    if (room.controller.level !== 1) return false;
    return countRoomDrones(room) >= RCL1_PRAISE_DRONES;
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
    if (!container && !link) return false;
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'upgrader' || c.memory.recycling) continue;
        const work = c.getActiveBodyparts ? c.getActiveBodyparts(WORK) : 0;
        if (work < 5) continue;
        const fed = (c.store && c.store[RESOURCE_ENERGY] > 0)
            || (container && container.store && container.store[RESOURCE_ENERGY] > 0)
            || (link && link.store && link.store[RESOURCE_ENERGY] > 0);
        if (fed) return true;
    }
    return false;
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

function droneSourceCounts(room, exceptId) {
    const counts = {};
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.id === exceptId || c.spawning || !c.memory) continue;
        if (c.memory.role !== 'drone' || !c.memory.source) continue;
        counts[c.memory.source] = (counts[c.memory.source] || 0) + 1;
    }
    return counts;
}

function sourceHasStationaryHarvester(room, source) {
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.memory || c.memory.role !== 'stationaryHarvester') continue;
        const assigned = (c.memory.other && c.memory.other.source) || c.memory.source;
        if (assigned !== source.id) continue;
        if (c.memory.onContainer || c.pos.isNearTo(source)) return true;
    }
    return false;
}

// Prefers sources with energy and a free harvest tile. Counts drones already
// walking there, not only those standing adjacent — otherwise the pack all
// picks the closest source from spawn and stacks in traffic.
function selectBestDroneSource(creep, sources, assignedCounts) {
    if (!sources.length) return null;
    const assigned = assignedCounts || droneSourceCounts(creep.room, creep.id);
    let best = null, bestScore = -Infinity;
    for (let i = 0; i < sources.length; i++) {
        const source = sources[i];
        if (!source.energy) continue;
        if (sourceHasStationaryHarvester(creep.room, source)) continue;
        const slots = sourceHarvestSlots(source);
        const taken = assigned[source.id] || 0;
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
    let adjacent = _.filter(Game.map.describeExits(creep.pos.roomName), (r) => INTEL[r] &&
        ((!INTEL[r].owner || INTEL[r].owner === MY_USERNAME)
            && (!INTEL[r].reservation || INTEL[r].reservation === MY_USERNAME)
            && !INTEL[r].sk && INTEL[r].sources));
    if (adjacent.length) {
        creep.memory.remoteMining = _.sample(adjacent);
        return true;
    }
}