/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

'use strict';

const {ENERGY_ACCRUAL_FLOOR, markTowersEngaged} = require('spawnFlow');

const towerCache = {};
const drainState = {};

const DRAIN_BLACKLIST_TICKS = 50;
const DRAIN_NO_PROGRESS_SHOTS = 4;
const COMBAT_BARRIER_RANGE = 8;
const TOWER_SAVE_RESERVE = 700;
// About to melee/dismantle — not "somewhere in the room". Border kites sit ~10
// tiles from structures; 5 is inside the seal envelope, outside the exit dance.
const STRUCTURE_THREAT_RANGE = 5;

// Tower repair is ~80 HP/energy at optimal and 20 at falloff — strictly worse than a
// WORK creep (~100 HP/energy). Only fire when a creep won't make it in time.
const CRITICAL_BARRIER_HP = 10000;
const CRITICAL_STRUCTURE_RATIO_COMBAT = 0.5;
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
    const towers = room.towers.filter(t => t.isActive());
    if (!towers.length) return;

    const currentTime = Game.time;
    const cacheKey = room.name;
    const hostiles = room.hostileCreeps;
    const hasHostiles = hostiles.length > 0;
    const energyInfo = room.energyInfo;
    const trend = (energyInfo && energyInfo.trend) || 0;
    const spareIncome = (energyInfo && energyInfo.spareIncome) || 0;
    const repairAllowed = spareIncome >= ENERGY_ACCRUAL_FLOOR && (
        room.energyState >= 3
        || (room.energyState >= 1 && trend >= 0)
    );

    const ratioThreshold = hasHostiles
        ? CRITICAL_STRUCTURE_RATIO_COMBAT
        : CRITICAL_STRUCTURE_RATIO_PEACE;

    if (!towerCache[cacheKey] || towerCache[cacheKey].tick !== currentTime) {
        const criticalStructures = [];
        const addCritical = (s) => {
            if (s && CRITICAL_STRUCTURE_TYPES.has(s.structureType) && s.hits < s.hitsMax * ratioThreshold) {
                criticalStructures.push(s);
            }
        };
        addCritical(room.storage);
        addCritical(room.terminal);
        addCritical(room.factory);
        addCritical(room.nuker);
        addCritical(room.powerSpawn);
        for (const s of room.spawns) addCritical(s);
        for (const s of room.towers) addCritical(s);
        for (const s of room.labs) addCritical(s);

        const combatBarriers = [];
        if (hasHostiles) {
            const seen = new Set();
            const barrierMap = structurePosMap(room.barriers || [], room, '_barrierPosMap');
            for (let h = 0; h < hostiles.length; h++) {
                const near = structuresNearPos(barrierMap, hostiles[h].pos, COMBAT_BARRIER_RANGE);
                for (let i = 0; i < near.length; i++) {
                    const b = near[i];
                    if (!b || seen.has(b.id)) continue;
                    if (!(b.hits < CRITICAL_BARRIER_HP)) continue;
                    seen.add(b.id);
                    combatBarriers.push(b);
                }
            }
        }

        const injuredFriendlies = room.friendlyCreeps.filter(c => c.hits < c.hitsMax);

        let dyingRamparts = [];
        const dyingInfra = [];
        let peaceRoads = [];
        let peaceScanTick;
        if (!hasHostiles) {
            const prev = towerCache[cacheKey];
            const peaceDue = !prev || prev.hasHostiles || !prev.peaceScanTick
                || prev.peaceScanTick + 10 <= currentTime;
            if (!peaceDue && prev) {
                dyingRamparts = prev.dyingRamparts || [];
                if (prev.dyingInfra) {
                    for (let i = 0; i < prev.dyingInfra.length; i++) dyingInfra.push(prev.dyingInfra[i]);
                }
                peaceRoads = prev.peaceRoads || [];
                peaceScanTick = prev.peaceScanTick;
            } else {
                const saveHits = typeof RAMPART_TOWER_SAVE_HITS === 'number' ? RAMPART_TOWER_SAVE_HITS : 1000;
                const claimed = wallerClaimedTargetIds(room);
                const ramparts = room.ramparts || [];
                for (let i = 0; i < ramparts.length; i++) {
                    const r = ramparts[i];
                    if (r && r.hits > 0 && r.hits < saveHits && !claimed.has(r.id)) dyingRamparts.push(r);
                }
                if (repairAllowed) {
                    const containers = room.containers || [];
                    for (let i = 0; i < containers.length; i++) {
                        const c = containers[i];
                        if (c && c.hits > 0 && c.hits < c.hitsMax * 0.2) dyingInfra.push(c);
                    }
                    let keep = null;
                    try {
                        keep = require('planGeomRoads').getOwnedRoadKeepSet(room);
                    } catch (e) { /* ignore */
                    }
                    const roads = room.roads || [];
                    for (let i = 0; i < roads.length; i++) {
                        const s = roads[i];
                        if (!s || s.hits <= 0) continue;
                        if (keep && !keep.has(s.pos.x + 'x' + s.pos.y)) continue;
                        const ratio = s.hits / s.hitsMax;
                        if (ratio < 0.2) dyingInfra.push(s);
                        else if (ratio < 0.5) peaceRoads.push(s);
                    }
                    peaceRoads.sort((a, b) => (a.hits / a.hitsMax) - (b.hits / b.hitsMax));
                }
                peaceScanTick = currentTime;
            }
        }

        dyingRamparts.sort((a, b) => a.hits - b.hits);
        dyingInfra.sort((a, b) => (a.hits / a.hitsMax) - (b.hits / b.hitsMax));
        combatBarriers.sort((a, b) => a.hits - b.hits);
        criticalStructures.sort((a, b) => (a.hits / a.hitsMax) - (b.hits / b.hitsMax));

        towerCache[cacheKey] = {
            tick: currentTime,
            hostiles,
            criticalStructures,
            combatBarriers,
            dyingRamparts,
            dyingInfra,
            peaceRoads,
            injuredFriendlies,
            hasHostiles,
            peaceScanTick
        };
    }

    const cache = towerCache[cacheKey];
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
                    ? fireKillShots(towers, pick.target)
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
            if (healCandidates.length) {
                let i = 0;
                for (const tower of towers) {
                    if (tower.store[RESOURCE_ENERGY] < TOWER_ENERGY_COST) continue;
                    tower.heal(healCandidates[i % healCandidates.length]);
                    i++;
                }
            }
        }
        if (currentTime % 200 === 0) cleanupDrainState(roomDrain, currentTime);
    } else {
        const dyingRamparts = cache.dyingRamparts || [];
        const dyingInfra = cache.dyingInfra || [];
        const towersCanSave = dyingRamparts.length && towers.some(t =>
            (t.store[RESOURCE_ENERGY] || 0) >= TOWER_SAVE_RESERVE);
        let repairCandidates;
        let minEnergy = TOWER_ENERGY_COST;
        if (towersCanSave) {
            repairCandidates = dyingRamparts;
            minEnergy = TOWER_SAVE_RESERVE;
        } else if (cache.combatBarriers.length) {
            repairCandidates = cache.combatBarriers;
        } else if (dyingInfra.length) {
            repairCandidates = dyingInfra;
        } else {
            repairCandidates = cache.criticalStructures;
        }
        if (!repairCandidates.length && repairAllowed) {
            repairCandidates = cache.peaceRoads || [];
        }

        if (repairCandidates.length) {
            // Round-robin to spread repairs — focus-firing 6 towers on one rampart wastes
            // throughput while other barriers continue dropping.
            let i = 0;
            for (const tower of towers) {
                if (tower.store[RESOURCE_ENERGY] < minEnergy) continue;
                tower.repair(repairCandidates[i % repairCandidates.length]);
                i++;
            }
        }
    }
};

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
        const f = friendlies[i];
        if (!f || f.pos.getRangeTo(hostile) > 3) continue;
        if (f.hasActiveBodyparts(ATTACK) || f.hasActiveBodyparts(RANGED_ATTACK)) {
            return true;
        }
    }
    return false;
}

function isInvader(hostile) {
    const owner = hostile.owner && hostile.owner.username;
    return owner === 'Invader';
}

function hasOffensiveParts(hostile) {
    return !!(hostile.hasActiveBodyparts(ATTACK)
        || hostile.hasActiveBodyparts(RANGED_ATTACK)
        || hostile.hasActiveBodyparts(WORK)
        || hostile.hasActiveBodyparts(CLAIM));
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
function isStructureThreat(hostile, room) {
    if (!hasOffensiveParts(hostile)) return false;
    if (hostile.hasActiveBodyparts(CLAIM) && room.controller
        && hostile.pos.getRangeTo(room.controller) <= 1) {
        return true;
    }
    if (nearAnchors(hostile, room, STRUCTURE_THREAT_RANGE)) return true;
    const barrierMap = structurePosMap(room.barriers || [], room, '_barrierPosMap');
    return structuresNearPos(barrierMap, hostile.pos, STRUCTURE_THREAT_RANGE).length > 0;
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
    let bestDefend = null;
    let bestDefendScore = -Infinity;

    for (const hostile of hostiles) {
        const ds = roomDrain[hostile.id];
        const blacklisted = !!(ds && ds.blacklistedUntil > currentTime);

        const rawDamage = computeTowerDamageTo(hostile, towers);
        const toughMult = computeToughMultiplier(hostile);
        const effectiveDamage = rawDamage * toughMult;
        const totalHeal = computeHealCapacity(hostile) + computeNearbyAllyHeal(hostile, hostiles);
        const net = effectiveDamage - totalHeal;
        const killThisTick = !blacklisted && effectiveDamage >= hostile.hits;
        const structureThreat = isStructureThreat(hostile, room);
        const cover = armedFriendlyNear(hostile, friendlies);
        const invader = isInvader(hostile);

        // Player kites: unboosted 50-parts at the border, 10 tiles from the base,
        // duck out before they die. net>0 is not a kill if they leave this tick.
        // Only spend energy on a finish-this-tick, structure contact, a friendly
        // already in the fight, or invaders who walk in and stay.
        if (!killThisTick && !structureThreat && !cover && !invader) continue;

        let score = net;
        if (killThisTick) score += 20000;
        if (structureThreat) {
            if (hostile.hasActiveBodyparts(WORK)) score += 8000;
            else if (hostile.hasActiveBodyparts(ATTACK) || hostile.hasActiveBodyparts(RANGED_ATTACK)) score += 6000;
            else if (hostile.hasActiveBodyparts(CLAIM)) score += 4000;
        }
        if (cover) score += 2500;
        if (hostile.hasActiveBodyparts(HEAL)) score += 1000;
        score += (1 - hostile.hits / hostile.hitsMax) * 500;

        if (killThisTick && score > bestKillScore) {
            bestKillScore = score;
            bestKill = hostile;
        }

        if (blacklisted && !hostile.hasActiveBodyparts(HEAL)) continue;
        const defend = structureThreat || cover || (invader && !killThisTick);
        if (defend && !(storageLow && net < rawDamage * 0.25 && !structureThreat) && score > bestDefendScore) {
            bestDefendScore = score;
            bestDefend = hostile;
        }
    }

    if (bestKill) return {target: bestKill, expectProgress: true, mode: 'kill'};
    if (bestDefend) return {target: bestDefend, expectProgress: false, mode: 'defend'};
    return null;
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

/** Closest/hardest towers first, stop once this tick's damage would finish them. */
function fireKillShots(towers, target) {
    const toughMult = computeToughMultiplier(target);
    const need = toughMult > 0 ? target.hits / toughMult : target.hits;
    const shots = [];
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        const dmg = TOWER_POWER_FROM_RANGE(tower.pos.getRangeTo(target), TOWER_POWER_ATTACK) * getTowerBoost(tower);
        shots.push({tower, dmg});
    }
    shots.sort((a, b) => b.dmg - a.dmg);
    let acc = 0;
    let fired = 0;
    for (let i = 0; i < shots.length; i++) {
        if (fired && acc >= need) break;
        shots[i].tower.attack(target);
        acc += shots[i].dmg;
        fired++;
    }
    return fired;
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

function computeToughMultiplier(creep) {
    // Damage hits TOUGH first; once the front TOUGH dies, the next absorbs.
    // Use the most-protective alive TOUGH as the worst-case (conservative) multiplier.
    if (creep._toughMultTick === Game.time) return creep._toughMult;
    if (!creep.body) {
        creep._toughMultTick = Game.time;
        return creep._toughMult = 1;
    }
    let mult = 1;
    for (const part of creep.body) {
        if (part.type !== TOUGH || part.hits === 0) continue;
        const boost = part.boost && BOOSTS[TOUGH] && BOOSTS[TOUGH][part.boost]
            ? BOOSTS[TOUGH][part.boost].damage
            : 1;
        if (boost < mult) mult = boost;
    }
    creep._toughMultTick = Game.time;
    return creep._toughMult = mult;
}

function healPartMultiplier(partType, boost) {
    if (!boost || !BOOSTS[partType] || !BOOSTS[partType][boost]) return 1;
    return BOOSTS[partType][boost].heal;
}

function healPartsPower(creep) {
    if (creep._healPowerTick === Game.time) return creep._healPower;
    let melee = 0;
    let ranged = 0;
    const body = creep.body;
    if (!body) {
        creep._healPowerTick = Game.time;
        return creep._healPower = {melee: 0, ranged: 0};
    }
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (part.type !== HEAL || part.hits === 0) continue;
        const mult = healPartMultiplier(HEAL, part.boost);
        melee += HEAL_POWER * mult;
        ranged += RANGED_HEAL_POWER * mult;
    }
    creep._healPowerTick = Game.time;
    return creep._healPower = {melee, ranged};
}

function computeHealCapacity(creep) {
    // Self-heal is always the melee action.
    return healPartsPower(creep).melee;
}

function computeNearbyAllyHeal(target, hostiles) {
    let total = 0;
    for (const h of hostiles) {
        if (h.id === target.id) continue;
        const range = h.pos.getRangeTo(target);
        if (range > 3) continue;
        const power = healPartsPower(h);
        total += range <= 1 ? power.melee : power.ranged;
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
