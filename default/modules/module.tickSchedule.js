'use strict';
/*
 * The one shared tick schedule for sliced periodic jobs (pure: no game state,
 * only optional global phase overrides). module.energyLedger,
 * module.energyTracker and module.grafana all ask this module, so no job can
 * pick its own phase and collide with another one.
 *
 * Layout per PERIOD (20) ticks, defaults:
 *   ledger snap 6 -> close 7 (slot 0, the legacy pair)
 *   terminal ledger 8, remote refresh 9, planner 10, grafana 13 (reserved)
 *   further ledger collection slots: consecutive (before, after) pairs on
 *   free phases, never on a reserved phase.
 *
 * Every job owns a distinct tick. Grafana is shifted away from the ledger
 * snap/close phases and from the other jobs, including under overrides
 * (GRAFANA_PHASE / ENERGY_GRAFANA_PHASE, ENERGY_LEDGER_SNAP_PHASE,
 * ENERGY_TERMINAL_PHASE, ENERGY_REMOTE_PHASE, ENERGY_PLANNER_PHASE).
 * The close phase is always snap + 1 so a ledger pair is consecutive.
 */

const PERIOD = 20;
const DEFAULTS = {snap: 6, terminal: 8, remote: 9, planner: 10, grafana: 13};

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

function resolve(overrides) {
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
    const remotePhase = shiftAway(pick(o.remotePhase, g.ENERGY_REMOTE_PHASE, DEFAULTS.remote));
    const plannerPhase = shiftAway(pick(o.plannerPhase, g.ENERGY_PLANNER_PHASE, DEFAULTS.planner));
    const grafanaPhase = shiftAway(pick(o.grafanaPhase,
        g.GRAFANA_PHASE != null ? g.GRAFANA_PHASE : g.ENERGY_GRAFANA_PHASE, DEFAULTS.grafana));
    const reservedPhases = [terminalPhase, remotePhase, plannerPhase, grafanaPhase];
    const reserved = new Set(reservedPhases);
    // Slot 0 is the ledger pair; the rest are filled in phase order.
    const slots = [{before: snapPhase, after: closePhase}];
    const used = new Set([snapPhase, closePhase]);
    for (let p = 0; p < PERIOD; p++) {
        if (used.has(p) || reserved.has(p)) continue;
        const q = p + 1;
        if (q >= PERIOD || reserved.has(q) || used.has(q)) continue;
        slots.push({before: p, after: q});
        used.add(p);
        used.add(q);
    }
    return {
        period: PERIOD,
        snapPhase, closePhase, grafanaPhase,
        terminalPhase, remotePhase, plannerPhase,
        reservedPhases, slots,
    };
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

/** job: 'terminal' | 'remote' | 'planner' | 'grafana'. */
function isJob(t, job, overrides) {
    const s = resolve(overrides);
    const phase = s[job + 'Phase'];
    return typeof phase === 'number' && phaseOf(t) === phase;
}

module.exports = {
    PERIOD,
    phaseOf,
    resolve,
    slotFor,
    ledgerSlot,
    isGrafana,
    isJob,
};
