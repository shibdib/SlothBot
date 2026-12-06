/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const {
    getMiningRouteRooms,
    controllerReserveSlots,
    civilianShouldFlee,
    remoteEconomySuspended,
} = require('remoteMining');
const {travelRouteHops} = require('pathRoute');

const STAND_OFFSETS = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];

class RoleReserver {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        if (!this.creep.memory.other) this.creep.memory.other = {};
        this.performRoleActions();
    }

    performRoleActions() {
        if (civilianShouldFlee(this.creep)) {
            this.creep.memory.inPlace = undefined;
            if (this.creep.memory.other) this.creep.memory.other.stationary = undefined;
            this.creep.fleeHome(true);
            return;
        }
        const earlyDest = this.creep.memory.destination;
        if (earlyDest && remoteEconomySuspended(earlyDest)) return this.creep.recycleCreep();
        if (this.stationaryReserve()) return;

        // SK check only when relevant — skSafety scans hostiles/structures every call.
        if (this.needsSkSafety() && this.creep.skSafety()) {
            this.creep.memory.other.stationary = undefined;
            this.creep.memory.inPlace = undefined;
            return;
        }

        const dest = this.creep.memory.destination;
        if (!dest) return this.creep.recycleCreep();

        if (Game.time % 50 === 0 && this.creep.memory.colony) {
            const targets = ROOM_REMOTE_TARGETS[this.creep.memory.colony];
            if (targets && targets.length && !targets.some(s => s.room === dest)) {
                return this.creep.recycleCreep();
            }
            const intel = INTEL[dest];
            if (intel && (intel.level || intel.owner)) return this.creep.recycleCreep();
        }

        if (this.room.name !== dest) {
            // No miner on the remote yet: a reserver there only burns CLAIM TTL.
            if (reserverShouldHold(this.creep, dest)) {
                this.creep.idleFor(5);
                return;
            }
            this.travel(dest);
            return;
        }

        if (!this.creep.memory.inPlace) {
            this.getToController();
            return;
        }

        const controller = this.resolveController();
        if (!controller) {
            this.creep.memory.inPlace = undefined;
            this.getToController();
            return;
        }
        if (controller.owner) return this.creep.recycleCreep();

        // Already adjacent and reserving — no pathing.
        if (!controller.reservation || controller.reservation.username === MY_USERNAME) {
            if (this.creep.pos.isNearTo(controller) && reservationNotLanding(this.creep, controller)) {
                this.creep.memory.inPlace = undefined;
                return this.creep.recycleCreep();
            }
            this.reserveController(controller);
        } else if (!FRIENDLIES.includes(controller.reservation.username)) {
            this.attackController(controller);
        } else {
            this.creep.recycleCreep();
        }
    }

    /**
     * Adjacent to controller in a non-SK room: reserve/attack only.
     * Full path (recycle + SK) every 50 ticks.
     */
    stationaryReserve() {
        if (!this.creep.memory.inPlace) return false;
        if (this.needsSkSafety()) return false;
        if (Game.time % 50 === 0) return false;
        const dest = this.creep.memory.destination;
        if (!dest || this.room.name !== dest) return false;
        const controller = this.resolveController();
        if (!controller || !this.creep.pos.isNearTo(controller)) {
            this.creep.memory.inPlace = undefined;
            return false;
        }
        if (controller.owner) {
            this.creep.recycleCreep();
            return true;
        }
        if (reservationNotLanding(this.creep, controller)) {
            this.creep.memory.inPlace = undefined;
            this.creep.recycleCreep();
            return true;
        }
        if (!controller.reservation || controller.reservation.username === MY_USERNAME) {
            this.reserveController(controller);
        } else if (!FRIENDLIES.includes(controller.reservation.username)) {
            this.attackController(controller);
        } else {
            this.creep.recycleCreep();
        }
        return true;
    }

    needsSkSafety() {
        const here = INTEL[this.room.name];
        if (here && here.sk) return true;
        const dest = this.creep.memory.destination;
        if (dest && INTEL[dest] && INTEL[dest].sk) return true;
        if (global.isSourceKeeperRoomName) {
            if (global.isSourceKeeperRoomName(this.room.name)) return true;
            if (dest && global.isSourceKeeperRoomName(dest)) return true;
        }
        return false;
    }

    resolveController() {
        if (this.room.controller) return this.room.controller;
        const id = this.creep.memory.controllerId;
        if (id) {
            const obj = Game.getObjectById(id);
            if (obj) return obj;
        }
        return undefined;
    }

    getCachedControllerPos(roomName) {
        const mem = this.creep.memory;
        if (mem.ctrlX !== undefined && mem.ctrlY !== undefined && mem.ctrlRoom === roomName) {
            return new RoomPosition(mem.ctrlX, mem.ctrlY, roomName);
        }
        return null;
    }

    cacheControllerPos(pos) {
        this.creep.memory.ctrlX = pos.x;
        this.creep.memory.ctrlY = pos.y;
        this.creep.memory.ctrlRoom = pos.roomName;
    }

    travel(dest) {
        // Sticky claim-TTL abort — recycle from the role, never from inside shibMove.
        if (this.creep.memory._claimAbort === dest) {
            this.creep.memory.destination = undefined;
            return this.creep.recycleCreep();
        }

        const colony = this.creep.memory.colony;
        const route = colony ? getMiningRouteRooms(colony, dest) : [];
        const ctrl = this.getCachedControllerPos(dest);
        travelRouteHops(this.creep, dest, route, {
            target: ctrl || new RoomPosition(25, 25, dest),
            range: ctrl ? 1 : 23,
            claimRoute: true,
        });
    }

    getToController() {
        if (this.creep.fatigue > 0) return;

        const controller = this.resolveController();
        if (controller) {
            this.creep.memory.controllerId = controller.id;
            this.cacheControllerPos(controller.pos);
            if (this.creep.pos.isNearTo(controller)) {
                this.creep.memory.inPlace = true;
                return;
            }
            if (extraReserverShouldRecycle(this.creep, controller)) {
                return this.creep.recycleCreep();
            }
            const stand = pickReserveStand(this.creep, controller);
            if (stand) return this.creep.shibMove(stand, {range: 0});
            return this.creep.shibMove(controller, {range: 1});
        }

        const pos = this.getCachedControllerPos(this.room.name) || new RoomPosition(25, 25, this.room.name);
        if (this.creep.pos.isNearTo(pos)) {
            this.creep.memory.inPlace = true;
            return;
        }
        this.creep.shibMove(pos, {range: 1});
    }

    reserveController(controller) {
        switch (this.creep.reserveController(controller)) {
            case OK:
                this.creep.memory.other.stationary = true;
                if (!this.creep.memory.signed) {
                    this.creep.signController(controller, _.sample(RESERVE_ROOM_SIGNS));
                    this.creep.memory.signed = true;
                }
                this.updateReservationIntel(controller);
                break;
            case ERR_NOT_IN_RANGE:
                this.creep.memory.inPlace = undefined;
                if (this.creep.fatigue <= 0) this.creep.shibMove(controller, {range: 1});
                break;
            case ERR_INVALID_TARGET:
            case ERR_NO_BODYPART:
                return this.creep.recycleCreep();
        }
    }

    attackController(controller) {
        switch (this.creep.attackController(controller)) {
            case OK:
                this.creep.memory.other.stationary = true;
                if (!this.creep.memory.signed) {
                    this.creep.signController(controller, _.sample(RESERVE_ROOM_SIGNS));
                    this.creep.memory.signed = true;
                }
                controllerReserveSlots(this.room.name);
                break;
            case ERR_NOT_IN_RANGE:
                this.creep.memory.inPlace = undefined;
                if (this.creep.fatigue <= 0) this.creep.shibMove(controller, {range: 1});
                break;
        }
    }

    updateReservationIntel(controller) {
        // Throttle intel writes — not needed every tick.
        if (this.creep.memory._resIntelTick && this.creep.memory._resIntelTick + 10 > Game.time) return;
        this.creep.memory._resIntelTick = Game.time;
        const intel = INTEL[this.room.name];
        if (!intel) return;
        const ticks = controller.reservation && controller.reservation.username === MY_USERNAME
            ? controller.reservation.ticksToEnd : 0;
        intel.reservationExpires = Game.time + ticks;
        intel.reservation = MY_USERNAME;
        controllerReserveSlots(this.room.name);
    }
}

/**
 * Adjacent for 80 ticks and our reservation is still 0. A 1-CLAIM body
 * cannot create one (the +1 is decayed the same tick). Recycle so the next
 * body is sized from a live 0, not from a stale expires stamp.
 * Attacking a foreign reservation is not this.
 */
function reservationNotLanding(creep, controller) {
    if (!controller || controller.owner || !creep.pos.isNearTo(controller)) {
        delete creep.memory._resZeroSince;
        return false;
    }
    const res = controller.reservation;
    if (res && res.username !== MY_USERNAME) {
        delete creep.memory._resZeroSince;
        return false;
    }
    const mine = res && res.username === MY_USERNAME ? (res.ticksToEnd || 0) : 0;
    if (mine > 0) {
        delete creep.memory._resZeroSince;
        return false;
    }
    const since = creep.memory._resZeroSince;
    if (!since) {
        creep.memory._resZeroSince = Game.time;
        return false;
    }
    return since + 80 < Game.time;
}

const MINER_HOLD_MAX = 150;
const MINER_ROLES = ['remoteHarvester', 'harvester'];

function remoteHasMiner(dest) {
    try {
        const counts = require('spawnCounts');
        for (let i = 0; i < MINER_ROLES.length; i++) {
            if (counts.getCreepCount(undefined, MINER_ROLES[i], dest) > 0) return true;
        }
    } catch (e) {
        // Counting is advisory. If it fails, never hold the reserver.
        return true;
    }
    return false;
}

/**
 * Hold a reserver at home while its remote has no harvester, so it does not
 * arrive ahead of the miners. Bounded so it can never strand the creep.
 */
function reserverShouldHold(creep, dest) {
    const mem = creep.memory;
    if (!dest || creep.room.name === dest || mem.inPlace) {
        delete mem._minerHoldSince;
        return false;
    }
    if (remoteHasMiner(dest)) {
        delete mem._minerHoldSince;
        return false;
    }
    if (!mem._minerHoldSince) mem._minerHoldSince = Game.time;
    return Game.time - mem._minerHoldSince < MINER_HOLD_MAX;
}

function walkableControllerTiles(controller) {
    const tiles = [];
    if (!controller || !controller.pos) return tiles;
    const terrain = Game.map.getRoomTerrain(controller.pos.roomName);
    const x0 = controller.pos.x;
    const y0 = controller.pos.y;
    const roomName = controller.pos.roomName;
    for (let i = 0; i < STAND_OFFSETS.length; i++) {
        const x = x0 + STAND_OFFSETS[i][0];
        const y = y0 + STAND_OFFSETS[i][1];
        if (x < 0 || x > 49 || y < 0 || y > 49) continue;
        if (terrain.get(x, y) === TERRAIN_MASK_WALL) continue;
        const pos = new RoomPosition(x, y, roomName);
        if (pos.checkForObstacleStructure && pos.checkForObstacleStructure()) continue;
        tiles.push(pos);
    }
    return tiles;
}

function pickReserveStand(creep, controller) {
    const tiles = walkableControllerTiles(controller);
    let occupied = null;
    for (let i = 0; i < tiles.length; i++) {
        const pos = tiles[i];
        if (creep.pos.isEqualTo(pos)) return pos;
        const occ = pos.checkForCreep && pos.checkForCreep();
        if (!occ || occ.id === creep.id) return pos;
        if (!occupied) occupied = pos;
    }
    return occupied;
}

function extraReserverShouldRecycle(creep, controller) {
    if (!controller || creep.pos.isNearTo(controller)) return false;
    const tiles = walkableControllerTiles(controller);
    if (!tiles.length) return true;
    let takenByOther = 0;
    let occupantTtl = 0;
    for (let i = 0; i < tiles.length; i++) {
        const occ = tiles[i].checkForCreep && tiles[i].checkForCreep();
        if (!occ || occ.id === creep.id || !occ.my) continue;
        if (occ.memory && occ.memory.role === 'reserver') {
            takenByOther++;
            const ttl = occ.ticksToLive || 0;
            if (ttl > occupantTtl) occupantTtl = ttl;
        }
    }
    if (takenByOther < tiles.length) return false;
    return occupantTtl > 50;
}

profiler.registerClass(RoleReserver, 'Reserver');
module.exports = RoleReserver;
