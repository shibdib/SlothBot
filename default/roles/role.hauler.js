/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const lowPower = require('module.lowPower');
const {towerFillFloor, closestTowerUnder, spawnEnergyHungry} = require('spawnFlow');
const {roomHaulerBurstCount, burstTenderRole} = require('spawnHub');
const RoleLabTech = require('role.labTech');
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

// Same-tick "no energy" share for owned-room locateEnergy misses.
// Claims only grow within a tick, so a hauler with at least as much free
// capacity as one that already found nothing would also find nothing.
let noEnergyTick = -1;
const noEnergyFloor = Object.create(null);

function resetNoEnergyShare() {
    if (noEnergyTick === Game.time) return;
    noEnergyTick = Game.time;
    for (const k in noEnergyFloor) delete noEnergyFloor[k];
}

function knownNoEnergy(room, free) {
    if (!room || typeof free !== 'number') return false;
    resetNoEnergyShare();
    const floor = noEnergyFloor[room.name];
    return floor !== undefined && free >= floor;
}

function noteNoEnergy(room, free) {
    if (!room || typeof free !== 'number') return;
    resetNoEnergyShare();
    const prev = noEnergyFloor[room.name];
    if (prev === undefined || free < prev) noEnergyFloor[room.name] = free;
}

// BEGIN haulerAwayFromColony
function haulerAwayFromColony(roomName, memory) {
    return !!(memory && memory.colony && roomName && roomName !== memory.colony &&
        !memory.safeModeJob && !memory.breachLoad && !memory.destination);
}
// END haulerAwayFromColony

// BEGIN haulerShouldWalkToHub
function haulerShouldWalkToHub(range) {
    return range > 8;
}
// END haulerShouldWalkToHub

// One myCreeps walk per room per tick. Each hauler used to rebuild this list.
function roomBurstHaulerSnapshot(room) {
    if (room._burstHaulerTick === Game.time && room._burstHaulerSnap) {
        return room._burstHaulerSnap;
    }
    const haulers = [];
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.memory && c.memory.role === 'hauler') haulers.push(c);
    }
    let burst = false;
    try {
        burst = roomHaulerBurstCount(room) > 1;
    } catch (e) {
        burst = false;
    }
    const snap = {haulers: haulers, burst: burst};
    room._burstHaulerTick = Game.time;
    room._burstHaulerSnap = snap;
    return snap;
}

// hau5728 (TTL 6) withdrew 867 from a tombstone and died holding 950 beside
// the E43S9 spawn: a load picked up this late is a load lost.
const HAULER_PICKUP_MIN_TTL = 30;

// A burst tender is recycled only after its surplus holds this long.
const HAULER_SURPLUS_HOLD = 300;

function haulerTooOldToPickup(creep) {
    return !!(creep && typeof creep.ticksToLive === 'number'
        && creep.ticksToLive < HAULER_PICKUP_MIN_TTL
        && creep.store && !creep.store.getUsedCapacity());
}

class RoleHauler {
    constructor(creep) {
        this.creep = creep;
        this.performRoleActions();
    }

    performRoleActions() {
        const t0 = Game.cpu.getUsed();
        if (fleeDangerousTile(this.creep)) return;
        this.housekeeping()
        // A colony hauler stranded in a remote room cannot deliver or locate
        // energy there (both only look at creep.room). Walk it home instead.
        if (haulerAwayFromColony(this.creep.room.name, this.creep.memory)) {
            const colony = this.creep.memory.colony;
            delete this.creep.memory.energyDestination;
            // A lab duty is tied to the room it was planned in; drop it so it
            // does not stay pinned while the hauler walks home.
            if (this.creep.memory.labDuty) this.creep.memory.labDuty = undefined;
            const colonyRoom = Game.rooms[colony];
            // An unsafe storage spot falls back to heading for the colony room.
            if (colonyRoom && colonyRoom.storage
                && civilianSafeTileInRange(colonyRoom, colonyRoom.storage.pos, 1)) {
                civilianShibMove(this.creep, colonyRoom.storage, {range: 1});
            } else {
                civilianShibMove(this.creep, new RoomPosition(25, 25, colony), {range: 22});
            }
            return;
        }
        // The newer body is the tender. Once the bank catches up it
        // recycles instead of idling beside the veteran for a full life.
        if (this.creep.pos && civilianSafety.evacuate(this.creep)) return;
        if (fleeDangerousTile(this.creep)) return;
        if (this.retireBurstTender()) return;
        // Towers and an empty spawn still get this creep. A full room does
        // not spend it scanning pads to pack more energy into storage.
        if (lowPower.workerShouldIdle(this.idleView())) {
            if (this.creep.store.getUsedCapacity() > 0) {
                this.deliverResource();
                return;
            }
            this.idleNoWork();
            return;
        }
        if (this.runLabDuty()) return;
        let tag;
        if (this.creep.store.getUsedCapacity() > this.creep.store.getCapacity() * 0.2) {
            this.deliverResource();
            tag = 'ha.dl';
        } else {
            this.findResource();
            tag = 'ha.pk';
        }
        if (typeof noteHot === 'function') {
            const spent = Game.cpu.getUsed() - t0;
            if (spent >= 6) noteHot(tag, this.creep.room.name, spent);
        }
    }

    housekeeping() {
        publicStatusSay(this.creep, ICONS.haul);
        if (this.creep.store[RESOURCE_ENERGY]
            && this.creep.room.energyAvailable < this.creep.room.energyCapacityAvailable) {
            this.creep.opportunisticFill();
        }
    }

    deliverResource() {
        this.dropUnsafeDestinations();
        if (this.creep.memory.energyDestination) delete this.creep.memory.energyDestination;
        if (!this.creep.haulerDelivery() && this.creep.store.getUsedCapacity() > 0) {
            this.idleNoWork();
            return;
        }
        const destId = this.creep.memory.storageDestination;
        const dest = liveObject(destId);
        if (dest && !civilianSafeTileInRange(this.creep.room, dest.pos, 1)) {
            delete this.creep.memory.storageDestination;
            if (typeof this.creep.clearShibMove === 'function') this.creep.clearShibMove();
            fleeDangerousTile(this.creep);
        }
    }

    // A pickup or delivery target with no safe tile in working range is dropped,
    // so the next pick is a safe one.
    dropUnsafeDestinations() {
        const mem = this.creep.memory;
        const keys = ['energyDestination', 'storageDestination'];
        for (let i = 0; i < keys.length; i++) {
            const id = mem[keys[i]];
            if (!id) continue;
            const obj = liveObject(id);
            if (obj && !civilianSafeTileInRange(this.creep.room, obj.pos, 1)) delete mem[keys[i]];
        }
    }

    idleView() {
        const creep = this.creep;
        const room = creep.room;
        if (!lowPower.isOn(room)) return {lowPower: false};
        const energy = (creep.store && creep.store[RESOURCE_ENERGY]) || 0;
        const used = creep.store ? creep.store.getUsedCapacity() : 0;
        return {
            lowPower: lowPower.isOn(room),
            towerLow: !!(room && closestTowerUnder(creep.pos, room, towerFillFloor(room))),
            spawnHungry: !!(room && spawnEnergyHungry(room)),
            carriedOther: used > energy,
            job: !!(creep.memory && (creep.memory.safeModeJob || creep.memory.breachLoad)),
        };
    }

    findResource() {
        this.dropUnsafeDestinations();
        const creep = this.creep;
        const room = creep.room;
        // Too close to death to carry a new load anywhere. Not a room miss, so
        // it skips noteNoEnergy and leaves the pile for the next hauler.
        if (haulerTooOldToPickup(creep)) {
            if (creep.memory.energyDestination) delete creep.memory.energyDestination;
            this.idleNoWork();
            return;
        }
        // Owned rooms only: locateEnergy has side effects (hostile loot
        // destroy) elsewhere. The final pick is claim-weighted, so it is
        // not shared — only a search that found nothing is.
        const shareable = !!(room && room.controller && room.controller.my
            && !creep.memory.energyDestination);
        const free = creep.store.getFreeCapacity();
        // A shared miss is just a cheaper answer to the same search: it
        // skips locateEnergy, never the outcome. Found -> withdraw; not
        // found (fresh or shared) -> the one idle exit below.
        const found = !(shareable && knownNoEnergy(room, free)) && creep.locateEnergy();
        let unsafeDest = false;
        if (found) {
            const energyDest = liveObject(creep.memory.energyDestination);
            if (energyDest && !civilianSafeTileInRange(room, energyDest.pos, 1)) {
                delete creep.memory.energyDestination;
                unsafeDest = true;
            } else {
                creep.withdrawResource();
                return;
            }
        }
        // An unsafe pickup is not a room-wide miss, so it is never shared.
        if (shareable && !unsafeDest) noteNoEnergy(room, free);
        this.idleNoWork();
    }

    // The one owner of "this hauler has nothing to do this tick". Every
    // no-work path calls this; none calls parkIdle() directly, so a new early
    // return cannot add another park site.
    idleNoWork() {
        return this.parkIdle();
    }

    // Empty, or loaded with nowhere to stand: off the exit, then off-road
    // near the hub. Never sit on an exit or a road chokepoint.
    parkIdle() {
        const creep = this.creep;
        if (fleeDangerousTile(creep)) return true;
        const pos = creep.pos;
        if (pos && pos.isExit && pos.isExit()) {
            return creep.idleFor(5);
        }
        const room = creep.room;
        const hub = room && (room.hub
            || (room.storage && room.storage.pos)
            || (room.terminal && room.terminal.pos)
            || (room.spawns && room.spawns[0] && room.spawns[0].pos));
        const range = hub && pos && pos.getRangeTo ? pos.getRangeTo(hub) : 0;
        if (hub && haulerShouldWalkToHub(range)) {
            if (!civilianSafeTileInRange(room, hub, 4)) return creep.idleFor(5);
            if (armedHostilesInRoom(room).length) {
                civilianShibMove(creep, hub, {range: 4, offRoad: true});
            } else {
                creep.shibMove(hub, {range: 4, offRoad: true});
            }
            return true;
        }
        return creep.idleFor(5);
    }

    // Lab-side duties moved off labTech (power feed, factory, ghodium, cleanup,
    // overflow, ally energy). Hauled through here, not haulerDelivery, so
    // non-energy loads are not dumped into storage.
    runLabDuty() {
        const creep = this.creep;
        const room = creep.room;
        if (!room) return false;
        let duty = creep.memory.labDuty;
        if (duty && !this.labDutyLive(duty)) {
            creep.memory.labDuty = undefined;
            duty = undefined;
        }
        if (!duty) {
            if (creep.store.getUsedCapacity() > 0) return false;
            if (this.emergencyEnergyNeed(room)) return false;
            const planned = RoleLabTech.planHaulerDuty(room, creep);
            if (!planned) return false;
            duty = creep.memory.labDuty = {
                withdrawTarget: planned.withdrawTarget,
                deliveryTarget: planned.deliveryTarget,
                resource: planned.resource,
                amount: planned.amount,
                pickedUp: false,
            };
            RoleLabTech.noteEdCount('dutyHauler');
        }
        return this.stepLabDuty(duty);
    }

    emergencyEnergyNeed(room) {
        return !!(closestTowerUnder(this.creep.pos, room, towerFillFloor(room)) || spawnEnergyHungry(room));
    }

    labDutyLive(duty) {
        const dest = Game.getObjectById(duty.deliveryTarget);
        if (!dest || !dest.store) return false;
        if (duty.pickedUp) return (this.creep.store[duty.resource] || 0) > 0;
        const src = Game.getObjectById(duty.withdrawTarget);
        if (!src) return false;
        if (!src.store) return (src.amount || 0) > 0;
        return (src.store[duty.resource] || 0) > 0;
    }

    stepLabDuty(duty) {
        const creep = this.creep;
        if (!duty.pickedUp) {
            const src = Game.getObjectById(duty.withdrawTarget);
            if (!src) {
                creep.memory.labDuty = undefined;
                return false;
            }
            if (!civilianSafeTileInRange(creep.room, src.pos, 1)) {
                creep.memory.labDuty = undefined;
                return false;
            }
            if (!creep.pos.isNearTo(src)) {
                civilianShibMove(creep, src);
                return true;
            }
            const free = creep.store.getFreeCapacity(duty.resource);
            const have = src.store ? (src.store[duty.resource] || 0) : (src.amount || 0);
            const amount = Math.min(duty.amount || have, free, have);
            if (!(amount > 0)) {
                creep.memory.labDuty = undefined;
                return false;
            }
            const result = src.store ? creep.withdraw(src, duty.resource, amount) : creep.pickup(src);
            if (result !== OK) {
                creep.memory.labDuty = undefined;
                return false;
            }
            duty.pickedUp = true;
            return true;
        }
        const dest = Game.getObjectById(duty.deliveryTarget);
        if (!dest || !dest.store) {
            creep.memory.labDuty = undefined;
            return false;
        }
        if (!civilianSafeTileInRange(creep.room, dest.pos, 1)) {
            creep.memory.labDuty = undefined;
            return false;
        }
        if (!creep.pos.isNearTo(dest)) {
            civilianShibMove(creep, dest);
            return true;
        }
        const carried = creep.store[duty.resource] || 0;
        const amount = Math.min(carried, dest.store.getFreeCapacity(duty.resource) || 0);
        if (amount > 0) creep.transfer(dest, duty.resource, amount);
        creep.memory.labDuty = undefined;
        return true;
    }

    retireBurstTender() {
        const creep = this.creep;
        const room = creep.room;
        if (!creep.memory || creep.spawning || !room) return false;
        // One rule: a demand-driven recycle needs the surplus to hold
        // continuously for HAULER_SURPLUS_HOLD ticks. Reset on returned demand.
        const clearHold = () => {
            if (typeof creep.clearSurplusHold === 'function') creep.clearSurplusHold();
            if (creep.memory) {
                delete creep.memory.surplusSince;
                delete creep.memory.quietSince;
            }
        };
        if (creep.memory.colony && room.name !== creep.memory.colony) {
            clearHold();
            return false;
        }
        const snap = roomBurstHaulerSnapshot(room);
        const duty = burstTenderRole(creep, snap.haulers, snap.burst);
        if (duty === 'keep') {
            if (creep.memory.tender) delete creep.memory.tender;
            clearHold();
            return false;
        }
        creep.memory.tender = 1;
        if (duty !== 'retire') {
            // Burst (or any non-retire duty): demand is back, reset the hold.
            clearHold();
            return false;
        }
        // Keep working while the surplus holds. Recycle only after the timer runs out.
        // Real creeps always carry the shared hold helper (prototype.creep.js).
        // A bare stand-in without it has no hold timer and recycles at once.
        if (typeof creep.surplusHoldElapsed === 'function'
            && !creep.surplusHoldElapsed(HAULER_SURPLUS_HOLD)) return false;
        if (typeof creep.recycleCreep === 'function') creep.recycleCreep();
        return true;
    }
}

profiler.registerClass(RoleHauler, 'Hauler');
module.exports = RoleHauler;
module.exports.haulerAwayFromColony = haulerAwayFromColony;
module.exports.haulerShouldWalkToHub = haulerShouldWalkToHub;
module.exports.knownNoEnergy = knownNoEnergy;
module.exports.noteNoEnergy = noteNoEnergy;
module.exports.roomBurstHaulerSnapshot = roomBurstHaulerSnapshot;
module.exports.haulerTooOldToPickup = haulerTooOldToPickup;
