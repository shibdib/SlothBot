/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {
    spawnEnergyState,
    RCL8_BARRIER_FLOOR,
    barrierHitsTarget,
    barrierHitsFor,
    nukeHitsAt,
    nukeDefenseStatus,
    widestNukeGap,
    hasRampartPressure,
    lowestAdjusted,
    pickLowestRampart,
    HUNGRY_POOR_WALL_CHUNK,
} = require('spawnFlow');
const {readThreat} = require('module.threatDecay');
// Stateless public-say gate (Memory.sayDebug only). Fall back to a no-op if a
// stubbed harness cannot resolve publicSay, so loading a role never throws.
let publicStatusSay;
try {
    publicStatusSay = require('publicSay');
} catch (e) {
    publicStatusSay = function () {};
}

function roomThreat(room) {
    if (!room || typeof INTEL === 'undefined' || !INTEL) return 0;
    return readThreat(INTEL[room.name], Game.time);
}

let attackTick = -1;
const attackCache = {};
const PRESSURE_RECENT = 200;

function rampartNeedsHits(room, rampart) {
    if (!rampart) return false;
    const rcl = room && room.controller && room.controller.level;
    const max = (typeof RAMPART_HITS_MAX !== 'undefined' && RAMPART_HITS_MAX[rcl]) || 300000000;
    let cap = 0;
    try {
        cap = barrierHitsFor(room, false, rampart.pos, rampart.hits) || 0;
    } catch (e) {
        cap = 0;
    }
    const safe = typeof SAFE_RAMPART_HITS === 'number' ? SAFE_RAMPART_HITS : 10000;
    const need = Math.max(cap, safe);
    if (!need) return true;
    return rampart.hits < Math.min(need, max);
}

function hostileBarrierReach(hostile) {
    let melee = false;
    let ranged = false;
    if (hostile.getActiveBodyparts) {
        melee = !!(hostile.getActiveBodyparts(ATTACK) || hostile.getActiveBodyparts(WORK)
            || hostile.getActiveBodyparts('attack') || hostile.getActiveBodyparts('work'));
        ranged = !!(hostile.getActiveBodyparts(RANGED_ATTACK)
            || hostile.getActiveBodyparts('ranged_attack'));
    }
    if (!melee && !ranged) {
        const body = hostile.body || [];
        for (let i = 0; i < body.length; i++) {
            const p = body[i];
            if (!p || !(p.hits > 0)) continue;
            const t = p.type;
            if (t === ATTACK || t === WORK || t === 'attack' || t === 'work') melee = true;
            else if (t === RANGED_ATTACK || t === 'ranged_attack') ranged = true;
        }
    }
    return {melee, ranged};
}

function tileIsHostileHot(x, y, hostiles) {
    const list = hostiles || [];
    for (let i = 0; i < list.length; i++) {
        const h = list[i];
        if (!h || !h.pos) continue;
        const r = Math.max(Math.abs(x - h.pos.x), Math.abs(y - h.pos.y));
        const parts = hostileBarrierReach(h);
        if (parts.ranged && r <= 3) return true;
        if (parts.melee && r <= 1) return true;
    }
    return false;
}

/**
 * Walkable tile within repair range 3 of target. Never the target's own tile
 * (storage occupies a rampart). Prefer rampart cover and a tile the hostile
 * cannot currently shoot.
 */
function standStillGood(creep, stand, hostiles) {
    if (!stand) return false;
    if (stand.checkForObstacleStructure && stand.checkForObstacleStructure()) return false;
    const occ = stand.checkForCreep && stand.checkForCreep();
    if (occ && occ.id !== creep.id) return false;
    if (tileIsHostileHot(stand.x, stand.y, hostiles)) return false;
    return true;
}

function tileWalkableForWaller(pos, creep) {
    if (!pos) return false;
    if (pos.x < 1 || pos.x > 48 || pos.y < 1 || pos.y > 48) return false;
    if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) return false;
    const occ = pos.checkForCreep && pos.checkForCreep();
    if (occ && occ.id !== creep.id) return false;
    return true;
}

/**
 * One adjacent step that enters repair range 3 (or gets closer). Packed
 * bunker extensions make a PathFinder stand on the far side of storage
 * unreachable, so the waller repaths forever 4 tiles away. Step locally.
 */
function pickRepairStep(creep, target) {
    if (!creep || !creep.pos || !target || !target.pos) return null;
    if (creep.pos.isEqualTo(target.pos)) return null;
    const hostiles = (creep.room && creep.room.hostileCreeps) || [];
    const here = creep.pos.getRangeTo(target);
    if (here <= 3) return null;
    const roomName = creep.pos.roomName || (creep.room && creep.room.name);
    let best = null;
    let bestScore = -Infinity;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const pos = new RoomPosition(creep.pos.x + dx, creep.pos.y + dy, roomName);
            if (!tileWalkableForWaller(pos, creep)) continue;
            const range = pos.getRangeTo(target);
            if (range >= here) continue;
            let score = (here - range) * 10;
            if (range <= 3) score += 50;
            if (!tileIsHostileHot(pos.x, pos.y, hostiles)) score += 20;
            if (score > bestScore) {
                bestScore = score;
                best = pos;
            }
        }
    }
    return best;
}

function isOwnExtension(s) {
    if (!s) return false;
    const type = s.structureType || s.type;
    if (type !== STRUCTURE_EXTENSION && type !== 'extension') return false;
    return s.my !== false;
}

function ownExtensionAt(room, x, y) {
    if (!room) return null;
    const lists = [room.extensions, room.structures];
    for (let l = 0; l < lists.length; l++) {
        const list = lists[l];
        if (!list || !list.length) continue;
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos || s.pos.x !== x || s.pos.y !== y) continue;
            if (isOwnExtension(s)) return s;
        }
    }
    return null;
}

/**
 * Packed 60-extension furniture seals every walkable tile in repair range 3
 * of storage (dojo civilian-fire: waller at 24,28, storage 26,24, y=27 packed).
 * pickRepairStep then returns null and PathFinder repaths at the apron forever.
 * The last step into range is our own extension — dismantle that one.
 */
function pickRepairCut(creep, target) {
    if (!creep || !creep.pos || !target || !target.pos) return null;
    const here = creep.pos.getRangeTo(target);
    if (here <= 3) return null;
    const room = creep.room;
    const roomName = creep.pos.roomName || (room && room.name);
    let best = null;
    let bestRange = here;
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
            if (!dx && !dy) continue;
            const x = creep.pos.x + dx;
            const y = creep.pos.y + dy;
            const pos = new RoomPosition(x, y, roomName);
            const range = pos.getRangeTo(target);
            if (range >= here) continue;
            const ext = ownExtensionAt(room, x, y);
            if (!ext) continue;
            if (range < bestRange) {
                bestRange = range;
                best = {pos, structure: ext};
            }
        }
    }
    return best;
}

function pickRepairStand(creep, target) {
    if (!creep || !creep.pos || !creep.room || !target || !target.pos) return null;
    const room = creep.room;
    const hostiles = room.hostileCreeps || [];
    if (creep.pos.getRangeTo(target) <= 3 && !creep.pos.isEqualTo(target.pos)
        && standStillGood(creep, creep.pos, hostiles)) {
        return creep.pos;
    }
    const cached = creep._repairStand;
    if (cached && cached.id === target.id && cached.pos && standStillGood(creep, cached.pos, hostiles)) {
        return cached.pos;
    }
    const tx = target.pos.x;
    const ty = target.pos.y;
    const terrain = room.getTerrain ? room.getTerrain()
        : (typeof Game !== 'undefined' && Game.map && Game.map.getRoomTerrain
            ? Game.map.getRoomTerrain(room.name) : null);
    const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
    const cold = [];
    const hot = [];
    const cx = creep.pos.x;
    const cy = creep.pos.y;
    for (let dx = -3; dx <= 3; dx++) {
        for (let dy = -3; dy <= 3; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) > 3) continue;
            if (dx === 0 && dy === 0) continue;
            const x = tx + dx;
            const y = ty + dy;
            if (x < 1 || x > 48 || y < 1 || y > 48) continue;
            if (terrain && terrain.get(x, y) === wall) continue;
            const pos = new RoomPosition(x, y, room.name);
            if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) continue;
            const occ = pos.checkForCreep && pos.checkForCreep();
            if (occ && occ.id !== creep.id) continue;
            let score = 0;
            if (pos.checkForRampart && pos.checkForRampart()) score += 100;
            score -= Math.max(Math.abs(dx), Math.abs(dy));
            score -= Math.max(Math.abs(cx - x), Math.abs(cy - y));
            if (cx === x && cy === y) score += 5;
            if (tileIsHostileHot(x, y, hostiles)) hot.push({pos, score});
            else cold.push({pos, score});
        }
    }
    // Cover on a tile the kiter can already shoot walks the waller into fire
    // and repaths forever. Take a cold stand when one exists.
    const pool = cold.length ? cold : hot;
    let best = null;
    let bestScore = -Infinity;
    for (let i = 0; i < pool.length; i++) {
        if (pool[i].score > bestScore) {
            bestScore = pool[i].score;
            best = pool[i].pos;
        }
    }
    if (best) creep._repairStand = {id: target.id, pos: best};
    return best;
}

/**
 * Ramparts an armed hostile can hit this tick (range 1 melee/work, range 3
 * ranged), plus any tile already recording pressure hits. Empty in safe mode.
 */
function attackedRamparts(room) {
    if (!room) return [];
    if (attackTick !== Game.time) {
        attackTick = Game.time;
        for (const key in attackCache) delete attackCache[key];
    }
    if (attackCache[room.name] !== undefined) return attackCache[room.name];
    const list = [];
    const seen = Object.create(null);
    const ramparts = room.ramparts || [];
    const hostiles = room.hostileCreeps || [];
    const safe = room.controller && room.controller.my && room.controller.safeMode;
    if (!safe && ramparts.length) {
        const reach = [];
        for (let h = 0; h < hostiles.length; h++) {
            const parts = hostileBarrierReach(hostiles[h]);
            if (parts.melee) reach.push({pos: hostiles[h].pos, range: 1});
            if (parts.ranged) reach.push({pos: hostiles[h].pos, range: 3});
        }
        for (let r = 0; r < ramparts.length; r++) {
            const rampart = ramparts[r];
            if (!rampart || !rampart.pos) continue;
            if (rampart.hitsMax && rampart.hits >= rampart.hitsMax) continue;
            for (let e = 0; e < reach.length; e++) {
                if (reach[e].pos.getRangeTo(rampart) <= reach[e].range) {
                    // Under fire even when hits sit above SAFE_RAMPART_HITS
                    // (storage at 20k is still the tile being chipped).
                    list.push(rampart);
                    seen[rampart.id] = 1;
                    break;
                }
            }
        }
        const pressure = room.memory && room.memory._rp;
        if (pressure) {
            const now = typeof Game !== 'undefined' ? Game.time : 0;
            for (let r = 0; r < ramparts.length; r++) {
                const rampart = ramparts[r];
                if (!rampart || seen[rampart.id]) continue;
                const rec = pressure[rampart.id];
                const last = rec && (rec[1] || 0);
                if (!last || now - last > PRESSURE_RECENT) continue;
                if (!rampartNeedsHits(room, rampart)) continue;
                list.push(rampart);
                seen[rampart.id] = 1;
            }
        }
    }
    attackCache[room.name] = list;
    return list;
}

let barrierListTick = -1;
let barrierListCache = {};
let wallerTargetTick = -1;
let wallerTargetCache = {};
let urgentTick = -1;
const urgentCache = {};

// Hungry RCL8: a rampart this far above the room's lowest rampart is dropped as a target.
const HUNGRY_TARGET_SLACK = 300000;

/**
 * True when a hungry RCL8 waller should abandon its current rampart target.
 * @param {number} targetHits hits on the current target
 * @param {number} lowestHits lowest rampart hits in the room
 * @returns {boolean}
 */
function shouldDropHungryTarget(targetHits, lowestHits) {
    return targetHits - lowestHits > HUNGRY_TARGET_SLACK;
}

let rampartMinTick = -1;
const rampartMinCache = {};

/**
 * Lowest rampart hits in the room, one walk per room per tick. Every reader
 * (hungry target drop, hungry RCL8 check, repair state) shares this value.
 * Infinity when the room has no ramparts.
 */
function roomRampartMin(room) {
    if (rampartMinTick !== Game.time) {
        rampartMinTick = Game.time;
        for (const key in rampartMinCache) delete rampartMinCache[key];
    }
    if (rampartMinCache[room.name] !== undefined) return rampartMinCache[room.name];
    const ram = room.ramparts || [];
    let min = Infinity;
    for (let i = 0; i < ram.length; i++) {
        const h = ram[i].hits;
        if (h < min) min = h;
    }
    rampartMinCache[room.name] = min;
    return min;
}

/** Lowest rampart hits in the room (shared per-tick value). */
function lowestRampartHits(room) {
    return roomRampartMin(room);
}

function bootstrapHits() {
    return typeof RAMPART_BOOTSTRAP_HITS === 'number' ? RAMPART_BOOTSTRAP_HITS : 3000;
}

function roomRcl(room) {
    return room && room.controller && room.controller.level != null ? room.controller.level : (room && room.level) || 0;
}

// Hungry RCL8 rooms give up the boost wait after this many ticks.
const WALLER_BOOST_GIVE_UP = 50;

// Weakest rampart's hits for this room this tick (shared walk with lowestRampartHits).
function minRampartHitsOf(room) {
    return roomRampartMin(room);
}

// RCL8 rooms whose weakest rampart is below the barrier floor.
function rcl8HungryBarrier(room) {
    if (!room || roomRcl(room) < 8) return false;
    return minRampartHitsOf(room) < RCL8_BARRIER_FLOOR;
}

// Per-tick cache of the barrier construction sites per room (same filter and order).
let barrierSiteTick = -1;
const barrierSiteCache = {};

function barrierSitesOf(room) {
    if (barrierSiteTick !== Game.time) {
        barrierSiteTick = Game.time;
        for (const key in barrierSiteCache) delete barrierSiteCache[key];
    }
    if (!barrierSiteCache[room.name]) {
        barrierSiteCache[room.name] = room.constructionSites.filter(
            (s) => s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_WALL
        );
    }
    return barrierSiteCache[room.name];
}

function isBarrierSiteType(type) {
    return type === STRUCTURE_RAMPART || type === STRUCTURE_WALL;
}

function isQuadTripwire(room, pos) {
    if (!room || !pos || !room.memory) return false;
    const key = `${pos.x},${pos.y}`;
    const traps = room.memory.quadTrapWalls;
    if (!traps || !traps.length) return false;
    let onTrap = false;
    for (let i = 0; i < traps.length; i++) {
        const p = traps[i];
        if (p && `${p.x},${p.y}` === key) {
            onTrap = true;
            break;
        }
    }
    if (!onTrap) return false;
    const faces = room.memory.quadTrapCombatFaces;
    if (!faces || !faces.length) return true;
    for (let i = 0; i < faces.length; i++) {
        const p = faces[i];
        if (p && `${p.x},${p.y}` === key) return false;
    }
    return true;
}

function getBarrierRepairList(room, maintenance) {
    const key = `${room.name}|${maintenance ? 1 : 0}`;
    if (barrierListTick !== Game.time) {
        barrierListTick = Game.time;
        barrierListCache = {};
    }
    if (barrierListCache[key]) return barrierListCache[key];

    const quadTrapWalls = new Set((room.memory.quadTrapWalls || []).map(p => `${p.x},${p.y}`));
    const combatFaces = new Set((room.memory.quadTrapCombatFaces || []).map(p => `${p.x},${p.y}`));
    const targetLimit = barrierHitsTarget(room, maintenance);
    const nukeSoon = room.memory && typeof room.memory.nuke === 'number';

    barrierListCache[key] = room.barriers.filter((s) => {
        const trapKey = `${s.pos.x},${s.pos.y}`;
        const tripwire = s.structureType === STRUCTURE_WALL
            && quadTrapWalls.has(trapKey)
            && !combatFaces.has(trapKey);
        const cap = tripwire ? 20000 : targetLimit;
        if (s.hits < cap) return true;
        return !!(nukeSoon && s.structureType === STRUCTURE_RAMPART && nukeHitsAt(room, s.pos, s.hits) > s.hits);
    });
    return barrierListCache[key];
}

function getWallerTargetIds(roomName) {
    if (wallerTargetTick !== Game.time) {
        wallerTargetTick = Game.time;
        wallerTargetCache = {};
        const rooms = (typeof Game !== 'undefined' && Game.rooms) || {};
        for (const name in rooms) {
            const room = rooms[name];
            const creeps = (room && room.myCreeps) || [];
            for (let i = 0; i < creeps.length; i++) {
                const c = creeps[i];
                if (!c || !c.my || !c.memory || c.memory.role !== 'waller' || !c.memory.currentTarget) continue;
                // Key by the room the waller stands in, matching the lookup in walling().
                if (!wallerTargetCache[name]) wallerTargetCache[name] = new Set();
                wallerTargetCache[name].add(c.memory.currentTarget);
            }
        }
    }
    return wallerTargetCache[roomName] || null;
}

function noteWallerTarget(roomName, id) {
    if (!id || !roomName) return;
    getWallerTargetIds(roomName);
    if (!wallerTargetCache[roomName]) wallerTargetCache[roomName] = new Set();
    wallerTargetCache[roomName].add(id);
}

function getRampartRepairState(room) {
    if (!room.controller || !room.controller.my) return {urgent: false, bootstrap: false};
    if (urgentTick !== Game.time) {
        urgentTick = Game.time;
        for (const key in urgentCache) delete urgentCache[key];
    }
    if (urgentCache[room.name] !== undefined) return urgentCache[room.name];

    const floor = bootstrapHits();
    // Bootstrap: any rampart under the floor means the shared minimum is under it.
    const bootstrap = roomRampartMin(room) < floor;
    let urgent = bootstrap;
    if (!urgent) {
        const threatLevel = roomThreat(room);
        // One pass over barriers covers the threat band floor and the wall floor.
        const barriers = room.barriers || [];
        let lowBarrier = false;
        let lowWall = false;
        for (let i = 0; i < barriers.length; i++) {
            const s = barriers[i];
            if (s.hits < 25000) lowBarrier = true;
            if (s.structureType === STRUCTURE_WALL && s.hits < 5000) lowWall = true;
        }
        urgent = !!((threatLevel && lowBarrier) || lowWall);
    }
    const state = {urgent, bootstrap};
    urgentCache[room.name] = state;
    return state;
}

function barriersNeedUrgentRepair(room) {
    return getRampartRepairState(room).urgent;
}

function rampartsNeedBootstrap(room) {
    return getRampartRepairState(room).bootstrap;
}

class RoleWaller {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        publicStatusSay(this.creep, '🤖');
        if (this.rebuildRecycle()) return;
        if (this.houseKeeping()) return;
        if (!this.creep.memory.working) {
            if (this.creep.isFull) {
                this.creep.memory.working = true;
                return this.jobManager();
            }
            // Energy in hand and a rampart under fire: repair now, refill later.
            if (this.creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0 && attackedRamparts(this.room).length) {
                this.creep.memory.working = true;
                return this.jobManager();
            }
            this.energyCollection();
        } else {
            this.jobManager();
        }
    }

    // Staged rebuild: the room spawns no wallers (resolveWallerNeed), so a live
    // one is recycled once. A nuke or a hostile in the room keeps it working.
    rebuildRecycle() {
        const room = this.room;
        if (!room || !room.memory || !room.memory.rebuild || !room.memory.rebuild.on) return false;
        if (typeof room.memory.nuke === 'number') return false;
        if (room.hostileCreeps && room.hostileCreeps.length) return false;
        if (attackedRamparts(room).length) return false;
        this.creep.memory.recycling = true;
        this.creep.recycleCreep();
        return true;
    }

    houseKeeping() {
        // SK Safety - Throttled
        if ((this.room.memory.sk || (INTEL[this.room.name] && INTEL[this.room.name].sk)) && this.creep.skSafety()) return true;

        // Boosting. Hungry RCL8 rooms stop waiting on labs after a short wait.
        // A rampart under fire is this tick's job; labs wait.
        if (this.wallerBoostWaitExpired()) this.creep.clearBoostLabs();
        else if (!attackedRamparts(this.room).length && this.creep.tryToBoost()) return true;

        const usedCapacity = this.creep.store.getUsedCapacity();
        // If full clear memory
        if (this.creep.isFull) {
            delete this.creep.memory.energyDestination;
            delete this.creep.memory.source;
            delete this.creep.memory.harvest;
            delete this.creep.memory.remoteMining;
            this.creep.memory.working = true;
        } else if (usedCapacity === 0) {
            delete this.creep.memory.working;
            if (!this.creep.memory.currentTarget) delete this.creep.memory.task;
            // Keep currentTarget / targetWallHits / task across refills so a solo
            // waller finishes a tile instead of hopping to whichever rampart is lowest.
        }

        // If damaged move to safety
        if (this.creep.hits < this.creep.hitsMax && (!this.creep.hasActiveBodyparts(WORK) || !this.creep.hasActiveBodyparts(CARRY))) return this.creep.goToHub();

        return false;
    }

    wallerBoostWaitExpired() {
        const mem = this.creep.memory;
        if (mem.boostAttempt || mem.hasBoosted || !mem.boostWaitTick) return false;
        if (Game.time - mem.boostWaitTick < WALLER_BOOST_GIVE_UP) return false;
        return rcl8HungryBarrier(this.room);
    }

    clearAttackOverride() {
        const mem = this.creep.memory;
        if (!mem.attackOverride) return;
        delete mem.attackOverride;
        delete mem.currentTarget;
        delete mem.targetWallHits;
        delete mem.wallMaintenance;
        if (mem.task === 'waller') delete mem.task;
    }

    // Attack override: the weakest rampart an armed hostile can reach, before
    // any sticky other-barrier target. Several wallers may share it.
    attackOverride() {
        const mem = this.creep.memory;
        const list = attackedRamparts(this.room);
        if (!list.length) {
            this.clearAttackOverride();
            return false;
        }
        if (!mem.working && !this.creep.store.getUsedCapacity(RESOURCE_ENERGY)) return false;
        const nuke = nukeDefenseStatus(this.room);
        if (nuke.short > 0 && nuke.eta > 0 && nuke.eta <= 30000) {
            this.clearAttackOverride();
            return false;
        }
        let weakest = null;
        for (let i = 0; i < list.length; i++) {
            if (!weakest || list[i].hits < weakest.hits) weakest = list[i];
        }
        if (!weakest) {
            this.clearAttackOverride();
            return false;
        }
        delete mem.constructionSite;
        delete mem.storageDestination;
        delete mem.targetWallHits;
        mem.task = 'waller';
        mem.wallMaintenance = undefined;
        mem.currentTarget = weakest.id;
        mem.attackOverride = 1;
        noteWallerTarget(this.room.name, weakest.id);
        this.continueWall(false);
        return true;
    }

    jobManager() {
        if (this.attackOverride()) return;
        this.dropOverlargeHungryTarget();
        if (this.creep.memory.currentTarget) {
            if (this.continueWall(!!this.creep.memory.wallMaintenance)) return;
        } else if (this.creep.memory.task && this.taskedOut()) {
            return;
        }

        // Hungry RCL8: wall existing ramparts before any non-barrier build.
        if (rcl8HungryBarrier(this.room) && this.walling()) return;

        const pendingBuilds = this.room.constructionSites.length > 0 || this.creep.memory.constructionSite;
        if (pendingBuilds && this.building()) return;

        if (this.walling()) return;
        if (this.building()) return;
        if (this.hauling()) return;

        if (spawnEnergyState(this.room) >= 3 && this.walling(true)) return;

        this.creep.memory.task = undefined;
        this.creep.memory.wallMaintenance = undefined;
        this.creep.idleFor(5);
    }

    taskedOut() {
        switch (this.creep.memory.task) {
            case 'build':
            case 'repair':
                if (rampartsNeedBootstrap(this.room)) return false;
                return this.continueBuild();
            case 'haul':
                return this.continueHaul();
            case 'waller':
                return this.continueWall();
        }
        return false;
    }

    continueBuild() {
        if (rcl8HungryBarrier(this.room)) {
            const site = Game.getObjectById(this.creep.memory.constructionSite);
            if (site && !isBarrierSiteType(site.structureType)) {
                this.creep.memory.constructionSite = undefined;
                this.creep.memory.task = undefined;
                return false;
            }
        }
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

    continueWall(maintenance) {
        if (maintenance === undefined) maintenance = !!this.creep.memory.wallMaintenance;
        const target = Game.getObjectById(this.creep.memory.currentTarget);
        if (!target) {
            delete this.creep.memory.currentTarget;
            delete this.creep.memory.targetWallHits;
            delete this.creep.memory.task;
            delete this.creep.memory.wallMaintenance;
            return false;
        }

        this.creep.memory.task = 'waller';
        const rcl = roomRcl(this.room);
        const floor = bootstrapHits();
        const bootstrap = target.structureType === STRUCTURE_RAMPART && rampartsNeedBootstrap(this.room);
        // This tile is already floored; others are not — drop and retarget.
        // Attack override keeps the tile even when it is already floored.
        if (bootstrap && target.hits >= floor && !this.creep.memory.attackOverride) {
            delete this.creep.memory.currentTarget;
            delete this.creep.memory.targetWallHits;
            delete this.creep.memory.task;
            delete this.creep.memory.wallMaintenance;
            return false;
        }
        if (target.structureType === STRUCTURE_WALL && isQuadTripwire(this.room, target.pos)) {
            this.creep.memory.targetWallHits = 20000;
        } else if (bootstrap) {
            this.creep.memory.targetWallHits = floor;
        } else if (target.structureType === STRUCTURE_RAMPART && target.hits < SAFE_RAMPART_HITS) {
            this.creep.memory.targetWallHits = SAFE_RAMPART_HITS;
        } else if (!this.creep.memory.targetWallHits || target.hits >= this.creep.memory.targetWallHits) {
            const cap = Math.min(this.barrierRepairCap(maintenance, target), RAMPART_HITS_MAX[rcl] || 300000000);
            const chunk = maintenance ? 100000 : 200000;
            this.creep.memory.targetWallHits = Math.min(target.hits + chunk, cap);
        }
        const nukeNeed = !bootstrap && target.structureType === STRUCTURE_RAMPART
            ? nukeHitsAt(this.room, target.pos, target.hits) : 0;
        if (nukeNeed > target.hits && nukeNeed > (this.creep.memory.targetWallHits || 0)) {
            const maxHits = RAMPART_HITS_MAX[rcl] || 300000000;
            this.creep.memory.targetWallHits = nukeNeed < maxHits ? nukeNeed : maxHits;
        }

        publicStatusSay(this.creep, ICONS.castle);
        if (this.creep.pos.getRangeTo(target) <= 3 && !this.creep.pos.isEqualTo(target.pos)) {
            const result = this.creep.repair(target);
            if (this.creep.clearShibMove) this.creep.clearShibMove();
            if (result === OK) {
                if (target.hits >= this.creep.memory.targetWallHits) {
                    delete this.creep.memory.currentTarget;
                    delete this.creep.memory.targetWallHits;
                    delete this.creep.memory.task;
                    delete this.creep.memory.wallMaintenance;
                    if (this.creep.memory.attackOverride) return true;
                    return false;
                }
                if (!this.creep.hasRangedYieldFor || !this.creep.hasRangedYieldFor(target, 3)) {
                    this.creep.holdRangedWork(target, 3);
                }
                return true;
            }
            if (result !== ERR_NOT_IN_RANGE) {
                delete this.creep.memory.currentTarget;
                delete this.creep.memory.targetWallHits;
                delete this.creep.memory.task;
                delete this.creep.memory.wallMaintenance;
                return false;
            }
        }
        // One adjacent step into range 3. A PathFinder stand on the far side
        // of storage is unreachable through packed extensions (dojo: 141
        // repaths, waller never left (24,28)).
        const step = pickRepairStep(this.creep, target);
        if (step) {
            if (this.creep.move) this.creep.move(this.creep.pos.getDirectionTo(step));
            else this.creep.shibMove(step, {range: 0});
            return true;
        }
        // Own extension on the last tile into range 3. Dismantle it instead
        // of PathFinder-ing at a sealed spawn-apron stand (0 repairs / 150 ticks).
        if (this.creep.memory.attackOverride) {
            const cut = pickRepairCut(this.creep, target);
            if (cut && cut.structure) {
                if (this.creep.pos.getRangeTo(cut.structure) <= 1) {
                    this.creep.dismantle(cut.structure);
                    return true;
                }
                this.creep.shibMove(cut.structure, {range: 1});
                return true;
            }
        }
        // Storage occupies the rampart tile. Path onto a walkable cover tile
        // in range 3 and stay; never repath at the obstacle forever.
        const stand = pickRepairStand(this.creep, target);
        if (stand) {
            if (this.creep.pos.isEqualTo(stand)) {
                this.creep.repair(target);
                if (this.creep.clearShibMove) this.creep.clearShibMove();
                return true;
            }
            this.creep.shibMove(stand, {range: 0});
            return true;
        }
        this.creep.shibMove(target, {range: 3});
        return true;
    }

    energyCollection() {
        if (!this.creep.memory.other) this.creep.memory.other = {};
        this.creep.memory.other.stationary = undefined;
        this.creep.memory.working = undefined;
        this.creep.memory.constructionSite = undefined;
        if (!this.creep.memory.currentTarget) this.creep.memory.task = undefined;

        if (this.creep.memory.energyDestination || this.creep.locateEnergy()) {
            publicStatusSay(this.creep, 'Energy!');
            return this.creep.withdrawResource();
        }

        this.creep.idleFor(5);
    }

    hauling() {
        if (this.creep.memory.task && this.creep.memory.task !== 'haul') return false;
        if (!this.room.controller || !this.room.controller.my) return false;

        const needsHaul = !this.room.myCreeps.some(c => c.memory.role === 'shuttle' || c.memory.role === 'hauler');
        if (this.creep.memory.task === 'haul' && !needsHaul) {
            delete this.creep.memory.task;
            delete this.creep.memory.storageDestination;
            return false;
        }
        if (needsHaul && this.creep.isFull && barriersNeedUrgentRepair(this.room)) return false;

        if (this.creep.memory.task === 'haul' || (this.creep.isFull && needsHaul)) {
            this.creep.memory.task = 'haul';
            publicStatusSay(this.creep, 'Haul!');
            if (this.creep.memory.storageDestination || this.creep.haulerDelivery()) {
                const storageItem = Game.getObjectById(this.creep.memory.storageDestination);
                if (!storageItem) {
                    delete this.creep.memory.storageDestination;
                    return false;
                }
                const result = this.creep.transfer(storageItem, RESOURCE_ENERGY);
                if (result === OK) {
                    delete this.creep.memory.storageDestination;
                    this.creep.clearShibMove();
                } else if (result === ERR_NOT_IN_RANGE) {
                    this.creep.shibMove(storageItem);
                } else {
                    delete this.creep.memory.storageDestination;
                }
                return true;
            } else {
                delete this.creep.memory.task;
            }
        }
        return false;
    }

    building() {
        if (barriersNeedUrgentRepair(this.room)) return false;
        if (this.creep.memory.task && this.creep.memory.task !== 'build' && this.creep.memory.task !== 'repair') return false;
        if (this.creep.memory.constructionSite) return this.continueBuild();
        if (this._constructionScanTried) return false;
        this._constructionScanTried = true;
        if (this.creep.constructionWork('barriers') && this.creep.builderFunction()) return true;
        return false;
    }

    barrierRepairCap(maintenance = false, structure) {
        if (!structure || !structure.pos) return barrierHitsTarget(this.room, maintenance);
        return barrierHitsFor(this.room, maintenance, structure.pos, structure.hits);
    }

    barriersNeedingRepair(maintenance = false) {
        return getBarrierRepairList(this.room, maintenance);
    }

    // Hungry RCL8: drop a rampart target far above the lowest rampart so the waller re-picks.
    dropOverlargeHungryTarget() {
        const id = this.creep.memory.currentTarget;
        if (!id || rampartsNeedBootstrap(this.room) || !rcl8HungryBarrier(this.room)) return;
        if (roomThreat(this.room)) return;
        const nuke = nukeDefenseStatus(this.room);
        if (nuke.short > 0 && nuke.eta > 0 && nuke.eta <= 30000) return;
        const target = Game.getObjectById(id);
        if (!target || target.structureType !== STRUCTURE_RAMPART) return;
        if (!shouldDropHungryTarget(target.hits, lowestRampartHits(this.room))) return;
        delete this.creep.memory.currentTarget;
        delete this.creep.memory.targetWallHits;
    }

    walling(maintenance = false) {
        this.dropOverlargeHungryTarget();
        if (this.creep.memory.currentTarget && Game.getObjectById(this.creep.memory.currentTarget)) {
            return this.continueWall(maintenance);
        }

        delete this.creep.memory.currentTarget;
        delete this.creep.memory.targetWallHits;

        const threatLevel = roomThreat(this.room);

        if (!maintenance && !barriersNeedUrgentRepair(this.room) && this.room.constructionSites.length) {
            const barrierSites = barrierSitesOf(this.room);
            const barrierSite = barrierSites.length ? this.creep.pos.findClosestByRange(barrierSites) : null;
            if (barrierSite && barrierSite.id) {
                this.creep.memory.task = 'build';
                this.creep.memory.constructionSite = barrierSite.id;
                return this.continueBuild();
            }
        }

        const barrierStructures = this.barriersNeedingRepair(maintenance);

        if (barrierStructures.length && this.room.controller && this.room.controller.my) {
            const floor = bootstrapHits();
            const bootstrap = rampartsNeedBootstrap(this.room);
            const hungry = !bootstrap && rcl8HungryBarrier(this.room);
            let pool = barrierStructures;
            if (bootstrap) {
                const dying = barrierStructures.filter((s) =>
                    s.structureType === STRUCTURE_RAMPART && s.hits < floor);
                if (dying.length) pool = dying;
            } else {
                const belowSafe = barrierStructures.filter((s) =>
                    s.structureType === STRUCTURE_RAMPART && s.hits < SAFE_RAMPART_HITS);
                if (belowSafe.length) pool = belowSafe;
            }

            let target;
            const claimed = getWallerTargetIds(this.room.name);
            const myId = this.creep.memory.currentTarget;
            const open = (list) => list.filter((s) => !claimed || !claimed.has(s.id) || s.id === myId);
            const nuke = nukeDefenseStatus(this.room);
            const nukeSoon = !bootstrap && nuke.short > 0 && nuke.eta > 0 && nuke.eta <= 30000;
            if (nukeSoon) {
                const nukePool = barrierStructures.filter((s) =>
                    s.structureType === STRUCTURE_RAMPART && nukeHitsAt(this.room, s.pos, s.hits) > s.hits);
                const available = open(nukePool);
                target = widestNukeGap(this.room, available);
            }
            if (!target && threatLevel) {
                const critical = pool.filter((s) => s.hits < 5000);
                const pickPool = critical.length ? critical : pool;
                const available = open(pickPool);
                const pickFrom = available.length ? available : pickPool;
                target = lowestAdjusted(this.room, pickFrom);
            } else if (!target) {
                const available = open(pool);
                const pickFrom = available.length ? available : pool;
                const hungryPick = hungry ? pickLowestRampart(pool, claimed, myId) : null;
                if (hungryPick) {
                    target = hungryPick;
                } else if (hasRampartPressure(this.room)) {
                    target = lowestAdjusted(this.room, pickFrom);
                } else {
                    const minHits = _.min(pickFrom, 'hits').hits;
                    const jitterThreshold = bootstrap ? 500 : (maintenance ? 100000 : 25000);
                    const candidates = pickFrom.filter((s) => s.hits <= minHits + jitterThreshold);
                    target = this.creep.pos.findClosestByRange(candidates);
                }
            }

            if (target) {
                noteWallerTarget(this.room.name, target.id);
                this.creep.memory.currentTarget = target.id;
                this.creep.memory.task = 'waller';
                this.creep.memory.wallMaintenance = maintenance ? 1 : undefined;
                const rcl = roomRcl(this.room);
                const cap = Math.min(this.barrierRepairCap(maintenance), RAMPART_HITS_MAX[rcl] || 300000000);
                if (target.structureType === STRUCTURE_RAMPART && target.hits < floor) {
                    this.creep.memory.targetWallHits = floor;
                } else if (target.structureType === STRUCTURE_RAMPART && target.hits < SAFE_RAMPART_HITS) {
                    this.creep.memory.targetWallHits = SAFE_RAMPART_HITS;
                } else {
                    let chunk = maintenance ? 100000 : 200000;
                    if (hungry) chunk = HUNGRY_POOR_WALL_CHUNK;
                    this.creep.memory.targetWallHits = Math.min(target.hits + chunk, cap);
                }
            }
        }

        if (!this.creep.memory.currentTarget) return false;
        return this.continueWall(maintenance);
    }
}

profiler.registerClass(RoleWaller, 'Waller');
RoleWaller.shouldDropHungryTarget = shouldDropHungryTarget;
RoleWaller.minRampartHitsOf = minRampartHitsOf;
RoleWaller.barrierSitesOf = barrierSitesOf;
RoleWaller.lowestRampartHits = lowestRampartHits;
RoleWaller.rampartRepairState = getRampartRepairState;
RoleWaller.getWallerTargetIds = getWallerTargetIds;
RoleWaller.attackedRamparts = attackedRamparts;
RoleWaller.pickRepairStand = pickRepairStand;
RoleWaller.pickRepairStep = pickRepairStep;
RoleWaller.pickRepairCut = pickRepairCut;
module.exports = RoleWaller;
