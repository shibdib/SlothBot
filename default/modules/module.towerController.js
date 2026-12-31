/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

'use strict';

const {ENERGY_ACCRUAL_FLOOR, markTowersEngaged} = require('spawnFlow');
const {readThreat} = require('module.threatDecay');

const towerCache = {};
const drainState = {};
// Tower shots and heals that returned OK since the last telemetry read, per room name.
// module.grafana reads and clears this on its write tick.
const towerActionCounts = Object.create(null);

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
    // Hostiles are checked every tick. A room that just cleared stays out of
    // the peace repair scan until the threat line reaches 0, so towers do not
    // start repairing and then drop it when the same creep steps back in.
    // Heals still run. A new hostile skips this block and uses the attack path.
    if (!hasHostiles && !nukeSoon && decayedThreat(room, currentTime) > 0) {
        const healTowers = activeTowers(room);
        if (!healTowers.length || !towerCanFire(healTowers)) return;
        const injured = collectInjured(room.friendlyCreeps);
        if (injured.length) {
            const healCandidates = selectHealCandidates(injured, false);
            if (healCandidates.length) fireHealShots(healTowers, healCandidates);
        }
        return;
    }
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
        const attackAllowed = cache.hasHostiles && !ownSafeModeActive(room);
        // An injured combat creep gets one reserved tower to heal it. The tower is
        // chosen before targeting, so the attack choice never spends it. Needs a
        // second energized tower to attack with. One targeting pass per tick.
        let healTower = null;
        let healTargets = null;
        let attackTowers = towers;
        if (attackAllowed) {
            noteEdgeDancers(room, cache.hostiles);
            noteHealerFocus(room, cache.hostiles);
            const emergency = cache.injuredFriendlies.length
                ? combatFriendlies(selectHealCandidates(cache.injuredFriendlies, true))
                : [];
            if (emergency.length && countEnergized(towers) > 1) {
                healTower = pickHealTower(towers, emergency[0]);
                if (healTower) {
                    healTargets = emergency;
                    attackTowers = towers.filter(t => t !== healTower);
                }
            }
        }
        if (attackAllowed && attackTowers.length) {
            const pick = findBestTarget(room, attackTowers, cache.hostiles, roomDrain, room.friendlyCreeps);
            if (pick && pick.target) {
                const baited = pick.mode !== 'kill' && maybeBait(room, attackTowers, pick);
                if (baited) {
                    attacked = true;
                    room._towersEngaged = true;
                    markTowersEngaged(room.name);
                } else {
                    updateDrainTracking(roomDrain, pick.target, currentTime, pick.expectProgress);
                    const fired = pick.mode === 'kill'
                        ? fireKillShots(attackTowers, pick.target, pick.heal, pick.ally)
                        : fireAllShots(attackTowers, pick.target);
                    if (fired) {
                        attacked = true;
                        room._towersEngaged = true;
                        markTowersEngaged(room.name);
                    }
                }
            }
        }

        // Heal beats repair, but not attack. While hostiles are in the room, topping a
        // combat creep to full is how invader pairs live — the friendly cannot break
        // their heal and the towers are not shooting. Emergency-only in combat.
        if (healTower && attacked) {
            fireHealShots([healTower], healTargets);
        } else if (!attacked && cache.injuredFriendlies.length) {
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
    // Each eligible tower takes the nearest target no other tower has claimed this
    // tick, so towers do not focus-fire one rampart while others keep dropping.
    const claimed = new Set();
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) < repair.minEnergy) continue;
        const target = nearestRepairTarget(tower, repair.list, claimed);
        if (!target) continue;
        claimed.add(target);
        recordTowerAction(tower, tower.repair(target));
    }
};

function noteIncomingDamage(roomName) {
    const cache = towerCache[roomName];
    if (cache) cache.peaceIdleUntil = 0;
}

/**
 * True unless the engine rejected the action. Screeps error codes are negative
 * and OK is 0, so this does not need the OK global.
 */
function shotAccepted(code) {
    return !(code < 0);
}

/** Counts a tower action only when the engine accepted it. */
function recordTowerAction(tower, code) {
    if (!shotAccepted(code) || !tower || !tower.room) return;
    const name = tower.room.name;
    towerActionCounts[name] = (towerActionCounts[name] || 0) + 1;
}

function takeTowerActions(roomName) {
    const n = towerActionCounts[roomName] || 0;
    // Always clear the slot, including an explicit zero, so reads are read-and-clear.
    delete towerActionCounts[roomName];
    return n;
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

function decayedThreat(room, now) {
    if (!room || typeof INTEL === 'undefined' || !INTEL) return 0;
    return readThreat(INTEL[room.name], now);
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

/**
 * Nearest target in the list that no other tower has claimed this tick. If every
 * target is already claimed, fall back to the nearest overall.
 */
function nearestRepairTarget(tower, list, claimed) {
    let best = null;
    let bestRange = Infinity;
    let fallback = null;
    let fallbackRange = Infinity;
    for (let i = 0; i < list.length; i++) {
        const target = list[i];
        if (!target || !target.pos) continue;
        const range = tower.pos.getRangeTo(target);
        if (range < fallbackRange) {
            fallbackRange = range;
            fallback = target;
        }
        if (!claimed.has(target) && range < bestRange) {
            bestRange = range;
            best = target;
        }
    }
    return best || fallback;
}

function countEnergized(towers) {
    let n = 0;
    for (let i = 0; i < towers.length; i++) {
        if ((towers[i].store[RESOURCE_ENERGY] || 0) >= TOWER_ENERGY_COST) n++;
    }
    return n;
}

/** Tower with the shortest range to the target that still has energy for a heal. */
function pickHealTower(towers, target) {
    let best = null;
    let bestRange = Infinity;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        const range = tower.pos.getRangeTo(target);
        if (range < bestRange) {
            bestRange = range;
            best = tower;
        }
    }
    return best;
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

/** Attack/ranged friendlies only. Haulers and other civilians never set cover or damage. */
function combatFriendlies(friendlies) {
    const out = [];
    if (!friendlies) return out;
    for (let i = 0; i < friendlies.length; i++) {
        const friendly = friendlies[i];
        if (!friendly || !friendly.pos) continue;
        const profile = combatProfile(friendly);
        if (profile.attack || profile.ranged) out.push(friendly);
    }
    return out;
}

/** Melee in range 1 and ranged in range 3. One pass: cover flag plus damage. */
function friendlyFight(hostile, friendlies) {
    let cover = false;
    let damage = 0;
    if (!friendlies || !friendlies.length || !hostile || !hostile.pos) return {cover, damage};
    for (let i = 0; i < friendlies.length; i++) {
        const friendly = friendlies[i];
        if (!friendly || !friendly.pos) continue;
        const range = friendly.pos.getRangeTo(hostile);
        if (range > 3) continue;
        const profile = combatProfile(friendly);
        if (profile.attack || profile.ranged) cover = true;
        if (range <= 1 && profile.attackPower) damage += profile.attackPower;
        if (profile.rangedPower) damage += profile.rangedPower;
    }
    return {cover, damage};
}

function isInvader(hostile) {
    const owner = hostile.owner && hostile.owner.username;
    return owner === 'Invader';
}

function nearAnchors(hostile, room, range) {
    const pos = hostile && hostile.pos;
    if (!pos) return false;
    // isStructureThreat asks range 5, then isInContact asks 1. A miss at 5
    // is a miss at 1; do not walk labs/spawns/towers twice for a border kite.
    if (hostile._anchorMissTick === Game.time && hostile._anchorMiss >= range) return false;
    const check = (s) => s && pos.getRangeTo(s) <= range;
    let hit = !!(check(room.storage) || check(room.terminal) || check(room.factory)
        || check(room.nuker) || check(room.powerSpawn) || check(room.controller));
    if (!hit) {
        const lists = [room.spawns, room.towers, room.labs];
        for (let l = 0; l < lists.length && !hit; l++) {
            const list = lists[l];
            if (!list) continue;
            for (let i = 0; i < list.length; i++) {
                if (check(list[i])) {
                    hit = true;
                    break;
                }
            }
        }
    }
    if (!hit) {
        hit = structuresNearPos(structurePosMap(room.extensions || [], room, '_extensionPosMap'), pos, range).length > 0;
    }
    if (!hit) {
        hostile._anchorMissTick = Game.time;
        hostile._anchorMiss = range;
    }
    return hit;
}

/**
 * Our own structures worth defending: everything we own in the room, extensions
 * included. Cached per tick like the other position maps.
 */
function ownedStructureMap(room) {
    const tickKey = '_ownedPosMapTick';
    if (room[tickKey] === Game.time && room._ownedPosMap) return room._ownedPosMap;
    const list = [];
    const all = room.structures || [];
    for (let i = 0; i < all.length; i++) {
        const s = all[i];
        if (s && s.my) list.push(s);
    }
    const extensions = room.extensions || [];
    for (let i = 0; i < extensions.length; i++) {
        if (extensions[i] && extensions[i].my) list.push(extensions[i]);
    }
    return structurePosMap(list, room, '_ownedPosMap');
}

/** WORK/ATTACK/RANGED/CLAIM about to hit the base. Idle border kites are not this. */
function isStructureThreat(hostile, room, profile) {
    if (!profile.offensive) return false;
    if (profile.claim && room.controller && hostile.pos.getRangeTo(room.controller) <= 1) return true;
    if (nearAnchors(hostile, room, STRUCTURE_THREAT_RANGE)) return true;
    if (structuresNearPos(ownedStructureMap(room), hostile.pos, STRUCTURE_THREAT_RANGE).length > 0) return true;
    const barrierMap = structurePosMap(room.barriers || [], room, '_barrierPosMap');
    return structuresNearPos(barrierMap, hostile.pos, STRUCTURE_THREAT_RANGE).length > 0;
}

/** Melee, dismantle, or claim range. Ranged poke from 2–5 is not contact. */
function isInContact(hostile, room, profile) {
    if (!profile.offensive) return false;
    if (profile.claim && room.controller && hostile.pos.getRangeTo(room.controller) <= CONTACT_RANGE) return true;
    if (nearAnchors(hostile, room, CONTACT_RANGE)) return true;
    // Extensions and other owned structures are not anchors or barriers, but
    // a creep dismantling one at range 1 is in contact with the base. Without
    // this, an out-healed hostile on an extension is ignored by shotMode.
    if (structuresNearPos(ownedStructureMap(room), hostile.pos, CONTACT_RANGE).length > 0) return true;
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

// Overmind sporeCrawler: a creep that leaves and re-enters on the border is
// a drain. 25 ticks matches that occupancy window. Three entries (two exits)
// marks them. The exit tile is range 0; one tile in is still the dance.
// Deeper than that is inside the room.
const EDGE_WINDOW = 25;
const EDGE_REENTRIES = 3;
const EDGE_BAND = 1;
const EDGE_MASK = (1 << EDGE_WINDOW) - 1;
const EDGE_SAVE_EVERY = 20;

function rangeToEdge(pos) {
    if (!pos) return 99;
    const x = pos.x < 49 - pos.x ? pos.x : 49 - pos.x;
    const y = pos.y < 49 - pos.y ? pos.y : 49 - pos.y;
    return x < y ? x : y;
}

function edgeHeap(room) {
    if (room && typeof global.roomHeap === 'function') return global.roomHeap(room.name);
    if (!room._edgeHeap) room._edgeHeap = {};
    return room._edgeHeap;
}

function popcount(bits) {
    let n = 0;
    let v = bits >>> 0;
    while (v) {
        n++;
        v &= v - 1;
    }
    return n;
}

function reentryCount(bits) {
    let count = 0;
    let prev = 0;
    for (let i = EDGE_WINDOW - 1; i >= 0; i--) {
        const on = (bits >>> i) & 1;
        if (on && !prev) count++;
        prev = on;
    }
    return count;
}

function liveEdgeDancer(rec, now) {
    if (!rec || !rec.bits || now - rec.last > EDGE_WINDOW) return false;
    if (reentryCount(rec.bits) < EDGE_REENTRIES) return false;
    const presence = popcount(rec.bits);
    return presence > 0 && popcount(rec.edgeBits) * 2 >= presence;
}

function refreshDancing(rec, now) {
    const live = liveEdgeDancer(rec, now);
    if (live) rec.dancer = now;
    rec.dancing = !!(live || (rec.dancer && now - rec.dancer <= EDGE_WINDOW));
}

function edgeBook(room, now) {
    const heap = edgeHeap(room);
    if (heap._edge) return heap._edge;
    const book = heap._edge = {ids: Object.create(null), saved: '', wrote: 0};
    const mem = room.memory;
    if (mem && mem._ed && mem._edT != null && now - mem._edT <= EDGE_WINDOW) {
        const parts = String(mem._ed).split(',');
        for (let i = 0; i < parts.length; i++) {
            const id = parts[i];
            if (!id) continue;
            book.ids[id] = {bits: 0, edgeBits: 0, last: mem._edT, dancer: mem._edT, dancing: true, seen: 0};
        }
        book.saved = String(mem._ed);
        book.wrote = mem._edT;
    } else if (mem && mem._ed) {
        delete mem._ed;
        delete mem._edT;
    }
    return book;
}

function persistEdge(room, book, now) {
    const mem = room.memory;
    if (!mem) return;
    const ids = [];
    const map = book.ids;
    for (const id in map) {
        if (map[id].dancing) ids.push(id);
    }
    if (ids.length > 1) ids.sort();
    const packed = ids.join(',');
    if (!packed && !book.saved && !mem._ed) return;
    if (packed === book.saved && (!packed || now - book.wrote < EDGE_SAVE_EVERY)) return;
    book.saved = packed;
    book.wrote = now;
    if (packed) {
        mem._ed = packed;
        mem._edT = now;
    } else {
        delete mem._ed;
        delete mem._edT;
    }
}

/**
 * Bitmask per hostile: bit 0 is this tick, bit n is n ticks ago. A gap is a
 * re-entry. Confirmed dancers are a short id list in room.memory._ed so a
 * global reset does not relearn them. The bitmask stays on the room heap.
 */
function noteEdgeDancers(room, hostiles) {
    if (!room || !hostiles || !hostiles.length) return;
    const now = Game.time;
    const book = edgeBook(room, now);
    const map = book.ids;
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.id || !hostile.pos) continue;
        const onEdge = rangeToEdge(hostile.pos) <= EDGE_BAND;
        let rec = map[hostile.id];
        if (!rec) {
            rec = map[hostile.id] = {bits: 0, edgeBits: 0, last: 0, dancer: 0, dancing: false, seen: 0};
        }
        if (rec.last !== now) {
            const shift = rec.last ? now - rec.last : EDGE_WINDOW;
            if (shift > 0) {
                const keep = shift >= EDGE_WINDOW ? 0 : ((rec.bits << shift) & EDGE_MASK);
                const keepEdge = shift >= EDGE_WINDOW ? 0 : ((rec.edgeBits << shift) & EDGE_MASK);
                rec.bits = keep | 1;
                rec.edgeBits = keepEdge | (onEdge ? 1 : 0);
                rec.last = now;
                refreshDancing(rec, now);
            }
        }
        rec.seen = now;
    }
    const dead = [];
    for (const id in map) {
        const rec = map[id];
        if (rec.seen !== now && now - rec.last > EDGE_WINDOW) dead.push(id);
    }
    for (let i = 0; i < dead.length; i++) delete map[dead[i]];
    persistEdge(room, book, now);
}

function isEdgeDancing(room, id) {
    if (!room || !id) return false;
    const book = edgeHeap(room)._edge;
    const rec = book && book.ids && book.ids[id];
    return !!(rec && rec.dancing);
}

/** On a rampart or next to one, or on our buildings. Not a road at the exit. */
function onStructure(hostile, room) {
    if (!hostile || !hostile.pos) return false;
    if (nearAnchors(hostile, room, CONTACT_RANGE)) return true;
    if (structuresNearPos(ownedStructureMap(room), hostile.pos, CONTACT_RANGE).length > 0) return true;
    const barrierMap = structurePosMap(room.barriers || [], room, '_barrierPosMap');
    return structuresNearPos(barrierMap, hostile.pos, CONTACT_RANGE).length > 0;
}

const SCORE_NOISE = 0.1;
const BAIT_ENERGY = 650;
const BAIT_TICKS = 4;
const BAIT_COOLDOWN_MIN = 20;
const BAIT_COOLDOWN_SPAN = 40;
const HEAL_FOCUS_BONUS = 3500;
const HEAL_FOCUS_MIN = 0.75;
const HEAL_EVENT = typeof EVENT_HEAL === 'number' ? EVENT_HEAL : 6;
const HEAL_MELEE = typeof EVENT_HEAL_TYPE_MELEE === 'number' ? EVENT_HEAL_TYPE_MELEE : 1;

function focusBook(room) {
    const heap = edgeHeap(room);
    if (!heap._focus) heap._focus = {};
    return heap._focus;
}

function healFocusTable() {
    if (typeof Memory === 'undefined' || !Memory) return null;
    if (!Memory._hf) Memory._hf = {};
    return Memory._hf;
}

function healsOthersFirst(username) {
    if (!username) return false;
    const table = (typeof Memory !== 'undefined' && Memory && Memory._hf) || null;
    if (!table) return false;
    return table[username] >= HEAL_FOCUS_MIN;
}

function hostileNeighbors(hostile, hostiles) {
    let n = 0;
    for (let i = 0; i < hostiles.length; i++) {
        const other = hostiles[i];
        if (!other || other.id === hostile.id || !other.pos) continue;
        if (other.pos.getRangeTo(hostile) <= 3) n++;
    }
    return n;
}

/**
 * Melee heals from a player healer. A full healer that tops someone else,
 * with another hostile in range, is marked as healing others first. A hurt
 * healer that heals itself instead pulls the score the other way. Invaders
 * are not stored. The table is one number per username.
 */
function noteHealerFocus(room, hostiles) {
    if (!room || !hostiles || hostiles.length < 2) return;
    const byId = Object.create(null);
    let learn = false;
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        if (!hostile || !hostile.id) continue;
        byId[hostile.id] = hostile;
        if (!combatProfile(hostile).heal) continue;
        const name = hostile.owner && hostile.owner.username;
        if (!name || name === 'Invader' || name === 'Source Keeper') continue;
        learn = true;
    }
    if (!learn || typeof room.getEventLog !== 'function') return;
    const book = focusBook(room);
    const prevHits = book.seenHits || {};
    const events = room.getEventLog() || [];
    const saw = Object.create(null);
    for (let i = 0; i < events.length; i++) {
        const event = events[i];
        if (!event || event.event !== HEAL_EVENT || !event.data) continue;
        if (event.data.healType != null && event.data.healType !== HEAL_MELEE) continue;
        const src = byId[event.objectId];
        if (!src) continue;
        const name = src.owner && src.owner.username;
        if (!name || name === 'Invader' || name === 'Source Keeper') continue;
        const dst = event.data.targetId;
        const prev = prevHits[src.id];
        const full = prev == null ? src.hits === src.hitsMax : prev >= src.hitsMax;
        if (dst && dst !== src.id && full) saw[name] = 1;
        else if (dst === src.id && prev != null && prev < src.hitsMax && saw[name] !== 1) saw[name] = 0;
    }
    const nextHits = Object.create(null);
    for (let i = 0; i < hostiles.length; i++) {
        if (hostiles[i] && hostiles[i].id) nextHits[hostiles[i].id] = hostiles[i].hits;
    }
    book.seenHits = nextHits;
    const table = healFocusTable();
    if (!table) return;
    for (const name in saw) {
        const prevScore = typeof table[name] === 'number' ? table[name] : 0.5;
        table[name] = Math.round((prevScore * 0.8 + saw[name] * 0.2) * 100) / 100;
    }
    let count = 0;
    let oldest = null;
    for (const name in table) {
        count++;
        if (!oldest) oldest = name;
    }
    if (count > 24 && oldest) delete table[oldest];
}

/**
 * A few ticks of split fire from towers above 650 energy, then a normal
 * focus again. Opens only when the current target is not losing hits, and
 * never when a kill shot is available (the caller checks the mode).
 */
function maybeBait(room, towers, pick) {
    if (!pick || pick.mode === 'kill' || !towers || towers.length < 2) return 0;
    const eligible = pick.eligible;
    if (!eligible || eligible.length < 2) return 0;
    let ready = 0;
    for (let i = 0; i < towers.length; i++) {
        if ((towers[i].store[RESOURCE_ENERGY] || 0) > BAIT_ENERGY) ready++;
    }
    if (!ready) return 0;
    const book = focusBook(room);
    const now = Game.time;
    const previous = book.previous;
    const target = pick.target;
    if (book.baitUntil && now <= book.baitUntil) return fireBait(towers, eligible, book.baitSplit);
    if (book.baitNext == null) {
        book.baitNext = now + BAIT_COOLDOWN_MIN + Math.floor(Math.random() * BAIT_COOLDOWN_SPAN);
        return 0;
    }
    if (now < book.baitNext) return 0;
    if (previous && target && previous.id === target.id && target.hits < previous.hits) {
        book.baitNext = now + 15;
        return 0;
    }
    book.baitSplit = book.baitSplit ? 0 : 1;
    book.baitUntil = now + BAIT_TICKS - 1;
    book.baitNext = book.baitUntil + BAIT_COOLDOWN_MIN + Math.floor(Math.random() * BAIT_COOLDOWN_SPAN);
    return fireBait(towers, eligible, book.baitSplit);
}

function fireBait(towers, eligible, split) {
    let fired = 0;
    const shared = Game.time % eligible.length;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) <= BAIT_ENERGY) continue;
        const idx = split ? (i % eligible.length) : shared;
        const code = tower.attack(eligible[idx]);
        recordTowerAction(tower, code);
        if (shotAccepted(code)) fired++;
    }
    return fired;
}

function findBestTarget(room, towers, hostiles, roomDrain, friendlies) {
    const currentTime = Game.time;
    const storageLow = !room.energyState;
    const book = focusBook(room);
    const previous = book.focus || null;
    const several = hostiles.length > 1;

    let bestKill = null;
    let bestKillScore = -Infinity;
    let bestKillHeal = 0;
    let bestKillAlly = 0;
    let bestDefend = null;
    let bestDefendScore = -Infinity;
    let bestDefendNet = 0;
    const eligible = [];
    const defendById = Object.create(null);
    const fighters = combatFriendlies(friendlies);

    for (let n = 0; n < hostiles.length; n++) {
        const hostile = hostiles[n];
        const profile = combatProfile(hostile);
        const ds = roomDrain[hostile.id];
        const blacklisted = !!(ds && ds.blacklistedUntil > currentTime);

        const fight = friendlyFight(hostile, fighters);
        const towerRaw = computeTowerDamageTo(hostile, towers);
        const rawDamage = towerRaw + fight.damage;
        const applied = appliedTowerDamage(hostile, rawDamage);
        const totalHeal = profile.healMelee + computeNearbyAllyHeal(hostile, hostiles);
        const net = applied - totalHeal;
        // Engine applies _damageToApply, then _healToApply, then checks death.
        // A healer saves a creep whenever applied damage < hits + heal.
        const killThisTick = !blacklisted && applied >= hostile.hits + totalHeal;
        const structureThreat = isStructureThreat(hostile, room, profile);
        // Only an offensive creep near a core anchor (spawn, tower, lab,
        // storage, extension, ...) overrides the out-healed rule. Barriers
        // and remote owned structures do not: a healer-tank parked outside
        // the perimeter would otherwise drain tower energy forever.
        const coreThreat = profile.offensive && nearAnchors(hostile, room, STRUCTURE_THREAT_RANGE);
        const contact = isInContact(hostile, room, profile);
        const cover = fight.cover;
        const invader = isInvader(hostile);
        const edgeDist = rangeToEdge(hostile.pos);
        // Border creeps that keep stepping out soak a shot and heal off-screen.
        // A shot on the exit tile misses if they leave. Deeper than the edge
        // strip, or standing on our buildings, uses the normal rules.
        let killBeforeLeave = false;
        if (edgeDist <= EDGE_BAND && isEdgeDancing(room, hostile.id) && !onStructure(hostile, room)) {
            const netPerTick = applied - totalHeal;
            killBeforeLeave = netPerTick > 0 && netPerTick * edgeDist >= (hostile.hits || 0);
            if (!killBeforeLeave) continue;
        }
        const mode = shotMode({
            kill: killThisTick,
            blacklisted,
            contact,
            structureThreat: coreThreat,
            cover,
            invader,
            net
        }) || (killBeforeLeave ? (killThisTick ? 'kill' : 'defend') : null);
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
        const owner = hostile.owner && hostile.owner.username;
        if (profile.heal && hostile.hits === hostile.hitsMax && healsOthersFirst(owner)
            && hostileNeighbors(hostile, hostiles) >= 1) {
            score += HEAL_FOCUS_BONUS;
        }
        // ±10% so two equal targets do not always resolve the same way.
        // Kill scores stay exact: a lethal volley is never noised out.
        if (!killThisTick && several) score *= (1 - SCORE_NOISE) + Math.random() * (SCORE_NOISE * 2);

        eligible.push(hostile);
        if (mode === 'kill' && score > bestKillScore) {
            bestKillScore = score;
            bestKill = hostile;
            bestKillHeal = totalHeal;
            bestKillAlly = fight.damage;
        }

        const defend = mode === 'defend';
        if (defend && !(storageLow && net < rawDamage * 0.25 && !structureThreat)) {
            defendById[hostile.id] = {hostile, score, net};
            if (score > bestDefendScore) {
                bestDefendScore = score;
                bestDefend = hostile;
                bestDefendNet = net;
            }
        }
    }

    // Keep a target whose hits are falling unless something else is clearly
    // better. A kill shot skips this and is returned below. The short window
    // also stays open while the room threat is still decaying, so a hostile
    // that steps out and back does not get a fresh coin flip.
    const focusHeld = previous && (previous.until >= currentTime || decayedThreat(room, currentTime) > 0);
    if (!bestKill && focusHeld && defendById[previous.id]) {
        const sticky = defendById[previous.id];
        if (sticky.hostile.hits < previous.hits && (!bestDefend || bestDefendScore < sticky.score * 1.25)) {
            bestDefend = sticky.hostile;
            bestDefendScore = sticky.score;
            bestDefendNet = sticky.net;
        }
    }

    let chosen = null;
    if (bestKill) {
        chosen = {target: bestKill, expectProgress: true, mode: 'kill', heal: bestKillHeal, ally: bestKillAlly, eligible};
    } else if (bestDefend) {
        chosen = {target: bestDefend, expectProgress: bestDefendNet > 0, mode: 'defend', heal: 0, ally: 0, eligible};
    }
    book.previous = previous;
    if (chosen) {
        book.focus = {
            id: chosen.target.id,
            hits: chosen.target.hits,
            until: currentTime + (chosen.mode === 'kill' ? 0 : 10),
        };
    }
    return chosen;
}

/**
 * Shoot when the volley kills, the creep is touching a structure, a friendly
 * is already in the fight, or tower damage beats the heal pool. An out-healed
 * border tank with nobody on it is a drain.
 */
function shotMode(state) {
    if (state.blacklisted && !state.contact) return null;
    // Edge dancers are dropped before this runs. A player standing in the
    // room is shot when the volley beats their heal, same as an invader.
    // An out-healed creep that is not on a structure and not in a fight is
    // still a drain. A structure threat here is an offensive creep inside
    // the base (within STRUCTURE_THREAT_RANGE of a core anchor, not merely
    // a barrier or remote structure), so towers engage it even when its
    // heal pool outmatches the volley and no friendly is in cover range
    // yet; waiting for contact lets it dismantle or reach the core unshot.
    if (!state.kill && !(state.net > 0) && !state.contact && !state.cover && !state.structureThreat) return null;
    return state.kill ? 'kill' : 'defend';
}

function fireAllShots(towers, target) {
    let fired = 0;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        const code = tower.attack(target);
        recordTowerAction(tower, code);
        if (shotAccepted(code)) fired++;
    }
    return fired;
}

/** Hardest towers first. Stop once tower plus friendly damage still kills after heals. */
function fireKillShots(towers, target, heal, allyRaw) {
    const need = (target.hits || 0) + (heal || 0);
    const ally = allyRaw > 0 ? allyRaw : 0;
    if (ally && appliedTowerDamage(target, ally) >= need) return 0;
    const shots = [];
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if ((tower.store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        const dmg = TOWER_POWER_FROM_RANGE(tower.pos.getRangeTo(target), TOWER_POWER_ATTACK) * getTowerBoost(tower);
        shots.push({tower, dmg});
    }
    shots.sort((a, b) => b.dmg - a.dmg);
    let raw = ally;
    let fired = 0;
    for (let i = 0; i < shots.length; i++) {
        if (fired && appliedTowerDamage(target, raw) >= need) break;
        const code = shots[i].tower.attack(target);
        recordTowerAction(shots[i].tower, code);
        if (!shotAccepted(code)) continue;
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
        recordTowerAction(tower, tower.heal(creep));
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

/** Best shot each live tower can land on the current threats. One volley, not per creep. */
function towerVolleyPower(towers, targets) {
    if (!towers || !towers.length || !targets || !targets.length) return 0;
    let total = 0;
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if (!tower || !tower.pos || (tower.store[RESOURCE_ENERGY] || 0) < TOWER_ENERGY_COST) continue;
        if (tower.isActive && !tower.isActive()) continue;
        const boost = getTowerBoost(tower);
        let best = 0;
        for (let n = 0; n < targets.length; n++) {
            const target = targets[n];
            if (!target) continue;
            const range = tower.pos.getRangeTo(target.pos || target);
            const dmg = TOWER_POWER_FROM_RANGE(range, TOWER_POWER_ATTACK) * boost;
            if (dmg > best) best = dmg;
        }
        total += best;
    }
    return total;
}

function getTowerBoost(tower) {
    if (!tower) return 1;
    if (tower._boostTick === Game.time && tower._boost != null) return tower._boost;
    let boost = 1;
    if (tower.effects && tower.effects.length) {
        const op = tower.effects.find(e => e.effect === PWR_OPERATE_TOWER);
        if (op && op.level) boost = 1 + (POWER_INFO[PWR_OPERATE_TOWER].effect[op.level - 1] / 100);
    }
    tower._boostTick = Game.time;
    tower._boost = boost;
    return boost;
}

function partMultiplier(partType, boost, stat) {
    if (!boost || typeof BOOSTS === 'undefined' || !BOOSTS[partType]) return 1;
    const row = BOOSTS[partType][boost];
    const value = row && row[stat];
    return value || 1;
}

const EMPTY_PROFILE = {
    attack: 0, ranged: 0, work: 0, claim: 0, heal: 0,
    attackPower: 0, rangedPower: 0,
    offensive: false, boosted: false, healMelee: 0, healRanged: 0
};

function combatProfile(creep) {
    if (!creep) return EMPTY_PROFILE;
    if (creep._combatProfileTick === Game.time && creep._combatProfile) return creep._combatProfile;
    const profile = {
        attack: 0, ranged: 0, work: 0, claim: 0, heal: 0,
        attackPower: 0, rangedPower: 0,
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
                profile.attackPower += ATTACK_POWER * partMultiplier(ATTACK, part.boost, 'attack');
            } else if (type === RANGED_ATTACK) {
                profile.ranged++;
                profile.offensive = true;
                profile.rangedPower += RANGED_ATTACK_POWER * partMultiplier(RANGED_ATTACK, part.boost, 'rangedAttack');
            } else if (type === WORK) {
                profile.work++;
                profile.offensive = true;
            } else if (type === CLAIM) {
                profile.claim++;
                profile.offensive = true;
            } else if (type === HEAL) {
                profile.heal++;
                const mult = partMultiplier(HEAL, part.boost, 'heal');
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
module.exports.isEdgeDancing = isEdgeDancing;
module.exports.towerVolleyPower = towerVolleyPower;
module.exports.findBestTarget = findBestTarget;
module.exports.noteHealerFocus = noteHealerFocus;
module.exports.healsOthersFirst = healsOthersFirst;
module.exports.getTowerBoost = getTowerBoost;
module.exports.nearAnchors = nearAnchors;
module.exports.nearestRepairTarget = nearestRepairTarget;
module.exports.takeTowerActions = takeTowerActions;
