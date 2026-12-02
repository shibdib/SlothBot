/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * One empire reaction ledger per tick, and one compound per lab room.
 * Amounts come from warehouseEmpireAmount (storage, terminal, factory, labs).
 * The assignment itself is pure and lives in module.reactionPlan.
 */

'use strict';

const plan = require('module.reactionPlan');
const {
    warehouseBag,
    warehouseEmpireBag,
    warehouseEmpireAmount,
    warehouseAmount,
    isCombatT3Boost,
    combatWorkingStock,
    getOperationalProtectAmount,
} = require('termKeep');

const WORKING_BATCH = 6000;
const REAGENT_NEED = 500;
// Non-combat T3 (upgrade/build/carry/harvest) used to inherit BOOST_AMOUNT
// 50k–100k. That 99k XLH2O deficit dragged LH2O/LH/OH and parked rooms on
// L chains. Combat T3 still uses setpoint/localKeep.
const NONCOMBAT_T3_TARGET = 5000;
const SUPPLY_TTL = 25;

let cacheTick = -1;
let cache = null;
let sellTick = -1;
let sellBag = null;
let supplyTick = -1;
let supplyBag = null;
let supplyRooms = null;
// True while rebuild() is running. Nested calls (supply check -> termKeep ->
// intermediateInDemand -> rebuild) must not start another full build.
let rebuilding = false;
let labCountTick = -1;
let labCountCached = 0;
let boostCountTick = -1;
let boostCountCached = 0;
// The last finished ledger is kept as `cache`. A build never publishes a
// half-built object; `rebuilding` only tells nested calls to reuse `cache`.
let setpointTick = -1;
let setpointBag = null;
let stagingTick = -1;
let stagingCached = null;
// Finished demand view (jobs + byBoost) of the build in progress. Only read by
// nested demand checks while rebuilding is true. It is never published as cache.
let demandDraft = null;

function clearReactionCache() {
    cacheTick = -1;
    cache = null;
    sellTick = -1;
    sellBag = null;
    supplyTick = -1;
    supplyBag = null;
    supplyRooms = null;
    labCountTick = -1;
    labCountCached = 0;
    boostCountTick = -1;
    boostCountCached = 0;
    setpointTick = -1;
    setpointBag = null;
    stagingTick = -1;
    stagingCached = null;
    demandDraft = null;
}

function isCombatResource(resource) {
    return isCombatT3Boost(resource);
}

let labRoleApi = null;
let labRoleMissing = false;
function roomLabRole(room) {
    if (labRoleMissing) return 'cook';
    if (!labRoleApi) {
        try {
            labRoleApi = require('module.labRole');
        } catch (e) {
            labRoleMissing = true;
            return 'cook';
        }
    }
    return labRoleApi.labRoleOf(room);
}

function roomCanCook(room) {
    if (!room || !room.terminal || !room.controller || !room.controller.my) return false;
    const level = room.level || room.controller.level || 0;
    if (level < 6) return false;
    const labs = room.labs;
    if (!(labs && labs.length >= 2)) return false;
    return roomLabRole(room) === 'cook';
}

function countLabRooms() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (labCountTick === now) return labCountCached;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let n = 0;
    for (let i = 0; i < names.length; i++) {
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[names[i]];
        if (roomCanCook(room)) n++;
    }
    labCountTick = now;
    labCountCached = n;
    return n;
}

function countBoostRooms() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (boostCountTick === now) return boostCountCached;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let n = 0;
    for (let i = 0; i < names.length; i++) {
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[names[i]];
        if (!room || !room.terminal || !room.labs || !room.labs.length) continue;
        if (roomLabRole(room) === 'boost') n++;
    }
    boostCountTick = now;
    boostCountCached = n;
    return n;
}

function oneWave(resource) {
    const two = combatWorkingStock(resource) || 0;
    if (!(two > 0)) return 0;
    return Math.ceil(two / 2);
}

function setpoint(resource) {
    if (!isCombatT3Boost(resource)) return 0;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (setpointTick !== now || !setpointBag) {
        setpointTick = now;
        setpointBag = Object.create(null);
    }
    if (Object.prototype.hasOwnProperty.call(setpointBag, resource)) return setpointBag[resource];
    let value = plan.globalCombatSetpoint(oneWave(resource), countLabRooms());
    const boostRooms = countBoostRooms();
    if (boostRooms > 0) value += (localKeep(resource) || 0) * boostRooms;
    setpointBag[resource] = value;
    return value;
}

function localKeep(resource) {
    if (!isCombatT3Boost(resource)) return 0;
    return plan.localCombatKeep(combatWorkingStock(resource) || 0);
}

function sampleRoom() {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let best = null;
    let level = 0;
    for (let i = 0; i < names.length; i++) {
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[names[i]];
        if (!room) continue;
        const lv = room.level || (room.controller && room.controller.level) || 0;
        if (!best || lv > level) {
            best = room;
            level = lv;
        }
    }
    return best || {level: 8};
}

function isNoncombatT3Boost(resource) {
    if (!resource || isCombatT3Boost(resource)) return false;
    if (typeof BOOST_COMPONENTS === 'undefined' || !BOOST_COMPONENTS[resource]) return false;
    if (typeof TIER_3_BOOSTS !== 'undefined' && TIER_3_BOOSTS) {
        for (let i = 0; i < TIER_3_BOOSTS.length; i++) {
            if (TIER_3_BOOSTS[i] === resource) return true;
        }
    }
    return plan.compoundTier(BOOST_COMPONENTS, resource) >= 3;
}

function empireTarget(resource) {
    if (isCombatT3Boost(resource)) {
        return Math.max(setpoint(resource) || 0, localKeep(resource) || 0);
    }
    if (typeof BOOST_AMOUNT === 'function') {
        const amount = BOOST_AMOUNT(sampleRoom(), resource);
        if (amount > 0) {
            if (isNoncombatT3Boost(resource)) return Math.min(amount, NONCOMBAT_T3_TARGET);
            return amount;
        }
    }
    return 0;
}

function exportRooms() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (supplyRooms && supplyTick + SUPPLY_TTL >= now) return supplyRooms;
    supplyTick = now;
    supplyBag = Object.create(null);
    const rooms = [];
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const gameRooms = typeof Game !== 'undefined' && Game.rooms;
    for (let i = 0; i < names.length; i++) {
        const room = gameRooms && gameRooms[names[i]];
        if (room && room.terminal) rooms.push(room);
    }
    supplyRooms = rooms;
    return rooms;
}

/**
 * Amount of `resource` owned rooms can actually export this window.
 * Sums termTransfers.getTerminalExportable over terminal rooms. Lazy
 * require inside try/catch; falls back to warehouseEmpireAmount. TTL 25
 * so a reaction tick does not walk rooms again.
 */
function reagentSupply(resource) {
    if (!resource) return 0;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (!supplyBag || supplyTick + SUPPLY_TTL < now) {
        exportRooms();
    }
    if (!supplyBag) supplyBag = Object.create(null);
    if (supplyBag[resource] !== undefined) return supplyBag[resource];
    let total = 0;
    try {
        const api = require('termTransfers');
        const rooms = exportRooms();
        for (let i = 0; i < rooms.length; i++) {
            total += api.getTerminalExportable(rooms[i], resource) || 0;
        }
    } catch (e) {
        total = warehouseEmpireAmount(resource) || 0;
    }
    supplyBag[resource] = total;
    return total;
}

function siegeApi() {
    try {
        return require('siegeReserve');
    } catch (e) {
        return null;
    }
}

function stagingDeficits() {
    const tick = (typeof Game !== 'undefined' && Game.time) || 0;
    if (stagingTick === tick && stagingCached) return stagingCached;
    const map = Object.create(null);
    const remember = () => {
        stagingTick = tick;
        stagingCached = map;
        return map;
    };
    const siege = siegeApi();
    if (!siege || typeof Game === 'undefined' || !Game.rooms) return remember();
    const name = siege.activeStagingRoom && siege.activeStagingRoom();
    const room = name && Game.rooms[name];
    if (!room) return remember();
    const hold = typeof Memory !== 'undefined' && Memory._boostHold;
    const now = Game.time || 0;
    const fresh = hold && hold.need && hold.room === name
        && (now - (hold.tick || 0) < (siege.HOLD_TICKS || 3000));
    if (fresh) {
        for (const res in hold.need) {
            const need = hold.need[res] || 0;
            if (need > 0 && (warehouseAmount(room, res) || 0) < need) map[res] = need;
        }
    }
    const heal = (typeof RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE !== 'undefined'
        && RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE) || 'XLHO2';
    const wave = siege.HEAL_WAVE || 2000;
    if ((warehouseAmount(room, heal) || 0) < wave) map[heal] = wave;
    if (siege.combatPriorityActive && siege.combatPriorityActive()) {
        const lead = siege.combatLeadList ? siege.combatLeadList() : [];
        for (let i = 0; i < lead.length; i++) {
            const boost = lead[i];
            const need = Math.ceil((combatWorkingStock(boost) || 0) / 2);
            if (need > 0 && (warehouseAmount(room, boost) || 0) < need) map[boost] = need;
        }
    }
    return remember();
}

function priorityRoots() {
    const seen = Object.create(null);
    const out = [];
    const push = (name) => {
        if (!name || seen[name]) return;
        if (typeof BOOST_COMPONENTS === 'undefined' || !BOOST_COMPONENTS[name]) return;
        seen[name] = 1;
        out.push(name);
    };
    const siege = siegeApi();
    const combat = siege && siege.combatPriorityActive && siege.combatPriorityActive();
    if (combat && siege.combatLeadList) {
        const lead = siege.combatLeadList();
        for (let i = 0; i < lead.length; i++) push(lead[i]);
    }
    const war = typeof HOSTILES !== 'undefined' && HOSTILES && HOSTILES.length;
    const base = war
        ? (typeof LAB_WAR_PRIORITY !== 'undefined' ? LAB_WAR_PRIORITY : [])
        : (typeof LAB_PEACE_PRIORITY !== 'undefined' ? LAB_PEACE_PRIORITY : []);
    for (let i = 0; i < base.length; i++) push(base[i]);
    if (typeof TIER_3_BOOSTS !== 'undefined' && TIER_3_BOOSTS) {
        for (let i = 0; i < TIER_3_BOOSTS.length; i++) push(TIER_3_BOOSTS[i]);
    }
    return out;
}

function buildJobs(staging) {
    const components = typeof BOOST_COMPONENTS !== 'undefined' ? BOOST_COMPONENTS : null;
    const roots = priorityRoots();
    const jobs = [];
    const byBoost = Object.create(null);
    if (!components) return {jobs, byBoost};

    const add = (row) => {
        if (!row || !row.boost || byBoost[row.boost]) return;
        byBoost[row.boost] = row;
        jobs.push(row);
    };

    let cursor = 0;
    for (let i = 0; i < roots.length; i++) {
        const root = roots[i];
        const target = empireTarget(root);
        const have = warehouseEmpireAmount(root) || 0;
        const deficit = Math.max(0, target - have);
        const stagingNeed = staging[root] || 0;
        if (!(deficit > 0) && !(stagingNeed > 0)) continue;
        const combat = isCombatT3Boost(root);
        const siege = siegeApi();
        const combatOn = !!(combat && siege && siege.combatPriorityActive && siege.combatPriorityActive());
        const urgent = stagingNeed > 0 || combatOn;
        const band = stagingNeed > 0 ? 0 : (urgent ? 1000 : 5000);
        const reagents = components[root] ? components[root].slice() : [];
        add({
            boost: root,
            reagents: reagents,
            // Listed targets are terminal products even when the harness chain
            // is shorter than a full T3 walk.
            tier: Math.max(3, plan.compoundTier(components, root)),
            mineral: plan.chainMineral(components, root),
            deficit: deficit,
            staging: stagingNeed > 0,
            combat: !!combat,
            rank: band + cursor,
            need: REAGENT_NEED,
            reserve: Math.max(deficit, stagingNeed),
            root: true,
            target: target,
            have: have,
        });
        const steps = plan.chainCompounds(components, root);
        const parentGap = Math.max(deficit, stagingNeed > 0 ? WORKING_BATCH : 0);
        for (let s = 0; s < steps.length; s++) {
            const step = steps[s];
            const stepHave = warehouseEmpireAmount(step.boost) || 0;
            const reserve = Math.max(parentGap, WORKING_BATCH);
            // A far room's partial pile does not cover the open parent.
            if (stepHave >= reserve && !(staging[step.boost] > 0)) continue;
            // Skip a non-staging intermediate that already covers two working
            // batches. OH at 79k with a 4k XLH2O gap was still a job because
            // the parent reserve used to be the uncapped T3 deficit (~99k).
            if (!(staging[step.boost] > 0) && !(stagingNeed > 0) && stepHave >= 2 * WORKING_BATCH) continue;
            const stepDeficit = Math.max(0, reserve - stepHave);
            add({
                boost: step.boost,
                reagents: step.reagents,
                tier: step.tier,
                mineral: step.mineral,
                deficit: stepDeficit > 0 ? stepDeficit : (staging[step.boost] ? 1 : 0),
                staging: !!(staging[step.boost] > 0) || stagingNeed > 0,
                combat: !!combat,
                rank: band + 100 + s,
                need: REAGENT_NEED,
                reserve: reserve,
                root: false,
                target: reserve,
                have: stepHave,
            });
        }
        cursor += 1;
    }
    // Demand is final here (every job and byBoost row exists). Nested demand
    // reads during feasibility use this view, so termKeep never sees an empty
    // ledger and memoizes the core stockpile floor for the tick.
    demandDraft = {jobs: jobs, byBoost: byBoost};
    // Feasibility asks reagentSupply, which can re-enter rebuild() through
    // termKeep. Nested calls get the draft demand or the last complete cache.
    const memo = Object.create(null);
    const supplyOf = (res) => reagentSupply(res);
    for (let i = 0; i < jobs.length; i++) {
        jobs[i].feasible = plan.jobFeasible(jobs[i], supplyOf, byBoost, memo);
    }
    return {jobs, byBoost};
}

function buildRooms() {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const rooms = [];
    for (let i = 0; i < names.length; i++) {
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[names[i]];
        if (!roomCanCook(room)) continue;
        const mineral = room.mineral && room.mineral.mineralType;
        const memory = room.memory || {};
        rooms.push({
            name: room.name,
            stock: warehouseBag(room) || {},
            mineral: mineral || null,
            current: memory._labAssign || memory.producingBoost || null,
        });
    }
    return rooms;
}

function emptyLedger() {
    return {
        jobs: [],
        byBoost: Object.create(null),
        assignments: Object.create(null),
        staging: {},
        labRooms: 0,
    };
}

function rebuild() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (cache && cacheTick === now) return cache;
    // Re-entered from the supply check while building: hand back the last
    // complete ledger (or an empty one) instead of starting another build.
    if (rebuilding) return cache || emptyLedger();
    rebuilding = true;
    try {
        // One storage/terminal/factory/lab walk for the whole ledger.
        warehouseEmpireBag();
        const staging = stagingDeficits();
        const built = buildJobs(staging);
        const rooms = buildRooms();
        const assignments = plan.assignLabTargets(rooms, built.jobs);
        // Publish once, only when every field is final.
        const finished = {
            jobs: built.jobs,
            byBoost: built.byBoost,
            assignments: assignments,
            staging: staging,
            labRooms: rooms.length,
        };
        cache = finished;
        cacheTick = now;
        return finished;
    } finally {
        rebuilding = false;
        demandDraft = null;
    }
}

function assignedBoost(roomName) {
    if (!roomName) return null;
    const data = rebuild();
    return data.assignments[roomName] || null;
}

function intermediateRow(resource) {
    if (!resource || isCombatT3Boost(resource)) return null;
    // While a build is running, answer from its finished demand view rather
    // than the empty re-entry ledger.
    const data = rebuilding && demandDraft ? demandDraft : rebuild();
    const row = data.byBoost[resource];
    if (!row || row.root) return null;
    return row;
}

function intermediateInDemand(resource) {
    return !!intermediateRow(resource);
}

function intermediateReserve(resource) {
    const row = intermediateRow(resource);
    return row ? (row.reserve || 0) : 0;
}

function combatSellKeep(resource) {
    if (!isCombatT3Boost(resource)) return 0;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (sellTick !== now || !sellBag) {
        sellTick = now;
        sellBag = Object.create(null);
    }
    if (sellBag[resource] != null) return sellBag[resource];
    const set = setpoint(resource) || 0;
    let ops = 0;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let siege = null;
    for (let i = 0; i < names.length; i++) {
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[names[i]];
        if (!room) continue;
        ops += getOperationalProtectAmount(room, resource) || 0;
        if (!siege) siege = siegeApi();
        if (siege && siege.keepAmount) ops += siege.keepAmount(room.name, resource) || 0;
    }
    const keep = Math.max(set, ops);
    sellBag[resource] = keep;
    return keep;
}

function peekLedger() {
    return cache;
}

module.exports = {
    WORKING_BATCH,
    REAGENT_NEED,
    NONCOMBAT_T3_TARGET,
    clearReactionCache,
    isCombatResource,
    isNoncombatT3Boost,
    roomCanCook,
    countLabRooms,
    countBoostRooms,
    setpoint,
    localKeep,
    empireTarget,
    reagentSupply,
    stagingDeficits,
    assignedBoost,
    intermediateInDemand,
    intermediateReserve,
    combatSellKeep,
    rebuild,
    peekLedger,
};
