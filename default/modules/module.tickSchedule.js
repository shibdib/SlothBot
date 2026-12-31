'use strict';
/*
 * The one shared tick schedule for sliced periodic jobs (pure: no game state,
 * only optional global phase overrides). module.energyLedger,
 * module.energyTracker and module.grafana all ask this module, so no job can
 * pick its own phase and collide with another one.
 *
 * Layout per PERIOD (20) ticks, defaults:
 *   ledger snap 6 -> close 7 (the only pair; extra leftover pairs would
 *   repeat the full creep/body-part walk)
 *   terminal ledger starts on 8; an in-progress rebuild may resume on a
 *   tick that is not a ledger, grafana or planner phase
 *   planner owns four phases (10, 2, 14, 18); plannerPeriod 5/10/20 uses
 *   four, two or one of them
 *   leftover free phases are remote-refresh ticks; each colony hashes onto
 *   one compatible with its spawn throttle so refreshes stay on cadence
 *   grafana 13 (reserved)
 *
 * Every canonical job owns a distinct tick. Grafana is shifted away from
 * the ledger snap/close phases and from the other jobs, including under
 * overrides (GRAFANA_PHASE / ENERGY_GRAFANA_PHASE, ENERGY_LEDGER_SNAP_PHASE,
 * ENERGY_TERMINAL_PHASE, ENERGY_REMOTE_PHASE, ENERGY_PLANNER_PHASE).
 * The close phase is always snap + 1 so a ledger pair is consecutive.
 */

const PERIOD = 20;
const MAX_LEDGER_SLOTS = 1;
const DEFAULTS = {
    snap: 6,
    terminal: 8,
    planner: [10, 2, 14, 18],
    grafana: 13,
};

function phaseOf(t) {
    const x = Math.round(Number(t) || 0);
    return ((x % PERIOD) + PERIOD) % PERIOD;
}

function pick(v, gv, dflt) {
    let x = v;
    if (x == null) x = gv;
    if (typeof x !== 'number' || !isFinite(x)) x = dflt;
    return phaseOf(x);
}

function overrideKey(overrides) {
    const o = overrides || {};
    const g = typeof global !== 'undefined' ? global : {};
    return [
        o.snapPhase, o.terminalPhase, o.remotePhase, o.plannerPhase, o.grafanaPhase,
        g.ENERGY_LEDGER_SNAP_PHASE, g.ENERGY_TERMINAL_PHASE, g.ENERGY_REMOTE_PHASE,
        g.ENERGY_PLANNER_PHASE, g.GRAFANA_PHASE, g.ENERGY_GRAFANA_PHASE,
    ].join(',');
}

let cachedKey = null;
let cachedSched = null;

function _resetForTest() {
    cachedKey = null;
    cachedSched = null;
}

function resolve(overrides) {
    const key = overrideKey(overrides);
    if (cachedSched && cachedKey === key) return cachedSched;
    const o = overrides || {};
    const g = typeof global !== 'undefined' ? global : {};
    const snapPhase = pick(o.snapPhase, g.ENERGY_LEDGER_SNAP_PHASE, DEFAULTS.snap);
    const closePhase = (snapPhase + 1) % PERIOD;
    const occupied = new Set([snapPhase, closePhase]);
    const shiftAway = (phase) => {
        let p = phase;
        let guard = 0;
        while (occupied.has(p) && guard++ < PERIOD) p = (p + 1) % PERIOD;
        occupied.add(p);
        return p;
    };
    const terminalPhase = shiftAway(pick(o.terminalPhase, g.ENERGY_TERMINAL_PHASE, DEFAULTS.terminal));
    const plannerSeed = o.plannerPhase != null || g.ENERGY_PLANNER_PHASE != null
        ? pick(o.plannerPhase, g.ENERGY_PLANNER_PHASE, DEFAULTS.planner[0])
        : DEFAULTS.planner[0];
    const plannerPhases = [shiftAway(plannerSeed)];
    for (let i = 1; i < DEFAULTS.planner.length; i++) {
        const seed = DEFAULTS.planner[i] === plannerSeed
            ? (DEFAULTS.planner[i] + 1) % PERIOD
            : DEFAULTS.planner[i];
        plannerPhases.push(shiftAway(seed));
    }
    const grafanaPhase = shiftAway(pick(o.grafanaPhase,
        g.GRAFANA_PHASE != null ? g.GRAFANA_PHASE : g.ENERGY_GRAFANA_PHASE, DEFAULTS.grafana));
    const slots = [{before: snapPhase, after: closePhase}];
    const remotePref = o.remotePhase != null || g.ENERGY_REMOTE_PHASE != null
        ? pick(o.remotePhase, g.ENERGY_REMOTE_PHASE, 9)
        : 9;
    const remotePhases = [];
    if (!occupied.has(remotePref)) remotePhases.push(remotePref);
    for (let p = 0; p < PERIOD; p++) {
        if (occupied.has(p) || p === remotePref) continue;
        remotePhases.push(p);
    }
    const remotePhase = remotePhases.length ? remotePhases[0] : shiftAway(remotePref);
    const reservedPhases = [terminalPhase, remotePhase, plannerPhases[0], grafanaPhase];
    const result = {
        period: PERIOD,
        snapPhase, closePhase, grafanaPhase,
        terminalPhase, remotePhase, plannerPhase: plannerPhases[0],
        plannerPhases, remotePhases,
        reservedPhases, slots,
        maxLedgerSlots: MAX_LEDGER_SLOTS,
    };
    cachedKey = key;
    cachedSched = result;
    return result;
}

/** Ledger slot role on tick t for a resolved schedule, or null. */
function slotFor(sched, t) {
    const phase = phaseOf(t);
    const slots = sched.slots;
    for (let i = 0; i < slots.length; i++) {
        if (slots[i].before === phase) return {index: i, role: 'before', before: slots[i].before, after: slots[i].after};
        if (slots[i].after === phase) return {index: i, role: 'after', before: slots[i].before, after: slots[i].after};
    }
    return null;
}

function ledgerSlot(t, overrides) {
    return slotFor(resolve(overrides), t);
}

function isGrafana(t, overrides) {
    return phaseOf(t) === resolve(overrides).grafanaPhase;
}

function listHas(list, phase) {
    for (let i = 0; i < list.length; i++) {
        if (list[i] === phase) return true;
    }
    return false;
}

/** True when this tick is a planner tick for the given plannerPeriod (5/10/20). */
function isPlanner(t, period, overrides) {
    if (!period) return false;
    const s = resolve(overrides);
    const phase = phaseOf(t);
    const list = s.plannerPhases;
    if (period <= 5) return listHas(list, phase);
    if (period <= 10) return phase === list[0] || phase === list[2];
    return phase === list[0];
}

function roomHash(roomName) {
    const s = roomName || '';
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h + s.charCodeAt(i) * (i + 1)) | 0;
    return h;
}

/**
 * Colony-owned remote-refresh tick among leftover free phases.
 * When `interval` is the spawn throttle (REMOTE_INTERVAL=5), the pool is
 * leftover phases congruent to that colony's throttle offset so a pending
 * refresh always meets a queue tick inside one PERIOD.
 */
function isRemoteFor(roomName, t, overrides, interval) {
    const s = resolve(overrides);
    const phases = s.remotePhases;
    if (!phases.length) return phaseOf(t) === s.remotePhase;
    let pool = phases;
    const iv = interval > 0 ? interval : 0;
    if (iv) {
        const offset = (roomHash(roomName) >>> 0) % iv;
        const compat = [];
        for (let i = 0; i < phases.length; i++) {
            if ((phases[i] % iv) === offset) compat.push(phases[i]);
        }
        if (compat.length) pool = compat;
    }
    const idx = ((roomHash(roomName) % pool.length) + pool.length) % pool.length;
    return phaseOf(t) === pool[idx];
}

/**
 * In-progress terminal rebuilds resume here: not a ledger slot, grafana
 * tick or planner tick. New rebuilds still start on terminalPhase.
 */
function canResume(t, overrides) {
    const s = resolve(overrides);
    if (slotFor(s, t)) return false;
    const phase = phaseOf(t);
    if (phase === s.grafanaPhase) return false;
    return !listHas(s.plannerPhases, phase);
}

/** job: 'terminal' | 'remote' | 'planner' | 'grafana'. */
function isJob(t, job, overrides) {
    const s = resolve(overrides);
    const phase = phaseOf(t);
    if (job === 'terminal') return phase === s.terminalPhase;
    if (job === 'remote') return listHas(s.remotePhases, phase);
    if (job === 'planner') return listHas(s.plannerPhases, phase);
    if (job === 'grafana') return phase === s.grafanaPhase;
    const named = s[job + 'Phase'];
    return typeof named === 'number' && phase === named;
}

module.exports = {
    PERIOD,
    MAX_LEDGER_SLOTS,
    phaseOf,
    resolve,
    slotFor,
    ledgerSlot,
    isGrafana,
    isPlanner,
    isRemoteFor,
    canResume,
    isJob,
    _resetForTest,
};
