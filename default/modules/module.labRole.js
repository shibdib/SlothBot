/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Lab role resolver: cook | boost | null.
 * One reader for reactionGovernor, labController, labTech, terminals, claims,
 * spawn, and (once the planner writes labCap) room plans.
 *
 * Precedence, first match:
 *   1. Memory.labRoles[room] override. Memory.labRoleAuto === false forces cook.
 *   2. Planner cap: plan.anchors.labCap < 10 -> boost.
 *   3. Capacity (Memory.labRoleCapacity, default ON; false turns it off): keep K 10-lab cookers.
 *   4. Default cook.
 *
 * Sticky room.memory.labRole = {role, why, since}. A flip needs ROLE_HYSTERESIS
 * ticks; a room mid-cook is never demoted until producingBoost clears.
 */

'use strict';

const SLOT_LOAD = 1500;
const WAREHOUSE_NEED = 3000;
const ROLE_HYSTERESIS = 1500;
const MIN_COOK = 3;
const COOK_LABS = 10;

const SLOT_KINDS = ['tough', 'heal', 'move'];
const SLOT4_KINDS = ['ranged_attack', 'attack'];
const EXTRA_KINDS = ['dismantle', 'upgrade', 'build'];

let capTick = -1;
let capCookSet = null;
let capBoostSet = null;

function mem() {
    return (typeof Memory !== 'undefined' && Memory) || null;
}

function nowTick() {
    return (typeof Game !== 'undefined' && Game.time) || 0;
}

function boostT3(kind) {
    if (!kind || typeof BOOST_USE === 'undefined' || !BOOST_USE) return null;
    const tiers = BOOST_USE[kind];
    return (tiers && tiers[0]) || null;
}

function combatLead() {
    try {
        const siege = require('siegeReserve');
        if (siege && siege.combatLeadList) return siege.combatLeadList() || [];
    } catch (e) { /* siege optional in harnesses */ }
    return [];
}

function slot4Resource(leadList) {
    const ranged = boostT3('ranged_attack');
    const attack = boostT3('attack');
    const lead = leadList || combatLead();
    let rangedAt = -1;
    let attackAt = -1;
    for (let i = 0; i < lead.length; i++) {
        if (ranged && lead[i] === ranged && rangedAt < 0) rangedAt = i;
        if (attack && lead[i] === attack && attackAt < 0) attackAt = i;
    }
    if (attackAt >= 0 && (rangedAt < 0 || attackAt < rangedAt)) return attack;
    return ranged;
}

function mineralCap() {
    if (typeof LAB_MINERAL_CAPACITY === 'number' && LAB_MINERAL_CAPACITY > 0) {
        return LAB_MINERAL_CAPACITY;
    }
    return WAREHOUSE_NEED;
}

function labCapable(room) {
    if (!room || !room.terminal || !room.controller || !room.controller.my) return false;
    const level = room.level || room.controller.level || 0;
    return level >= 6;
}

function plannedLabCap(room) {
    const plan = room && room.memory && room.memory.plan;
    const anchors = plan && plan.anchors;
    if (anchors && anchors.labCap != null) return anchors.labCap | 0;
    // Memory copy written by the planner (PR B). Do not call planDoc.getLabHub
    // on this path: with no labCap written (A dark, the default) that is a
    // per-tick planner walk on every lab room and failed cpu-scale p95 by 0.1pp.
    if (room && room.memory && room.memory.labCap != null) return room.memory.labCap | 0;
    return null;
}

function colonyRank(room) {
    try {
        const role = require('module.colonyProfile').getColonyRole(room);
        if (role === 'core') return 0;
        if (role === 'frontier') return 1;
        if (role === 'launch') return 2;
    } catch (e) { /* profile optional */ }
    return 3;
}

function peekLedger() {
    try {
        const gov = require('module.reactionGovernor');
        if (gov && gov.peekLedger) return gov.peekLedger();
    } catch (e) { /* governor may be mid-load */ }
    return null;
}

function jobIsOpenRoot(job) {
    if (!job) return false;
    if (job.staging) return true;
    if (!job.root) return false;
    return job.deficit > 0 && job.feasible !== false;
}

function openFeasibleRootJobs(jobs) {
    let n = 0;
    if (!jobs) return 0;
    for (let i = 0; i < jobs.length; i++) {
        if (jobIsOpenRoot(jobs[i])) n++;
    }
    return n;
}

function feedsOpenJob(room, jobs) {
    const mineral = room && room.mineral && room.mineral.mineralType;
    if (!mineral || !jobs) return false;
    for (let i = 0; i < jobs.length; i++) {
        const job = jobs[i];
        if (!jobIsOpenRoot(job) || !job.reagents) continue;
        for (let j = 0; j < job.reagents.length; j++) {
            if (job.reagents[j] === mineral) return true;
        }
    }
    return false;
}

function clamp(n, lo, hi) {
    if (!(hi > lo)) return hi < lo ? hi : lo;
    if (n < lo) return lo;
    if (n > hi) return hi;
    return n;
}

function tenLabRooms() {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const gameRooms = typeof Game !== 'undefined' && Game.rooms;
    const out = [];
    for (let i = 0; i < names.length; i++) {
        const room = gameRooms && gameRooms[names[i]];
        if (!labCapable(room)) continue;
        const labs = room.labs;
        if (!labs || labs.length < COOK_LABS) continue;
        out.push(room);
    }
    return out;
}

// The capacity split is ON unless Memory.labRoleCapacity is explicitly false.
// An unset flag is the default and must not need a live Memory write.
function capacityEnabled() {
    const m = mem();
    if (!m) return false;
    return m.labRoleCapacity !== false;
}

function rebuildCapacity() {
    const tick = nowTick();
    if (capTick === tick && capCookSet) return;
    capTick = tick;
    capCookSet = Object.create(null);
    capBoostSet = Object.create(null);
    if (!capacityEnabled()) return;
    const rooms = tenLabRooms();
    const cookCapable = rooms.length;
    if (!cookCapable) return;
    const ledger = peekLedger();
    const open = openFeasibleRootJobs(ledger && ledger.jobs);
    const k = clamp(open + 1, MIN_COOK, cookCapable);
    const jobs = ledger && ledger.jobs;
    const ranked = [];
    for (let i = 0; i < rooms.length; i++) {
        const room = rooms[i];
        const cooking = !!(room.memory && room.memory.producingBoost);
        ranked.push({
            name: room.name,
            cooking: cooking ? 1 : 0,
            colony: colonyRank(room),
            mineral: feedsOpenJob(room, jobs) ? 1 : 0,
        });
    }
    ranked.sort((a, b) => {
        if (b.cooking !== a.cooking) return b.cooking - a.cooking;
        if (a.colony !== b.colony) return a.colony - b.colony;
        if (b.mineral !== a.mineral) return b.mineral - a.mineral;
        if (a.name < b.name) return -1;
        if (a.name > b.name) return 1;
        return 0;
    });
    for (let i = 0; i < ranked.length; i++) {
        if (i < k) capCookSet[ranked[i].name] = 1;
        else capBoostSet[ranked[i].name] = 1;
    }
}

function capacityWantsBoost(room) {
    if (!capacityEnabled()) return false;
    rebuildCapacity();
    return !!(capBoostSet && capBoostSet[room.name]);
}

function resolveCandidate(room) {
    if (!labCapable(room)) return {role: null, why: 'incapable'};
    const m = mem();
    const override = m && m.labRoles && m.labRoles[room.name];
    if (override === 'boost' || override === 'cook') {
        return {role: override, why: 'override'};
    }
    if (m && m.labRoleAuto === false) {
        return {role: 'cook', why: 'auto-off'};
    }
    // labCap is the space rule. Do not call planDoc.getLabHub here: the dark
    // path has no cap written, and that walk is a per-tick planner cost.
    const cap = plannedLabCap(room);
    if (cap != null && cap < COOK_LABS) {
        return {role: 'boost', why: 'planner'};
    }
    if (capacityWantsBoost(room)) {
        return {role: 'boost', why: 'capacity'};
    }
    return {role: 'cook', why: 'default'};
}

function applyHysteresis(room, candidate) {
    if (!candidate.role) return candidate;
    if (candidate.why === 'override' || candidate.why === 'auto-off') return candidate;
    if (candidate.role === 'boost' && room.memory && room.memory.producingBoost) {
        return {role: 'cook', why: 'mid-cook'};
    }
    const sticky = room.memory && room.memory.labRole;
    if (!sticky || !sticky.role) return candidate;
    if (sticky.role === candidate.role) return {role: sticky.role, why: sticky.why || candidate.why};
    const since = sticky.since || 0;
    if (nowTick() - since < ROLE_HYSTERESIS) {
        return {role: sticky.role, why: sticky.why || 'hysteresis'};
    }
    if (candidate.role === 'cook' && sticky.role === 'boost') {
        const labs = room.labs;
        if (!labs || labs.length < COOK_LABS) {
            return {role: 'boost', why: sticky.why || 'no-promote'};
        }
    }
    return candidate;
}

function persist(room, resolved) {
    if (!room.memory) room.memory = {};
    const sticky = room.memory.labRole;
    if (!sticky || sticky.role !== resolved.role || sticky.why !== resolved.why) {
        room.memory.labRole = {
            role: resolved.role,
            why: resolved.why,
            since: (!sticky || sticky.role !== resolved.role) ? nowTick() : (sticky.since || nowTick()),
        };
    }
}

function labRoleOf(room) {
    if (!room) return null;
    const tick = nowTick();
    if (room._labRoleTick === tick && room._labRole !== undefined) return room._labRole;
    const candidate = resolveCandidate(room);
    const resolved = applyHysteresis(room, candidate);
    if (resolved.role) persist(room, resolved);
    room._labRoleTick = tick;
    room._labRole = resolved.role;
    return resolved.role;
}

function isBoostRoom(room) {
    return labRoleOf(room) === 'boost';
}

function isCookRoom(room) {
    return labRoleOf(room) === 'cook';
}

function standingSlots(n, leadList) {
    const count = n | 0;
    if (!(count > 0)) return [];
    const out = [];
    const seen = Object.create(null);
    const push = (res) => {
        if (!res || seen[res]) return;
        seen[res] = 1;
        out.push(res);
    };
    for (let i = 0; i < SLOT_KINDS.length; i++) push(boostT3(SLOT_KINDS[i]));
    const lead = slot4Resource(leadList);
    push(lead);
    const other = lead === boostT3(SLOT4_KINDS[0]) ? boostT3(SLOT4_KINDS[1]) : boostT3(SLOT4_KINDS[0]);
    push(other);
    for (let i = 0; i < EXTRA_KINDS.length; i++) push(boostT3(EXTRA_KINDS[i]));
    if (typeof BOOST_USE !== 'undefined' && BOOST_USE) {
        for (const kind in BOOST_USE) push(boostT3(kind));
    }
    if (out.length > count) out.length = count;
    return out;
}

function standingAssignment(room) {
    const labs = (room && room.labs) || [];
    const slots = standingSlots(labs.length);
    const usedLab = Object.create(null);
    const usedSlot = Object.create(null);
    const rows = [];
    for (let s = 0; s < slots.length; s++) {
        const res = slots[s];
        for (let i = 0; i < labs.length; i++) {
            if (usedLab[i]) continue;
            const lab = labs[i];
            if (lab && lab.mineralType === res) {
                usedLab[i] = 1;
                usedSlot[s] = 1;
                rows.push({lab: lab, resource: res});
                break;
            }
        }
    }
    let si = 0;
    for (let i = 0; i < labs.length; i++) {
        if (usedLab[i]) continue;
        while (si < slots.length && usedSlot[si]) si++;
        if (si >= slots.length) break;
        usedLab[i] = 1;
        usedSlot[si] = 1;
        rows.push({lab: labs[i], resource: slots[si]});
        si++;
    }
    return rows;
}

function warehouseHave(room, resource) {
    try {
        const keep = require('termKeep');
        if (keep && keep.warehouseAmount) return keep.warehouseAmount(room, resource) || 0;
    } catch (e) { /* termKeep optional */ }
    let n = 0;
    if (room.storage && room.storage.store) n += room.storage.store[resource] || 0;
    if (room.terminal && room.terminal.store) n += room.terminal.store[resource] || 0;
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (lab && lab.store) n += lab.store[resource] || 0;
    }
    return n;
}

function slotLoadTarget(room, resource) {
    if (!room || !resource) return SLOT_LOAD;
    const have = warehouseHave(room, resource);
    return have >= SLOT_LOAD * 2 ? mineralCap() : SLOT_LOAD;
}

function standingNeed(room) {
    if (labRoleOf(room) !== 'boost') return null;
    const slots = standingSlots((room.labs && room.labs.length) || 0);
    if (!slots.length) return null;
    const bag = Object.create(null);
    const need = mineralCap();
    for (let i = 0; i < slots.length; i++) {
        const res = slots[i];
        if (!res) continue;
        bag[res] = (bag[res] || 0) + need;
    }
    return bag;
}

function standingFillNeeded(room) {
    if (labRoleOf(room) !== 'boost') return false;
    const rows = standingAssignment(room);
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const lab = row.lab;
        const res = row.resource;
        if (!lab || !res) continue;
        const mem = lab.memory;
        if (mem && mem.neededBoost) continue;
        if (lab.mineralType && lab.mineralType !== res) continue;
        const have = (lab.store && lab.store[res]) || 0;
        if (have < slotLoadTarget(room, res)) return true;
    }
    return false;
}

function clearCache(room) {
    capTick = -1;
    capCookSet = null;
    capBoostSet = null;
    if (room) {
        room._labRoleTick = -1;
        room._labRole = undefined;
    } else if (typeof Game !== 'undefined' && Game.rooms) {
        for (const name in Game.rooms) {
            const r = Game.rooms[name];
            if (!r) continue;
            r._labRoleTick = -1;
            r._labRole = undefined;
        }
    }
}

module.exports = {
    SLOT_LOAD,
    WAREHOUSE_NEED,
    ROLE_HYSTERESIS,
    MIN_COOK,
    COOK_LABS,
    labRoleOf,
    isBoostRoom,
    isCookRoom,
    standingSlots,
    standingAssignment,
    standingNeed,
    standingFillNeeded,
    slotLoadTarget,
    clearCache,
    openFeasibleRootJobs,
};
