/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Park a finished or incomplete military wave instead of recycling it, then
 * hand that body to the next combat spawn when the parts and TTL fit.
 * Boosts stay on the body. Economy creeps are not in this pool.
 */

'use strict';

const adapt = require('hcCombatAdapt');
const militaryBudget = require('militaryBudget');

function pool() {
    if (!Memory._idleMil) Memory._idleMil = [];
    return Memory._idleMil;
}

function dropName(name) {
    const names = Memory._idleMil;
    if (!names || !name) return;
    const next = [];
    for (let i = 0; i < names.length; i++) {
        if (names[i] !== name) next.push(names[i]);
    }
    Memory._idleMil = next;
}

function remember(name) {
    const names = pool();
    for (let i = 0; i < names.length; i++) {
        if (names[i] === name) return;
    }
    if (names.length >= adapt.POOL_CAP) return;
    names.push(name);
}

function park(creep) {
    if (!creep || !creep.my || !creep.memory) return false;
    const names = Memory._idleMil || [];
    const already = !!creep.memory.idleMil;
    const view = {
        ttl: creep.spawning ? 0 : (creep.ticksToLive || 0),
        role: creep.memory.role,
        body: creep.body,
        spawning: !!creep.spawning,
        already: already,
    };
    if (!adapt.canPark(view, names.length)) return false;
    if (already) {
        remember(creep.name);
        return true;
    }
    const parkedRole = creep.memory.role;
    if (creep.ungroupFromSquad) creep.ungroupFromSquad();
    if (creep.clearBoostLabs) creep.clearBoostLabs();
    const mem = creep.memory;
    // Ungroup restores oldRole. Keep the role that knows how to idle.
    mem.role = parkedRole;
    mem.oldRole = undefined;
    mem.recycleAsk = undefined;
    const loadout = mem.misc && mem.misc.loadout;
    mem.idleMil = Game.time;
    mem.operation = undefined;
    mem.destination = undefined;
    mem.recycling = undefined;
    mem.target = undefined;
    mem.leader = undefined;
    mem.grouped = undefined;
    mem.groupLeader = undefined;
    mem.squadMembers = undefined;
    mem.initialFormUp = undefined;
    mem.siegeWaveRecorded = undefined;
    mem.boostAttempt = undefined;
    mem.retreating = undefined;
    mem.misc = loadout ? {loadout: loadout} : undefined;
    remember(creep.name);
    return true;
}

function assignClaim(creep, room, queued) {
    if (creep.clearBoostLabs) creep.clearBoostLabs();
    const mem = creep.memory;
    let misc = queued.misc ? Object.assign({}, queued.misc) : {};
    // A reused body starts a fresh travel-to-formColony plan. Clear any
    // recycle flag / progress stamps from its previous wave, then stamp
    // fresh progress evidence at claim time so waveStillIncoming counts
    // it only while that evidence stays fresh (see walkTowardForming).
    // formWalkDist is left to walkTowardForming, which measures route hops.
    // waveStillIncoming reads formWalkTick, or formSeenTick when unstamped.
    mem.recycleAsk = undefined;
    delete misc.formWalkDist;
    delete misc.formWalkTick;
    delete misc.formWalkRoom;
    delete misc.formWalkMetric;
    delete misc.formSeenTick;
    if (misc.waitFor > 1 && room) {
        misc.formColony = room.name;
        misc.formWalkTick = Game.time;
        misc.formWalkRoom = creep.room ? creep.room.name : undefined;
    }
    if (creep.ungroupFromSquad && (mem.leader || mem.grouped)) creep.ungroupFromSquad();
    mem.role = queued.role;
    mem.oldRole = undefined;
    mem.colony = room ? room.name : mem.colony;
    mem.assignedSource = queued.assignedSource;
    mem.destination = queued.destination;
    mem.other = queued.other;
    mem.military = true;
    mem.operation = queued.operation;
    mem.misc = misc;
    if (queued.neededBoosts) {
        require('module.boostLifecycle').open(creep, {neededBoosts: queued.neededBoosts});
    }
    mem.assignment = queued.assignment;
    if (queued.other && queued.other.harassOwner) mem.harassOwner = queued.other.harassOwner;
    else delete mem.harassOwner;
    mem.idleMil = undefined;
    mem.recycling = undefined;
    mem.target = undefined;
    mem.leader = undefined;
    mem.grouped = undefined;
    mem.groupLeader = undefined;
    mem.squadMembers = undefined;
    mem.initialFormUp = undefined;
    mem.siegeWaveRecorded = undefined;
    mem.boostAttempt = undefined;
    mem.retreating = undefined;
    dropName(creep.name);
}

function claim(room, queued, body) {
    if (!queued || !body) return null;
    const role = queued.role;
    if (typeof COMBAT_ROLES === 'undefined' || !COMBAT_ROLES.includes(role)) return null;
    if (!queued.military && !queued.operation) return null;
    const names = Memory._idleMil;
    if (!names || !names.length) return null;
    const dest = queued.destination || (room && room.name);
    const candidates = [];
    const keep = [];
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const creep = Game.creeps[name];
        if (!creep || !creep.memory || !creep.memory.idleMil || creep.spawning) continue;
        keep.push(name);
        const here = creep.room && creep.room.name;
        const form = room && room.name;
        // A body with no route to the form room cannot walk into this wave, so leave it parked.
        if (form && here && here !== form && Game.map && Game.map.findRoute) {
            const routeToForm = Game.map.findRoute(here, form);
            if (typeof routeToForm === 'number' && routeToForm < 0) continue;
            if (typeof ERR_NO_PATH !== 'undefined' && routeToForm === ERR_NO_PATH) continue;
        }
        let spawnHops = 0;
        let travel = 0;
        if (Game.map && Game.map.getRoomLinearDistance) {
            if (form && here && here !== form) {
                spawnHops = Game.map.getRoomLinearDistance(here, form);
            }
            travel = spawnHops;
            if (dest && form && dest !== form) travel += Game.map.getRoomLinearDistance(form, dest);
            else if (dest && !form && here && here !== dest) travel = Game.map.getRoomLinearDistance(here, dest);
        }
        // A body that cannot reach the form room before it dies cannot
        // walk into this wave; leave it parked instead of claiming it
        // and holding the wave open while it expires en route.
        if (spawnHops > 0 && (creep.ticksToLive || 0) <= spawnHops * 50) continue;
        candidates.push({
            name: name,
            creep: creep,
            ttl: creep.ticksToLive || 0,
            hops: travel,
            spawnHops: spawnHops,
            body: creep.body,
        });
    }
    Memory._idleMil = keep;
    const picked = adapt.pickClaim(candidates, body);
    if (!picked || !picked.creep) return null;
    assignClaim(picked.creep, room, queued);
    return picked.creep;
}

function run(creep) {
    if (!creep || !creep.memory || !creep.memory.idleMil) return false;
    const age = Game.time - creep.memory.idleMil;
    const ttl = creep.ticksToLive || 0;
    if (age > adapt.IDLE_HOLD || ttl < 150) {
        dropName(creep.name);
        creep.memory.idleMil = undefined;
        if (creep.recycleCreep) creep.recycleCreep();
        return true;
    }
    remember(creep.name);
    // An idle body on an exit tile blocks the squad that is trying to cross.
    if (creep.pos && (creep.pos.x <= 2 || creep.pos.x >= 47 || creep.pos.y <= 2 || creep.pos.y >= 47)) {
        let dir = 0;
        const x = creep.pos.x;
        const y = creep.pos.y;
        const dx = x < 49 - x ? x : 49 - x;
        const dy = y < 49 - y ? y : 49 - y;
        if (dy <= dx && dy <= 2) dir = y < 25 ? BOTTOM : TOP;
        else if (dx <= 2) dir = x < 25 ? RIGHT : LEFT;
        if (dir && creep.move) creep.move(dir);
        return true;
    }
    // Stand still. Walking home or up to a spawn was a path every tick.
    const owned = creep.room && creep.room.controller && creep.room.controller.my;
    const hostiles = owned && creep.room.hostileCreeps;
    let target = null;
    let hostileRange = null;
    if (hostiles && hostiles.length && creep.pos && creep.pos.findClosestByRange) {
        target = creep.pos.findClosestByRange(hostiles);
        if (target) hostileRange = creep.pos.getRangeTo(target);
    }
    const step = militaryBudget.parkedStep({
        hurt: creep.hits < creep.hitsMax,
        canHeal: !!(creep.hasActiveBodyparts && creep.hasActiveBodyparts(HEAL)),
        canRanged: !!(creep.hasActiveBodyparts && creep.hasActiveBodyparts(RANGED_ATTACK)),
        canAttack: !!(creep.hasActiveBodyparts && creep.hasActiveBodyparts(ATTACK)),
        hostileRange: hostileRange,
    });
    if (step.heal) creep.heal(creep);
    if (step.ranged && target) creep.rangedAttack(target);
    else if (step.attack && target && creep.pos.isNearTo(target)) creep.attack(target);
    return true;
}

module.exports = {
    park: park,
    claim: claim,
    run: run,
};
