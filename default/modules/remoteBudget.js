/*
 * Empire remote pick under a fixed CPU budget.
 *
 * About every 1000 ticks, assigned remotes are ranked by measured
 * energy per CPU (remoteCpu window). The best fill REMOTE_BUDGET_SHARE of
 * the account limit (a smaller share while the bucket is under 7000). A room
 * already held stays ahead of a slightly better new one so the set does not
 * swap every pass. The best room that did not fit becomes yieldPerCPU
 * for harvester and hauler size.
 *
 * Exit-neighbor mines (not source keepers) are kept and still spend budget.
 * Memory._cpuDrop and room cpuOverage stay in place as the reactive backstop.
 */

const INTERVAL = 1000;
const BUDGET_SHARE = 0.35;
// Same bucket line as the military gate. A low bucket shrinks the share
// on the next pick, and immediately if the last pick was at the full share.
const LOW_BUCKET = 7000;
const LOW_BUCKET_SHARE = 0.2;
const HYSTERESIS = 0.15;
const HOLD_SLACK = 1.15;
const DEFAULT_CPU = 1.2;
const MIN_SAMPLE = 1500;
const SIZING_YIELD_SEED = 12;

function empireBudget(limit, bucket) {
    const lim = limit > 0 ? limit : 20;
    let share = BUDGET_SHARE;
    if (bucket != null && bucket < LOW_BUCKET) share = LOW_BUCKET_SHARE;
    return Math.round(lim * share * 10) / 10;
}

/**
 * Greedy fill. `rows` are {room, cpu, energyPerCpu, measured, held, sticky}.
 * Held rooms outrank a new room inside the hysteresis band. Unmeasured held
 * rooms stay while the set is inside holdSlack. yieldPerCPU is the best
 * measured room that did not fit, or 0 when every measured room fit.
 */
function selectRows(rows, budget, opts) {
    const o = opts || {};
    const hyst = o.hysteresis != null ? o.hysteresis : HYSTERESIS;
    const boost = 1 + hyst;
    const slack = (o.holdSlack > 0 ? o.holdSlack : HOLD_SLACK) * budget;
    const defaultCpu = o.defaultCpu > 0 ? o.defaultCpu : DEFAULT_CPU;
    const sticky = [];
    const rest = [];
    const list = rows || [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || !row.room) continue;
        const measured = !!row.measured && row.cpu > 0;
        const epc = measured ? (+row.energyPerCpu || 0) : 0;
        const cpu = measured ? row.cpu : defaultCpu;
        const item = {
            room: row.room,
            cpu: cpu,
            epc: epc,
            measured: measured,
            held: !!row.held,
            rank: epc * (row.held && epc > 0 ? boost : 1),
        };
        if (row.sticky) sticky.push(item);
        else if (measured || row.held) rest.push(item);
    }
    rest.sort(function (a, b) { return b.rank - a.rank; });
    const chosen = [];
    const have = Object.create(null);
    let used = 0;
    for (let i = 0; i < sticky.length; i++) {
        if (have[sticky[i].room]) continue;
        have[sticky[i].room] = 1;
        chosen.push(sticky[i].room);
        used += sticky[i].cpu;
    }
    let marginal = 0;
    let closed = false;
    for (let i = 0; i < rest.length; i++) {
        const item = rest[i];
        if (have[item.room]) continue;
        if (!item.measured && item.held) {
            if (used + item.cpu <= slack) {
                have[item.room] = 1;
                chosen.push(item.room);
                used += item.cpu;
            } else {
                closed = true;
            }
            continue;
        }
        if (used + item.cpu <= budget) {
            have[item.room] = 1;
            chosen.push(item.room);
            used += item.cpu;
        } else {
            closed = true;
            if (item.epc > marginal) marginal = item.epc;
        }
    }
    return {
        rooms: chosen,
        used: used,
        budget: budget,
        yieldPerCPU: closed && marginal > 0 ? marginal : 0,
        closed: closed,
    };
}

function read() {
    if (typeof Memory === 'undefined' || !Memory._remoteBudget) return null;
    return Memory._remoteBudget;
}

function round1(v) {
    return Math.round((+v || 0) * 10) / 10;
}

function accountHot() {
    try {
        return require('remoteCpu').underPressure();
    } catch (e) {
        return false;
    }
}

function yieldPerCpu() {
    const saved = read();
    if (saved && saved.yieldPerCPU > 0) return saved.yieldPerCPU;
    if (accountHot()) return SIZING_YIELD_SEED;
    return 0;
}

function collectRows(prev) {
    const held = Object.create(null);
    if (prev && prev.rooms) {
        for (let i = 0; i < prev.rooms.length; i++) held[prev.rooms[i]] = 1;
    }
    const rows = [];
    const seen = Object.create(null);
    const homes = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const targets = typeof ROOM_REMOTE_TARGETS !== 'undefined' ? ROOM_REMOTE_TARGETS : null;
    if (!targets) return rows;
    let cpuMod = null;
    let mining = null;
    try { cpuMod = require('remoteCpu'); } catch (e) { cpuMod = null; }
    try { mining = require('remoteMining'); } catch (e) { mining = null; }
    for (let i = 0; i < homes.length; i++) {
        const list = targets[homes[i]];
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
            const name = list[j] && list[j].room;
            if (!name || seen[name]) continue;
            seen[name] = 1;
            const stat = cpuMod ? cpuMod.windowStats(name) : null;
            const measured = !!(stat && stat.ticks >= MIN_SAMPLE && stat.energyTicks >= MIN_SAMPLE);
            const neighbor = mining && mining.isExitNeighbor(homes[i], name);
            const keeper = mining && mining.isKeeperYieldRoom(name);
            rows.push({
                room: name,
                cpu: measured && stat.cpu > 0 ? stat.cpu : 0,
                energyPerCpu: measured ? stat.energyPerCpu : 0,
                measured: measured,
                held: !!held[name],
                sticky: !!(neighbor && !keeper),
            });
        }
    }
    return rows;
}

function refresh() {
    if (typeof Game === 'undefined') return null;
    const prev = read();
    const bucket = (Game.cpu && Game.cpu.bucket != null) ? Game.cpu.bucket : null;
    const low = bucket != null && bucket < LOW_BUCKET;
    if (prev && prev.tick && Game.time - prev.tick < INTERVAL) {
        if (!(low && !prev.low)) return prev;
    }
    const limit = (Game.cpu && Game.cpu.limit) || 0;
    const budget = empireBudget(limit, bucket);
    const decision = selectRows(collectRows(prev), budget, {
        hysteresis: HYSTERESIS,
        holdSlack: HOLD_SLACK,
        defaultCpu: DEFAULT_CPU,
    });
    let yieldValue = decision.yieldPerCPU;
    if (!(yieldValue > 0) && accountHot()) yieldValue = SIZING_YIELD_SEED;
    const saved = {
        tick: Game.time,
        budget: round1(decision.budget),
        used: round1(decision.used),
        yieldPerCPU: round1(yieldValue),
        rooms: decision.rooms,
        closed: decision.closed ? 1 : 0,
        low: low ? 1 : 0,
    };
    if (typeof Memory !== 'undefined') Memory._remoteBudget = saved;
    return saved;
}

function admit(roomName) {
    const saved = read();
    if (!saved || !saved.closed || !saved.rooms || !roomName) return true;
    for (let i = 0; i < saved.rooms.length; i++) {
        if (saved.rooms[i] === roomName) return true;
    }
    return false;
}

function dropUnchosen(colonyName) {
    const saved = read();
    if (!colonyName || !saved || !saved.closed || !saved.rooms) return;
    const keep = Object.create(null);
    for (let i = 0; i < saved.rooms.length; i++) keep[saved.rooms[i]] = 1;
    let mining = null;
    try { mining = require('remoteMining'); } catch (e) { return; }
    const targets = (typeof ROOM_REMOTE_TARGETS !== 'undefined' && ROOM_REMOTE_TARGETS[colonyName]) || [];
    const seen = Object.create(null);
    const drop = [];
    for (let i = 0; i < targets.length; i++) {
        const name = targets[i] && targets[i].room;
        if (!name || seen[name] || keep[name]) continue;
        seen[name] = 1;
        if (mining.isExitNeighbor(colonyName, name) && !mining.isKeeperYieldRoom(name)) continue;
        drop.push(name);
    }
    for (let i = 0; i < drop.length; i++) mining.dropRemoteFromColony(colonyName, drop[i]);
}

function stats() {
    const saved = read();
    if (!saved) return {budget: 0, used: 0, yieldPerCPU: 0};
    return {
        budget: saved.budget || 0,
        used: saved.used || 0,
        yieldPerCPU: saved.yieldPerCPU || 0,
    };
}

module.exports = {
    INTERVAL: INTERVAL,
    BUDGET_SHARE: BUDGET_SHARE,
    LOW_BUCKET: LOW_BUCKET,
    LOW_BUCKET_SHARE: LOW_BUCKET_SHARE,
    HYSTERESIS: HYSTERESIS,
    HOLD_SLACK: HOLD_SLACK,
    DEFAULT_CPU: DEFAULT_CPU,
    MIN_SAMPLE: MIN_SAMPLE,
    SIZING_YIELD_SEED: SIZING_YIELD_SEED,
    empireBudget: empireBudget,
    refresh: refresh,
    yieldPerCpu: yieldPerCpu,
    admit: admit,
    dropUnchosen: dropUnchosen,
    stats: stats,
    collectRows: collectRows,
    selectRows: selectRows,
};
