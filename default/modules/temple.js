/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Temple room mode. A temple is an owned room that is deliberately held at
 * a fixed posture instead of growing into a normal colony. It is opt-in and
 * explicit: the only signal is room.memory.temple === true. RCL, walls,
 * storage, or spawn count never imply temple state.
 *
 * To enter the mode:  Memory.rooms[roomName].temple = true
 * To clear the mode:  delete Memory.rooms[roomName].temple
 */

const TEMPLE_RCL_CAP = 7;
const TEMPLE_UPGRADER_COUNT = 1;
const TEMPLE_UPGRADER_WORK = 1;
const TEMPLE_ENERGY_TARGET = 20000;

/**
 * True only when the owned room has the explicit temple flag set.
 * @param {Room|string} room - a Room object or a room name.
 * @returns {boolean}
 */
function isTempleRoom(room) {
    if (!room) return false;
    if (typeof room === 'object' && room.memory) {
        if (room.memory.temple === true) return true;
        if (room.memory.temple === false) return false;
    }
    const name = typeof room === 'string' ? room : room.name;
    if (!name || typeof Memory === 'undefined' || !Memory.rooms) return false;
    const mem = Memory.rooms[name];
    return !!(mem && mem.temple === true);
}

function clearTempleRoom(room) {
    if (!room) return false;
    if (typeof room === 'object' && room.memory && 'temple' in room.memory) {
        delete room.memory.temple;
    }
    const name = typeof room === 'string' ? room : room.name;
    if (name && typeof Memory !== 'undefined' && Memory.rooms && Memory.rooms[name] && 'temple' in Memory.rooms[name]) {
        delete Memory.rooms[name].temple;
    }
    return true;
}

function templeRclCap(room) {
    return isTempleRoom(room) ? TEMPLE_RCL_CAP : 8;
}

// At or above the cap the keeper spends only when the downgrade timer is this
// close to running out. One upgrade tick resets the timer.
const TEMPLE_DOWNGRADE_MARGIN = 5000;

/**
 * RCL hold. True when a temple controller is at its level cap and upgrading
 * would only add progress. The keeper then spends only to reset the downgrade
 * timer, and never on the last progress point (that would level the room up).
 * Below the cap, and for non-temple rooms, nothing is held.
 * @param {Room} room
 * @returns {boolean}
 */
function templeUpgradeHeld(room) {
    if (!isTempleRoom(room)) return false;
    const ctrl = room && room.controller;
    if (!ctrl) return false;
    if ((ctrl.level || 0) < templeRclCap(room)) return false;
    const total = ctrl.progressTotal || 0;
    if (total && total - (ctrl.progress || 0) <= 1) return true;
    if (ctrl.ticksToDowngrade == null) return true;
    return ctrl.ticksToDowngrade > TEMPLE_DOWNGRADE_MARGIN;
}

module.exports = {
    isTempleRoom,
    clearTempleRoom,
    templeRclCap,
    templeUpgradeHeld,
    TEMPLE_DOWNGRADE_MARGIN,
    TEMPLE_RCL_CAP,
    TEMPLE_UPGRADER_COUNT,
    TEMPLE_UPGRADER_WORK,
    TEMPLE_ENERGY_TARGET,
};
