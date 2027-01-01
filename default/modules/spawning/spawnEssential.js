/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Colony economy creeps: defenders, drones, wallers, harvesters, haulers, upgraders.
 */

const spawnState = require('spawnState');
const {
    getFlowContext,
    spawnEnergyState,
    RCL8_BARRIER_FLOOR,
    usableEnergyState,
    barrierEnergyState,
    barrierHitsTarget,
    nukeDefenseStatus,
    wallerNukePlan,
    spawnEnergyHungry,
    hungryWallerPriority
} = require('spawnFlow');
const {getCreepCount} = require('spawnCounts');
const {queueCreepIfNeeded, clearRoomRoleQueue, clearOpQueueRole} = require('spawnQueue');
const {planShuttleForSource, planUpgraderNeed, planEarlyDroneNeed, DUMP_BACKLOG_SPAWN, applyLowIncomeWallerCap} = require('bodyEconomic');
const {
    roomHasCriticalBuildSites,
    roomNeedsSpawnReboot,
    roomInSpawnRecovery,
    getOwnedExtensionDeficit,
    roomNeedsRcl3StructureDump,
    isColonyEarlyRush,
    roomMissingUpgradePad,
    roomHasStableWorkingSet,
    roomExpectsUpgradePad,
    liveControllerLink,
} = require('bodyHelpers');
const {isHubManagerSlotReady, recycleHubSlotIntruder, roomHaulerBurstCount} = require('spawnHub');
const {relocateHubObserver} = require('planCore');
const {warehouseAmount} = require('termKeep');
const {readThreat, threatHolds} = require('module.threatDecay');
const homeDefense = require('module.homeDefense');

const SECOND_WALLER_WORK = 30;
const WALLER_LOW_STORAGE = 150000;

function queueFastFillers(room, spawnReboot, recovery) {
    if (!room) return;
    let quota = 0;
    let seats = null;
    try {
        const plan = room.memory && room.memory.plan;
        if (plan && plan.mode === 'fastfill' && !spawnReboot && !recovery) {
            const templates = require('planTemplates');
            const level = (room.controller && room.controller.level) || 0;
            quota = templates.fastfillFillerQuota(level, templates.fastfillRotationOf(room), templates.fastfillVariantOf(room));
            seats = templates.fastfillSeatsFromRoom(room);
        }
    } catch (e) {
        quota = 0;
    }
    clearRoomRoleQueue(room.name, 'fastFiller');
    if (!quota || !seats || !seats.length) return;
    const n = Math.min(quota, seats.length);
    for (let i = 0; i < n; i++) {
        const seat = seats[i];
        if (!seat || seat.x == null || seat.y == null) continue;
        queueCreepIfNeeded({
            room,
            role: 'fastFiller',
            priority: PRIORITIES.fastFiller,
            numberNeeded: 1,
            assignment: seat.x + ',' + seat.y,
            other: {seatX: seat.x, seatY: seat.y},
        });
    }
}
const PLAYER_HOSTILE_PARTS = [ATTACK, RANGED_ATTACK, WORK, CLAIM];
// Same lead as defense.js safeModeManager. Enough ticks to form a real wave.
const SAFEMODE_DEFENDER_LEAD = 750;

// ---------------------------------------------------------------------------
// Queue helpers
// ---------------------------------------------------------------------------

function liveLink(id) {
    if (!id) return null;
    const obj = Game.getObjectById(id);
    return (obj && obj.structureType === STRUCTURE_LINK) ? obj : null;
}

// True when a live reboot-sized harvester (under 5 WORK) is on this source.
function liveRebootHarvester(room, sourceId) {
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        const m = c && c.memory;
        if (!m || m.role !== 'stationaryHarvester' || c.spawning || m.recycling) continue;
        const sid = (m.other && m.other.source) || m.assignment;
        if (sid !== sourceId || !(m.other && m.other.reboot)) continue;
        if (c.getActiveBodyparts(WORK) < 5) return true;
    }
    return false;
}

function queueRoleOrClear(spawnInfo) {
    if (spawnInfo.numberNeeded > 0) {
        queueCreepIfNeeded(spawnInfo);
        return;
    }
    if (spawnInfo.room) clearRoomRoleQueue(spawnInfo.room.name, spawnInfo.role);
}

// ---------------------------------------------------------------------------
// Defenders
// ---------------------------------------------------------------------------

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

// Matches defense.js earlyWarning's floor. Invaders are threat 2 and belong
// to that room's towers, or to border patrol when the room is a remote.
// 25 ticks, not the 200-tick tower line: a player who already left must
// not keep a defender in this queue.
const NEIGHBOR_SPAWN_TAIL = 25;

function intelIncomingNeighborThreat(intel) {
    if (!intel || intelIsOtherPlayerHold(intel)) return false;
    return threatHolds(intel, Game.time, 3, NEIGHBOR_SPAWN_TAIL);
}

function adjacentIncomingThreat(room) {
    const exits = (typeof global.roomExits === 'function' ? global.roomExits(room.name) : Game.map.describeExits(room.name));
    if (!exits) return false;
    for (const dir in exits) {
        if (intelIncomingNeighborThreat(INTEL[exits[dir]])) return true;
    }
    return false;
}

function neighborDefenseThreat(room) {
    return adjacentIncomingThreat(room);
}

function homeHostileRows(room) {
    const list = room.hostileCreeps || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const creep = list[i];
        if (!creep) continue;
        out.push({
            id: creep.id,
            x: creep.pos && creep.pos.x,
            y: creep.pos && creep.pos.y,
            parts: creep.body,
            owner: creep.owner && creep.owner.username,
        });
    }
    return out;
}

function comfortableOwnSafeMode(room) {
    const sm = room.controller && room.controller.safeMode;
    return !!(sm && sm > SAFEMODE_DEFENDER_LEAD);
}

function defenderCountFor(room) {
    // Only the long safe-mode window calls this. One body while hostiles
    // are still inside, then none. The live count is homeSpawnPlan.
    if (comfortableOwnSafeMode(room)) {
        return (room.hostileCreeps || []).length > 0 ? 1 : 0;
    }
    return 0;
}

function roomPerimeterSealed(room) {
    if (!room) return false;
    if (room._defenseSealedTick === Game.time && room._defenseSealed !== undefined) {
        return room._defenseSealed;
    }
    const spots = typeof ROOM_RAMPART_SPOTS !== 'undefined' && ROOM_RAMPART_SPOTS[room.name];
    let sealed = false;
    if (spots && spots.length) {
        sealed = !require('planGeomRamparts').perimeterHasMissingBarrier(room);
    }
    room._defenseSealedTick = Game.time;
    room._defenseSealed = sealed;
    return sealed;
}

function clearHomeDefenseQueues(roomName) {
    clearRoomRoleQueue(roomName, 'defender');
    clearOpQueueRole('longbowSquad', roomName, 'homeDefense');
    clearOpQueueRole('longbow', roomName, 'homeDefense');
}

function queueHomeRangedSquad(room, waitFor, inRoom, remaining) {
    clearRoomRoleQueue(room.name, 'defender');
    // In-room must beat stationaryHarvester (1). hauler (2) lost the pad to
    // two 0-MOVE miners; a 50-part longbow is 150 ticks and never hatched.
    const priority = inRoom ? PRIORITIES.stationaryHarvester - 0.5 : PRIORITIES.borderPatrol;
    const need = remaining == null ? waitFor : remaining;
    if (!(need > 0)) return;
    // In-room home defense is unboosted so the body leaves the spawn now.
    // Labs would hold the queue until boosts that this room may not have.
    // Live leftover longbows already occupy the slot: fill remaining with
    // solos rather than a waitFor-N wave that ignores them.
    if (!(waitFor > 1) || need < waitFor) {
        clearOpQueueRole('longbowSquad', room.name, 'homeDefense');
        queueCreepIfNeeded({
            room, role: 'longbow',
            priority,
            numberNeeded: need,
            destination: room.name,
            operation: 'homeDefense',
        });
        return;
    }
    clearOpQueueRole('longbow', room.name, 'homeDefense');
    queueCreepIfNeeded({
        room, role: 'longbowSquad',
        priority,
        numberNeeded: waitFor,
        destination: room.name,
        operation: 'homeDefense',
        misc: {waitFor},
    });
}

function queueRoomDefenders(room) {
    if (!room || !room.controller || !room.controller.my) return;
    if (comfortableOwnSafeMode(room)) {
        const needed = defenderCountFor(room);
        clearHomeDefenseQueues(room.name);
        if (!needed) return;
        queueCreepIfNeeded({
            room, role: 'defender',
            priority: PRIORITIES.defender,
            numberNeeded: needed,
            misc: {melee: true},
        });
        return;
    }
    const hostiles = homeHostileRows(room);
    // Counted as live coverage, but without dest/op they never enter guardRoom.
    if (hostiles.length) homeDefense.taskIdleHomeDefenders(room);
    let towerPower = 0;
    if (hostiles.length && room.towers && room.towers.length) {
        try {
            towerPower = require('module.towerController').towerVolleyPower(room.towers, room.hostileCreeps) || 0;
        } catch (e) {
            towerPower = 0;
        }
    }
    const sealed = roomPerimeterSealed(room);
    const live = homeDefense.countLiveHomeDefenders(room);
    const plan = homeDefense.homeSpawnPlan({
        hostiles,
        towerPower,
        sealed,
        live,
        // Safe-mode tail only. The 200-tick threat line is for towers and
        // wallers. A dead invader must not keep a defender queued.
        hold: (room.memory.defenseCooldown || 0) > Game.time,
    });
    const neighbor = !(plan.count > 0) && neighborDefenseThreat(room);
    if (!(plan.count > 0) && !neighbor) {
        clearHomeDefenseQueues(room.name);
        return;
    }
    // RCL1 is a 3-drone praise rush. Intel/cooldown ghosts queued a 430-energy
    // healer the 300 spawn cannot form. Fight only when armed hostiles are here.
    if (room.controller.level < 2 && countArmedHostiles(room) === 0) {
        clearHomeDefenseQueues(room.name);
        return;
    }
    // Neighbor staging is not a siege. Two boosted bodies parked harvest,
    // haul, and the first drone. Border patrol already covers assigned remotes.
    if (!(plan.count > 0) && neighbor && (usableEnergyState(room) < 1 || !roomHasStableWorkingSet(room))) {
        clearHomeDefenseQueues(room.name);
        return;
    }
    // Unsealed rooms do not pre-spawn melee for a next-door remote. That is
    // a ranged patrol job. Melee without a seal gets kited in the open.
    if (!(plan.count > 0) && neighbor && !sealed) {
        clearRoomRoleQueue(room.name, 'defender');
        return;
    }
    if (plan.queue === 'solo' || plan.queue === 'squad' || plan.queue === 'quad') {
        const waitFor = plan.waitFor || (plan.queue === 'quad' ? 4 : (plan.queue === 'solo' ? 1 : 2));
        const liveRanged = homeDefense.countLiveHomeDefenders(room, {ranged: true});
        const remaining = waitFor - liveRanged;
        if (remaining <= 0) {
            clearRoomRoleQueue(room.name, 'defender');
            clearOpQueueRole('longbowSquad', room.name, 'homeDefense');
            return;
        }
        queueHomeRangedSquad(room, waitFor, true, remaining);
        return;
    }
    const meleeNeed = (plan.count > 0 ? plan.count : 1) - live;
    if (meleeNeed <= 0) {
        clearHomeDefenseQueues(room.name);
        return;
    }
    const inRoom = plan.reason === 'player' || plan.reason === 'invader';
    // Boosts change the queue key; drop the other variant first.
    // Cooldown/intel after the fight is one unboosted body, not a boosted wave.
    // The body itself is unboosted too. Waiting in a lab misses the contact.
    // The neighbor rambo is the boosted one.
    clearOpQueueRole('longbowSquad', room.name, 'homeDefense');
    clearOpQueueRole('longbow', room.name, 'homeDefense');
    clearRoomRoleQueue(room.name, 'defender');
    queueCreepIfNeeded({
        room, role: 'defender',
        priority: inRoom ? PRIORITIES.hauler
            : (plan.reason === 'hold' ? PRIORITIES.defender : PRIORITIES.borderPatrol),
        numberNeeded: meleeNeed,
        misc: {melee: true},
    });
}

// ---------------------------------------------------------------------------
// Wallers
// ---------------------------------------------------------------------------

function rampartHitsFloor() {
    return typeof RAMPART_BOOTSTRAP_HITS === 'number' ? RAMPART_BOOTSTRAP_HITS : 3000;
}

function rampartSafeHits() {
    return typeof SAFE_RAMPART_HITS === 'number' ? SAFE_RAMPART_HITS : 10000;
}

function countRampartsByHits(room, dyingHits, unsafeHits, thinHits) {
    let dying = 0;
    let unsafe = 0;
    let thin = 0;
    const ramparts = room.ramparts || [];
    for (let i = 0; i < ramparts.length; i++) {
        const h = ramparts[i].hits;
        if (h < dyingHits) dying++;
        if (h < unsafeHits) unsafe++;
        if (h < thinHits) thin++;
    }
    return {dying, unsafe, thin};
}

function minRampartHits(room) {
    const ram = room.ramparts || [];
    let min = Infinity;
    for (let i = 0; i < ram.length; i++) {
        const h = ram[i].hits;
        if (h < min) min = h;
    }
    return min;
}

function scanRampartHits(room, dyingHits, unsafeHits, thinHits) {
    let min = Infinity;
    let dying = 0;
    let unsafe = 0;
    let thin = 0;
    const ramparts = room.ramparts || [];
    for (let i = 0; i < ramparts.length; i++) {
        const h = ramparts[i].hits;
        if (h < min) min = h;
        if (h < dyingHits) dying++;
        if (h < unsafeHits) unsafe++;
        if (h < thinHits) thin++;
    }
    return {min, dying, unsafe, thin};
}

/**
 * Peaceful RCL8 at or above its rampart target (no threat, no armed hostiles,
 * no nuke plan) needs one pumping waller, not a pack. Checked on rampart hits.
 * The target is the 10M baseline, or the threat-scaled band when one is set.
 */
function peacefulRcl8AtBaseline(room, nukePlan, minHits, hitsTarget) {
    if (nukePlan) return false;
    if (!(room.controller && room.controller.level >= 8)) return false;
    if (!(minHits < Infinity) || minHits < hitsTarget) return false;
    if (countArmedHostiles(room) > 0) return false;
    const intel = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[room.name] : undefined;
    return !(readThreat(intel, Game.time) > 0);
}

function roomHasLiveThreat(room) {
    if (countArmedHostiles(room) > 0) return true;
    const intel = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[room.name] : undefined;
    return readThreat(intel, Game.time) > 0;
}

function roomWarehouseEnergy(room) {
    let measured;
    try {
        const n = warehouseAmount(room, RESOURCE_ENERGY);
        if (typeof n === 'number') measured = n;
    } catch (e) { /* termKeep optional in some tests */ }
    const hasWarehouse = !!(room && (room.storage || room.terminal));
    // Fixtures often stub warehouseAmount() to 0 with no storage object.
    // Only trust a positive amount in that case; live rooms with a warehouse
    // use the measured value, including 0.
    if (!hasWarehouse) return (measured > 0) ? measured : null;
    if (typeof measured === 'number') return measured;
    const storeOf = (s) => {
        if (!s || !s.store) return 0;
        if (typeof RESOURCE_ENERGY !== 'undefined' && s.store[RESOURCE_ENERGY] != null) {
            return s.store[RESOURCE_ENERGY] || 0;
        }
        return s.store.energy || 0;
    };
    return storeOf(room.storage) + storeOf(room.terminal);
}

function rebuildWithoutWallers(room) {
    try {
        return require('planDoc').rebuildActive(room) && !(room.hostileCreeps && room.hostileCreeps.length);
    } catch (e) {
        return false;
    }
}

function resolveWallerNeed(room, barrierSites, spareIncome) {
    // Refresh the threat band on its own cadence (INTEL walk), then read the cache.
    let band = 0;
    try {
        const rampartThreat = require('module.rampartThreat');
        rampartThreat.refreshRampartThreat(room);
        band = rampartThreat.rampartThreatLevel(room);
    } catch (e) {
        band = 0;
    }
    // RCL8 below the barrier floor keeps a waller; a hole well under it gets two.
    // One rampart walk feeds min hits and every threshold count.
    const hitsTarget = barrierHitsTarget(room, false);
    const scan = scanRampartHits(room, rampartHitsFloor(), rampartSafeHits(), hitsTarget);
    const minHits = scan.min;
    const rcl8Hungry = !!(room.controller && room.controller.level >= 8 && minHits < RCL8_BARRIER_FLOOR);
    const hungryCount = rcl8Hungry ? (minHits < RCL8_BARRIER_FLOOR / 2 ? 2 : 1) : 0;
    let allowsSeal = false;
    try {
        allowsSeal = require('planGeomRamparts').roomAllowsBunkerPerimeter(room);
    } catch (e) {
        allowsSeal = !!(room.controller && room.controller.level >= 6 && room.towers && room.towers.length);
    }
    const nuke = nukeDefenseStatus(room);
    const spendNow = barrierEnergyState(room);
    const nukePlan = wallerNukePlan(nuke.short, nuke.eta, spendNow);
    // Staged rebuild: no wallers while the layout moves (the barriers they would
    // repair are the old seal's). A nuke plan keeps its count, and a hostile in
    // the room lifts the guard.
    if (rebuildWithoutWallers(room)) {
        return {
            wallerCount: nukePlan ? nukePlan.count : 0,
            urgentWalls: !!nukePlan,
            pumping: false,
            nukeBand: nukePlan ? nukePlan.band : null,
            hungry: false,
        };
    }
    // Above the threat-scaled target with a surplus, one waller keeps pumping toward hitsMax.
    const pumpAbove = !!(room.controller && room.controller.level >= 8)
        && minHits < Infinity && minHits >= hitsTarget && spendNow >= 3;
    if (!allowsSeal) {
        if (!nukePlan && !rcl8Hungry && !pumpAbove) return {wallerCount: 0, urgentWalls: false, pumping: false, nukeBand: null, hungry: false};
        return {
            wallerCount: Math.max(nukePlan ? nukePlan.count : 0, hungryCount, pumpAbove ? 1 : 0),
            urgentWalls: true,
            pumping: false,
            nukeBand: nukePlan ? nukePlan.band : null,
            hungry: rcl8Hungry,
        };
    }
    let missingSeal = false;
    try {
        missingSeal = require('planGeomRamparts').perimeterHasMissingBuilt(room);
    } catch (e) { /* optional */
    }
    const spendState = barrierEnergyState(room);
    const rcl = room.controller.level;
    const dying = scan.dying;
    const unsafe = scan.unsafe;
    const thin = scan.thin;
    const bootstrap = dying > 0 || missingSeal || barrierSites > 0;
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
    if (rcl8Hungry) wallerCount = Math.max(wallerCount, hungryCount);
    // RCL8 used to keep a full-size pack even at spare < 10. When the seal is
    // already at the operating target, cap to one waller and let the body drip.
    const atTarget = dying === 0 && unsafe === 0 && thin === 0;
    wallerCount = applyLowIncomeWallerCap(wallerCount, spendState, spareIncome, nukePlan, atTarget);
    // A frontline room still under its 100M target gets one extra waller on top of today's count.
    // A live in-room threat or armed hostile already runs at urgent priority with today's count; no extra there.
    const liveRoomThreat = roomHasLiveThreat(room);
    if (band >= 2 && minHits < hitsTarget && wallerCount > 0 && !liveRoomThreat) wallerCount += 1;
    // Peaceful RCL8 at the 10M baseline keeps one waller pumping (never 0). Threat bands skip this cap.
    if (band === 0 && peacefulRcl8AtBaseline(room, nukePlan, minHits, hitsTarget)) wallerCount = Math.min(wallerCount, 1);
    // Above target with a surplus: one pumping waller, never 0.
    if (pumpAbove) wallerCount = Math.max(wallerCount, 1);
    if (nukePlan) wallerCount = Math.max(wallerCount, nukePlan.count);
    if (rcl8Hungry) wallerCount = Math.max(wallerCount, 1);
    // General cap for rooms that are not threatened and have no nuke plan:
    // at most 2 wallers per room, or 1 when warehouse energy is under 150k.
    // Applies even if the seal is still under the 10M floor. Threatened or
    // nuke-planned rooms keep their urgent counts. A peaceful RCL8 room at
    // the 10M floor still keeps at least one pumping waller (never 0).
    if (!nukePlan && !roomHasLiveThreat(room)) {
        const rcl8Room = !!(room.controller && room.controller.level >= 8);
        const atFloor = minHits < Infinity && minHits >= RCL8_BARRIER_FLOOR;
        const stored = roomWarehouseEnergy(room);
        const cap = (stored != null && stored < WALLER_LOW_STORAGE) ? 1 : 2;
        wallerCount = Math.min(wallerCount, cap);
        if (atFloor && rcl8Room) wallerCount = Math.max(wallerCount, 1);
    }
    return {
        wallerCount,
        urgentWalls: bootstrap || sealUnsafe || !!nukePlan,
        pumping: thin > 0 && spendState >= 2,
        nukeBand: nukePlan ? nukePlan.band : null,
        hungry: rcl8Hungry,
    };
}

// ---------------------------------------------------------------------------
// Drones
// ---------------------------------------------------------------------------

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

    // Pre-storage energyState is spawn-fill. Once extensions and the upgrade
    // pad exist it looks like famine, but drones still haul, praise, and keep
    // the controller container alive.
    if (!hasWork && !energyState && !earlyRush) return 0;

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

    if (roomNeedsRcl3StructureDump(room)) return Math.max(count, 3);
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

function scanOwnedWork(room) {
    const sites = room.constructionSites || [];
    let importantBuilds = false;
    let barrierSites = 0;
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t === STRUCTURE_RAMPART || t === STRUCTURE_WALL) barrierSites++;
        else if (t !== STRUCTURE_ROAD) importantBuilds = true;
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
        const c = containers[i];
        if (!c || !c.hitsMax) continue;
        if (c.hits < c.hitsMax * 0.5) {
            decayingContainers = true;
            break;
        }
    }

    return {importantBuilds, barrierSites, hasRoadMaintenance, decayingContainers};
}

// ---------------------------------------------------------------------------
// Essential queue
// ---------------------------------------------------------------------------

function essentialCreepQueue(room) {
    if (!spawnState.throttleReady(spawnState.essentialTick, room.name, spawnState.ESSENTIAL_INTERVAL)) return;
    const t0 = Game.cpu.getUsed();
    const mark = (tag, start) => {
        if (typeof noteHot === 'function') noteHot('es.' + tag, room.name, Game.cpu.getUsed() - start);
    };
    const energyState = spawnEnergyState(room);

    const tDef = t0;
    queueRoomDefenders(room);
    mark('df', tDef);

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
    const tScan = Game.cpu.getUsed();
    const {importantBuilds, barrierSites, hasRoadMaintenance, decayingContainers} = scanOwnedWork(room);
    mark('scan', tScan);
    const harvesterCount = getCreepCount(room, 'stationaryHarvester');
    const earlyRush = isColonyEarlyRush(room);

    // Critical structures (esp. ones newly unlocked on controller level-up) should
    // bootstrap builders even if energyState is temporarily low (common right after
    // an upgrade that depleted reserves; these structures are exactly what improve
    // energy capacity/income). Matches the "always build" priority in constructionWork.
    const extensionDeficit = getOwnedExtensionDeficit(room);
    const missingUpgradePad = roomMissingUpgradePad(room);
    const rcl3Dump = roomNeedsRcl3StructureDump(room);
    const hasCriticalBuilds = roomHasCriticalBuildSites(room) || extensionDeficit > 0
        || missingUpgradePad || rcl3Dump;

    const spawnReboot = roomNeedsSpawnReboot(room);
    // Parked upgrader once the 5 RCL2 extensions exist (550). Extra RCL3
    // extensions used to drop that slot and stall the 135k dump.
    const wantDedicatedUpgrader = !(earlyRush && (
        room.controller.level < 2
        || (room.controller.level === 2 && extensionDeficit > 0)
    ));

    // -- Drones --
    let droneCount = resolveDroneCount(room, {
        earlyRush, importantBuilds, hasCriticalBuilds, hasRoadMaintenance,
        decayingContainers, flowHealthy, spareIncome,
    });
    // Collapsed rooms need a truck before harvesters can land. Storage rooms
    // queue a hauler; pre-storage rooms have to spawn the drone first.
    if (recovery && droneCount < 1 && !getCreepCount(room, 'hauler')) droneCount = 1;
    // A full room keeps one builder. The second road drone is the cut.
    if (droneCount > 1 && !hasCriticalBuilds && !earlyRush) {
        try {
            if (require('module.lowPower').isOn(room)) droneCount = 1;
        } catch (e) { /* optional */
        }
    }
    // Income creeps first while the room can only spend spawn regen — except
    // early rush, where drones *are* the income/build/upgrade crew.
    const dronePriority = ((recovery && !getCreepCount(room, 'drone') && !room.storage && !room.memory.protoStorage)
        || (earlyRush && !wantDedicatedUpgrader))
        ? 1 : PRIORITIES.drone;
    const liveDrones = getCreepCount(room, 'drone');
    // First drone stays with defenders. Extra drones used to sit at 4–5 and
    // starve remote miners; they belong with builders.
    const droneQueuePriority = (liveDrones && dronePriority > 1)
        ? (rcl3Dump ? PRIORITIES.drone : PRIORITIES.upgrader)
        : dronePriority;
    queueRoleOrClear({
        room, role: 'drone', priority: droneQueuePriority,
        numberNeeded: droneCount,
        rebootCondition: spawnReboot || recovery
    });

    if (recovery) {
        clearRoomRoleQueue(room.name, 'waller');
        clearRoomRoleQueue(room.name, 'upgrader');
        clearRoomRoleQueue(room.name, 'hubManager');
    }

    // -- Wallers --
    if (!recovery) {
        const tWall = Game.cpu.getUsed();
        const {wallerCount, urgentWalls, pumping, nukeBand, hungry} = resolveWallerNeed(room, barrierSites, spareIncome);
        mark('wall', tWall);
        // A decaying threat keeps the waller ahead of remote builders until the
        // line reaches 0. Nuke bands still outrank that, and the count does not change.
        const threatLevel = readThreat(INTEL[room.name], Game.time);
        let wallerPriority = (urgentWalls || threatLevel > 0) ? PRIORITIES.drone + 1
            : (pumping ? PRIORITIES.upgrader : PRIORITIES.remoteBuilder);
        if (nukeBand === 'soon') wallerPriority = PRIORITIES.hauler;
        else if (nukeBand === 'mid') wallerPriority = PRIORITIES.defender;
        wallerPriority = hungryWallerPriority(wallerPriority, hungry, getCreepCount(room, 'waller'));
        queueRoleOrClear({
            room, role: 'waller',
            priority: wallerPriority,
            numberNeeded: wallerCount, misc: {boosts: [WORK]}
        });
    }

    const tHv = Game.cpu.getUsed();

    // -- Stationary harvesters --
    // Wait until 5 extensions (room.level 2 / 550 cap) so the harvester is 5W.
    // Walking vs 0-MOVE is chosen in buildStationaryHarvester.
    const canQueueHarvesters = room.level >= 2;
    if (canQueueHarvesters) {
        const sources = room.sources || [];
        const anyHarvester = getCreepCount(room, 'stationaryHarvester');
        for (let i = 0; i < sources.length; i++) {
            const sourceId = sources[i].id;
            // Reboot bodies are sized from energyAvailable: queue one full body
            // beside it and yieldPadToReplacement retires the small one.
            const replaceReboot = !spawnReboot && !recovery && liveRebootHarvester(room, sourceId);
            queueCreepIfNeeded({
                room, role: 'stationaryHarvester',
                priority: PRIORITIES.stationaryHarvester,
                numberNeeded: replaceReboot ? 2 : 1,
                assignment: sourceId,
                other: {source: sourceId},
                rebootCondition: spawnReboot || recovery || !anyHarvester,
                noExpireReplace: recovery
            });
        }
    } else {
        clearRoomRoleQueue(room.name, 'stationaryHarvester');
    }
    mark('hv', tHv);

    const tHa = Game.cpu.getUsed();
    // -- Hub + hauler --
    const protoStorage = room.memory.protoStorage ? Game.getObjectById(room.memory.protoStorage) : undefined;
    if (room.storage || protoStorage) {
        recycleHubSlotIntruder(room);
        if (room.controller && room.controller.level >= 8) {
            const tObs = Game.cpu.getUsed();
            relocateHubObserver(room);
            mark('obs', tObs);
        }
        // 0-MOVE occupies the hub; do not queue a replacement while any
        // hubManager exists (including low TTL). Renew in place instead.
        // Do not reboot-cap: other.reboot sizes the body to 300 (6 CARRY).
        // 16 CARRY empties a hub link in one withdraw.
        if (isHubManagerSlotReady(room) && !spawnReboot && !recovery && !getCreepCount(room, 'hubManager')) {
            queueCreepIfNeeded({
                room, role: 'hubManager', priority: PRIORITIES.hubManager,
                numberNeeded: 1,
            });
        }
        // Steady state is one hauler. A second tender is queued only while
        // the spawn bank is actually lagging, and the pending extra is
        // dropped as soon as that hole closes so it does not hatch late.
        clearRoomRoleQueue(room.name, 'hauler');
        const haulerAmount = roomHaulerBurstCount(room);
        const haveHauler = getCreepCount(room, 'hauler');
        let priority = !haveHauler ? 1 : PRIORITIES.hauler;
        if (haulerAmount > 1 && haveHauler) priority = PRIORITIES.hauler - 0.5;
        queueCreepIfNeeded({
            room, role: 'hauler', priority,
            numberNeeded: haulerAmount,
            rebootCondition: spawnReboot || recovery
        });
    }
    queueFastFillers(room, spawnReboot, recovery);
    mark('ha', tHa);

    const tSh = Game.cpu.getUsed();
    // -- Shuttles --
    // Drain source pads even when a harvester is missing. Waiting for a full
    // SH set left E57s11 with 1 miner, 2 full pads, and no shuttle.
    const sources = (room.sources && room.sources.length) || 0;
    clearRoomRoleQueue(room.name, 'shuttle');
    // Shuttles exist to empty pads into storage. A full room does not replace them.
    let holdShuttles = false;
    try {
        holdShuttles = require('module.lowPower').isOn(room);
    } catch (e) { /* optional */
    }
    if (sources && !holdShuttles) {
        const hubLink = liveLink(room.memory.hubLink);
        const controllerLink = liveLink(room.memory.controllerLink);
        const shShort = harvesterCount < sources;
        for (const source of room.sources) {
            let sourceLink = liveLink(source.memory.link);
            if (!sourceLink && source.memory.link) source.memory.link = undefined;
            // Hub is a receiver, not a harvest dump. A near-hub source that bound the
            // hub link still needs a shuttle (planner skipped a dedicated source link).
            if (sourceLink && hubLink && sourceLink.id === hubLink.id) {
                source.memory.link = undefined;
                sourceLink = undefined;
            }
            const hasHarvester = getCreepCount(room, 'stationaryHarvester', undefined, undefined, undefined, source.id);
            const pad = source.memory.container ? Game.getObjectById(source.memory.container) : undefined;
            const padEnergy = pad && pad.store ? (pad.store[RESOURCE_ENERGY] || 0) : 0;
            // Linked harvest is cheaper until the pad actually backs up.
            // Hub inbound saturation left RCL8 rooms at 2k/pad with no truck.
            const padOverflow = padEnergy >= CONTAINER_CAPACITY * 0.5;
            if (sourceLink && (hubLink || controllerLink) && !padOverflow) continue;
            if (!hasHarvester && padEnergy < 100) continue;
            const plan = planShuttleForSource(room, source, {trend, spareIncome});
            if (shShort) plan.count = Math.min(plan.count, 1);
            if (sourceLink) plan.count = Math.min(plan.count, 1);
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
    }
    mark('sh', tSh);

    const tUp = Game.cpu.getUsed();
    // -- Upgraders --
    let upgraderAmount = 1;
    let dumpStuck = false;
    // RCL1 / incomplete RCL2 extensions: drones praise and build. A parked
    // upgrader at RCL3+ sits on the pad and does not steal extension cargo.
    if (!wantDedicatedUpgrader) {
        upgraderAmount = 0;
    } else if (room.controller.level === 8) {
        // One body. WORK scales in buildUpgrader; a second creep is pure CPU.
        upgraderAmount = 1;
    } else {
        const need = planUpgraderNeed(room, {spareIncome, trend: (energyInfo && energyInfo.trend) || 0});
        const stored = warehouseAmount(room, RESOURCE_ENERGY) > 1000;
        const preStorage = !room.storage && !room.terminal;
        // Cargo/pad backlog, not "no storage". Pre-storage used to set dumpStuck
        // and jump the upgrader ahead of haulers while spawn was empty.
        dumpStuck = !spawnEnergyHungry(room) && (need.backlog || 0) >= DUMP_BACKLOG_SPAWN;
        // energyState is spawn-fill pre-storage. Do not use it to cap the pack.
        if (preStorage || energyState || stored || dumpStuck) upgraderAmount = need.count;
        // Live body is a reboot leftover. Allow one overlap so a full-size
        // replacement can spawn; the small one retires once energy is ready.
        if (need.maxWork >= 8 && (energyState >= 1 || stored || dumpStuck)) {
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
    // Same pad test role.upgrader uses to retire. Do not queue a body that
    // would be recycled on arrival while the pad is down; drones build it first.
    const padDown = roomExpectsUpgradePad(room) && !liveControllerLink(room)
        && !global.resolveControllerContainer(room);
    if (missingUpgradePad || padDown) upgraderAmount = 0;
    // An evacuating room does not start new upgraders.
    if (room.memory && room.memory.evacuate) upgraderAmount = 0;
    if (upgraderAmount > 0 && typeof IS_SEASON !== 'undefined' && IS_SEASON) {
        try {
            if (require('module.season').shouldStarveHubUpgraders(room)) upgraderAmount = 0;
        } catch (e) { /* season optional */
        }
    }
    try {
        if (require('module.energyGovernor').roomInEnergyRecovery(room) && upgraderAmount > 1) {
            upgraderAmount = 1;
        }
    } catch (e) { /* governor optional */
    }
    if (upgraderAmount > 0 && !recovery) {
        let funnel = false;
        try {
            funnel = require('module.colonyProfile').isFunnelRoom(room);
        } catch (e) { /* optional */
        }
        const energyOk = funnel || (!spawnEnergyHungry(room)
            && (usableEnergyState(room) >= 2 || room.controller.level < 7));
        // RCL7 used to fast-track even at energyState 0, so the upgrader beat
        // remotes and extra drones in rooms that needed a stockpile. Pre-RCL7
        // still accrues; the parked body has to actually spawn.
        const fastTrack = energyOk && (
            (room.controller.level < 8) ||
            (energyState > 1 && room.storage && trendOk) ||
            (earlyRush && harvesterCount && energyState >= 2)
        );
        // Pre-storage extras beat shuttle spam. Queue adds +count so #2 is ~2.25.
        // RCL3 dump: let extra drones take spawn before this 5W replacement.
        const priority = rcl3Dump ? PRIORITIES.upgrader
            : (dumpStuck && energyOk) ? PRIORITIES.hauler - 0.75
            : (fastTrack ? PRIORITIES.drone - 0.5 : PRIORITIES.upgrader);
        queueCreepIfNeeded({
            room, role: 'upgrader', priority,
            numberNeeded: upgraderAmount, misc: {boosts: [WORK]},
            // Do not reboot-cap just because the slot is empty. That turned a
            // 100k RCL5 room into a 1W/4C egg (300 energy) every replacement.
            rebootCondition: spawnReboot
        });
    } else {
        clearRoomRoleQueue(room.name, 'upgrader');
    }
    mark('up', tUp);

    const spent = Game.cpu.getUsed() - t0;
    if (typeof noteHot === 'function') {
        noteHot('es', room.name, spent);
    }
}

module.exports = {
    essentialCreepQueue,
    queueFastFillers,
    queueRoomDefenders,
    neighborDefenseThreat,
    resolveWallerNeed,
    rebuildWithoutWallers,
    scanRampartHits,
    minRampartHits,
    countRampartsByHits,
};
