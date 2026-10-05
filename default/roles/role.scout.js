/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

const profiler = require("tools.profiler");
const remoteMining = require("remoteMining");

class RoleScout {
    constructor(creep) {
        this.creep = creep;
        this.room = creep.room;
        this.performRoleActions();
    }

    performRoleActions() {
        const dest = this.creep.memory.destination;
        // A cleared destination used to reach scoutRoom and throw inside RoomPosition.
        // Recycle here so a hostile site stomp does not overwrite the walk home.
        if (!dest) {
            this.creep.recycleCreep();
            return;
        }
        // Remote-intel scouts are retired. Explorers fill those rooms; keep
        // only operation scouts (targetRooms / auxiliaryTargets).
        if (!(Memory.targetRooms && Memory.targetRooms[dest])
            && !(Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest])) {
            this.creep.recycleCreep();
            return;
        }
        if (this.abandonUnsafeDest(dest)) return;
        if (dest !== this.creep.room.name) {
            this.scoutRoom();
            return;
        }
        const intel = INTEL[this.room.name];
        if (!intel || intel.lastObservation !== Game.time) {
            this.room.cacheRoomIntel(!(intel && intel.cached));
        }
        this.scoutRoom();
        this.creep.moveToHostileConstructionSites();
    }

    /** 1-MOVE scouts must not walk into SK cores/towers, or stomp toward them. */
    abandonUnsafeDest(dest) {
        const room = this.creep.room;
        const inDest = dest && room.name === dest;
        if (inDest) {
            if (roomIsScoutUnsafe(room)) {
                this.creep.suicide();
                return true;
            }
            return false;
        }
        if (dest && remoteMining.skCombatBlocksMining(dest)) {
            this.creep.recycleCreep();
            return true;
        }
        return false;
    }

    housekeeping() {
        this.creep.say(ICONS.eye, true);
    }

    scoutRoom() {
        this.creep.scoutRoom();
    }
}

function roomIsScoutUnsafe(room) {
    if (!room) return false;
    if (room._scoutUnsafeTick === Game.time) return room._scoutUnsafe;
    let unsafe = false;
    const towers = room.towers || [];
    for (let i = 0; i < towers.length; i++) {
        if (towers[i] && !towers[i].my) {
            unsafe = true;
            break;
        }
    }
    if (!unsafe && room.invaderCore) unsafe = true;
    room._scoutUnsafeTick = Game.time;
    room._scoutUnsafe = unsafe;
    return unsafe;
}

profiler.registerClass(RoleScout, 'Scout');
module.exports = RoleScout;
