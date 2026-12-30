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

/**
 * True only when the owned room has the explicit temple flag set.
 * @param {Room|string} room - a Room object or a room name.
 * @returns {boolean}
 */
const TEMPLE_RCL_CAP = 7;
const TEMPLE_UPGRADER_COUNT = 1;

function isTempleRoom(room) {
    if (!room) return false;
    if (typeof room === 'object' && room.memory && room.memory.temple === true) return true;
    const name = typeof room === 'string' ? room : room.name;
    if (!name || typeof Memory === 'undefined' || !Memory.rooms) return false;
    const mem = Memory.rooms[name];
    return !!(mem && mem.temple === true);
}

function templeRclCap(room) {
    return isTempleRoom(room) ? TEMPLE_RCL_CAP : 8;
}

module.exports = {
    isTempleRoom,
    templeRclCap,
    TEMPLE_RCL_CAP,
    TEMPLE_UPGRADER_COUNT,
};
