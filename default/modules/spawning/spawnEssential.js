/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Colony economy creeps: defenders, drones, wallers, harvesters, haulers, upgraders.
 */

const spawnState = require('spawnState');
const {getFlowContext, spawnEnergyState, usableEnergyState} = require('spawnFlow');
const {getCreepCount} = require('spawnCounts');
const {queueCreepIfNeeded, clearRoomRoleQueue} = require('spawnQueue');
const {empireOpsPaused} = require('hcReadiness');
const {planShuttleForSource, planUpgraderNeed, planEarlyDroneNeed} = require('bodyEconomic');
const {
    roomHasCriticalBuildSites,
    roomNeedsSpawnReboot,
    roomInSpawnRecovery,
    getOwnedExtensionDeficit,
    roomHasLiveTowTruck,
    isColonyEarlyRush,
    roomMissingUpgradePad,
    roomHasStableWorkingSet,
} = require('bodyHelpers');
const {isHubManagerSlotReady, recycleHubSlotIntruder} = require('spawnHub');
const {relocateHubObserver} = require('planCore');

const SECOND_WALLER_WORK = 30;
const DEFENDER_MAX = 6;
const PLAYER_HOSTILE_PARTS = [ATTACK, RANGED_ATTACK, WORK, CLAIM];
// Same lead as defense.js safeModeManager. Enough ticks to form a real wave.
const SAFEMODE_DEFENDER_LEAD = 750;

function creepHasDefenseParts(creep) {
    if (!creep) return false;
    for (let i = 0; i < PLAYER_HOSTILE_PARTS.length; i++) {
        if (creep.hasActiveBodyparts(PLAYER_HOSTILE_PARTS[i])) return true;
    }
    return false;
}

function countArmedHostiles(room) {
    const hostiles = room.hostileCreeps || [];
    let n = 0;
    for (let i = 0; i < hostiles.length; i++) {
        if (creepHasDefenseParts(hostiles[i])) n++;
    }
    return n;
}

function intelIsOtherPlayerHold(intel) {
    if (!intel) return false;
    if (intel.owner && intel.owner !== MY_USERNAME) return true;
    if (intel.reservation && intel.reservation !== MY_USERNAME) return true;
    return false;
}

function intelArmedThreat(intel) {
    // A neighbor owned by someone else always has armed creeps. That garrison
    // is not an incoming attack on this room.
    if (!intel || intelIsOtherPlayerHold(intel)) return false;
    return (intel.threatLevel || 0) >= 2;
}

function adjacentArmedThreat(room) {
    const exits = Game.map.describeExits(room.name);
    if (!exits) return false;
    for (const dir in exits) {
        if (intelArmedThreat(INTEL[exits[dir]])) return true;
    }
    return false;
}

function liveDefenseThreat(room) {
    if ((room.memory.defenseCooldown || 0) > Game.time) return true;
    if (room.memory.dangerousAttack) return true;
    if (countArmedHostiles(room) > 0) return true;
    return intelArmedThreat(INTEL[room.name]);
}

function neighborDefenseThreat(room) {
    if (room.memory.earlyWarning) return true;
    return adjacentArmedThreat(room);
}

function comfortableOwnSafeMode(room) {
    const sm = room.controller && room.controller.safeMode;
    return !!(sm && sm > SAFEMODE_DEFENDER_LEAD);
}

function defenderCountFor(room) {
    if (comfortableOwnSafeMode(room)) {
        return (room.hostileCreeps || []).length > 0 ? 1 : 0;
    }
    const armed = countArmedHostiles(room);
    if (armed) return Math.min(DEFENDER_MAX, Math.max(2, armed));
    const intel = INTEL[room.name];
    if (intel && (intel.threatLevel || 0) >= 4) return 4;
    if (intel && (intel.threatLevel || 0) >= 3) return 3;
    return 2;
}

function queueRoomDefenders(room) {
    if (!room || !room.controller || !room.controller.my) return;
    if (comfortableOwnSafeMode(room)) {
        const needed = defenderCountFor(room);
        clearRoomRoleQueue(room.name, 'defender');
        if (!needed) return;
        queueCreepIfNeeded({
            room, role: 'defender',
            priority: PRIORITIES.defender,
            numberNeeded: needed,
        });
        return;
    }
    const live = liveDefenseThreat(room);
    const neighbor = !live && neighborDefenseThreat(room);
    if (!live && !neighbor) {
        clearRoomRoleQueue(room.name, 'defender');
        return;
    }
    // RCL1 is a 3-drone praise rush. Intel/cooldown ghosts queued a 430-energy
    // healer the 300 spawn cannot form. Fight only when armed hostiles are here.
    if (room.controller.level < 2 && countArmedHostiles(room) === 0) {
        clearRoomRoleQueue(room.name, 'defender');
        return;
    }
    // Neighbor staging is not a siege. Two boosted bodies parked harvest,
    // haul, and the first drone. Border patrol already covers assigned remotes.
    if (neighbor && (usableEnergyState(room) < 1 || !roomHasStableWorkingSet(room))) {
        clearRoomRoleQueue(room.name, 'defender');
        return;
    }
    const liveAttack = countArmedHostiles(room) > 0 || room.memory.dangerousAttack;
    // Boosts change the queue key; drop the other variant first.
    clearRoomRoleQueue(room.name, 'defender');
    queueCreepIfNeeded({
        room, role: 'defender',
        priority: liveAttack ? PRIORITIES.hauler
            : (live ? PRIORITIES.defender : PRIORITIES.borderPatrol),
        numberNeeded: live ? defenderCountFor(room) : 1,
        misc: live ? {boosts: [ATTACK, RANGED_ATTACK]} : {}
    });
}

function rampartHitsFloor() {
    return typeof RAMPART_BOOTSTRAP_HITS === 'number' ? RAMPART_BOOTSTRAP_HITS : 3000;
}

function rampartSafeHits() {
    return typeof SAFE_RAMPART_HITS === 'number' ? SAFE_RAMPART_HITS : 10000;
}

function countRampartsBelow(room, hits) {
    let n = 0;
    const ramparts = room.ramparts || [];
    for (let i = 0; i < ramparts.length; i++) {
        if (ramparts[i].hits < hits) n++;
    }
    return n;
}

function wallerThickenHits(rcl, spendState) {
    if (rcl >= 8) {
        if (spendState >= 3) return 2000000;
        if (spendState >= 2) return 500000;
        return rampartSafeHits();
    }
    if (spendState >= 3) return 500000;
    if (spendState >= 2) return 200000;
    return rampartSafeHits();
}

function roomNeedsRampartBootstrap(room) {
    if (countRampartsBelow(room, rampartHitsFloor()) > 0) return true;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) return true;
    }
    return false;
}

function resolveDroneCount(room, ctx) {
    const {
        earlyRush, importantBuilds, hasCriticalBuilds, hasRoadMaintenance,
        decayingContainers, flowHealthy, spareIncome,
    } = ctx;
    const energyState = spawnEnergyState(room);

    const siteCount = room.constructionSites.length;
    const infraDecay = !!hasRoadMaintenance || !!decayingContainers;
    const hasBuildWork = importantBuilds || hasCriticalBuilds || siteCount > 0;
    const hasWork = hasBuildWork || infraDecay;

    if (!hasWork && !energyState) return 0;

    let count;
    if (room.level >= 7) {
        if (!hasWork) return 0;
        if (infraDecay && energyState >= 1 && flowHealthy) return 2;
        return 1;
    } else if (earlyRush) {
        count = planEarlyDroneNeed(room, {hasWork, hasCriticalBuilds});
    } else if (room.storage) {
        if (!hasWork) count = energyState ? 1 : 0;
        else if (infraDecay && energyState >= 1) count = 2;
        else count = hasCriticalBuilds ? 2 : 1;
    } else if (!hasWork) {
        count = energyState ? 1 : 0;
    } else {
        count = hasCriticalBuilds ? 2 : (energyState >= 2 ? 2 : 1);
    }

    if (count <= 1) return count;
    // Pre-storage drones are the economy (harvest, haul, build, upgrade).
    // spareIncome is often negative while they build — do not cap them.
    if (earlyRush) return count;

    const droneBudget = room.level >= 7 ? 12 : 8;
    if (!flowHealthy || spareIncome < droneBudget) {
        return (hasCriticalBuilds || infraDecay) ? Math.min(count, 2) : 1;
    }
    const incomeCap = room.level >= 7 ? 2 : Math.min(2, Math.floor(spareIncome / droneBudget));
    return Math.max(1, Math.min(count, incomeCap));
}

function essentialCreepQueue(room) {
    if (!spawnState.throttleReady(spawnState.essentialTick, room.name, spawnState.ESSENTIAL_INTERVAL)) return;
    const energyState = spawnEnergyState(room);

    queueRoomDefenders(room);

    const recovery = roomInSpawnRecovery(room);
    if (!recovery && room.memory.testDefense) {
        let targetAmount = room.hostileCreeps.length ? room.hostileCreeps.length : 2;
        if (targetAmount > 6) targetAmount = 6;
        queueCreepIfNeeded({
            room, role: 'test', priority: PRIORITIES.defender,
            numberNeeded: targetAmount
        });
    }

    const {energyInfo, trend, trendOk, flowHealthy, spareIncome} = getFlowContext(room);
    const sites = room.constructionSites || [];
    let importantBuilds = false;
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t !== STRUCTURE_ROAD && t !== STRUCTURE_WALL && t !== STRUCTURE_RAMPART) {
            importantBuilds = true;
            break;
        }
    }
    const roadLevel = typeof ROAD_LEVEL !== 'undefined' ? ROAD_LEVEL : 4;
    const maintainOwnedRoads = !!(room.storage && room.spawns && room.spawns.length
        && (room.controller.level || room.level || 0) >= roadLevel);
    let keepRoads = null;
    if (maintainOwnedRoads) {
        try {
            keepRoads = require('planGeomRoads').getOwnedRoadKeepSet(room);
        } catch (e) { /* ignore */
        }
    }
    let hasRoadMaintenance = false;
    if (maintainOwnedRoads) {
        const roads = room.roads || [];
        for (let i = 0; i < roads.length; i++) {
            const s = roads[i];
            if (!s || s.hits >= s.hitsMax * 0.5) continue;
            if (!keepRoads || keepRoads.has(s.pos.x + 'x' + s.pos.y)) {
                hasRoadMaintenance = true;
                break;
            }
        }
    }
    let decayingContainers = false;
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        if (containers[i] && containers[i].hits < containers[i].hitsMax * 0.5) {
            decayingContainers = true;
            break;
        }
    }
    const harvesterCount = getCreepCount(room, 'stationaryHarvester');
    const earlyRush = isColonyEarlyRush(room);

    // Critical structures (esp. ones newly unlocked on controller level-up) should
    // bootstrap builders even if energyState is temporarily low (common right after
    // an upgrade that depleted reserves; these structures are exactly what improve
    // energy capacity/income). Matches the "always build" priority in constructionWork.
    const extensionDeficit = getOwnedExtensionDeficit(room);
    const missingUpgradePad = roomMissingUpgradePad(room);
    const hasCriticalBuilds = roomHasCriticalBuildSites(room) || extensionDeficit > 0 || missingUpgradePad;

    const spawnReboot = roomNeedsSpawnReboot(room);
    // Early-rush drones mine, haul, and build until RCL3 extensions finish.
    // After that a dedicated upgrader should beat extra drones to the spawn.
    const wantDedicatedUpgrader = !(earlyRush && (room.controller.level < 3 || extensionDeficit > 0));

    let droneCount = resolveDroneCount(room, {
        earlyRush, importantBuilds, hasCriticalBuilds, hasRoadMaintenance,
        decayingContainers, flowHealthy, spareIncome,
    });
    // Collapsed rooms need a truck before harvesters can land. Storage rooms
    // queue a hauler; pre-storage rooms have to spawn the drone first.
    if (recovery && droneCount < 1 && !getCreepCount(room, 'hauler')) droneCount = 1;
    // Income creeps first while the room can only spend spawn regen — except
    // early rush, where drones *are* the income/build/upgrade crew.
    const dronePriority = ((recovery && !getCreepCount(room, 'drone') && !room.storage && !room.memory.protoStorage)
        || (earlyRush && !wantDedicatedUpgrader))
        ? 1 : PRIORITIES.drone;
    const liveDrones = getCreepCount(room, 'drone');
    // First drone stays with defenders. Extra drones used to sit at 4–5 and
    // starve remote miners; they belong with builders.
    const droneQueuePriority = (liveDrones && dronePriority > 1)
        ? PRIORITIES.upgrader
        : dronePriority;

    queueCreepIfNeeded({
        room, role: 'drone', priority: droneQueuePriority,
        numberNeeded: droneCount,
        rebootCondition: spawnReboot || recovery
    });

    if (recovery) {
        clearRoomRoleQueue(room.name, 'waller');
        clearRoomRoleQueue(room.name, 'upgrader');
        clearRoomRoleQueue(room.name, 'hubManager');
    }

    if (!recovery && room.controller && room.controller.level >= BUNKER_LEVEL) {
        let barrierSites = 0;
        const sites = room.constructionSites || [];
        for (let i = 0; i < sites.length; i++) {
            const t = sites[i].structureType;
            if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) barrierSites++;
        }
        let missingSeal = false;
        try {
            missingSeal = require('planGeomRamparts').perimeterHasMissingBuilt(room);
        } catch (e) { /* optional */
        }
        const bootstrap = roomNeedsRampartBootstrap(room) || missingSeal || barrierSites > 0;
        const spendState = usableEnergyState(room);
        const rcl = room.controller.level;
        const dying = countRampartsBelow(room, rampartHitsFloor());
        const unsafe = countRampartsBelow(room, rampartSafeHits());
        const thin = countRampartsBelow(room, wallerThickenHits(rcl, spendState));
        const sealUnsafe = unsafe > 0;
        // Stocked rooms dump into the seal. Climbing rooms used to wait for RCL8
        // even with hundreds of thousands of energy and paper ramparts.
        let wallerCount = 0;
        if (bootstrap || sealUnsafe) wallerCount = 1;
        else if (rcl >= 8) wallerCount = 1;
        else if (spendState >= 2 && thin > 0) wallerCount = 1;
        if (spendState >= 1 && (dying >= SECOND_WALLER_WORK || barrierSites >= 5 || missingSeal)) {
            wallerCount = Math.max(wallerCount, 2);
        }
        if (spendState >= 2 && thin >= SECOND_WALLER_WORK) wallerCount = Math.max(wallerCount, 2);
        if (spendState >= 3 && thin > 0) wallerCount = Math.max(wallerCount, 2);
        if (rcl < 8 && spendState < 2 && spareIncome < 10) {
            wallerCount = Math.min(wallerCount, 1);
        }
        if (wallerCount) {
            const urgentWalls = bootstrap || sealUnsafe;
            const pumping = thin > 0 && spendState >= 2;
            const wallerPriority = urgentWalls ? PRIORITIES.drone + 1
                : (pumping ? PRIORITIES.upgrader : PRIORITIES.remoteBuilder);
            queueCreepIfNeeded({
                room, role: 'waller',
                priority: wallerPriority,
                numberNeeded: wallerCount, misc: {boosts: [WORK]}
            });
        }
    }

    // Wait until 5 extensions (room.level 2 / 550 cap) so the harvester is 5W
    // and a drone is free to tow. Until then drones harvest themselves.
    // Recovery bodies walk (1 MOVE); do not wait on a truck or overlap extras.
    if (recovery) clearRoomRoleQueue(room.name, 'stationaryHarvester');
    if (room.level >= 2 && (recovery || roomHasLiveTowTruck(room))) {
        const sources = room.sources || [];
        const anyHarvester = getCreepCount(room, 'stationaryHarvester');
        for (let i = 0; i < sources.length; i++) {
            const sourceId = sources[i].id;
            queueCreepIfNeeded({
                room, role: 'stationaryHarvester',
                priority: PRIORITIES.stationaryHarvester,
                numberNeeded: 1,
                assignment: sourceId,
                other: {source: sourceId},
                rebootCondition: spawnReboot || recovery || !anyHarvester,
                noExpireReplace: recovery
            });
        }
    }

    const protoStorage = room.memory.protoStorage ? Game.getObjectById(room.memory.protoStorage) : undefined;
    if (room.storage || protoStorage) {
        recycleHubSlotIntruder(room);
        if (room.controller && room.controller.level >= 8) relocateHubObserver(room);
        // 0-MOVE occupies the hub; do not queue a replacement while any
        // hubManager exists (including low TTL). Renew in place instead.
        if (isHubManagerSlotReady(room) && !spawnReboot && !recovery && !getCreepCount(room, 'hubManager')) {
            queueCreepIfNeeded({
                room, role: 'hubManager', priority: PRIORITIES.hubManager,
                numberNeeded: 1,
                rebootCondition: true
            });
        }
        const haulerAmount = 1;
        const priority = !getCreepCount(room, 'hauler') ? 1 : PRIORITIES.hauler;
        queueCreepIfNeeded({
            room, role: 'hauler', priority,
            numberNeeded: haulerAmount,
            rebootCondition: spawnReboot || recovery || !getCreepCount(room, 'hauler') || !energyState
        });
    }

    // Shuttles empty stationary harvesters. Until every source has one, drones haul.
    // A cheaper shuttle at priority 1 used to spawn instead of the missing harvester.
    const sources = (room.sources && room.sources.length) || 0;
    if (sources && harvesterCount >= sources) {
        for (const source of room.sources) {
            let sourceLink = source.memory.link && Game.getObjectById(source.memory.link);
            if (!sourceLink && source.memory.link) source.memory.link = undefined;
            // Hub is a receiver, not a harvest dump. A near-hub source that bound the
            // hub link still needs a shuttle (planner skipped a dedicated source link).
            if (sourceLink && room.memory.hubLink && sourceLink.id === room.memory.hubLink) {
                source.memory.link = undefined;
                sourceLink = undefined;
            }
            // Source link + any receiver (hub or controller) is cheaper than a shuttle.
            if (sourceLink && (room.memory.hubLink || room.memory.controllerLink)) continue;
            const plan = planShuttleForSource(room, source, {trend, spareIncome});
            const hasShuttle = getCreepCount(room, 'shuttle', undefined, undefined, undefined, source.id);
            const shuttlePriority = spawnReboot
                ? PRIORITIES.hauler + (hasShuttle ? 1 : 0)
                : (plan.other.haulUrgent ? PRIORITIES.hauler * 0.75 : PRIORITIES.hauler);
            queueCreepIfNeeded({
                room, role: 'shuttle', priority: shuttlePriority,
                numberNeeded: plan.count,
                rebootCondition: spawnReboot || recovery || room.myCreeps.length < 4 || plan.reboot,
                other: plan.other,
                assignment: source.id
            });
        }
    } else {
        clearRoomRoleQueue(room.name, 'shuttle');
    }

    let upgraderAmount = 1;
    // Drones already dump leftover energy into the controller below RCL 4.
    // A dedicated upgrader during an extension deficit starves the builders.
    if (!wantDedicatedUpgrader) {
        upgraderAmount = 0;
    } else if (room.controller.level === 8) {
        upgraderAmount = 1;
    } else {
        const need = planUpgraderNeed(room, {spareIncome, trend: (energyInfo && energyInfo.trend) || 0});
        const stored = (room.rawEnergy || 0) > 1000;
        if (energyState || stored) upgraderAmount = need.count;
        // Live body is a reboot leftover. Allow one overlap so a full-size
        // replacement can spawn; the small one retires once energy is ready.
        if (need.maxWork >= 8 && (energyState >= 1 || stored)) {
            const live = room.myCreeps || [];
            let bestWork = 0;
            let liveCount = 0;
            for (let i = 0; i < live.length; i++) {
                const c = live[i];
                if (!c || !c.memory || c.memory.role !== 'upgrader' || c.memory.recycling) continue;
                liveCount++;
                const w = c.getActiveBodyparts(WORK);
                if (w > bestWork) bestWork = w;
            }
            if (liveCount && bestWork < need.maxWork * 0.5) {
                upgraderAmount = Math.max(upgraderAmount, Math.min(liveCount + 1, 2));
            }
        }
    }
    if (missingUpgradePad) {
        upgraderAmount = 0;
        clearRoomRoleQueue(room.name, 'upgrader');
    }
    if (upgraderAmount > 0 && typeof IS_SEASON !== 'undefined' && IS_SEASON) {
        try {
            if (require('module.season').shouldStarveHubUpgraders(room)) {
                upgraderAmount = 0;
                clearRoomRoleQueue(room.name, 'upgrader');
            }
        } catch (e) { /* season optional */
        }
    }
    if (upgraderAmount > 0 && !recovery) {
        const fastTrack = (room.controller.level < 8) ||
            (energyState > 1 && room.storage && trendOk) ||
            (earlyRush && harvesterCount && energyState >= 2);
        // Strictly ahead of drone (3) so the first upgrader is not starved by
        // drone #1 after a stable sort. Harvesters (1) and haulers (2) still win.
        const priority = fastTrack ? PRIORITIES.drone - 0.5 : PRIORITIES.upgrader;
        queueCreepIfNeeded({
            room, role: 'upgrader', priority,
            numberNeeded: upgraderAmount, misc: {boosts: [WORK]},
            // Do not reboot-cap just because the slot is empty. That turned a
            // 100k RCL5 room into a 1W/4C egg (300 energy) every replacement.
            rebootCondition: spawnReboot
        });
    }
}

module.exports = {essentialCreepQueue, queueRoomDefenders};