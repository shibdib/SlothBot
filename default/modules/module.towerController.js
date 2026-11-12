/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

'use strict';

const {ENERGY_ACCRUAL_FLOOR, markTowersEngaged} = require('spawnFlow');

const towerCache = {};
const drainState = {};

const DRAIN_BLACKLIST_TICKS = 50;
const DRAIN_NO_PROGRESS_SHOTS = 4;
const TOWER_SAVE_RESERVE = 700;
// About to melee/dismantle — not "somewhere in the room". Border kites sit ~10
// tiles from structures; 5 is inside the seal envelope, outside the exit dance.
const STRUCTURE_THREAT_RANGE = 5;
const CONTACT_RANGE = 1;
// Roads, containers, and ramparts decay slowly. Spawns and storage do not decay
// at all. Rescan on this cadence, and skip the tick entirely when the last scan
// found nothing to heal or repair.
const PEACE_SCAN_INTERVAL = 10;

// Tower repair is ~80 HP/energy at optimal and 20 at falloff — strictly worse than a
// WORK creep (~100 HP/energy). Only fire when a creep won't make it in time.
const CRITICAL_STRUCTURE_RATIO_PEACE = 0.25;
const CRITICAL_STRUCTURE_TYPES = new Set([
    STRUCTURE_SPAWN,
    STRUCTURE_TOWER,
    STRUCTURE_STORAGE,
    STRUCTURE_TERMINAL,
    STRUCTURE_LAB,
    STRUCTURE_NUKER,
    STRUCTURE_FACTORY,
    STRUCTURE_POWER_SPAWN
]);

module.exports.towerController = function (room) {
    const currentTime = Game.time;
    const cacheKey = room.name;
    const hostiles = room.hostileCreeps;
    const hasHostiles = hostiles.length > 0;
    const prev = towerCache[cacheKey];
    const nukeMem = room.memory && room.memory.nuke;
    const nukeSoon = typeof nukeMem === 'number' && nukeMem <= 20;
    // Hostiles are checked every tick. Structure decay and idle friendlies are not.
    if (!hasHostiles && !nukeSoon && prev && prev.peaceIdleUntil > currentTime) return;

    const towers = activeTowers(room);
    if (!towers.length || !towerCanFire(towers)) return;

    const peaceDue = !hasHostiles && (!prev || prev.hasHostiles || !prev.peaceScanTick
        || prev.peaceScanTick + PEACE_SCAN_INTERVAL <= currentTime);

    let dyingRamparts = [];
    let dyingInfra = [];
    let peaceRoads = [];
    let criticalStructures = [];
    let repairRoads = false;
    let peaceScanTick = prev && prev.peaceScanTick;
    let injuredFriendlies;

    if (hasHostiles) {
        injuredFriendlies = collectInjured(room.friendlyCreeps);
        peaceScanTick = undefined;
    } else if (!peaceDue && prev) {
        dyingRamparts = prev.dyingRamparts || [];
        dyingInfra = prev.dyingInfra || [];
        peaceRoads = prev.peaceRoads || [];
        criticalStructures = prev.criticalStructures || [];
        repairRoads = !!prev.repairRoads;
        peaceScanTick = prev.peaceScanTick;
        injuredFriendlies = (prev.injuredFriendlies && prev.injuredFriendlies.length)
            ? collectInjured(room.friendlyCreeps)
            : (prev.injuredFriendlies || []);
    } else {
        repairRoads = peaceRepairAllowed(room);
        const saveHits = typeof RAMPART_TOWER_SAVE_HITS === 'number' ? RAMPART_TOWER_SAVE_HITS : 1000;
        const claimed = wallerClaimedTargetIds(room);
        const ramparts = room.ramparts || [];
        for (let i = 0; i < ramparts.length; i++) {
            const rampart = ramparts[i];
            if (rampart && rampart.hits > 0 && rampart.hits < saveHits && !claimed.has(rampart.id)) {
                dyingRamparts.push(rampart);
            }
        }
        dyingRamparts.sort((a, b) => a.hits - b.hits);
        criticalStructures = collectCritical(room);
        if (repairRoads) {
            const containers = room.containers || [];
            for (let i = 0; i < containers.length; i++) {
                const container = containers[i];
                if (container && container.hits > 0 && container.hits < container.hitsMax * 0.2) dyingInfra.push(container);
            }
            let keep = null;
            try {
                keep = require('planGeomRoads').getOwnedRoadKeepSet(room);
            } catch (e) { /* ignore */
            }
            const roads = room.roads || [];
            for (let i = 0; i < roads.length; i++) {
                const road = roads[i];
                if (!road || road.hits <= 0) continue;
                if (keep && !keep.has(road.pos.x + 'x' + road.pos.y)) continue;
                const ratio = road.hits / road.hitsMax;
                if (ratio < 0.2) dyingInfra.push(road);
                else if (ratio < 0.5) peaceRoads.push(road);
            }
            dyingInfra.sort((a, b) => (a.hits / a.hitsMax) - (b.hits / b.hitsMax));
            peaceRoads.sort((a, b) => (a.hits / a.hitsMax) - (b.hits / b.hitsMax));
        }
        injuredFriendlies = collectInjured(room.friendlyCreeps);
        peaceScanTick = currentTime;
    }

    const cache = towerCache[cacheKey] = {
        tick: currentTime,
        hostiles,
        criticalStructures,
        dyingRamparts,
        dyingInfra,
        peaceRoads,
        repairRoads,
        injuredFriendlies,
        hasHostiles,
        peaceScanTick,
        peaceIdleUntil: 0
    };

    if (cache.hasHostiles || cache.injuredFriendlies.length) {
        if (!drainState[cacheKey]) drainState[cacheKey] = {};
        const roomDrain = drainState[cacheKey];

        let attacked = false;
        // Safemode blocks hostile actions, not tower shots. Healers still soak
        // and drain energy, so do not chase kills — a defender cleans up.
        if (cache.hasHostiles && !ownSafeModeActive(room)) {
            const pick = findBestTarget(room, towers, cache.hostiles, roomDrain, room.friendlyCreeps);
            if (pick && pick.target) {
                updateDrainTracking(roomDrain, pick.target, currentTime, pick.expectProgress);
                const fired = pick.mode === 'kill'
                    ? fireKillShots(towers, pick.target, pick.heal)
                    : fireAllShots(towers, pick.target);
                if (fired) {
                    attacked = true;
                    room._towersEngaged = true;
                    markTowersEngaged(room.name);
                }
            }
        }

        // Heal beats repair, but not attack. While hostiles are in the room, topping a
        // combat creep to full is how invader pairs live — the friendly cannot break
        // their heal and the towers are not shooting. Emergency-only in combat.
        if (!attacked && cache.injuredFriendlies.length) {
            const healCandidates = selectHealCandidates(cache.injuredFriendlies, cache.hasHostiles);
            if (healCandidates.length) fireHealShots(towers, healCandidates);
        }
        if (currentTime % 200 === 0) cleanupDrainState(roomDrain, currentTime);
        return;
    }

    const repair = peaceRepairList(cache, towers);
    const hasWork = dyingRamparts.length || dyingInfra.length || criticalStructures.length
        || (repairRoads && peaceRoads.length);
    if (!hasWork && !nukeSoon) {
        cache.peaceIdleUntil = currentTime + PEACE_SCAN_INTERVAL;
        return;
    }
    if (!repair.list.length) return;
    // Round-robin to spread repairs — focus-firing 6 towers on one rampart wastes
    // throughput while other barriers continue dropping.
    let repairIndex = 0;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) < repair.minEnergy) continue;
        tower.repair(repair.list[repairIndex % repair.list.length]);
        repairIndex++;
    }
};

function noteIncomingDamage(roomName) {
    const cache = towerCache[roomName];
    if (cache) cache.peaceIdleUntil = 0;
}

function activeTowers(room) {
    const list = room.towers;
    const out = [];
    if (!list) return out;
    for (let i = 0; i < list.length; i++) {
        const tower = list[i];
        if (tower && tower.isActive()) out.push(tower);
    }
    return out;
}

function towerCanFire(towers) {
    for (let i = 0; i < towers.length; i++) {
        if ((towers[i].store[RESOURCE_ENERGY] || 0) >= TOWER_ENERGY_COST) return true;
    }
    return false;
}

function peaceRepairAllowed(room) {
    const energyInfo = room.energyInfo;
    const trend = (energyInfo && energyInfo.trend) || 0;
    const spareIncome = (energyInfo && energyInfo.spareIncome) || 0;
    return spareIncome >= ENERGY_ACCRUAL_FLOOR && (
        room.energyState >= 3
        || (room.energyState >= 1 && trend >= 0)
    );
}

function collectInjured(creeps) {
    const out = [];
    if (!creeps) return out;
    for (let i = 0; i < creeps.length; i++) {
        const creep = creeps[i];
        if (creep && creep.hits < creep.hitsMax) out.push(creep);
    }
    return out;
}

function collectCritical(room) {
    const out = [];
    const add = (structure) => {
        if (!structure || !CRITICAL_STRUCTURE_TYPES.has(structure.structureType)) return;
        if (structure.hits < structure.hitsMax * CRITICAL_STRUCTURE_RATIO_PEACE) out.push(structure);
    };
    add(room.storage);
    add(room.terminal);
    add(room.factory);
    add(room.nuker);
    add(room.powerSpawn);
    const spawns = room.spawns || [];
    for (let i = 0; i < spawns.length; i++) add(spawns[i]);
    const towers = room.towers || [];
    for (let i = 0; i < towers.length; i++) add(towers[i]);
    const labs = room.labs || [];
    for (let i = 0; i < labs.length; i++) add(labs[i]);
    out.sort((a, b) => (a.hits / a.hitsMax) - (b.hits / b.hitsMax));
    return out;
}

function peaceRepairList(cache, towers) {
    const dyingRamparts = cache.dyingRamparts || [];
    if (dyingRamparts.length) {
        for (let i = 0; i < towers.length; i++) {
            if ((towers[i].store[RESOURCE_ENERGY] || 0) >= TOWER_SAVE_RESERVE) {
                return {list: dyingRamparts, minEnergy: TOWER_SAVE_RESERVE};
            }
        }
    }
    if (cache.dyingInfra && cache.dyingInfra.length) {
        return {list: cache.dyingInfra, minEnergy: TOWER_ENERGY_COST};
    }
    if (cache.criticalStructures && cache.criticalStructures.length) {
        return {list: cache.criticalStructures, minEnergy: TOWER_ENERGY_COST};
    }
    if (cache.repairRoads && cache.peaceRoads && cache.peaceRoads.length) {
        return {list: cache.peaceRoads, minEnergy: TOWER_ENERGY_COST};
    }
    return {list: [], minEnergy: TOWER_ENERGY_COST};
}

function ownSafeModeActive(room) {
    const controller = room && room.controller;
    return !!(controller && controller.safeMode && controller.my);
}

function wallerClaimedTargetIds(room) {
    const ids = new Set();
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c.memory && c.memory.role === 'waller' && c.memory.currentTarget) ids.add(c.memory.currentTarget);
    }
    return ids;
}

function selectHealCandidates(injured, hasHostiles) {
    const list = hasHostiles
        ? injured.filter(c => c.hits / c.hitsMax <= 0.3 || c.hits <= 200)
        : injured;
    return list.slice().sort((a, b) => (a.hits / a.hitsMax) - (b.hits / b.hitsMax));
}

function armedFriendlyNear(hostile, friendlies) {
    if (!friendlies || !friendlies.length) return false;
    for (let i = 0; i < friendlies.length; i++) {
        const friendly = friendlies[i];
        if (!friendly || friendly.pos.getRangeTo(hostile) > 3) continue;
        const profile = combatProfile(friendly);
        if (profile.attack || profile.ranged) return true;
    }
    return false;
}

function isInvader(hostile) {
    const owner = hostile.owner && hostile.owner.username;
    return owner === 'Invader';
}

function nearAnchors(hostile, room, range) {
    const pos = hostile.pos;
    const check = (s) => s && pos.getRangeTo(s) <= range;
    if (check(room.storage) || check(room.terminal) || check(room.factory)
        || check(room.nuker) || check(room.powerSpawn) || check(room.controller)) {
        return true;
    }
    const lists = [room.spawns, room.towers, room.labs];
    for (let l = 0; l < lists.length; l++) {
        const list = lists[l];
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
            if (check(list[i])) return true;
        }
    }
    return false;
}

/** WORK/ATTACK/RANGED/CLAIM about to hit the base. Idle border kites are not this. */
function isStructureThreat(hostile, room, profile) {
    if (!profile.offensive) return false;
    if (profile.claim && room.controller && hostile.pos.getRangeTo(room.controller) <= 1) return true;
    if (nearAnchors(hostile, room, STRUCTURE_THREAT_RANGE)) return true;
    const barrierMap = structurePosMap(room.barriers || [], room, '_barrierPosMap');
    return structuresNearPos(barrierMap, hostile.pos, STRUCTURE_THREAT_RANGE).length > 0;
}

/** Melee, dismantle, or claim range. Ranged poke from 2–5 is not contact. */
function isInContact(hostile, room, profile) {
    if (!profile.offensive) return false;
    if (profile.claim && room.controller && hostile.pos.getRangeTo(room.controller) <= CONTACT_RANGE) return true;
    if (nearAnchors(hostile, room, CONTACT_RANGE)) return true;
    const barrierMap = structurePosMap(room.barriers || [], room, '_barrierPosMap');
    return structuresNearPos(barrierMap, hostile.pos, CONTACT_RANGE).length > 0;
}

function structurePosMap(list, room, cacheKey) {
    const tickKey = cacheKey + 'Tick';
    if (room[tickKey] === Game.time && room[cacheKey]) return room[cacheKey];
    const map = Object.create(null);
    if (list) {
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos) continue;
            map[s.pos.x + 'x' + s.pos.y] = s;
        }
    }
    room[tickKey] = Game.time;
    room[cacheKey] = map;
    return map;
}

function structuresNearPos(map, pos, range) {
    const out = [];
    if (!map || !pos) return out;
    const x0 = Math.max(0, pos.x - range);
    const x1 = Math.min(49, pos.x + range);
    const y0 = Math.max(0, pos.y - range);
    const y1 = Math.min(49, pos.y + range);
    for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
            const s = map[x + 'x' + y];
            if (s) out.push(s);
        }
    }
    return out;
}

function findBestTarget(room, towers, hostiles, roomDrain, friendlies) {
    const currentTime = Game.time;
    const storageLow = !room.energyState;

    let bestKill = null;
    let bestKillScore = -Infinity;
    let bestKillHeal = 0;
    let bestDefend = null;
    let bestDefendScore = -Infinity;
    let bestDefendNet = 0;

    for (let n = 0; n < hostiles.length; n++) {
        const hostile = hostiles[n];
        const profile = combatProfile(hostile);
        const ds = roomDrain[hostile.id];
        const blacklisted = !!(ds && ds.blacklistedUntil > currentTime);

        const rawDamage = computeTowerDamageTo(hostile, towers);
        const applied = appliedTowerDamage(hostile, rawDamage);
        const totalHeal = profile.healMelee + computeNearbyAllyHeal(hostile, hostiles);
        const net = applied - totalHeal;
        // Engine applies _damageToApply, then _healToApply, then checks death.
        // A healer saves a creep whenever applied damage < hits + heal.
        const killThisTick = !blacklisted && applied >= hostile.hits + totalHeal;
        const structureThreat = isStructureThreat(hostile, room, profile);
        const contact = isInContact(hostile, room, profile);
        const cover = armedFriendlyNear(hostile, friendlies);
        const invader = isInvader(hostile);
        const mode = shotMode({
            kill: killThisTick,
            blacklisted,
            contact,
            structureThreat,
            cover,
            invader,
            net
        });
        if (!mode) continue;

        let score = net;
        if (killThisTick) score += 20000;
        if (structureThreat) {
            if (profile.work) score += 8000;
            else if (profile.attack || profile.ranged) score += 6000;
            else if (profile.claim) score += 4000;
        }
        if (cover) score += 2500;
        if (profile.heal) score += 1000;
        const hitsMax = hostile.hitsMax || hostile.hits || 1;
        score += (1 - hostile.hits / hitsMax) * 500;

        if (mode === 'kill' && score > bestKillScore) {
            bestKillScore = score;
            bestKill = hostile;
            bestKillHeal = totalHeal;
        }

        const defend = mode === 'defend';
        if (defend && !(storageLow && net < rawDamage * 0.25 && !structureThreat) && score > bestDefendScore) {
            bestDefendScore = score;
            bestDefend = hostile;
            bestDefendNet = net;
        }
    }

    if (bestKill) return {target: bestKill, expectProgress: true, mode: 'kill', heal: bestKillHeal};
    if (bestDefend) return {target: bestDefend, expectProgress: bestDefendNet > 0, mode: 'defend', heal: 0};
    return null;
}

/**
 * Shoot when the volley kills, the creep is touching a structure, a friendly
 * is already in the fight, or tower damage beats the heal pool. An out-healed
 * border tank with nobody on it is a drain.
 */
function shotMode(state) {
    if (state.blacklisted && !state.contact) return null;
    if (!state.kill && !state.structureThreat && !state.cover && !state.invader) return null;
    if (!state.kill && !(state.net > 0) && !state.contact && !state.cover) return null;
    return state.kill ? 'kill' : 'defend';
}

function fireAllShots(towers, target) {
    let fired = 0;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        tower.attack(target);
        fired++;
    }
    return fired;
}

/** Hardest towers first. Stop once damage would still kill after this tick's heals. */
function fireKillShots(towers, target, heal) {
    const need = (target.hits || 0) + (heal || 0);
    const shots = [];
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        const dmg = TOWER_POWER_FROM_RANGE(tower.pos.getRangeTo(target), TOWER_POWER_ATTACK) * getTowerBoost(tower);
        shots.push({tower, dmg});
    }
    shots.sort((a, b) => b.dmg - a.dmg);
    let raw = 0;
    let fired = 0;
    for (let i = 0; i < shots.length; i++) {
        if (fired && appliedTowerDamage(target, raw) >= need) break;
        shots[i].tower.attack(target);
        raw += shots[i].dmg;
        fired++;
    }
    return fired;
}

function fireHealShots(towers, candidates) {
    const deficit = [];
    for (let i = 0; i < candidates.length; i++) {
        deficit.push(candidates[i].hitsMax - candidates[i].hits);
    }
    const healBase = typeof TOWER_POWER_HEAL === 'number' ? TOWER_POWER_HEAL : 100;
    let index = 0;
    for (let t = 0; t < towers.length; t++) {
        const tower = towers[t];
        if ((tower.store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        let guard = 0;
        while (deficit[index % deficit.length] <= 0 && guard < deficit.length) {
            index++;
            guard++;
        }
        if (guard >= deficit.length) break;
        const slot = index % deficit.length;
        const creep = candidates[slot];
        const range = tower.pos.getRangeTo(creep);
        const power = TOWER_POWER_FROM_RANGE(range, healBase) * getTowerBoost(tower);
        tower.heal(creep);
        deficit[slot] -= power;
        index++;
    }
}

function computeTowerDamageTo(target, towers) {
    let total = 0;
    for (const tower of towers) {
        if (tower.store[RESOURCE_ENERGY] < TOWER_ENERGY_COST) continue;
        const range = tower.pos.getRangeTo(target);
        total += TOWER_POWER_FROM_RANGE(range, TOWER_POWER_ATTACK) * getTowerBoost(tower);
    }
    return total;
}

function getTowerBoost(tower) {
    if (!tower.effects || !tower.effects.length) return 1;
    const op = tower.effects.find(e => e.effect === PWR_OPERATE_TOWER);
    if (!op || !op.level) return 1;
    return 1 + (POWER_INFO[PWR_OPERATE_TOWER].effect[op.level - 1] / 100);
}

function healPartMultiplier(partType, boost) {
    if (!boost || !BOOSTS[partType] || !BOOSTS[partType][boost]) return 1;
    return BOOSTS[partType][boost].heal;
}

const EMPTY_PROFILE = {
    attack: 0, ranged: 0, work: 0, claim: 0, heal: 0,
    offensive: false, boosted: false, healMelee: 0, healRanged: 0
};

function combatProfile(creep) {
    if (!creep) return EMPTY_PROFILE;
    if (creep._combatProfileTick === Game.time && creep._combatProfile) return creep._combatProfile;
    const profile = {
        attack: 0, ranged: 0, work: 0, claim: 0, heal: 0,
        offensive: false, boosted: false, healMelee: 0, healRanged: 0
    };
    const body = creep.body;
    if (body) {
        for (let i = 0; i < body.length; i++) {
            const part = body[i];
            if (!part || !part.hits) continue;
            if (part.boost) profile.boosted = true;
            const type = part.type;
            if (type === ATTACK) {
                profile.attack++;
                profile.offensive = true;
            } else if (type === RANGED_ATTACK) {
                profile.ranged++;
                profile.offensive = true;
            } else if (type === WORK) {
                profile.work++;
                profile.offensive = true;
            } else if (type === CLAIM) {
                profile.claim++;
                profile.offensive = true;
            } else if (type === HEAL) {
                profile.heal++;
                const mult = healPartMultiplier(HEAL, part.boost);
                profile.healMelee += HEAL_POWER * mult;
                profile.healRanged += RANGED_HEAL_POWER * mult;
            }
        }
    }
    creep._combatProfileTick = Game.time;
    creep._combatProfile = profile;
    return profile;
}

/**
 * Hits actually removed. Boosted parts soak damage at their ratio, front of
 * the body first; the rest of the hit is full damage. One XGHO2 TOUGH is not
 * a 0.3 multiplier on the whole creep.
 */
function damageAfterArmor(body, raw) {
    if (!body || raw <= 0) return raw > 0 ? raw : 0;
    let pending = raw;
    let soaked = 0;
    for (let i = 0; i < body.length && pending > 0; i++) {
        const part = body[i];
        if (!part || !part.hits) continue;
        let ratio = 1;
        const boosts = part.boost && BOOSTS[part.type] && BOOSTS[part.type][part.boost];
        if (boosts && boosts.damage) ratio = boosts.damage;
        const pool = part.hits / ratio;
        const used = pending < pool ? pending : pool;
        soaked += used * (1 - ratio);
        pending -= used;
    }
    return raw - Math.round(soaked);
}

function appliedTowerDamage(creep, raw) {
    const profile = combatProfile(creep);
    if (!profile.boosted || !creep.body) return raw;
    if (creep._armorRaw === raw && creep._armorTick === Game.time) return creep._armorApplied;
    const applied = damageAfterArmor(creep.body, raw);
    creep._armorRaw = raw;
    creep._armorTick = Game.time;
    creep._armorApplied = applied;
    return applied;
}

function computeNearbyAllyHeal(target, hostiles) {
    let total = 0;
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (hostile.id === target.id) continue;
        const range = hostile.pos.getRangeTo(target);
        if (range > 3) continue;
        const profile = combatProfile(hostile);
        total += range <= 1 ? profile.healMelee : profile.healRanged;
    }
    return total;
}

function updateDrainTracking(roomDrain, target, currentTime, expectProgress) {
    let ds = roomDrain[target.id];
    if (!ds) {
        ds = roomDrain[target.id] = {
            firstSeen: currentTime,
            shotsFired: 0,
            lastHits: target.hits,
            consecutiveNoProgress: 0
        };
    }
    ds.shotsFired++;
    if (expectProgress) {
        if (target.hits >= ds.lastHits) ds.consecutiveNoProgress++;
        else ds.consecutiveNoProgress = 0;
        if (ds.consecutiveNoProgress >= DRAIN_NO_PROGRESS_SHOTS) {
            // Kill-feasibility thought this was killable but HP did not drop
            // (healer joined, boost, moved). Stop treating it as a kill.
            ds.blacklistedUntil = currentTime + DRAIN_BLACKLIST_TICKS;
            ds.consecutiveNoProgress = 0;
        }
    }
    ds.lastHits = target.hits;
}

function cleanupDrainState(roomDrain, currentTime) {
    for (const id in roomDrain) {
        const ds = roomDrain[id];
        const expiry = Math.max(ds.blacklistedUntil || 0, ds.firstSeen + CREEP_LIFE_TIME);
        if (expiry < currentTime || !Game.getObjectById(id)) delete roomDrain[id];
    }
}

module.exports.structurePosMap = structurePosMap;
module.exports.structuresNearPos = structuresNearPos;
module.exports.combatProfile = combatProfile;
module.exports.noteIncomingDamage = noteIncomingDamage;
module.exports.damageAfterArmor = damageAfterArmor;
module.exports.shotMode = shotMode;
