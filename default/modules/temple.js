/*
 * Temple rooms: one explicit opt-in policy. A temple is an owned room whose
 * memory.temple === true. Absent or false is always a normal colony.
 *
 * A temple is a dense upgrade room held below RCL8: a fixed 20W/10C upgrader
 * block parked at the controller pad, fed by a dedicated 25C/25M hauler from
 * storage/terminal. Every temple decision (RCL cap, bodies, upgrader count,
 * pad feed, surplus eligibility, terminal reserves) lives here so the roles
 * and the body builders ask one place instead of scattering checks.
 *
 * This module requires nothing so any role, body builder or harness can load it.
 * templeFeedPads reads global.resolveControllerContainer and Game only when they
 * are defined at call time, so a harness that never calls it needs no globals.
 * Harnesses that stub module requires should load this real module instead of a
 * partial mock; it reads only room.memory.temple and room.controller.my.
 * Roles require it by the bare Screeps module id 'temple', so a harness stub map
 * must map that id to this file, e.g. temple: require('../default/modules/temple.js').
 */

const WORK_COST = 100;
const CARRY_COST = 50;
const MOVE_COST = 50;

// Default hold posture. A temple holds at this level unless memory.templeRcl says otherwise.
const TEMPLE_DEFAULT_RCL = 6;
const TEMPLE_MAX_HOLD_RCL = 7;

// Dense upgrader template: 20W/10C/20M (3500 energy at full size).
const TEMPLE_UPGRADER_WORK = 20;
const TEMPLE_UPGRADER_CARRY = 10;
const TEMPLE_UPGRADER_MOVE = 20;
const TEMPLE_UPGRADER_COUNT = 1;
const TEMPLE_UPGRADER_MAX_COUNT = 3;

// One tender hauler: 25C/25M.
const TEMPLE_HAULER_CARRY = 25;
const TEMPLE_HAULER_MOVE = 25;

// Hold-boundary release: once the controller timer is this low, upgrading is
// allowed even at the cap so the room cannot downgrade.
const TEMPLE_DOWNGRADE_FLOOR = 5000;

// Surplus eligibility: income comfortably above expense, sustained, with
// healthy stored energy.
const TEMPLE_SURPLUS_SPARE = 15;
const TEMPLE_SURPLUS_WINDOW = 1500;
const TEMPLE_SURPLUS_STORED = 100000;
const TEMPLE_EMPIRE_RESERVE = 200000;

// Terminal energy kept for the temple. It imports toward the target and never exports below it.
const TEMPLE_TERMINAL_ENERGY_FLOOR = 20000;
const TEMPLE_TERMINAL_ENERGY_TARGET = 50000;

function isTempleRoom(room) {
    return !!(room && room.memory && room.memory.temple === true
        && room.controller && room.controller.my);
}

/** Level the temple holds at. Always below 8. */
function templeRclTarget(room) {
    const n = room && room.memory && room.memory.templeRcl;
    if (typeof n === 'number' && n >= 1 && n <= TEMPLE_MAX_HOLD_RCL) return Math.floor(n);
    return TEMPLE_DEFAULT_RCL;
}

function templeDowngradeDue(room) {
    const ctrl = room && room.controller;
    if (!ctrl || typeof ctrl.ticksToDowngrade !== 'number') return false;
    return ctrl.ticksToDowngrade < TEMPLE_DOWNGRADE_FLOOR;
}

/**
 * Per-tick room ledger of upgrade spend already allowed, keyed by creep, so a
 * repeat check by the same creep in one tick is not counted twice.
 */
function templeSpendLedger(room) {
    let ledger = room._templeSpend;
    if (!ledger || ledger.tick !== Game.time) {
        ledger = room._templeSpend = {tick: Game.time, by: Object.create(null)};
    }
    return ledger;
}

/**
 * True when upgrading now would push the controller past its level boundary
 * while the temple is at or above its hold level. An upgrade spends
 * min(work, carried energy), so the cap is a progress headroom check and the
 * controller never crosses into the next level. A low downgrade timer
 * releases the hold while more than 1 point of headroom remains.
 */
function templeHoldsUpgrade(room, work, energy, who) {
    if (!isTempleRoom(room)) return false;
    const ctrl = room.controller;
    if (!(ctrl.level >= templeRclTarget(room))) return false;
    if (typeof ctrl.progress !== 'number' || typeof ctrl.progressTotal !== 'number') return false;
    // Spend already allowed this tick to the other upgraders counts against
    // the headroom, so several bodies cannot cross the held level together.
    const headroom = templeHeadroom(room, who);
    const spend = Math.min(work || 0, energy || 0);
    const by = templeSpendLedger(room).by;
    const key = String(who);
    by[key] = 0;
    // The hold is absolute: a spend at or above the headroom is always held,
    // even under a low downgrade timer (see templeRefreshShed).
    if (spend < headroom) {
        by[key] = spend;
        return false;
    }
    return true;
}

/** Progress points left before the held level, less spend other upgraders reserved this tick. */
function templeHeadroom(room, who) {
    const ctrl = room.controller;
    const ledger = templeSpendLedger(room);
    const key = String(who);
    let reserved = 0;
    for (const id in ledger.by) {
        if (id !== key) reserved += ledger.by[id];
    }
    return ctrl.progressTotal - ctrl.progress - reserved;
}

/**
 * Carried energy a held upgrader must shed so its next spend stays below the
 * level boundary while the downgrade timer needs a refresh. Any upgrade resets
 * the timer, so a spend of at most headroom - 1 refreshes it without leveling.
 * Zero when no refresh is due or there is no room for even a 1-point spend.
 */
function templeRefreshShed(room, energy, who) {
    if (!templeDowngradeDue(room)) return 0;
    const headroom = templeHeadroom(room, who);
    if (!(headroom > 1)) return 0;
    return Math.max(0, (energy || 0) - (headroom - 1));
}

function bodyCost(shape) {
    return shape.work * WORK_COST + shape.carry * CARRY_COST + shape.move * MOVE_COST;
}

/**
 * Dense upgrader template, scaled down only as far as the energy budget
 * forces. Never below 1 WORK from policy: a temple is not a 1-WORK keeper.
 * Returns the walking shape; the body builder zeroes MOVE when a tow truck
 * can place the body on its controller pad.
 */
function templeUpgraderPlan(energy) {
    const budget = energy > 0 ? energy : bodyCost({
        work: TEMPLE_UPGRADER_WORK, carry: TEMPLE_UPGRADER_CARRY, move: TEMPLE_UPGRADER_MOVE,
    });
    const shape = (w) => ({
        work: w,
        carry: Math.max(1, Math.ceil(w * TEMPLE_UPGRADER_CARRY / TEMPLE_UPGRADER_WORK)),
        move: Math.max(1, Math.ceil(w * TEMPLE_UPGRADER_MOVE / TEMPLE_UPGRADER_WORK)),
    });
    let work = TEMPLE_UPGRADER_WORK;
    while (work > 1 && bodyCost(shape(work)) > budget) work--;
    return shape(work);
}

/** Temple hauler 25C/25M, scaled to the energy budget. */
function templeHaulerPlan(energy) {
    const unit = CARRY_COST + MOVE_COST;
    const affordable = energy > 0 ? Math.floor(energy / unit) : TEMPLE_HAULER_CARRY;
    const carry = Math.max(1, Math.min(TEMPLE_HAULER_CARRY, affordable));
    return {carry, move: Math.min(TEMPLE_HAULER_MOVE, carry)};
}

/** Upgrader count for a temple. memory.templeUpgraders overrides the default, 1..3. */
function templeUpgraderNeed(room, maxWork) {
    const n = room && room.memory && room.memory.templeUpgraders;
    let count = TEMPLE_UPGRADER_COUNT;
    if (typeof n === 'number' && n >= 1) count = Math.min(TEMPLE_UPGRADER_MAX_COUNT, Math.floor(n));
    return {count, maxWork, backlog: 0};
}

/** Live controller pads a temple hauler fills: container first, then the controller link. */
function templeFeedPads(room) {
    const pads = [];
    if (!room) return pads;
    if (typeof global !== 'undefined' && typeof global.resolveControllerContainer === 'function') {
        const container = global.resolveControllerContainer(room);
        if (container && container.store) pads.push(container);
    }
    const linkId = room.memory && room.memory.controllerLink;
    if (linkId && typeof Game !== 'undefined' && Game.getObjectById) {
        const link = Game.getObjectById(linkId);
        if (link && link.store) pads.push(link);
    }
    return pads;
}

/** Where the temple hauler draws energy: storage first, then the terminal. */
function templeEnergySource(room) {
    if (!room) return null;
    const stores = [room.storage, room.terminal];
    for (let i = 0; i < stores.length; i++) {
        const s = stores[i];
        if (s && s.store && (s.store[RESOURCE_ENERGY] || 0) > 0) return s;
    }
    return null;
}

/**
 * Surplus eligibility for becoming a temple. Spare income must sit above the
 * floor with a flat or rising trend and healthy stored energy, and hold for
 * a sustained window. The empire reserve (total stored energy outside the
 * candidate) is passed in by the caller when known. Stamps
 * room.memory.templeSurplusSince while the condition holds and clears it on a break.
 */
function templeSurplusEligible(room, now, empireStored) {
    if (!room || !room.memory || !room.controller || !room.controller.my) return false;
    const info = room.energyInfo || {};
    const spare = info.spareIncome || 0;
    const trend = info.trend || 0;
    const stored = room.rawEnergy || 0;
    const empireOk = empireStored == null || empireStored >= TEMPLE_EMPIRE_RESERVE;
    const ok = spare >= TEMPLE_SURPLUS_SPARE && trend >= 0 && stored >= TEMPLE_SURPLUS_STORED && empireOk;
    if (!ok) {
        room.memory.templeSurplusSince = undefined;
        return false;
    }
    if (!room.memory.templeSurplusSince) room.memory.templeSurplusSince = now;
    return now - room.memory.templeSurplusSince >= TEMPLE_SURPLUS_WINDOW;
}

/** Temple energy is consumed locally: never exported and never counted as empire surplus. */
function templeExportBlocked(room, resourceType) {
    return isTempleRoom(room) && resourceType === RESOURCE_ENERGY;
}

function templeCountsAsEmpireSurplus(room) {
    return !isTempleRoom(room);
}

module.exports = {
    isTempleRoom,
    templeRclTarget,
    templeDowngradeDue,
    templeHoldsUpgrade,
    templeRefreshShed,
    templeUpgraderPlan,
    templeHaulerPlan,
    templeUpgraderNeed,
    templeFeedPads,
    templeEnergySource,
    templeSurplusEligible,
    templeExportBlocked,
    templeCountsAsEmpireSurplus,
    TEMPLE_DEFAULT_RCL,
    TEMPLE_UPGRADER_WORK,
    TEMPLE_UPGRADER_CARRY,
    TEMPLE_UPGRADER_MOVE,
    TEMPLE_HAULER_CARRY,
    TEMPLE_HAULER_MOVE,
    TEMPLE_DOWNGRADE_FLOOR,
    TEMPLE_SURPLUS_SPARE,
    TEMPLE_SURPLUS_WINDOW,
    TEMPLE_SURPLUS_STORED,
    TEMPLE_TERMINAL_ENERGY_FLOOR,
    TEMPLE_TERMINAL_ENERGY_TARGET,
};
