/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Stage b: suspend remotes that lose energy over a long window, measured by
 * the exact ledger (module.energyLedger), and recheck them later.
 *
 * Per remote, every ledger sample (one closed tick every PERIOD ticks) adds:
 *   delivered = xout - xin   energy carried out of the room by creeps (net)
 *   upkeep    = sum over creeps working that remote of body cost / lifetime
 * value/tick = mean(delivered) - mean(upkeep). Build and repair inside the
 * remote are already paid out of what is not carried out.
 *
 * A verdict needs MIN_SAMPLES samples (MIN_SAMPLES * PERIOD ticks of time).
 * value <= DROP_EPT drops it, unless the remote is short on haulers or its
 * reservation is down (a staffing problem: keep it, log it, let the spawner
 * catch up). A dropped remote is suspended through remoteEconomySuspended()
 * (no spawns, staff stand down) for RECHECK_AFTER ticks, then rechecked with a
 * fresh window. Every drop, keep-for-staffing and recheck is logged.
 *
 * State: Memory._rld (small). Survives global resets on purpose.
 */
'use strict';

const PERIOD = 20;
const MIN_SAMPLES = 500;      // 10,000 ticks of samples before any verdict
const DROP_EPT = -1;          // energy/tick; must be clearly negative
const HALVE_AT = 1500;        // rolling window: halve sums past 30,000 ticks
const RECHECK_AFTER = 20000;  // ticks a dropped remote stays suspended
const HAUL_SHORT = 0.8;       // carry capacity below 80% of need = hauler short
const RESERVE_SHORT = 1000;   // reservation ticks below this = reserver short
const LOG_CAP = 30;
const MAX_DROPS_PER_RUN = 1;
const RUN_EVERY = 100;

const UPKEEP_ROLES = {remoteHarvester: 1, remoteHauler: 1, reserver: 1, SKAttacker: 1};
const bodyCostCache = Object.create(null);

function mem() {
    if (typeof Memory === 'undefined') return null;
    let m = Memory._rld;
    if (!m || typeof m !== 'object') m = Memory._rld = {r: {}, rechecked: 0, log: []};
    if (!m.r) m.r = {};
    if (!m.log) m.log = [];
    if (!(m.rechecked >= 0)) m.rechecked = 0;
    return m;
}

function creepRemote(creep) {
    const m = creep && creep.memory;
    if (!m || !UPKEEP_ROLES[m.role]) return null;
    if (m.role === 'remoteHauler') return (m.other && m.other.remoteRoom) || null;
    return m.destination || null;
}

function upkeepPerTick(creep) {
    const name = creep.name;
    if (bodyCostCache[name] !== undefined) return bodyCostCache[name];
    const body = creep.body || [];
    let cost = 0;
    let claim = false;
    for (let i = 0; i < body.length; i++) {
        const t = body[i] && body[i].type;
        cost += (typeof BODYPART_COST !== 'undefined' && BODYPART_COST[t]) || 0;
        if (t === 'claim') claim = true;
    }
    const life = claim ? 600 : 1500;
    bodyCostCache[name] = cost / life;
    return bodyCostCache[name];
}

/** Per-tick creep upkeep by remote room name. */
function upkeepByRemote() {
    const out = Object.create(null);
    if (typeof Game === 'undefined' || !Game.creeps) return out;
    for (const name in Game.creeps) {
        const c = Game.creeps[name];
        const r = creepRemote(c);
        if (!r) continue;
        out[r] = (out[r] || 0) + upkeepPerTick(c);
    }
    for (const name in bodyCostCache) {
        if (!Game.creeps[name]) delete bodyCostCache[name];
    }
    return out;
}

/**
 * Called by the ledger once per closed sample with the non-owned rooms' flows.
 * @param {Array<{name:string, flow:{inc:object, sp:object}}>} rows
 */
function noteSamples(rows) {
    const m = mem();
    if (!m || !rows || !rows.length) return;
    const upkeep = upkeepByRemote();
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (!row || !row.name || !row.flow) continue;
        const e = m.r[row.name] || (m.r[row.name] = {n: 0, d: 0, u: 0});
        if (e.drop) continue;
        const inc = row.flow.inc || {};
        const sp = row.flow.sp || {};
        e.n++;
        e.d += (sp.xout || 0) - (inc.xin || 0);
        e.u += upkeep[row.name] || 0;
        if (e.n > HALVE_AT) {
            e.n /= 2;
            e.d /= 2;
            e.u /= 2;
        }
    }
}

function valuePerTick(e) {
    if (!e || !(e.n > 0)) return 0;
    return (e.d - e.u) / e.n;
}

function staffingShort(remoteName) {
    let rm = null;
    try {
        rm = require('remoteMining');
    } catch (e) {
        return null;
    }
    try {
        const bal = rm.haulBalanceFor(remoteName);
        if (bal && bal.need > 0 && bal.have < bal.need * HAUL_SHORT) return 'hauler';
        const sk = (rm.isSkRoomName && rm.isSkRoomName(remoteName))
            || (rm.isKeeperYieldRoom && rm.isKeeperYieldRoom(remoteName));
        if (!sk && rm.reservationTicksLeft(remoteName) < RESERVE_SHORT) return 'reserver';
    } catch (e) {
        return null;
    }
    return null;
}

function addLog(m, row) {
    m.log.push(row);
    while (m.log.length > LOG_CAP) m.log.shift();
    if (typeof log !== 'undefined' && log && log.a) {
        log.a(`remoteLedger ${row.a} ${row.room} v=${row.v} e/t n=${row.n}${row.why ? ' ' + row.why : ''}`,
            'REMOTE LEDGER: ');
    }
}

/**
 * Pure verdict for one remote entry.
 * @returns {'wait'|'keep'|'short'|'drop'}
 */
function verdict(e, short) {
    if (!e || e.drop) return 'wait';
    if (!(e.n >= MIN_SAMPLES)) return 'wait';
    const v = valuePerTick(e);
    if (!(v <= DROP_EPT)) return 'keep';
    if (short) return 'short';
    return 'drop';
}

function run() {
    if (typeof Game === 'undefined' || Game.time % RUN_EVERY !== 0) return;
    const m = mem();
    if (!m) return;
    let drops = 0;
    for (const name in m.r) {
        const e = m.r[name];
        if (e.drop) {
            if (Game.time - e.drop >= RECHECK_AFTER) {
                addLog(m, {t: Game.time, a: 'recheck', room: name, v: Math.round(e.v || 0), n: 0});
                m.r[name] = {n: 0, d: 0, u: 0, last: e.drop};
                m.rechecked++;
            }
            continue;
        }
        if (drops >= MAX_DROPS_PER_RUN) continue;
        const pre = verdict(e, null);
        if (pre !== 'drop') {
            if (pre === 'keep' && e.short) delete e.short;
            continue;
        }
        const short = staffingShort(name);
        const v = Math.round(valuePerTick(e) * 10) / 10;
        if (verdict(e, short) === 'short') {
            if (e.short !== short) {
                e.short = short;
                addLog(m, {t: Game.time, a: 'keep-short', room: name, v, n: Math.round(e.n), why: short});
            }
            continue;
        }
        e.drop = Game.time;
        e.v = v;
        delete e.short;
        drops++;
        addLog(m, {t: Game.time, a: 'drop', room: name, v, n: Math.round(e.n),
            why: `d=${Math.round(e.d / e.n * 10) / 10} u=${Math.round(e.u / e.n * 10) / 10}`});
    }
}

/** True while this remote is suspended by a ledger drop. */
function isDropped(remoteName) {
    if (typeof Memory === 'undefined' || !Memory._rld || !Memory._rld.r) return false;
    const e = Memory._rld.r[remoteName];
    if (!e || !e.drop) return false;
    return typeof Game === 'undefined' || Game.time - e.drop < RECHECK_AFTER;
}

/** Grafana block. */
function stats() {
    const m = typeof Memory !== 'undefined' && Memory._rld;
    let dropped = 0;
    let short = 0;
    let tracked = 0;
    if (m && m.r) {
        for (const name in m.r) {
            tracked++;
            if (isDropped(name)) dropped++;
            else if (m.r[name].short) short++;
        }
    }
    let count = 0;
    const seen = Object.create(null);
    const targets = typeof global !== 'undefined' && global.ROOM_REMOTE_TARGETS;
    if (targets) {
        for (const colony in targets) {
            const list = targets[colony] || [];
            for (let i = 0; i < list.length; i++) {
                const r = list[i] && list[i].room;
                if (r && !seen[r]) {
                    seen[r] = 1;
                    count++;
                }
            }
        }
    }
    return {dropped, rechecked: (m && m.rechecked) || 0, short, tracked, count};
}

module.exports = {
    PERIOD, MIN_SAMPLES, DROP_EPT, RECHECK_AFTER, HALVE_AT,
    noteSamples, run, isDropped, stats, verdict, valuePerTick, staffingShort, upkeepByRemote,
};
