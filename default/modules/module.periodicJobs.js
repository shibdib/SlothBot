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
    COLLECT: 'collect',
};

// Combined periodic CPU allowed on any single tick, and the default cost of one
// slice per kind. Ledger and market remain mutually exclusive; incremental
// collection may share a tick with at most one of them, and only while the sum
// of their declared costs stays within the cap.
const COMBINED_CPU_CAP = 3;
const SLICE_CPU = {
    [KIND.LEDGER]: 1.5,
    [KIND.MARKET]: 1.5,
    [KIND.COLLECT]: 1.5,
};

let claimed = {tick: -1, kind: null, collect: false, cpu: 0};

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
 * Mutual exclusion for terminal ledger steps vs market-book fetches, plus a
 * shared claim for incremental collection.
 * A reserved tick always refuses. The first non-collect kind to claim a tick
 * owns it. Collection may share the tick with that owner only while the
 * combined declared CPU stays within COMBINED_CPU_CAP; otherwise it yields.
 * `cpu` is the caller's slice cost and defaults to the kind's SLICE_CPU.
 */
function claimKind(kind, time, cpu) {
    const t = time != null ? time : (typeof Game !== 'undefined' ? Game.time : 0);
    if (!tickOpen(t)) return false;
    if (claimed.tick !== t) claimed = {tick: t, kind: null, collect: false, cpu: 0};
    const cost = cpu != null ? cpu : (SLICE_CPU[kind] != null ? SLICE_CPU[kind] : COMBINED_CPU_CAP);
    if (kind === KIND.COLLECT) {
        if (claimed.collect) return true;
        if (claimed.cpu + cost > COMBINED_CPU_CAP) return false;
        claimed.collect = true;
        claimed.cpu += cost;
        return true;
    }
    if (claimed.kind) {
        return claimed.kind === kind;
    }
    if (claimed.cpu + cost > COMBINED_CPU_CAP) return false;
    claimed.kind = kind;
    claimed.cpu += cost;
    return true;
}

function claimedKind(time) {
    const t = time != null ? time : (typeof Game !== 'undefined' ? Game.time : 0);
    return claimed.tick === t ? claimed.kind : null;
}

/** Declared periodic CPU claimed on this tick (0 when nothing claimed it). */
function claimedCpu(time) {
    const t = time != null ? time : (typeof Game !== 'undefined' ? Game.time : 0);
    return claimed.tick === t ? claimed.cpu : 0;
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
    claimed = {tick: -1, kind: null, collect: false, cpu: 0};
}

module.exports = {
    PERIOD,
    ENERGY_SNAP,
    ENERGY_CLOSE,
    GRAFANA_DEFAULT,
    COMBINED_CPU_CAP,
    SLICE_CPU,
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
    claimedCpu,
    empireSyncDue,
    _resetForTest,
};
