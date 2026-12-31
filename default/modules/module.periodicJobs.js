/*
 * Shared periodic-job schedule.
 *
 * Grafana and the energy ledger keep their own phases. The ledger samples on
 * 6/7 by default and relocates to its fallback pair when GRAFANA_PHASE is
 * overridden onto either of them; this module reads the ledger's active pair
 * so the reserved set follows that relocation. Every other periodic job
 * (remote refresh, terminal ledger, planner, market-book fetch) consults this
 * module so it never lands on those ticks — including when GRAFANA_PHASE is
 * overridden, and including resumed chunks of an in-progress job.
 *
 * This is a collision veto, not a cadence change: callers keep their existing
 * periods and skip a reserved tick instead of doing the work there.
 */

'use strict';

const PERIOD = 20;
// Default energy-ledger phases. The live pair comes from ledgerPhases().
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
    try {
        const persist = require('module.memoryPersist');
        if (persist && typeof persist.statsPhase === 'function') return persist.statsPhase(n);
    } catch (e) { /* optional during tests */ }
    const raw = typeof GRAFANA_PHASE === 'number' ? GRAFANA_PHASE : GRAFANA_DEFAULT;
    return ((raw | 0) % n + n) % n;
}

function phaseOf(time, interval) {
    const n = interval > 0 ? interval : PERIOD;
    const t = time != null ? time : (typeof Game !== 'undefined' ? Game.time : 0);
    return ((t % n) + n) % n;
}

/**
 * Phases the energy ledger currently samples on. The ledger owns the relocation
 * logic (default 6/7, fallback pair when Grafana is overridden onto them), so
 * the schedule asks it instead of hardcoding the pair.
 */
function ledgerPhases(interval) {
    const n = interval > 0 ? interval : PERIOD;
    const raw = require('module.energyLedger').activePhases();
    const list = Array.isArray(raw) ? raw : Object.values(raw || {});
    return list.map((p) => (((p | 0) % n) + n) % n);
}

function reservedPhase(phase, interval) {
    const n = interval > 0 ? interval : PERIOD;
    if (ledgerPhases(n).indexOf(phase) !== -1) return true;
    return phase === grafanaPhase(n);
}

/** True when this tick is free of Grafana and both active energy-ledger phases. */
function tickOpen(time, interval) {
    return !reservedPhase(phaseOf(time, interval), interval);
}

function isGrafanaTick(time, interval) {
    return phaseOf(time, interval) === grafanaPhase(interval);
}

function isEnergyLedgerTick(time, interval) {
    const p = phaseOf(time, interval);
    return ledgerPhases(interval).indexOf(p) !== -1;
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
}

module.exports = {
    PERIOD,
    ENERGY_SNAP,
    ENERGY_CLOSE,
    GRAFANA_DEFAULT,
    KIND,
    grafanaPhase,
    phaseOf,
    ledgerPhases,
    reservedPhase,
    tickOpen,
    isGrafanaTick,
    isEnergyLedgerTick,
    claimKind,
    claimedKind,
    empireSyncDue,
    _resetForTest,
};
