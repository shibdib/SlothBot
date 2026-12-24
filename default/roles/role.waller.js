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
const civilianSafety = require('module.civilianSafety');

// --- Civilian danger predicate (shared by movement, target picks and the
// pre-role flee step) ---
// Dangerous: within 3 of a hostile with active RANGED_ATTACK, or within 2
// of one with active ATTACK. Tiles under our own standing rampart are safe.
// Inert when there are no armed hostiles or safe mode is active. Only the
// civilian roles in this file (waller/drone/hauler) apply it.
function civilianPartType(ranged) {
    if (ranged) return typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
    return typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
}
function civilianHasActivePart(creep, type) {
    if (!creep) return false;
    try {
        if (typeof creep.getActiveBodyparts === 'function' && creep.getActiveBodyparts(type) > 0) return true;
    } catch (e) {}
    const body = creep.body || [];
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part) continue;
        const partType = typeof part === 'string' ? part : part.type;
        if (partType !== type) continue;
        if (typeof part === 'object' && typeof part.hits === 'number' && part.hits <= 0) continue;
        return true;
    }
    return false;
}
function civilianPosOf(obj) {
    if (!obj) return null;
    if (obj.pos && typeof obj.pos.x === 'number') return obj.pos;
    if (typeof obj.x === 'number') return obj;
    return null;
}
function armedHostilesInRoom(room) {
    if (!room) return [];
    let list = null;
    if (Array.isArray(room.hostileCreeps)) list = room.hostileCreeps;
    else if (typeof room.find === 'function' && typeof FIND_HOSTILE_CREEPS !== 'undefined') {
        try { list = room.find(FIND_HOSTILE_CREEPS); } catch (e) { list = null; }
    }
    if (!list && typeof Game !== 'undefined' && Game.creeps) {
        list = [];
        for (const name in Game.creeps) {
            const c = Game.creeps[name];
            const p = civilianPosOf(c);
            if (c && !c.my && p && c.room && c.room.name === room.name) list.push(c);
        }
    }
    if (!list) return [];
    const armed = [];
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile || hostile.my || hostile.spawning) continue;
        if (typeof MY_USERNAME !== 'undefined' && hostile.user && hostile.user === MY_USERNAME) continue;
        const ranged = civilianHasActivePart(hostile, civilianPartType(true));
        const melee = !ranged && civilianHasActivePart(hostile, civilianPartType(false));
        if (!ranged && !melee) continue;
        const pos = civilianPosOf(hostile);
        if (!pos) continue;
        armed.push({x: pos.x, y: pos.y, ranged: ranged, melee: melee});
    }
    return armed;
}
function tileUnderOwnRampart(room, x, y) {
    if (!room) return false;
    const rampartType = typeof STRUCTURE_RAMPART !== 'undefined' ? STRUCTURE_RAMPART : 'rampart';
    const lists = [room.ramparts, room.barriers, room.structures];
    for (let l = 0; l < lists.length; l++) {
        const list = lists[l];
        if (!Array.isArray(list)) continue;
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s) continue;
            if ((s.structureType || s.type) !== rampartType) continue;
            const pos = civilianPosOf(s);
            if (!pos || pos.x !== x || pos.y !== y) continue;
            if (s.my === false) continue;
            if (typeof MY_USERNAME !== 'undefined' && s.user && s.user !== MY_USERNAME) continue;
            return true;
        }
    }
    return false;
}
function isDangerousTileForCivilian(room, x, y, armed) {
    if (!room || typeof x !== 'number' || typeof y !== 'number') return false;
    const controller = room.controller;
    if (controller && controller.safeMode && controller.my !== false) return false;
    if (tileUnderOwnRampart(room, x, y)) return false;
    const hostiles = armed || armedHostilesInRoom(room);
    for (let i = 0; i < hostiles.length; i++) {
        const hostile = hostiles[i];
        const dist = Math.max(Math.abs(hostile.x - x), Math.abs(hostile.y - y));
        if (hostile.ranged && dist <= 3) return true;
        if (hostile.melee && dist <= 2) return true;
    }
    return false;
}
function hasSafeTileInRangeForCivilian(room, pos, range) {
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return true;
    const armed = armedHostilesInRoom(room);
    if (!armed.length) return true;
    const r = typeof range === 'number' ? range : 1;
    for (let x = Math.max(0, pos.x - r); x <= Math.min(49, pos.x + r); x++) {
        for (let y = Math.max(0, pos.y - r); y <= Math.min(49, pos.y + r); y++) {
            if (!isDangerousTileForCivilian(room, x, y, armed)) return true;
        }
    }
    return false;
}
function civilianSafeTileInRange(room, pos, range) {
    if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return true;
    if (!hasSafeTileInRangeForCivilian(room, pos, range)) return false;
    try {
        if (civilianSafety && typeof civilianSafety.hasSafeTileInRange === 'function') {
            return !!civilianSafety.hasSafeTileInRange(pos, range);
        }
    } catch (e) {}
    return true;
}
function civilianShibMove(creep, target, options) {
    if (!creep) return false;
    const opts = Object.assign({}, options || {});
    const room = creep.room;
    const pos = civilianPosOf(target);
    const targetRoom = pos && pos.roomName && typeof Game !== 'undefined' && Game.rooms
        ? Game.rooms[pos.roomName] : room;
    const threatened = !!(room && armedHostilesInRoom(room).length)
        || !!(targetRoom && targetRoom !== room && armedHostilesInRoom(targetRoom).length);
    const civilianThreat = isCivilianCreep(creep) && threatened;
    if (civilianThreat) {
        if (typeof opts.range !== 'number') opts.range = 1;
        const baseCostCallback = opts.costCallback;
        opts.costCallback = function(roomName, costMatrix) {
            if (baseCostCallback) costMatrix = baseCostCallback(roomName, costMatrix) || costMatrix;
            if (!costMatrix) return costMatrix;
            const currentRoom = room && roomName === room.name ? room :
                (typeof Game !== 'undefined' && Game.rooms ? Game.rooms[roomName] : null);
            if (!currentRoom) return costMatrix;
            const armed = armedHostilesInRoom(currentRoom);
            for (let i = 0; i < armed.length; i++) {
                const hostile = armed[i];
                const radius = hostile.ranged ? 3 : 2;
                for (let x = Math.max(0, hostile.x - radius); x <= Math.min(49, hostile.x + radius); x++) {
                    for (let y = Math.max(0, hostile.y - radius); y <= Math.min(49, hostile.y + radius); y++) {
                        if (isDangerousTileForCivilian(currentRoom, x, y, armed)) costMatrix.set(x, y, 255);
                    }
                }
            }
            // The current tile must remain enterable so a creep already in
            // danger can path out instead of being trapped by the callback.
            if (armed.length && room && roomName === room.name && creep.pos) {
                costMatrix.set(creep.pos.x, creep.pos.y, 1);
            }
            return costMatrix;
        };
    }
    // The engine pathfinder honors costCallback; custom movement may not.
    if (civilianThreat && typeof creep.moveTo === 'function') return creep.moveTo(target, opts);
    if (typeof creep.shibMove === 'function') return creep.shibMove(target, opts);
    if (typeof creep.moveTo === 'function') return creep.moveTo(target, opts);
    if (typeof creep.idleFor === 'function') creep.idleFor(1);
    return false;
}
function isCivilianCreep(creep) {
    if (!creep) return false;
    const role = creep.memory && creep.memory.role;
    if (role) return role === 'waller' || role === 'drone' || role === 'hauler';
    return true;
}
function fleeDangerousTile(creep) {
    if (!isCivilianCreep(creep) || !creep.pos || !creep.room) return false;
    const room = creep.room;
    const armed = armedHostilesInRoom(room);
    if (!armed.length) return false;
    if (!isDangerousTileForCivilian(room, creep.pos.x, creep.pos.y, armed)) return false;
    let best = null;
    for (let x = Math.max(0, creep.pos.x - 8); x <= Math.min(49, creep.pos.x + 8); x++) {
        for (let y = Math.max(0, creep.pos.y - 8); y <= Math.min(49, creep.pos.y + 8); y++) {
            if (x === creep.pos.x && y === creep.pos.y) continue;
            let minDist = Infinity;
            for (let i = 0; i < armed.length; i++) {
                const d = Math.max(Math.abs(armed[i].x - x), Math.abs(armed[i].y - y));
                if (d < minDist) minDist = d;
            }
            const score = (isDangerousTileForCivilian(room, x, y, armed) ? 100000 : 0)
                - minDist * 100 + Math.max(Math.abs(x - creep.pos.x), Math.abs(y - creep.pos.y));
            if (!best || score < best.score) best = {x: x, y: y, score: score};
        }
    }
    if (!best) return false;
    if (isDangerousTileForCivilian(room, best.x, best.y, armed)) {
        if (typeof creep.idleFor === 'function') creep.idleFor(1);
        return true;
    }
    let dest = {x: best.x, y: best.y, roomName: room.name};
    if (typeof RoomPosition !== 'undefined') {
        try { dest = new RoomPosition(best.x, best.y, room.name); } catch (e) {}
    }
    try {
        const moved = civilianShibMove(creep, dest, {range: 0});
        if (moved === false && typeof creep.idleFor === 'function') creep.idleFor(1);
    } catch (e) {
        if (typeof creep.idleFor === 'function') creep.idleFor(1);
    }
    return true;
}
function holdRangedWorkSafely(creep, target, range) {
    if (!creep || !target) return false;
    const targetPos = civilianPosOf(target);
    if (!targetPos) return false;
    const r = typeof range === 'number' ? range : 3;
    if (!isCivilianCreep(creep)) {
        if (typeof creep.holdRangedWork === 'function') creep.holdRangedWork(target, r);
        return true;
    }
    if (!civilianSafeTileInRange(creep.room, targetPos, r)) return false;
    if (creep.pos && isDangerousTileForCivilian(creep.room, creep.pos.x, creep.pos.y)) return false;
    const targetRoom = targetPos.roomName && typeof Game !== 'undefined' && Game.rooms
        ? Game.rooms[targetPos.roomName] : creep.room;
    const threatened = !!(creep.room && armedHostilesInRoom(creep.room).length)
        || !!(targetRoom && targetRoom !== creep.room && armedHostilesInRoom(targetRoom).length);
    if (threatened) {
        if (creep.pos && (!targetPos.roomName || targetPos.roomName === creep.pos.roomName)
            && Math.max(Math.abs(targetPos.x - creep.pos.x), Math.abs(targetPos.y - creep.pos.y)) <= r) return true;
        return civilianShibMove(creep, target, {range: r}) !== false;
    }
    if (typeof creep.holdRangedWork === 'function') creep.holdRangedWork(target, r);
    return true;
}

// Public status speech is for changes, not every tick. A repeat is allowed
// only after this many ticks.
const PUBLIC_SAY_REFRESH_TICKS = 20;

// Last public say tick per creep+text and per creep. Memory is the primary
// store; these module-level mirrors keep the gate working for a creep
// whose memory object was rebuilt, and are pruned when they grow large.
const publicSayLastTickByText = {};
const publicSayLastTickByCreep = {};

function publicStatusSay(creep, text) {
    if (typeof Memory !== 'undefined' && Memory.sayDebug) {
        creep.say(text, true);
        return;
    }
    const mem = creep.memory;
    if (!mem) {
        creep.say(text, true);
        return;
    }
    const now = Game.time;
    const creepKey = creep.id || creep.name;
    // Per-creep, per-tick gate: at most one public say per creep per tick.
    if (mem.sayTick === now) return;
    if (creepKey && publicSayLastTickByCreep[creepKey] === now) return;
    // Per-text refresh: a single last-text slot is defeated when a role
    // says an idle glyph and then a job glyph in the same tick, alternating
    // every tick. Remembering each text bounds every public say to once
    // per refresh interval, while a genuinely new text still says at once.
    const sayByText = mem.sayByText || (mem.sayByText = {});
    const lastSaid = sayByText[text];
    if (lastSaid !== undefined && lastSaid <= now && now - lastSaid < PUBLIC_SAY_REFRESH_TICKS) return;
    const cacheKey = creepKey ? `${creepKey}|${text}` : null;
    const moduleLastSaid = cacheKey ? publicSayLastTickByText[cacheKey] : undefined;
    if (moduleLastSaid !== undefined && moduleLastSaid <= now && now - moduleLastSaid < PUBLIC_SAY_REFRESH_TICKS) return;
    sayByText[text] = now;
    mem.sayText = text;
    mem.sayTick = now;
    if (cacheKey) {
        publicSayLastTickByText[cacheKey] = now;
        publicSayLastTickByCreep[creepKey] = now;
        if (Object.keys(publicSayLastTickByText).length > 1000) {
            for (const key in publicSayLastTickByText) {
                const tick = publicSayLastTickByText[key];
                if (tick > now || now - tick >= PUBLIC_SAY_REFRESH_TICKS) delete publicSayLastTickByText[key];
            }
            for (const key in publicSayLastTickByCreep) {
                if (publicSayLastTickByCreep[key] !== now) delete publicSayLastTickByCreep[key];
            }
        }
    }
    creep.say(text, true);
}

// Object lookup that tolerates a Game without getObjectById (unit harnesses).
function liveObject(id) {
    if (!id || typeof Game === 'undefined' || typeof Game.getObjectById !== 'function') return null;
    return Game.getObjectById(id);
}

function roomThreat(room) {
    if (!room || typeof INTEL === 'undefined' || !INTEL) return 0;
    return readThreat(INTEL[room.name], Game.time);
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
        for (const name in Game.creeps) {
            const c = Game.creeps[name];
            if (!c.my || c.memory.role !== 'waller' || !c.memory.currentTarget) continue;
            const colony = c.memory.colony;
            if (!wallerTargetCache[colony]) wallerTargetCache[colony] = new Set();
            wallerTargetCache[colony].add(c.memory.currentTarget);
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
        if (fleeDangerousTile(this.creep)) return;
        if (this.creep.pos && civilianSafety.evacuate(this.creep)) return;
        if (this.rebuildRecycle()) return;
        if (this.houseKeeping()) return;
        if (!this.creep.memory.working) {
            if (this.creep.isFull) {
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
        this.creep.memory.recycling = true;
        this.creep.recycleCreep();
        return true;
    }

    houseKeeping() {
        // SK Safety - Throttled
        if ((this.room.memory.sk || (INTEL[this.room.name] && INTEL[this.room.name].sk)) && this.creep.skSafety()) return true;

        // Boosting. Hungry RCL8 rooms stop waiting on labs after a short wait.
        if (this.wallerBoostWaitExpired()) this.creep.clearBoostLabs();
        else if (this.creep.tryToBoost()) return true;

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

    jobManager() {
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
        if (fleeDangerousTile(this.creep)) return;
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
        const buildSite = liveObject(this.creep.memory.constructionSite);
        if (buildSite && !civilianSafeTileInRange(this.room, buildSite.pos, 3)) {
            this.creep.memory.constructionSite = undefined;
            this.creep.memory.task = undefined;
            return false;
        }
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
        if (!civilianSafeTileInRange(this.room, storageItem.pos, 1)) {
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
            civilianShibMove(this.creep, storageItem);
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

        if (!civilianSafeTileInRange(this.room, target.pos, 3)) {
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
        if (bootstrap && target.hits >= floor) {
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
        const result = this.creep.repair(target);
        if (result === OK) {
            if (target.hits >= this.creep.memory.targetWallHits) {
                this.creep.clearShibMove();
                delete this.creep.memory.currentTarget;
                delete this.creep.memory.targetWallHits;
                delete this.creep.memory.task;
                delete this.creep.memory.wallMaintenance;
                return false;
            }
            if (!holdRangedWorkSafely(this.creep, target, 3)) return fleeDangerousTile(this.creep);
            return true;
        }
        if (result === ERR_NOT_IN_RANGE) {
            civilianShibMove(this.creep, target, {range: 3});
            return true;
        }
        delete this.creep.memory.currentTarget;
        delete this.creep.memory.targetWallHits;
        delete this.creep.memory.task;
        delete this.creep.memory.wallMaintenance;
        return false;
    }

    energyCollection() {
        if (!this.creep.memory.other) this.creep.memory.other = {};
        this.creep.memory.other.stationary = undefined;
        this.creep.memory.working = undefined;
        this.creep.memory.constructionSite = undefined;
        if (!this.creep.memory.currentTarget) this.creep.memory.task = undefined;

        if (this.creep.memory.energyDestination) {
            const cachedDest = Game.getObjectById(this.creep.memory.energyDestination);
            if (cachedDest && !civilianSafeTileInRange(this.room, cachedDest.pos, 1)) {
                delete this.creep.memory.energyDestination;
            }
        }
        if (this.creep.memory.energyDestination || this.creep.locateEnergy()) {
            const energyDest = this.creep.memory.energyDestination && Game.getObjectById(this.creep.memory.energyDestination);
            if (energyDest && !civilianSafeTileInRange(this.room, energyDest.pos, 1)) {
                delete this.creep.memory.energyDestination;
                if (fleeDangerousTile(this.creep)) return true;
            } else {
                publicStatusSay(this.creep, 'Energy!');
                return this.creep.withdrawResource();
            }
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
                if (!civilianSafeTileInRange(this.room, storageItem.pos, 1)) {
                    delete this.creep.memory.storageDestination;
                    return false;
                }
                const result = this.creep.transfer(storageItem, RESOURCE_ENERGY);
                if (result === OK) {
                    delete this.creep.memory.storageDestination;
                    this.creep.clearShibMove();
                } else if (result === ERR_NOT_IN_RANGE) {
                    civilianShibMove(this.creep, storageItem);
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
            const barrierSite = barrierSites.length
                ? this.creep.pos.findClosestByRange(barrierSites.filter((s) => civilianSafeTileInRange(this.room, s.pos, 3)))
                : null;
            if (barrierSite && barrierSite.id) {
                this.creep.memory.task = 'build';
                this.creep.memory.constructionSite = barrierSite.id;
                return this.continueBuild();
            }
        }

        const barrierStructures = this.barriersNeedingRepair(maintenance)
            .filter((s) => civilianSafeTileInRange(this.room, s.pos, 3));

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
module.exports = RoleWaller;
