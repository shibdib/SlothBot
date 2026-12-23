/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const {
    colonyRoadsBuilt,
    maxBodyNonMoveParts,
    clampWorkCarryPair,
    roomHasCriticalBuildSites,
    roomInSpawnRecovery,
    roomSpawnEnergyStuck,
    isColonyEarlyRush,
    liveControllerLink,
    liveControllerContainer,
    roomHasLiveTowTruck,
    roomCanTowWeight,
    roomHasOffPadImmobileHarvester,
    roomHasOffPadImmobileUpgrader,
    sourceHasOnPadHarvester,
    roomNeedsRcl3StructureDump,
} = require('bodyHelpers');
const {getRegenSourceOperatorForRoom} = require('powerSpec');
const harvestCpu = require('harvestCpu');
const {
    ENERGY_ACCRUAL_FLOOR,
    upgraderFeedWorkCap,
    usableEnergyState,
    barrierEnergyState,
    spawnEnergyHungry,
    rcl8SurplusUpgradeWork,
    RCL8_BARRIER_FLOOR,
    roomLowIncomeEconomy,
} = require('spawnFlow');

function bodyEnergyState(room) {
    return usableEnergyState(room);
}

function droneHasBuildWork(room) {
    if (!room) return false;
    if (roomHasCriticalBuildSites(room)) return true;
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        const t = sites[i].structureType;
        if (t !== STRUCTURE_WALL && t !== STRUCTURE_RAMPART) return true;
    }
    return false;
}


/** RCL8 maintenance drip while local income is tight (~1–2 e/tick). */
const WALLER_DRIP_WORK = 2;
const WALLER_LOW_INCOME_SPARE = 10;

function wallerRampartsAtTarget(room) {
    const ram = room && room.ramparts;
    if (!ram || !ram.length) return false;
    let min = Infinity;
    for (let i = 0; i < ram.length; i++) {
        const h = ram[i] && ram[i].hits;
        if (h < min) min = h;
    }
    if (!(min < Infinity)) return false;
    let target = 200000;
    try {
        target = require('spawnFlow').barrierHitsTarget(room, false);
    } catch (e) { /* RCL8 hungry default */
    }
    return min >= target;
}

/**
 * Low-income / no-remote RCL8 room: drip even while the seal is still under
 * the 10M / threat target. A live hostile or a nuke keeps today's full body.
 */
function wallerLowIncomeDrip(room) {
    if (!room || !room.controller || (room.controller.level || 0) < 8) return false;
    if (room.hostileCreeps && room.hostileCreeps.length) return false;
    if (room.memory && typeof room.memory.nuke === 'number') return false;
    if (typeof roomLowIncomeEconomy !== 'function') return false;
    return !!roomLowIncomeEconomy(room);
}

function wallerShouldDrip(room, spareIncome) {
    if (wallerLowIncomeDrip(room)) return true;
    if (!(spareIncome < WALLER_LOW_INCOME_SPARE)) return false;
    return wallerRampartsAtTarget(room);
}

function applyLowIncomeWallerCap(wallerCount, spendState, spareIncome, nukePlan, atTarget, lowIncome) {
    // A low-income room keeps one waller even when the seal is not at target.
    if (lowIncome && !nukePlan) return Math.min(wallerCount, 1);
    if (spendState < 2 && spareIncome < WALLER_LOW_INCOME_SPARE && !nukePlan && atTarget) {
        return Math.min(wallerCount, 1);
    }
    return wallerCount;
}

const WALLER_STAT_KEY = '_ed';

function minRampartHits(room) {
    const ram = room && room.ramparts;
    let min = Infinity;
    if (!ram) return min;
    for (let i = 0; i < ram.length; i++) {
        const h = ram[i] && ram[i].hits;
        if (h < min) min = h;
    }
    return min;
}

/**
 * Once-per-tick waller body stats on Memory._ed: drip vs full bodies, and the
 * min rampart hits for RCL8 rooms still under the 10M floor.
 */
function noteWallerBody(room, work, dripped) {
    if (typeof Memory === 'undefined' || !Memory || !room) return;
    const now = Game.time;
    let s = Memory[WALLER_STAT_KEY];
    if (!s || s.tick !== now) {
        s = Memory[WALLER_STAT_KEY] = {tick: now, drip: 0, full: 0, under: {}};
    }
    if (dripped) s.drip++;
    else s.full++;
    const rcl = (room.controller && room.controller.level) || 0;
    if (rcl >= 8) {
        const min = minRampartHits(room);
        if (min < RCL8_BARRIER_FLOOR) s.under[room.name] = min;
    }
}

/** True when at least one extension construction site is queued in the room. */
function extensionSitesQueued(room) {
    const sites = room.constructionSites || [];
    for (let i = 0; i < sites.length; i++) {
        if (sites[i] && sites[i].structureType === STRUCTURE_EXTENSION) return true;
    }
    return false;
}

function buildRoadDroneWaller(gen) {
    const leanColony = gen.room.level >= 7 && !gen.creepInfo.destination;
    const isDrone = gen.role === 'drone';
    const earlyBootstrap = isDrone && isColonyEarlyRush(gen.room);
    // Support drones are sized for the job, not the origin's spare income.
    const supportDrone = isDrone && !!gen.creepInfo.destination && gen.creepInfo.destination !== gen.room.name;
    // Fixed pre-550 bootstrap drone: exactly 300 energy (2W 1C 1M). Percentage
    // shares rounded to inconsistent bodies; the 250-energy trim covers W C M.
    if (earlyBootstrap && !supportDrone && (gen.room.energyCapacityAvailable || 0) < 550) {
        return {work: 2, carry: 1, move: 1};
    }
    const halfMove = !gen.creepInfo.destination
        && !['remoteBuilder', 'roadBuilder', 'waller'].includes(gen.role)
        && colonyRoadsBuilt(gen.room.name);

    const maxNonMove = maxBodyNonMoveParts(halfMove);
    // Pre-storage drones were using the late-game road-repair mix (28% WORK),
    // so a 550-energy RCL2 drone was 1W. Keep that WORK bias after rush too —
    // flowScale used to collapse them back to 1W during the RCL dump.
    const workShare = earlyBootstrap || isDrone
        ? (halfMove ? 0.45 : 0.42)
        : (halfMove ? (leanColony ? 0.45 : 0.40) : (leanColony ? 0.32 : 0.28));
    const carryShare = earlyBootstrap ? 0.20
        : isDrone ? (halfMove ? 0.30 : 0.22)
        : (halfMove ? (leanColony ? 0.35 : 0.32) : (leanColony ? 0.25 : 0.22));
    let workCap = leanColony ? Math.max(1, Math.floor(maxNonMove * 0.6)) : (halfMove ? 25 : 20);
    let carryCap = leanColony ? (maxNonMove - workCap) : (halfMove ? 20 : 16);
    if (workCap + carryCap > maxNonMove) carryCap = Math.max(1, maxNonMove - workCap);

    let work = Math.min(Math.floor(gen.energyAmount * workShare / BODYPART_COST[WORK]) || 1, workCap);
    let carry = Math.min(Math.floor(gen.energyAmount * carryShare / BODYPART_COST[CARRY]) || 1, carryCap);

    // EVENT_BUILD is expense, so spareIncome is often <= 0 while extensions go
    // up. Skip flowScale for bootstrap drones or it shrinks the builders.
    if (!earlyBootstrap && !supportDrone) {
        const building = isDrone && droneHasBuildWork(gen.room);
        if (building) {
            // flowScale(0.3) → 0.1 when spare is negative, which is the whole
            // dump. Keep enough WORK to finish sites this life.
            const scale = Math.max(0.65, gen.flowScale(0.7, 12));
            work *= scale;
            carry *= Math.max(0.5, gen.flowScale(0.5, 12));
        } else if (gen.role === 'waller' && wallerShouldDrip(gen.room, gen.spareIncome)) {
            // Low spare: a 15W body would spend the whole local harvest. Drip
            // keeps the seal ticking without draining a boxed or remote-less room.
            work = Math.min(Math.max(1, work), WALLER_DRIP_WORK);
            carry = Math.min(Math.max(1, carry), 2);
        } else if (gen.role === 'waller' && barrierEnergyState(gen.room) >= 2) {
            // Walls are the surplus sink. EVENT_REPAIR is expense, so flowScale
            // would shrink the waller that is creating the negative spare.
            // barrierEnergyState sees battery wealth; usableEnergyState does not.
        } else if (!bodyEnergyState(gen.room)) {
            work *= leanColony ? 0.25 : 0.15;
            carry *= leanColony ? 0.1 : 0.05;
        } else if ((gen.role === 'remoteBuilder' || gen.role === 'roadBuilder') && bodyEnergyState(gen.room) < 3) {
            work *= 0.4;
            carry *= 0.3;
        } else if (!leanColony && (bodyEnergyState(gen.room) < 3 ||
            (bodyEnergyState(gen.room) === 3 && gen.role === 'drone'))) {
            const criticalBootstrap = isDrone && roomHasCriticalBuildSites(gen.room);
            const scale = criticalBootstrap ? gen.flowScale(0.75, 10) : gen.flowScale(0.3, 15);
            work *= scale;
            carry *= scale;
        } else if (leanColony && (bodyEnergyState(gen.room) < 2 || gen.trend < 0 || gen.spareIncome < ENERGY_ACCRUAL_FLOOR)) {
            const scale = gen.flowScale(0.5, 15);
            work *= scale;
            carry *= scale;
        }
    }
    // Capacity bootstrap: room is still at 300 with extension sites queued.
    // Trade one CARRY for one WORK so builders finish the extensions sooner.
    if ((isDrone || gen.role === 'remoteBuilder') && gen.room.energyCapacityAvailable < 550
        && extensionSitesQueued(gen.room)) {
        // Shift up to 2 CARRY to WORK, only as much as the WORK cap allows,
        // so builders finish the bootstrap extensions sooner.
        const shift = Math.max(1, Math.min(2, carry - 1));
        const nextWork = Math.min(work + shift, workCap);
        const gained = nextWork - work;
        work = nextWork;
        carry = Math.max(1, carry - gained);
    }
    ({work, carry} = clampWorkCarryPair(work, carry, maxNonMove));
    if (gen.role === 'waller') noteWallerBody(gen.room, work, work <= WALLER_DRIP_WORK);
    return {work, carry, halfMove};
}

function upgraderCarryCount(room, energyAmount) {
    const hasLink = !!liveControllerLink(room);
    if (!hasLink) return 1;
    const energy = energyAmount != null ? energyAmount : ((room && room.energyCapacityAvailable) || 0);
    const workWithBuffer = Math.floor((energy - BODYPART_COST[CARRY] * 4) / BODYPART_COST[WORK]) || 0;
    // 4 CARRY is a link buffer for a real WORK body. On a 300-energy reboot
    // egg it eats 200 and leaves 1 WORK.
    return workWithBuffer >= 5 ? 4 : 1;
}

function maxStationaryUpgraderWork(room, energyAmount) {
    if (!room) return 1;
    const energy = energyAmount != null ? energyAmount : (room.energyCapacityAvailable || 0);
    const carry = upgraderCarryCount(room, energy);
    const carryCost = BODYPART_COST[CARRY] * carry;
    let work = Math.max(1, Math.min(49, Math.floor((energy - carryCost) / BODYPART_COST[WORK]) || 1));
    // 5W is hasDedicatedUpgrader's floor. Stay there through the RCL3
    // extension/tower dump so replacements do not balloon as cap grows.
    if (roomNeedsRcl3StructureDump(room)) work = Math.min(work, 5);
    return work;
}

/**
 * Rebuild funding floor. While a dynamic rebuild runs, storage at or below
 * this (or no storage at all) drops upgrade spend to the 1-WORK keeper.
 * role.upgrader.js keeps its own copy of this check; keep the two in sync.
 */
function rebuildStockStarved(room) {
    if (!room || !room.memory || !room.memory.rebuild || !room.memory.rebuild.on) return false;
    const floor = 20000;
    const stock = (room.storage && room.storage.store && room.storage.store[RESOURCE_ENERGY]) || 0;
    return stock <= floor;
}

/**
 * Energy/tick kept out of upgrade so storage can move.
 * Overflow (state 2+) keeps the +10 dump floor. Below target, keep a share of
 * gross spare so energyState 0 does not freeze the rest of the economy.
 */
function preStorageRoom(room) {
    return !!(room && !room.storage && !room.terminal);
}

function upgradeAccrualFloor(room, grossSpare) {
    const spare = grossSpare > 0 ? grossSpare : 0;
    // Pre-storage rooms have nowhere to accrue.
    if (preStorageRoom(room)) return 0;
    const state = bodyEnergyState(room);
    if (state <= 0) return Math.max(ENERGY_ACCRUAL_FLOOR, spare * 0.55);
    if (state === 1) return Math.max(ENERGY_ACCRUAL_FLOOR, spare * 0.35);
    return ENERGY_ACCRUAL_FLOOR;
}

function upgradeStandCount(room, container, hasLink) {
    // A walking hauler cannot keep 4 bodies fed. Link drip supports a small pack.
    if (hasLink) return 3;
    if (container && container.pos && container.pos.countOpenTerrainAround) {
        const around = container.pos.countOpenTerrainAround(false, true);
        return Math.max(1, Math.min(2, around + 1));
    }
    return 1;
}

function isFunnelUpgradeRoom(room) {
    try {
        return require('module.colonyProfile').isFunnelRoom(room);
    } catch (e) {
        return false;
    }
}

/**
 * Funnel upgrade spend. One compare for every other room. The sink, and a
 * finished RCL8 sink, hold the controller at 1 WORK while free liquid is
 * negative. The governor view is already cached for the tick.
 */
function funnelSpendHeld(room) {
    if (!room) return false;
    if (room._funnelHoldTick === Game.time) return room._funnelHold === 1;
    const mem = room.memory;
    const memory = typeof Memory !== 'undefined' ? Memory : null;
    const named = !!(memory && memory._funnelRoom === room.name);
    const flagged = !!(mem && mem._funnelUnpackOff);
    if (!named && !flagged) {
        room._funnelHoldTick = Game.time;
        room._funnelHold = 0;
        return false;
    }
    if (named) isFunnelUpgradeRoom(room);
    const stillNamed = !!(memory && memory._funnelRoom === room.name);
    const stillFlag = !!(room.memory && room.memory._funnelUnpackOff);
    let held = false;
    if (stillNamed || stillFlag) {
        try {
            const gov = require('module.energyGovernor');
            const pool = gov.view().pool;
            held = gov.funnelSpendShouldHold(stillNamed, stillFlag && !stillNamed, pool);
            if (stillFlag && !stillNamed && !held && room.memory) delete room.memory._funnelUnpackOff;
        } catch (e) {
            held = true;
        }
    }
    room._funnelHoldTick = Game.time;
    room._funnelHold = held ? 1 : 0;
    return held;
}

function empireCpuRatio() {
    const limit = (typeof Game !== 'undefined' && Game.cpu && Game.cpu.limit) || 0;
    if (!(limit > 0)) return 0;
    try {
        return require('hcReadiness').averageTickCpu() / limit;
    } catch (e) {
        return 0;
    }
}

function funnelStoredEnergy(room) {
    if (room && room._rawEnergyTick === Game.time && room._rawEnergy != null) return room._rawEnergy;
    try {
        return require('termKeep').warehouseAmount(room, RESOURCE_ENERGY) || 0;
    } catch (e) {
        return 0;
    }
}

const DUMP_BACKLOG_ROLES = {shuttle: 1, hauler: 1, drone: 1};
/** Spawn extra drain once this much energy is sitting in cargo/drops/pads. */
const DUMP_BACKLOG_SPAWN = 1000;

function upgradeDumpBacklog(room) {
    if (!room) return 0;
    if (room._upgradeDumpTick === Game.time && room._upgradeDumpBacklog != null) {
        return room._upgradeDumpBacklog;
    }
    let energy = 0;
    const piles = room.droppedEnergy || [];
    for (let i = 0; i < piles.length; i++) energy += piles[i].amount || 0;
    const containers = room.containers || [];
    for (let i = 0; i < containers.length; i++) {
        const s = containers[i];
        if (s && s.store) energy += s.store[RESOURCE_ENERGY] || 0;
    }
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.memory || !DUMP_BACKLOG_ROLES[c.memory.role]) continue;
        energy += (c.store && c.store[RESOURCE_ENERGY]) || 0;
    }
    room._upgradeDumpTick = Game.time;
    room._upgradeDumpBacklog = energy;
    return energy;
}

/**
 * Must match CULL_SAFE_TTL in role.upgrader.js. The protection there applies
 * only to immobile (0-MOVE) upgraders, which is what is counted below.
 */
const UPGRADE_PROTECTED_TTL = 500;

/**
 * Immobile upgraders stranded off the controller (any TTL).
 * Previous pass stopped recycling TTL>500 creeps but left them counting
 * toward the upgrader quota, then only added the TTL>500 subset back in
 * planUpgraderNeed. That left two holes: a zombie at 499 TTL suddenly
 * stopped counting (so its walking replacement became "surplus"), and a
 * zombie at <=500 TTL blocked the only slot for up to 500 ticks because
 * the role parks 0-MOVE creeps instead of recycling them. Count every
 * stranded immobile body, at any TTL, on top of the effective count.
 * The name is kept for existing callers; the role still never culls
 * a creep above 500 TTL -- this only stops it consuming the quota.
 */
function strandedProtectedUpgraderCount(room) {
    if (!room || !room.controller || !room.controller.pos) return 0;
    const creeps = room.myCreeps || [];
    const link = liveControllerLink(room);
    const container = liveControllerContainer(room);
    const hasPad = !!(link || container);
    let stranded = 0;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'upgrader') continue;
        // No TTL gate: an immobile zombie at 499 TTL blocks the quota just
        // as much as one at 501, and this role parks (never recycles) 0-MOVE
        // creeps, so it would otherwise sit until natural death. Counting
        // every stranded immobile body spawns a walking replacement now;
        // the zombie itself is still never culled above 500 TTL in the role.
        if (!c.body || !c.pos) continue;
        let hasMove = false;
        for (let b = 0; b < c.body.length; b++) {
            if (c.body[b] && c.body[b].type === MOVE && c.body[b].hits > 0) { hasMove = true; break; }
        }
        if (hasMove) continue;
        const dx = Math.abs(c.pos.x - room.controller.pos.x);
        const dy = Math.abs(c.pos.y - room.controller.pos.y);
        const inRange = Math.max(dx, dy) <= 3;
        const hasEnergy = !!(c.store && c.store[RESOURCE_ENERGY] > 0);
        let canFeed = false;
        if (hasPad && typeof c.pos.getRangeTo === 'function') {
            canFeed = !!((link && c.pos.getRangeTo(link) <= 1) ||
                (container && c.pos.getRangeTo(container) <= 1));
        }
        // A 0-MOVE creep parked on the link tile blocks the link from filling
        // and cannot walk off. Count it as stranded so a walking replacement
        // spawns alongside it.
        if (link && c.pos.x === link.pos.x && c.pos.y === link.pos.y) {
            stranded++;
            continue;
        }
        // Adjacent pad is enough: a cached inPosition flag is not proof of
        // position, and its absence is not proof of stranding. A 0-MOVE body
        // in range next to the pad can withdraw and upgrade from here.
        if (inRange && hasEnergy) continue;
        if (inRange && hasPad && (canFeed || typeof c.pos.getRangeTo !== 'function')) continue;
        stranded++;
    }
    return stranded;
}

function upgraderNeedsWalking(room, weight) {
    if (!room) return true;
    // Small keeper bodies (1W/1C funnel, recovery and RCL8 holders) walk
    // unconditionally: 1-2 MOVE is cheap at 300 energy, and a tow that is
    // merely alive at spawn time is not proof it will pull this body to
    // the pad. Previous pass trusted roomHasLiveTowTruck at spawn; when
    // that truck died, was busy, or never took the tow, the 0-MOVE keeper
    // stranded at spawn, was protected from culling, and every replacement
    // repeated the same gate -- the E43S9 stall.
    if (!(weight > 2)) return true;
    if (strandedProtectedUpgraderCount(room) > 0) return true;
    try {
        if (roomHasOffPadImmobileUpgrader(room)) return true;
    } catch (e) { /* helper optional in tests */ }
    try {
        if (!roomHasLiveTowTruck(room)) return true;
    } catch (e) {
        return true;
    }
    try {
        if (!roomCanTowWeight(room, weight)) return true;
    } catch (e) {
        return true;
    }
    return false;
}

/**
 * How many upgraders a room should run. Prefer one fed body; extras only when
 * the room is at/above target so the pad/link is actually being filled.
 * Funnel used to treat warehouse/1500 as WORK and pack 4 on an empty RCL4
 * container while remotes stockpiled. Pre-storage extras need cargo on the pad.
 */
function planUpgraderNeedBase(room, flow = {}) {
    const rcl = (room.controller && room.controller.level) || room.level || 0;
    const maxWork = maxStationaryUpgraderWork(room);
    if (rcl >= 8) return {count: 1, maxWork, backlog: 0};

    const container = liveControllerContainer(room);
    const hasLink = !!liveControllerLink(room);
    const backlog = upgradeDumpBacklog(room);
    if (!container && !hasLink) return {count: 1, maxWork, backlog};

    const stands = upgradeStandCount(room, container, hasLink);
    // Keep one parked 5W so the controller still ticks. Extra bodies used to
    // eat the harvest that should finish RCL3 extensions and the first tower.
    if (roomNeedsRcl3StructureDump(room)) {
        return {count: 1, maxWork, backlog};
    }

    const funnel = isFunnelUpgradeRoom(room);
    if (funnel && funnelSpendHeld(room)) {
        return {count: 1, maxWork: 1, backlog};
    }
    const state = bodyEnergyState(room);
    const preStorage = preStorageRoom(room);
    const padEnergy = (container && container.store && container.store[RESOURCE_ENERGY]) || 0;

    if (preStorage) {
        const padBusy = padEnergy >= 200 || backlog >= DUMP_BACKLOG_SPAWN;
        if (!padBusy) return {count: 1, maxWork, backlog};
        return {count: Math.min(3, Math.max(2, stands)), maxWork, backlog};
    }
    // Warehouse rooms: one body until spawn is fed and we are at stockpile
    // target. Pre-RCL7 still parks one; the body is sized from accrual, not
    // the 5W drip cap. Funnel stock/tick used to skip this and idle a 4-pack.
    if (spawnEnergyHungry(room) || (state < 2 && !funnel)) {
        return {count: 1, maxWork, backlog};
    }

    const spareIncome = flow.spareIncome || 0;
    const trend = flow.trend || 0;
    const regen = (typeof ENERGY_REGEN_TIME === 'number' && ENERGY_REGEN_TIME) || 300;
    const backlogRate = backlog > 0 ? backlog / regen : 0;
    let effectiveSpare = spareIncome;
    if (trend < 0 && backlog < DUMP_BACKLOG_SPAWN) {
        effectiveSpare = spareIncome + trend * 50;
    }
    const existingWork = (room.energyDiag && room.energyDiag.upgradeExpense) || 0;

    let count = 1;
    let upgradeBudget;
    if (funnel) {
        const stored = funnelStoredEnergy(room);
        const stockRate = stored > 5000 ? stored / CREEP_LIFE_TIME : 0;
        upgradeBudget = existingWork + effectiveSpare + stockRate - ENERGY_ACCRUAL_FLOOR;
    } else {
        const grossSpare = existingWork + effectiveSpare + backlogRate;
        upgradeBudget = grossSpare - upgradeAccrualFloor(room, grossSpare);
        if (hasLink) {
            const feedCap = upgraderFeedWorkCap(room);
            if (feedCap) upgradeBudget = Math.min(upgradeBudget, feedCap);
        }
    }
    if (upgradeBudget > 0) {
        count = Math.max(1, Math.ceil(upgradeBudget / Math.max(1, maxWork)));
    }

    let packCap = 2;
    if (funnel) {
        packCap = require('module.colonyProfile').funnelUpgraderPackCap(state, hasLink, empireCpuRatio());
    }
    count = Math.min(count, stands, packCap);
    return {count, maxWork, backlog};
}

/**
 * Effective desired count plus any stranded immobile upgraders (any TTL).
 * See strandedProtectedUpgraderCount: without this, a creep that cannot
 * reach the controller silently consumes the whole quota, at any TTL.
 */
function planUpgraderNeed(room, flow = {}) {
    const plan = planUpgraderNeedBase(room, flow);
    const stranded = strandedProtectedUpgraderCount(room);
    if (stranded) plan.count += stranded;
    return plan;
}

function sourceOpenSlots(source) {
    if (!source || !source.pos || !source.pos.countOpenTerrainAround) return 1;
    return Math.max(1, source.pos.countOpenTerrainAround(false, true));
}

function sourceHasLiveHarvester(room, source) {
    if (!room || !source) return false;
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'stationaryHarvester') continue;
        const assigned = (c.memory.other && c.memory.other.source) || c.memory.source || c.memory.assignment;
        if (assigned === source.id) return true;
    }
    return false;
}

function roomHasPickupHauler(room) {
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory) continue;
        const role = c.memory.role;
        if (role === 'shuttle' || role === 'hauler') return true;
    }
    return false;
}

function typicalDroneWorkCarry(room) {
    const creeps = room.myCreeps || [];
    let work = 0, carry = 0, n = 0;
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.spawning || !c.memory || c.memory.role !== 'drone') continue;
        work += c.getActiveBodyparts(WORK);
        carry += c.getActiveBodyparts(CARRY);
        n++;
    }
    if (n) return {work: Math.max(1, Math.round(work / n)), carry: Math.max(1, Math.round(carry / n))};
    const energy = (room && room.energyCapacityAvailable) || SPAWN_ENERGY_CAPACITY || 300;
    return {
        work: Math.max(1, Math.floor(energy * 0.42 / BODYPART_COST[WORK])),
        carry: Math.max(1, Math.floor(energy * 0.20 / BODYPART_COST[CARRY])),
    };
}

function estimateDroneWorkRange(room, hasWork) {
    const sources = room.sources || [];
    if (!sources.length) return 8;
    let dest = room.controller;
    if (hasWork && room.spawns && room.spawns[0]) dest = room.spawns[0];
    if (!dest) return 8;
    let sum = 0, n = 0;
    for (let i = 0; i < sources.length; i++) {
        if (!sources[i] || !sources[i].pos) continue;
        sum += sources[i].pos.getRangeTo(dest);
        n++;
    }
    return n ? Math.max(3, Math.round(sum / n)) : 8;
}

function droppedEnergyNearSources(room) {
    const piles = room.droppedEnergy || [];
    const sources = room.sources || [];
    if (!piles.length || !sources.length) return 0;
    let amount = 0;
    for (let i = 0; i < piles.length; i++) {
        const pile = piles[i];
        if (!pile) continue;
        for (let s = 0; s < sources.length; s++) {
            if (pile.pos.getRangeTo(sources[s]) <= 2) {
                amount += pile.amount || 0;
                break;
            }
        }
    }
    return amount;
}

/**
 * Early-rush drones mine until stationary harvesters land. Self-harvest needs
 * sitters on open source tiles plus pickups so regen is not missed while the
 * pack walks off full. Once harvesters drop and a shuttle/hauler exists, this
 * is just the build/upgrade crew.
 */
function planEarlyDroneNeed(room, ctx = {}) {
    const hasWork = !!ctx.hasWork;
    const hasCriticalBuilds = !!ctx.hasCriticalBuilds;
    const rcl = (room.controller && room.controller.level) || 1;
    const {work, carry} = typicalDroneWorkCarry(room);
    const harvestPower = (typeof HARVEST_POWER === 'number' && HARVEST_POWER) || 2;
    const buildPower = (typeof BUILD_POWER === 'number' && BUILD_POWER) || 5;
    const upgradePower = (typeof UPGRADE_CONTROLLER_POWER === 'number' && UPGRADE_CONTROLLER_POWER) || 1;
    const regenTime = (typeof ENERGY_REGEN_TIME === 'number' && ENERGY_REGEN_TIME) || 300;
    const carryEach = (typeof CARRY_CAPACITY === 'number' ? CARRY_CAPACITY : 50) * carry;

    const sources = room.sources || [];
    let selfSlots = 0;
    let selfHarvestRate = 0;
    let dropRate = 0;
    for (let i = 0; i < sources.length; i++) {
        const source = sources[i];
        if (!source) continue;
        const cap = source.energyCapacity || SOURCE_ENERGY_CAPACITY || 3000;
        const regen = cap / regenTime;
        if (sourceHasLiveHarvester(room, source)) {
            dropRate += regen;
            continue;
        }
        const slots = sourceOpenSlots(source);
        selfSlots += slots;
        selfHarvestRate += Math.min(regen, slots * work * harvestPower);
    }

    if (!selfSlots && roomHasPickupHauler(room)) {
        if (roomNeedsRcl3StructureDump(room)) return 3;
        if (hasCriticalBuilds) return 2;
        return hasWork ? 2 : 1;
    }

    const spendingUpgrade = rcl === 1 || !hasWork;
    const spendPower = (spendingUpgrade ? upgradePower : buildPower) * work;
    const range = estimateDroneWorkRange(room, hasWork && rcl > 1);
    const spendTicks = Math.max(1, Math.ceil(carryEach / Math.max(1, spendPower)));
    const pickupRate = carryEach / (1 + 2 * range + spendTicks);

    let sitters = selfSlots;
    if (selfHarvestRate > 0) {
        sitters = Math.min(sitters, Math.max(1, Math.ceil(selfHarvestRate / (work * harvestPower))));
    } else {
        sitters = 0;
    }

    const haulRate = selfHarvestRate || dropRate;
    let pickups;
    if (haulRate > 0 && pickupRate > 0) {
        pickups = Math.max(1, Math.ceil(haulRate / pickupRate));
    } else {
        pickups = hasWork ? 2 : 1;
        sitters = 0;
    }
    if (droppedEnergyNearSources(room) >= 100) pickups++;
    if (hasCriticalBuilds) pickups = Math.max(pickups, 2);
    if (roomNeedsRcl3StructureDump(room)) pickups = Math.max(pickups, 3);

    let count = sitters + pickups;
    if (rcl === 1 || selfSlots) count = Math.max(count, 3);

    const cap = rcl <= 1 ? 6 : (rcl <= 2 ? 12 : 6);
    return Math.max(1, Math.min(count, cap));
}

/**
 * Walking upgrader body: MOVE covers the weight (half on roads, full on plains),
 * capped by the 50-part limit and affordable energy, so the body reaches the
 * controller at full speed instead of crawling with 1 MOVE.
 */
function walkingUpgraderBody(energy, work, carry, roads) {
    const budget = Math.max(0, energy || 0);
    carry = Math.max(1, carry || 1);
    // Reserve one MOVE, then size WORK from what is left after carry. Sizing
    // MOVE from the requested WORK first could return a body the spawn cannot
    // afford, so the spawn fails and the room stalls with no upgrader.
    const workBudget = budget - BODYPART_COST[CARRY] * carry - BODYPART_COST[MOVE];
    work = Math.max(1, Math.min(work, Math.floor(workBudget / BODYPART_COST[WORK]) || 1, 49));
    // Size MOVE to cover the weight at full speed, capped by the 50-part limit
    // and by what the budget can still afford after WORK and CARRY.
    // Previous pass trimmed only WORK, to `covered - carry`: when carry alone
    // met/exceeded the covered weight that went <= 0 (clamped to 1W with the
    // full CARRY still aboard), so the returned body still crawled and, on
    // plains, could exceed the 50-part limit. Trim WORK first, then CARRY,
    // until MOVE covers the remaining weight or both are at their 1 floor.
    let move = 1;
    for (let guard = 0; guard < 100; guard++) {
        const need = roads ? Math.ceil((work + carry) / 2) : work + carry;
        const maxByParts = Math.max(1, 50 - carry - work);
        const maxByBudget = Math.max(1, Math.floor((budget - BODYPART_COST[CARRY] * carry - BODYPART_COST[WORK] * work) / BODYPART_COST[MOVE]) || 1);
        move = Math.max(1, Math.min(need, maxByParts, maxByBudget));
        if (move >= need) break;
        if (work > 1) work--;
        else if (carry > 1) carry--;
        else break;
    }
    // Final affordability guard: the spawn fails on an over-budget body and the
    // slot stays empty. Trim CARRY, then WORK, until WORK + CARRY + MOVE fits.
    for (let guard = 0; guard < 100; guard++) {
        const total = BODYPART_COST[WORK] * work + BODYPART_COST[CARRY] * carry + BODYPART_COST[MOVE] * move;
        if (total <= budget) break;
        if (carry > 1) {
            carry--;
            const need2 = roads ? Math.ceil((work + carry) / 2) : work + carry;
            move = Math.max(1, Math.min(need2, 50 - carry - work));
        } else if (work > 1) {
            work--;
            const need2 = roads ? Math.ceil((work + carry) / 2) : work + carry;
            move = Math.max(1, Math.min(need2, 50 - carry - work));
        } else if (move > 1) {
            move--;
        } else break;
    }
    // At the 1W/1C floor the old loop broke with a 2-MOVE plains body still
    // over budget (250 > 200), so the spawn failed every tick. A crawling
    // 1-MOVE body that spawns beats a full-speed body that never does.
    while (move > 1 && BODYPART_COST[WORK] * work + BODYPART_COST[CARRY] * carry + BODYPART_COST[MOVE] * move > budget) move--;
    return {work, carry, move};
}

function buildUpgrader(gen) {
    const hasLink = !!liveControllerLink(gen.room);
    const hasContainer = !!liveControllerContainer(gen.room);
    let work, carry, move, halfMove;

    if (gen.room.controller.level === 8) {
        // One creep either way. 1 WORK holds the controller while a funnel
        // room still needs the energy; surplus with no funnel sizes WORK to
        // spare income, capped at the 15/tick controller limit.
        const surplusWork = rcl8SurplusUpgradeWork(gen.room);
        const affordable = maxStationaryUpgraderWork(gen.room, gen.energyAmount);
        work = Math.max(1, Math.min(surplusWork, affordable));
        carry = work >= 5 ? 4 : 1;
        move = 0;
        const weight = work + carry;
        // Previous pass kept a weight>2 gate and only walked when a tow was
        // already known-bad at spawn time. A 1W/1C 0-MOVE body whose tow
        // dies (or whose pad is down) is stranded at spawn and blocks the
        // upgrader slot until it ages to 500 TTL -- the E43S9 stall. Walk
        // whenever no live truck can pull this body, at any weight.
        if (upgraderNeedsWalking(gen.room, weight)) {
            ({work, carry, move} = walkingUpgraderBody(gen.energyAmount || 0, work, carry, colonyRoadsBuilt(gen.room.name)));
        }
    } else if (hasLink || hasContainer) {
        carry = upgraderCarryCount(gen.room, gen.energyAmount);
        const affordableWork = maxStationaryUpgraderWork(gen.room, gen.energyAmount);
        work = affordableWork;

        if (hasLink && gen.level >= 5) {
            const controllerLink = Game.getObjectById(gen.room.memory.controllerLink);
            const sourceLinks = controllerLink ? gen.room.links
                    .filter(s => s.id !== gen.room.memory.controllerLink &&
                        (bodyEnergyState(gen.room) >= 2 || s.id !== gen.room.memory.hubLink))
                    .sort((a, b) => a.pos.getRangeTo(controllerLink) - b.pos.getRangeTo(controllerLink))
                : [];
            // Shared source+controller link dumps harvest into the controller
            // link directly, so it is not in sourceLinks.
            let sharedHarvest = 0;
            const sources = gen.room.sources || [];
            for (let i = 0; i < sources.length; i++) {
                if (sources[i].memory && sources[i].memory.link === gen.room.memory.controllerLink) {
                    sharedHarvest++;
                }
            }

            if (sourceLinks.length + sharedHarvest > 0) {
                const sourceRate = SOURCE_ENERGY_CAPACITY / ENERGY_REGEN_TIME;
                const linked = sourceLinks.length * (1 - LINK_LOSS_RATIO) + sharedHarvest;
                let feedCap = Math.floor(sourceRate * linked) + 1;
                // Receiver has no cooldown. Hub can drip ~800/40 ticks from storage/remotes.
                const stored = (gen.room.rawEnergy || 0) > 1000;
                const funnel = isFunnelUpgradeRoom(gen.room);
                // Hub only drips to the controller at energyState 2+ (RCL < 8)
                // or when RCL8 is not pulling the link back to storage.
                const hubFeedsController = gen.room.memory.hubLink && (
                    funnel
                    || (gen.room.controller.level < 8 && (bodyEnergyState(gen.room) || 0) >= 2)
                    || (gen.room.controller.level >= 8 && (bodyEnergyState(gen.room) >= 2 || stored))
                );
                if (hubFeedsController) {
                    const linkCap = typeof LINK_CAPACITY === 'number' ? LINK_CAPACITY : 800;
                    feedCap += Math.floor(linkCap / 40);
                }
                work = Math.min(affordableWork, feedCap);
            }
            work = Math.min(affordableWork, work);
        }

        // spareIncome is already net of upgrade. Size to gross spare minus a
        // state-scaled accrual floor: dump at energyState 2+, keep more of the
        // income for storage while the room is below target.
        const funnel = isFunnelUpgradeRoom(gen.room);
        const preStorage = preStorageRoom(gen.room);
        if (!funnel && !preStorage) {
            const ei = gen.room.energyInfo;
            const currentUpgrade = (ei && ei.upgrade) || (gen.room.energyDiag && gen.room.energyDiag.upgradeExpense) || 0;
            const grossSpare = (gen.spareIncome || 0) + currentUpgrade;
            if (grossSpare || gen.spareIncome < 0) {
                const upgradeBudget = Math.max(1, Math.floor(grossSpare - upgradeAccrualFloor(gen.room, grossSpare)));
                work = Math.min(work, upgradeBudget);
            }
        }
        // Match controller-link feed so a leftover dump body is not rebuilt
        // at 18W while the link only drips 5W.
        if (hasLink && !preStorage) {
            const feedCap = upgraderFeedWorkCap(gen.room);
            if (feedCap) work = Math.min(work, feedCap);
        }
        // 5W is hasDedicatedUpgrader's floor — smaller and drones leftover-upgrade.
        const stored = (gen.room.rawEnergy || 0) > 1000;
        if ((preStorage || bodyEnergyState(gen.room) || stored) && affordableWork >= 5) {
            work = Math.max(work, 5);
        }

        work = Math.max(Math.min(work, 49), 1);
        move = 0;
        // Same gate as harvesters: do not stack 0-MOVE waiters on spawn, and
        // walk when no shuttle/hauler can pull this body even empty.
        // Previous pass relied on roomCanTowWeight alone; if the tow truck
        // died after spawn the 0-MOVE body was stranded and, counting toward
        // the quota, blocked the walking replacement (see planUpgraderNeed).
        if (upgraderNeedsWalking(gen.room, work + carry)) {
            ({work, carry, move} = walkingUpgraderBody(gen.energyAmount || 0, work, carry, colonyRoadsBuilt(gen.room.name)));
        }
    } else {
        work = Math.min(Math.floor(gen.energyAmount * 0.4 / BODYPART_COST[WORK]) || 1, 15);
        carry = Math.min(Math.floor(gen.energyAmount * 0.1 / BODYPART_COST[CARRY]) || 1, 10);
        // No pad to be towed to: this creep must walk to the controller.
        // Previous pass left this branch on the generic halfMove flag, so
        // MOVE sizing depended on downstream trimming (50-part/budget caps
        // applied to MOVE first) and could return a crawling or unaffordable
        // body. Size MOVE here, explicitly, like the pad branches.
        ({work, carry, move} = walkingUpgraderBody(gen.energyAmount || 0, work, carry, colonyRoadsBuilt(gen.room.name)));
    }

    // A closed funnel drain or a starved rebuild keeps a 1-WORK keeper. New
    // keepers must be 1 WORK: the role lets those spend every tick, while a
    // larger keeper is duty-cycled. The 5 WORK floor above is overridden.
    // Keep a walking body at full speed (1 MOVE on roads, 2 on plains); the
    // final walking check below re-sizes MOVE after these caps.
    if (funnelSpendHeld(gen.room) || rebuildStockStarved(gen.room)) {
        work = 1;
        carry = 1;
        if (move > 0) move = colonyRoadsBuilt(gen.room.name) ? 1 : 2;
    }

    if (work < 1) work = 1;
    if (carry < 1) carry = 1;
    // Named recovery keeps the downgrade drip and nothing larger. The
    // RCL8 path already returns 1 WORK from the same latch.
    try {
        if (require('module.energyGovernor').roomInEnergyRecovery(gen.room)) {
            work = 1;
            carry = 1;
            if (move > 0) move = colonyRoadsBuilt(gen.room.name) ? 1 : 2;
        }
    } catch (e) { /* governor optional */
    }
    const energyBudget = gen.energyAmount || (gen.room && gen.room.energyCapacityAvailable) || 0;
    const roadsBuilt = colonyRoadsBuilt(gen.room.name);
    const needsWalking = upgraderNeedsWalking(gen.room, work + carry);
    // Re-check after the funnel/recovery caps. Those caps run after the
    // branch-local sizing and must not leave a 0-MOVE body at spawn or change
    // its weight without re-sizing MOVE for the final body.
    if (move > 0 || needsWalking) {
        ({work, carry, move} = walkingUpgraderBody(
            energyBudget, work, carry, roadsBuilt));
    }
    return {work, carry, move, halfMove};
}

function sourceEnergyForRoom(room) {
    let energy = typeof SOURCE_ENERGY_CAPACITY === 'number' ? SOURCE_ENERGY_CAPACITY : 3000;
    if (!room) return energy;
    const powerCreep = getRegenSourceOperatorForRoom(room.name);
    const regen = powerCreep && powerCreep.powers && powerCreep.powers[PWR_REGEN_SOURCE];
    const effectTable = (typeof POWER_INFO !== 'undefined' && POWER_INFO[PWR_REGEN_SOURCE] && POWER_INFO[PWR_REGEN_SOURCE].effect) || [];
    const effect = regen && regen.level && effectTable[regen.level - 1];
    if (effect) energy += effect * (ENERGY_REGEN_TIME / 15);
    return energy;
}

function saturationWorkParts(room) {
    const energy = sourceEnergyForRoom(room);
    const power = typeof HARVEST_POWER === 'number' ? HARVEST_POWER : 2;
    const period = typeof ENERGY_REGEN_TIME === 'number' ? ENERGY_REGEN_TIME : 300;
    const base = Math.ceil(energy / (power * period));
    const level = room ? ((room.controller && room.controller.level) || room.level || 0) : 0;
    return base + (level >= 7 ? 1 : 0);
}

function liveYieldPerCpu() {
    try {
        return require('remoteBudget').yieldPerCpu() || 0;
    } catch (e) {
        return 0;
    }
}

function homeSourceBuffer(room, sourceId) {
    if (!room || !sourceId || typeof Game === 'undefined' || !Game.getObjectById) return 0;
    const source = Game.getObjectById(sourceId);
    if (!source) return 0;
    let buffer = 0;
    let container = null;
    const cid = source.memory && (source.memory.container || source.memory.containerID);
    if (cid) container = Game.getObjectById(cid);
    if (!container) {
        try { container = require('planUtils').resolveSourceContainer(source, room); } catch (e) { container = null; }
    }
    if (container && container.hits && container.structureType === STRUCTURE_CONTAINER) {
        const cap = container.store && container.store.getCapacity && container.store.getCapacity(RESOURCE_ENERGY);
        buffer += cap > 0 ? cap : ((typeof CONTAINER_CAPACITY === 'number' && CONTAINER_CAPACITY) || 2000);
    }
    const linkId = source.memory && source.memory.link;
    if (linkId && (!room.memory || linkId !== room.memory.hubLink)) {
        const link = Game.getObjectById(linkId);
        if (link && link.structureType === STRUCTURE_LINK) {
            const cap = link.store && link.store.getCapacity && link.store.getCapacity(RESOURCE_ENERGY);
            buffer += cap > 0 ? cap : ((typeof LINK_CAPACITY === 'number' && LINK_CAPACITY) || 800);
        }
    }
    return buffer;
}

/**
 * WORK parts for a home miner. With a link or container, size above the
 * continuous floor so the source empties in a burst. Haul rate stays on
 * saturationWorkParts — the buffer holds the peak, haulers move the average.
 */
function harvestWorkParts(room, opts) {
    const floor = saturationWorkParts(room);
    const o = opts || {};
    if (!room) return floor;
    const yieldPerCpu = o.yieldPerCpu > 0 ? o.yieldPerCpu : liveYieldPerCpu();
    const energy = o.sourceEnergy > 0 ? o.sourceEnergy : sourceEnergyForRoom(room);
    const buffer = o.bufferEnergy > 0 ? o.bufferEnergy : 0;
    if (o.requireBuffer && !(buffer > 0)) return Math.min(floor, o.maxWork > 0 ? o.maxWork : floor);
    const moveRatio = o.stationary ? 0 : (o.halfMove ? 0.5 : 1);
    const costPerWork = BODYPART_COST[WORK] + BODYPART_COST[MOVE] * moveRatio;
    const cap = buffer > 0 ? harvestCpu.bufferWorkCap(energy, buffer, HARVEST_POWER, ENERGY_REGEN_TIME) : 0;
    let maxWork = o.maxWork > 0 ? o.maxWork : 0;
    // A cap under the continuous floor would leave energy in the source.
    if (cap >= floor) maxWork = maxWork > 0 ? Math.min(maxWork, cap) : cap;
    return harvestCpu.burstWorkParts({
        yieldPerCpu: yieldPerCpu,
        sourceEnergy: energy,
        costPerWork: costPerWork,
        harvestPower: HARVEST_POWER,
        regenTime: ENERGY_REGEN_TIME,
        life: typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : 1500,
        travelTicks: o.stationary ? 0 : 50,
        floor: floor,
        maxWork: maxWork,
    });
}

function shuttleHarvestRate(room) {
    return saturationWorkParts(room) * HARVEST_POWER;
}

function shuttleCarryTarget(harvestRate, distToHub) {
    const roundTrip = 2 * (distToHub + 1);
    return Math.max(4, Math.ceil(harvestRate * roundTrip / CARRY_CAPACITY));
}

function assessSourceHaulBacklog(source, room) {
    let containerFill = 0;
    const container = source.memory.container ? Game.getObjectById(source.memory.container) : undefined;
    if (container) {
        containerFill = (container.store[RESOURCE_ENERGY] || 0) / CONTAINER_CAPACITY;
    }
    let droppedNearSource = 0;
    for (const r of room.droppedEnergy) {
        if (r.pos.getRangeTo(source.pos) <= 2) droppedNearSource += r.amount;
    }
    const haulUrgent = containerFill >= 0.5 || droppedNearSource >= CONTAINER_CAPACITY * 0.5;
    const haulCritical = containerFill >= 0.85 || droppedNearSource >= CONTAINER_CAPACITY * 0.9;
    return {containerFill, droppedNearSource, haulUrgent, haulCritical};
}

function planShuttleForSource(room, source, flow = {}) {
    const trend = flow.trend || 0;
    const spareIncome = flow.spareIncome || 0;
    const distToHub = source.memory.distanceToHub || 25;
    const harvestRate = shuttleHarvestRate(room, trend, spareIncome);
    const backlog = assessSourceHaulBacklog(source, room);

    let count = 1;
    // A second shuttle is spawn-time stolen from the RCL dump. Only add it
    // when the source is actually backing up.
    if (backlog.haulUrgent) count = Math.max(count, 2);
    if (backlog.haulCritical) count = Math.min(count + 1, 3);
    const maxCount = room.level >= 7 ? 2 : 3;
    count = Math.min(count, maxCount);
    if (!backlog.haulUrgent && spareIncome < 0) count = Math.min(count, 1);

    return {
        count,
        other: {
            distanceToHub: distToHub,
            harvestRate,
            haulUrgent: backlog.haulUrgent,
            containerFill: Math.round(backlog.containerFill * 100) / 100,
        },
        reboot: roomSpawnEnergyStuck(room),
    };
}

function buildPreHauler(gen) {
    // Off-road 1:1. The road half-move is the parent's bunker, not the
    // highway between it and a room that has no terminal yet.
    const unit = BODYPART_COST[CARRY] + BODYPART_COST[MOVE];
    let carry = Math.floor((gen.energyAmount || 0) / unit) || 1;
    if (carry > 25) carry = 25;
    return {carry: carry};
}

/** Carry parts for a no-remote, linked, low-income room: overflow, mineral, lab, terminal work. */
const LEAN_HAULER_CARRY = 8;

function liveHomeLink(id) {
    if (!id || typeof Game === 'undefined' || !Game || !Game.getObjectById) return false;
    const obj = Game.getObjectById(id);
    const linkType = typeof STRUCTURE_LINK !== 'undefined' ? STRUCTURE_LINK : 'link';
    return !!(obj && obj.structureType === linkType);
}

/** A hub link, or every home source on a link. */
function roomHomeLinked(room) {
    if (!room) return false;
    if (liveHomeLink(room.memory && room.memory.hubLink)) return true;
    const sources = room.sources || [];
    if (!sources.length) return false;
    for (let i = 0; i < sources.length; i++) {
        if (!liveHomeLink(sources[i] && sources[i].memory && sources[i].memory.link)) return false;
    }
    return true;
}

/**
 * Lean hauler only where pad backlog is not a risk: RCL7+, low income, no
 * assigned remotes, and linked home sources or a hub link.
 */
function leanHaulerMode(room) {
    if (!room || (room.level || 0) < 7) return false;
    if (typeof roomLowIncomeEconomy !== 'function' || !roomLowIncomeEconomy(room)) return false;
    let noRemotes = false;
    try {
        const profile = require('module.colonyProfile');
        noRemotes = typeof profile.roomHasNoRemotes === 'function' && !!profile.roomHasNoRemotes(room);
    } catch (e) { /* profile optional */
    }
    if (!noRemotes) return false;
    return roomHomeLinked(room);
}

function buildHauler(gen) {
    const roadsBuilt = colonyRoadsBuilt(gen.room.name);
    let carry = Math.floor(gen.energyAmount / (BODYPART_COST[CARRY] + (roadsBuilt ? BODYPART_COST[MOVE] * 0.5 : BODYPART_COST[MOVE]))) || 1;
    const maxHaulerCarry = gen.room.level >= 7
        ? maxBodyNonMoveParts(roadsBuilt)
        : (gen.room.level >= 6 ? gen.room.level * 2 : gen.room.level * 4);
    carry = Math.min(carry, maxHaulerCarry);
    if (leanHaulerMode(gen.room)) carry = Math.min(carry, LEAN_HAULER_CARRY);
    // Recovery already sizes from 300 energy. Shrinking at energyState 0
    // left 8-CARRY haulers in 18 rooms and filled every source pad.
    return {carry, halfMove: roadsBuilt || undefined};
}

function buildShuttle(gen) {
    const roadsBuilt = colonyRoadsBuilt(gen.room.name);
    const moveCostPerCarry = roadsBuilt ? BODYPART_COST[MOVE] * 0.5 : BODYPART_COST[MOVE];
    const other = (gen.creepInfo && gen.creepInfo.other) || {};
    const distToHub = other.distanceToHub;
    const harvestRate = other.harvestRate || shuttleHarvestRate(gen.room, gen.trend, gen.spareIncome);
    const haulUrgent = !!other.haulUrgent;
    const maxShuttleCarry = gen.room.level >= 7
        ? maxBodyNonMoveParts(roadsBuilt)
        : Math.max(10, gen.room.level * 4);
    const affordable = Math.floor(gen.energyAmount / (BODYPART_COST[CARRY] + moveCostPerCarry)) || 1;

    let carry;
    if (distToHub) {
        carry = shuttleCarryTarget(harvestRate, distToHub);
        carry = Math.min(carry, affordable, maxShuttleCarry);
    } else {
        carry = Math.min(affordable, maxShuttleCarry);
    }

    const throughputFloor = distToHub
        ? Math.max(4, Math.ceil(shuttleCarryTarget(harvestRate, distToHub) * 0.8))
        : 1;
    const recovery = roomInSpawnRecovery(gen.room, gen.creepInfo);
    const minCarry = (haulUrgent && !recovery) ? Math.min(throughputFloor, affordable) : 1;

    carry = Math.min(affordable, Math.max(minCarry, carry));
    return {carry, halfMove: roadsBuilt || undefined};
}

function buildStationaryHarvester(gen) {
    const recovery = roomInSpawnRecovery(gen.room, gen.creepInfo);
    // 0-MOVE is the 50-energy saver when a shuttle/hauler can pull 5W+1C onto
    // an occupied pad during replacement overlap. A 1-MOVE 5W crawls 3–6
    // ticks/tile; a truck on roads is ~1. Empty pads and stacked waiters walk
    // — sitting at spawn for a tow costs 10 e/t, not 50 energy.
    const info = gen.creepInfo || {};
    const sourceId = info.assignment || (info.other && info.other.source);
    const walk = recovery
        || gen.room.level < 2
        || preStorageRoom(gen.room)
        || !roomHasLiveTowTruck(gen.room)
        || roomHasOffPadImmobileHarvester(gen.room)
        || !sourceHasOnPadHarvester(gen.room, sourceId);
    const move = walk ? 1 : 0;
    const moveCost = move ? BODYPART_COST[MOVE] : 0;
    const maxWork = Math.max(1, Math.floor((gen.energyAmount - BODYPART_COST[CARRY] - moveCost) / BODYPART_COST[WORK]));
    if (recovery || gen.room.level < 2) {
        return {work: maxWork, carry: 1, move};
    }
    const floor = saturationWorkParts(gen.room);
    if (walk) {
        return {work: Math.max(1, Math.min(floor, maxWork)), carry: 1, move};
    }
    const sourceEnergy = sourceEnergyForRoom(gen.room);
    const buffer = homeSourceBuffer(gen.room, sourceId);
    const yieldPerCpu = liveYieldPerCpu();
    let carry = 1;
    if (buffer > 0 && yieldPerCpu > 0) {
        carry = harvestCpu.transferCarryParts({
            yieldPerCpu: yieldPerCpu,
            sourceEnergy: sourceEnergy,
            moveRatio: 0,
            life: typeof CREEP_LIFE_TIME === 'number' ? CREEP_LIFE_TIME : 1500,
            maxCarry: 6,
        });
    }
    let affordable = Math.floor((gen.energyAmount - BODYPART_COST[CARRY] * carry) / BODYPART_COST[WORK]);
    if (!(affordable >= 1)) {
        carry = 1;
        affordable = maxWork;
    }
    const work = harvestWorkParts(gen.room, {
        stationary: true,
        yieldPerCpu: yieldPerCpu,
        sourceEnergy: sourceEnergy,
        bufferEnergy: buffer,
        requireBuffer: true,
        maxWork: affordable,
    });
    const sized = Math.max(1, Math.min(work, affordable));
    // 0-MOVE only when a live truck can pull this body. A 15W burst is heavier
    // than the 5W body the pad swap was built for; otherwise it walks.
    const moveOut = roomCanTowWeight(gen.room, sized + carry) ? 0 : 1;
    return {work: sized, carry, move: moveOut};
}

// 16 CARRY empties a full hub link in one withdraw. Extra parts do not
// speed spawn/extension fills (one transfer per tick).
function hubManagerCarry(energyCapacity) {
    let carry = 16;
    if (energyCapacity > 0) {
        carry = Math.min(carry, Math.max(1, Math.floor(energyCapacity / BODYPART_COST[CARRY])));
    }
    return carry;
}

function hubManagerNeedsBiggerBody(creep) {
    if (!creep || !creep.body) return false;
    const room = creep.room;
    const desired = hubManagerCarry((room && room.energyCapacityAvailable) || 0);
    let carry = 0;
    const body = creep.body;
    for (let i = 0; i < body.length; i++) {
        if (body[i].type === CARRY) carry++;
    }
    return carry < desired;
}

const builders = {
    explorer: () => ({move: 1}),
    scout: () => ({move: 1}),
    test: () => ({move: 1}),
    remoteBuilder: buildRoadDroneWaller,
    roadBuilder: buildRoadDroneWaller, // legacy alias
    drone: buildRoadDroneWaller,
    waller: buildRoadDroneWaller,
    upgrader: buildUpgrader,
    labTech(gen) {
        let carry = Math.floor(gen.energyAmount / (BODYPART_COST[CARRY] + BODYPART_COST[MOVE])) || 1;
        const cap = gen.room.level >= 8 ? 32 : 20;
        carry = Math.min(carry, cap);
        // Roads: 1 MOVE per 2 CARRY. Never 0 MOVE — fatigue does not decay
        // without a working MOVE part, and a 0-MOVE tech is towed (needsTow).
        // If that tow breaks, fatigue sticks (dojo SB-24 seed 5: 200 at 35,29).
        const roads = colonyRoadsBuilt(gen.room.name);
        if (roads) {
            const move = Math.max(1, Math.ceil(carry / 2));
            if (carry + move > 50) carry = Math.max(1, 50 - move);
            return {carry, move};
        }
        return {carry};
    },
    hauler: buildHauler,
    preHauler: buildPreHauler,
    hubManager(gen) {
        const energy = (gen.room && gen.room.energyCapacityAvailable) || gen.energyAmount || 0;
        return {carry: hubManagerCarry(energy), move: 0};
    },
    fastFiller(gen) {
        const energy = (gen && (gen.energyAmount || (gen.room && gen.room.energyCapacityAvailable))) || 0;
        return require('role.fastFiller').fastFillerBody(energy);
    },
    shuttle: buildShuttle,
    stationaryHarvester: buildStationaryHarvester,
    mineralHarvester(gen) {
        const other = gen.creepInfo && gen.creepInfo.other;
        const thorium = other && other.thorium;
        if (thorium) {
            // Extractor cooldown is 5 — extra creeps do not help. 0 CARRY so
            // the harvest falls into the pad container (dropped Thorium decays).
            const halfMove = colonyRoadsBuilt(gen.room.name) || undefined;
            return {work: 32, carry: 0, halfMove};
        }
        let work = Math.floor(gen.energyAmount / BODYPART_COST[WORK]) || 1;
        work = Math.min(work, 50);
        if (!bodyEnergyState(gen.room)) {
            work *= 0.15;
        } else if (bodyEnergyState(gen.room) === 1) {
            work *= 0.3;
        }
        return {work, move: 0};
    },
    cleaner(gen) {
        let work = Math.floor(gen.energyAmount / (BODYPART_COST[WORK] + BODYPART_COST[MOVE])) || 1;
        work = Math.min(work, 25);
        return {work};
    },
};

function build(role, gen) {
    const fn = builders[role];
    return fn ? fn(gen) : undefined;
}

module.exports = {
    build,
    builders,
    shuttleHarvestRate,
    shuttleCarryTarget,
    assessSourceHaulBacklog,
    planShuttleForSource,
    maxStationaryUpgraderWork,
    planUpgraderNeed,
    funnelSpendHeld,
    rebuildStockStarved,
    upgradeDumpBacklog,
    DUMP_BACKLOG_SPAWN,
    planEarlyDroneNeed,
    hubManagerCarry,
    hubManagerNeedsBiggerBody,
    WALLER_DRIP_WORK,
    WALLER_LOW_INCOME_SPARE,
    wallerRampartsAtTarget,
    wallerShouldDrip,
    wallerLowIncomeDrip,
    applyLowIncomeWallerCap,
    LEAN_HAULER_CARRY,
    roomHomeLinked,
    leanHaulerMode,
};
