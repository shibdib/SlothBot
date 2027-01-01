/*
 * Shared periodic-job schedule.
 *
 * Grafana and the energy ledger keep their own phases via module.tickSchedule.
 * Every other periodic job (remote refresh, terminal ledger, planner,
 * market-book fetch) consults this module so it never lands on those ticks —
 * including extra ledger slots, GRAFANA_PHASE overrides, and resumed chunks
 * of an in-progress job.
 *
 * This is a collision veto, not a cadence change: callers keep their existing
 * periods and skip a reserved tick instead of doing the work there.
 */

'use strict';

const tickSchedule = require('module.tickSchedule');
const PERIOD = 20;
const ENERGY_SNAP = 6;
const ENERGY_CLOSE = 7;
const GRAFANA_DEFAULT = 13;

const KIND = {
    LEDGER: 'ledger',
    MARKET: 'market',
};

let claimed = {tick: -1, kind: null};

function grafanaPhase(interval) {
    const n = interval > 0 ? interval : PERIOD;
    const raw = tickSchedule.resolve().grafanaPhase;
    return ((raw | 0) % n + n) % n;
}

function phaseOf(time, interval) {
    const n = interval > 0 ? interval : PERIOD;
    const t = time != null ? time : (typeof Game !== 'undefined' ? Game.time : 0);
    return ((t % n) + n) % n;
}

function reservedPhase(phase, interval) {
    const n = interval > 0 ? interval : PERIOD;
    const s = tickSchedule.resolve();
    const p = ((phase % n) + n) % n;
    if (p === (s.grafanaPhase % n)) return true;
    const slots = s.slots;
    for (let i = 0; i < slots.length; i++) {
        if (p === (slots[i].before % n) || p === (slots[i].after % n)) return true;
    }
    return false;
}

/** True when this tick is free of Grafana and both energy-ledger phases. */
function tickOpen(time, interval) {
    return !reservedPhase(phaseOf(time, interval), interval);
}

function isGrafanaTick(time, interval) {
    return phaseOf(time, interval) === grafanaPhase(interval);
}

function isEnergyLedgerTick(time, interval) {
    const p = phaseOf(time, interval);
    const n = interval > 0 ? interval : PERIOD;
    const s = tickSchedule.resolve();
    const slots = s.slots;
    for (let i = 0; i < slots.length; i++) {
        if (p === (slots[i].before % n) || p === (slots[i].after % n)) return true;
    }
    return false;
}

/**
 * Mutual exclusion for terminal ledger steps vs market-book fetches.
 * A reserved tick always refuses. The first kind to claim a tick owns it.
 */
function claimKind(kind, time) {
    const t = time != null ? time : (typeof Game !== 'undefined' ? Game.time : 0);
    if (!tickOpen(t)) return false;
    if (claimed.tick === t && claimed.kind && claimed.kind !== kind) return false;
    claimed.tick = t;
    claimed.kind = kind;
    return true;
}

function claimedKind(time) {
    const t = time != null ? time : (typeof Game !== 'undefined' ? Game.time : 0);
    return claimed.tick === t ? claimed.kind : null;
}

/**
 * Once per 50-tick window, on that window's first open tick. Used for the
 * empire plan-sync that used to sit on % 50 === 13 (a Grafana tick).
 */
function empireSyncDue(time) {
    const t = time != null ? time : (typeof Game !== 'undefined' ? Game.time : 0);
    if (!tickOpen(t)) return false;
    const base = t - (t % 50);
    for (let i = 0; i < 50; i++) {
        if (tickOpen(base + i)) return t === base + i;
    }
    return false;
}

function _resetForTest() {
    claimed = {tick: -1, kind: null};
    tickSchedule._resetForTest();
}

module.exports = {
    PERIOD,
    ENERGY_SNAP,
    ENERGY_CLOSE,
    GRAFANA_DEFAULT,
    KIND,
    grafanaPhase,
    phaseOf,
    reservedPhase,
    tickOpen,
    isGrafanaTick,
    isEnergyLedgerTick,
    claimKind,
    claimedKind,
    empireSyncDue,
    _resetForTest,
};
