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

// Engine values, used when the game constants are not defined (node harnesses).
const DOWNGRADE_TABLE = {1: 20000, 2: 10000, 3: 20000, 4: 40000, 5: 80000, 6: 120000, 7: 150000, 8: 200000};
const SAFE_MODE_THRESHOLD = 5000;

// Hysteresis around the safe-mode floor. The keeper starts restoring the
// downgrade timer once it is below floor + LOW, and keeps spending until the
// timer is back at floor + HIGH. An upgrade tick restores only
// CONTROLLER_DOWNGRADE_RESTORE (100) ticks, so the timer is never allowed to
// drift down to the last few thousand ticks.
const TEMPLE_RESTORE_LOW_MARGIN = 10000;
const TEMPLE_RESTORE_HIGH_MARGIN = 25000;

/**
 * Lowest ticksToDowngrade at which activateSafeMode still works for this
 * level: CONTROLLER_DOWNGRADE[level] / 2 - CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD
 * (70000 at RCL7). Below it the engine answers ERR_TIRED.
 * @param {number} level
 * @returns {number}
 */
function templeSafeModeLimit(level) {
    const table = typeof CONTROLLER_DOWNGRADE !== 'undefined' ? CONTROLLER_DOWNGRADE : DOWNGRADE_TABLE;
    const threshold = typeof CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD === 'number'
        ? CONTROLLER_DOWNGRADE_SAFEMODE_THRESHOLD : SAFE_MODE_THRESHOLD;
    return Math.max(0, Math.floor((table[level] || 0) / 2) - threshold);
}

/** True when the controller timer is high enough for safe mode to be available. */
function templeSafeModeReady(room) {
    const ctrl = room && room.controller;
    if (!ctrl || ctrl.ticksToDowngrade == null) return false;
    return ctrl.ticksToDowngrade >= templeSafeModeLimit(ctrl.level || 0);
}

/**
 * RCL hold. True when a temple controller is at its level cap and upgrading
 * would only add progress. At the cap the keeper spends only to restore the
 * downgrade timer: it starts below the safe-mode floor + LOW margin and keeps
 * spending (hysteresis, room.memory.templeRestore) until the floor + HIGH
 * margin, so safe mode stays available. Below the cap, and for non-temple
 * rooms, nothing is held.
 *
 * The last progress point is never spent (that would level the room to RCL8).
 * Spending only to restore the timer adds ~1 progress per 100 ticks, so that
 * point is not reachable in practice. If it is reached anyway the keeper is
 * held, the room records room.memory.templeLevelCap (surfaced in plan meta),
 * and the room downgrades naturally until an operator clears the temple flag.
 * @param {Room} room
 * @returns {boolean}
 */
function templeUpgradeHeld(room) {
    if (!isTempleRoom(room)) return false;
    const ctrl = room && room.controller;
    if (!ctrl) return false;
    const level = ctrl.level || 0;
    if (level < templeRclCap(room)) return false;
    const mem = room.memory;
    const total = ctrl.progressTotal || 0;
    if (total && total - (ctrl.progress || 0) <= 1) {
        if (mem && !mem.templeLevelCap) mem.templeLevelCap = Game.time;
        return true;
    }
    if (mem && mem.templeLevelCap) delete mem.templeLevelCap;
    if (ctrl.ticksToDowngrade == null) return true;
    const limit = templeSafeModeLimit(level);
    let restoring = !!(mem && mem.templeRestore);
    if (ctrl.ticksToDowngrade < limit + TEMPLE_RESTORE_LOW_MARGIN) restoring = true;
    else if (ctrl.ticksToDowngrade >= limit + TEMPLE_RESTORE_HIGH_MARGIN) restoring = false;
    if (mem && restoring !== !!mem.templeRestore) {
        if (restoring) mem.templeRestore = true;
        else delete mem.templeRestore;
    }
    return !restoring;
}

module.exports = {
    isTempleRoom,
    clearTempleRoom,
    templeRclCap,
    templeUpgradeHeld,
    templeSafeModeLimit,
    templeSafeModeReady,
    TEMPLE_RESTORE_LOW_MARGIN,
    TEMPLE_RESTORE_HIGH_MARGIN,
    TEMPLE_RCL_CAP,
    TEMPLE_UPGRADER_COUNT,
    TEMPLE_UPGRADER_WORK,
    TEMPLE_ENERGY_TARGET,
};
