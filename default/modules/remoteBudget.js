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
 * Exit-neighbor mines (not source keepers) are kept and still spend budget,
 * unless a full measured net is strictly negative or a full measured window
 * is under the energy-per-CPU floor. The one exemption kept is the bootstrap
 * guard: a colony with no storage of its own yet keeps its neighbors
 * regardless of the floor, because new claims feed their spawn from remotes.
 * Memory._cpuDrop and room cpuOverage stay in place as the reactive backstop.
 *
 * A second veto uses the same 1500-tick sample. Net energy is energy
 * delivered home minus spawn, haul, and defense. With no delivery sample
 * it is harvest minus ground decay minus those costs. A full sample under
 * 0 drops the remote.
 * It comes back only when a later full sample is at or above NET_RESTORE.
 * Exit-neighbor mines stay unless a full sample is strictly negative (or
 * under the energy-per-CPU floor below).
 * Source-keeper rooms are not protected,
 * but a parked keeper room still queues its SKAttacker until the probe.
 * Memory._netPark[room] = {probe, reset, floor} while the veto holds.
 *
 * An energy-per-CPU floor (remoteCpu.ENERGY_PER_CPU_FLOOR, 1.5) parks any
 * remote on a full measured window, exit neighbors included. It returns only
 * at ENERGY_PER_CPU_RESTORE (2.0). A floor hold is marked floor:1, so
 * dropUnchosen drops that remote through the normal recycle path and the
 * remoteMining prune does not re-keep it. The only exemption is the bootstrap
 * guard: an exit-neighbor non-keeper of a home with no own storage.
 */

// One energy-per-CPU floor, owned by remoteCpu. remoteCpu has no requires,
// so this does not create a load cycle. Under Node the harness loads files by
// path, so the name lookup can fail. The fallback matches remoteCpu's values
// (the harness asserts they agree).
let ENERGY_PER_CPU_FLOOR = 1.5;
let ENERGY_PER_CPU_RESTORE = 2.0;
try {
    const cpuFloor = require('remoteCpu');
    ENERGY_PER_CPU_FLOOR = cpuFloor.ENERGY_PER_CPU_FLOOR;
    ENERGY_PER_CPU_RESTORE = cpuFloor.ENERGY_PER_CPU_RESTORE;
} catch (e) { /* node test harness: remoteCpu is not resolvable by name */
}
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
// A parked remote is staffed again only after a full sample clears this
// many energy per tick. Zero would flap on a single quiet bucket.
const NET_RESTORE = 2;

function netEnergy(parts) {
    const p = parts || {};
    const cost = (+p.spawn || 0) + (+p.haul || 0) + (+p.defense || 0);
    if (p.delivered != null) return (+p.delivered || 0) - cost;
    return (+p.energyIn || 0) - (+p.decay || 0) - cost;
}

/**
 * wasOut stays out until net reaches the restore line. A fresh remote
 * drops only on a full sample that is strictly negative. An exit-neighbor
 * mine that is not a source keeper is kept unless that full sample is
 * strictly negative.
 */
function stickyExempt(opts, net) {
    const o = opts || {};
    if (!(o.sticky && !o.keeper)) return false;
    if (o.measured && (+net || 0) < 0) return false;
    return true;
}

function netVeto(wasOut, net, opts) {
    const o = opts || {};
    if (stickyExempt(o, net)) return false;
    if (!o.measured) return !!wasOut;
    const line = wasOut ? (o.restore != null ? o.restore : NET_RESTORE) : 0;
    return (+net || 0) < line;
}

/**
 * Bootstrap guard. An exit-neighbor non-keeper of a colony with no own storage
 * (o.bootstrap) is not judged on the energy-per-CPU floor. Nothing else is.
 */
function floorExempt(opts) {
    const o = opts || {};
    return !!(o.sticky && !o.keeper && o.bootstrap);
}

/**
 * Energy-per-CPU floor for any remote. A full measured window under
 * ENERGY_PER_CPU_FLOOR parks it. A parked remote needs ENERGY_PER_CPU_RESTORE
 * to come back. Only the bootstrap guard is exempt here (the #198 net rule
 * still applies to neighbors). An unmeasured sample is never judged on this
 * floor.
 */
function floorBelow(wasOut, opts) {
    const o = opts || {};
    if (floorExempt(o)) return false;
    if (!o.measured || o.epc == null) return false;
    const line = wasOut ? ENERGY_PER_CPU_RESTORE : ENERGY_PER_CPU_FLOOR;
    return (+o.epc || 0) < line;
}

// A keeper remote with no staffed harvester is dead, not merely unmeasured,
// when a full window delivered less than this many energy per tick and the
// net is negative. Such a window is judged like a measured one.
const DEAD_DELIVERED = 0.5;
// Budget passes (about INTERVAL ticks each) a keeper remote may stay blocked
// by a CPU drop with no staffed harvester before it is parked and dropped.
const IDLE_BLOCKED_PASSES = 3;

function netStaff(wasOut, net, opts) {
    const o = opts || {};
    if (stickyExempt(o, net)) return true;
    if (o.probing) return true;
    if (!o.measured) return !wasOut;
    return !netVeto(wasOut, net, o);
}

/**
 * One remote, one budget pass. held is null or {probe, reset}. A probe
 * that has come due resets the sample so the old negative window cannot
 * veto the remote again before it has run.
 *
 * Source-keeper remotes are not left out when they die. row.dead (a keeper
 * remote with no staffed harvester and a full, empty, negative window) is
 * judged like a measured window and parked with the floor flag. While a CPU
 * drop blocks the room, row.keeper && row.unstaffed counts consecutive passes
 * (row.heldPasses in, result.passes out); after IDLE_BLOCKED_PASSES the room
 * is parked with the floor flag so dropUnchosen removes it.
 */
function applyNetDecision(held, row, now) {
    const o = row || {};
    if (stickyExempt(o, o.net)) {
        // An exit neighbor is kept on the net rule alone, unless the floor
        // applies: a full measured window under it, or a floor hold already
        // in place. Those go through the general path below.
        const judged = !floorExempt(o);
        const floorLive = judged && !o.blocked && floorBelow(!!held, {
            measured: !!o.measured,
            epc: o.epc,
            sticky: o.sticky,
            keeper: o.keeper,
            bootstrap: o.bootstrap,
        });
        const floorHeld = judged && !!(held && held.floor);
        if (!floorLive && !floorHeld) return {veto: false, hold: null, resetWindow: false};
    }
    const probe = held && held.probe;
    let reset = held && held.reset ? 1 : 0;
    if (o.blocked) {
        // Drop active: the sample is not evidence. Defer the probe, keep any
        // hold, and clear the window so the next clean sample starts after the
        // drop. A dropped-period sample never renews the veto.
        // A keeper remote with no staffed harvester that stays blocked for
        // IDLE_BLOCKED_PASSES consecutive passes is dead, not paused. It is
        // parked with the floor flag so dropUnchosen removes it, and its probe
        // is a full MIN_SAMPLE away. The caller persists the returned passes.
        const idle = !!(o.keeper && o.unstaffed);
        const passes = idle ? (o.heldPasses > 0 ? o.heldPasses : 0) + 1 : 0;
        const dead = passes >= IDLE_BLOCKED_PASSES;
        if (!held && !dead) return {veto: false, hold: null, resetWindow: true, passes: passes};
        const deferred = {probe: dead ? now + MIN_SAMPLE : now + 1, reset: 0};
        if ((held && held.floor) || dead) deferred.floor = 1;
        return {veto: true, hold: deferred, resetWindow: true, passes: dead ? 0 : passes};
    }
    const probing = !!(held && probe <= now);
    let resetWindow = false;
    if (probing && !reset) {
        resetWindow = true;
        reset = 1;
    }
    const measured = !!(o.measured && !resetWindow);
    const net = +o.net || 0;
    const staff = netStaff(!!held, net, {
        measured: measured,
        sticky: false,
        keeper: !!o.keeper,
        probing: probing && !measured,
        restore: o.restore,
    });
    // Energy-per-CPU floor. Judged only on a full measured window. The bootstrap
    // guard is the only exemption (floorBelow handles it).
    const low = floorBelow(!!held, {
        measured: measured,
        epc: o.epc,
        sticky: o.sticky,
        keeper: o.keeper,
        bootstrap: o.bootstrap,
    });
    if (!staff || low) {
        const renew = !held || (probing && measured);
        const next = renew ? {probe: now + MIN_SAMPLE, reset: 0} : {probe: probe, reset: reset};
        // A dead keeper window (measured here only after a probe reset has
        // been ruled out above) is parked with the floor flag too.
        if (low || (o.dead && measured) || (!renew && held && held.floor)) next.floor = 1;
        return {veto: true, hold: next, resetWindow: false};
    }
    if (held && measured && !netVeto(true, net, {measured: true, restore: o.restore})) {
        return {veto: false, hold: null, resetWindow: false};
    }
    if (held && !measured) {
        return {veto: false, hold: {probe: probe, reset: reset}, resetWindow: resetWindow};
    }
    return {veto: false, hold: null, resetWindow: false};
}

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
        if (row.veto) continue;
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

/**
 * A keeper remote nobody is mining: no live remoteHarvester, a full window,
 * almost nothing delivered home and a negative net (the SKAttacker upkeep).
 * Without this it is never "measured", so no veto ever runs on it.
 */
function deadWindow(stat, full, staffed, keeper) {
    if (!keeper || staffed || !full || !stat) return false;
    return (+stat.delivered || 0) < DEAD_DELIVERED && (+stat.net || 0) < 0;
}

/**
 * Consecutive budget passes in which a keeper remote was CPU-drop-blocked
 * with no staffed harvester. Memory._netIdle[room] = {n, tick}. A gap longer
 * than two budget intervals breaks the run.
 */
function idlePassesOf(roomName, now) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._netIdle) return 0;
    const row = Memory._netIdle[roomName];
    if (!row || !(row.n > 0)) return 0;
    if (now - row.tick > INTERVAL * 2) return 0;
    return row.n;
}

function writeIdlePasses(roomName, n, now) {
    if (!roomName || typeof Memory === 'undefined') return;
    if (!(n > 0)) {
        if (Memory._netIdle) {
            delete Memory._netIdle[roomName];
            if (!Object.keys(Memory._netIdle).length) delete Memory._netIdle;
        }
        return;
    }
    if (!Memory._netIdle) Memory._netIdle = {};
    Memory._netIdle[roomName] = {n: n, tick: now};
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
    const staffed = Object.create(null);
    if (typeof Game !== 'undefined' && Game.creeps) {
        for (const cname in Game.creeps) {
            const mem = Game.creeps[cname] && Game.creeps[cname].memory;
            if (mem && mem.role === 'remoteHarvester' && mem.destination) staffed[mem.destination] = 1;
        }
    }
    let cpuMod = null;
    let mining = null;
    try { cpuMod = require('remoteCpu'); } catch (e) { cpuMod = null; }
    try { mining = require('remoteMining'); } catch (e) { mining = null; }
    for (let i = 0; i < homes.length; i++) {
        const list = targets[homes[i]];
        if (!list) continue;
        let homeRecovery = false;
        try {
            const home = typeof Game !== 'undefined' && Game.rooms && Game.rooms[homes[i]];
            homeRecovery = !!(home && require('module.energyGovernor').roomInEnergyRecovery(home));
        } catch (e) {
            homeRecovery = false;
        }
        // Bootstrap guard: a home with no storage of its own yet feeds its
        // spawn from remotes, so its exit neighbors keep the floor exemption.
        const homeRoom = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[homes[i]] : null;
        const bootstrap = !(homeRoom && homeRoom.storage && homeRoom.storage.my);
        for (let j = 0; j < list.length; j++) {
            const name = list[j] && list[j].room;
            if (!name || seen[name]) continue;
            seen[name] = 1;
            // A recovering colony does not take a new remote into the set.
            // One it already holds stays, so the next pass does not forget it.
            if (homeRecovery && !held[name]) continue;
            const stat = cpuMod ? cpuMod.windowStats(name) : null;
            const measured = !!(stat && stat.ticks >= MIN_SAMPLE && stat.energyTicks >= MIN_SAMPLE);
            const neighbor = mining && mining.isExitNeighbor(homes[i], name);
            const keeper = !!(mining && mining.isKeeperYieldRoom(name));
            const sticky = !!(neighbor && !keeper);
            const now = (typeof Game !== 'undefined' && Game.time) || 0;
            const isStaffed = !!staffed[name];
            // A dead keeper remote is never staffed, so it was never measured
            // and never judged. A full empty negative window counts as measured.
            const dead = deadWindow(stat, measured, isStaffed, keeper);
            const decision = applyNetDecision(holdOf(name), {
                net: stat ? stat.net : 0,
                measured: (measured && isStaffed) || dead,
                // Energy per CPU is judged only on a full, measured window.
                epc: measured && stat.cpu > 0.01 ? stat.energyPerCpu : null,
                blocked: cpuDropHeld(name),
                sticky: sticky,
                keeper: keeper,
                bootstrap: bootstrap,
                unstaffed: !isStaffed,
                dead: dead,
                heldPasses: idlePassesOf(name, now),
            }, now);
            if (decision.resetWindow && cpuMod && cpuMod.resetWindow) cpuMod.resetWindow(name);
            writeHold(name, decision.hold);
            writeIdlePasses(name, decision.passes, now);
            rows.push({
                room: name,
                cpu: measured && stat.cpu > 0 ? stat.cpu : 0,
                energyPerCpu: measured ? stat.energyPerCpu : 0,
                measured: measured,
                held: !!held[name],
                sticky: sticky,
                veto: decision.veto,
                keeper: keeper,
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

function holdOf(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._netPark) return null;
    const hold = Memory._netPark[roomName];
    if (!hold) return null;
    if (typeof hold === 'number') return {probe: hold, reset: 0};
    return hold;
}

function writeHold(roomName, hold) {
    if (!roomName || typeof Memory === 'undefined') return;
    if (!hold) {
        if (Memory._netPark) delete Memory._netPark[roomName];
        if (Memory._netPark && !Object.keys(Memory._netPark).length) delete Memory._netPark;
        return;
    }
    if (!Memory._netPark) Memory._netPark = {};
    Memory._netPark[roomName] = {probe: hold.probe, reset: hold.reset ? 1 : 0, floor: hold.floor ? 1 : 0};
}

/** True while the room is under a CPU drop (Memory._cpuDrop) and the drop has not expired. */
function cpuDropHeld(roomName) {
    if (!roomName || typeof Memory === 'undefined' || !Memory._cpuDrop) return false;
    const until = Memory._cpuDrop[roomName];
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    return !!(until && until > now);
}

/** True while the remote is dropped and its probe window has not opened. */
function netHeld(roomName) {
    const hold = holdOf(roomName);
    if (!hold) return false;
    if (cpuDropHeld(roomName)) return true;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    return hold.probe > now;
}

/**
 * Parked remotes skip civilian staff. SKAttacker and its wave follower
 * still spawn so a parked keeper room can restaff and the next probe
 * sample is fair. Commodity miners and haulers stay parked.
 */
function netHeldBlocksRole(role, roomName) {
    if (!netHeld(roomName)) return false;
    if (role === 'SKAttacker' || role === 'invaderKillerSk') return false;
    return true;
}

function admit(roomName) {
    if (netHeld(roomName)) return false;
    const saved = read();
    if (!saved || !saved.closed || !saved.rooms || !roomName) return true;
    for (let i = 0; i < saved.rooms.length; i++) {
        if (saved.rooms[i] === roomName) return true;
    }
    return false;
}

function dropUnchosen(colonyName) {
    const saved = read();
    if (!colonyName || !saved || !saved.rooms) return;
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
        const park = typeof Memory !== 'undefined' && Memory._netPark ? Memory._netPark[name] : null;
        const floorLow = !!(park && park.floor);
        // A net-parked room keeps its paper so the probe can run. An unchosen
        // room drops only when the set closed. A floor-parked remote always
        // drops, exit neighbors included (the bootstrap guard never parks one).
        if (!floorLow && (park || !saved.closed)) continue;
        if (!floorLow && mining.isExitNeighbor(colonyName, name) && !mining.isKeeperYieldRoom(name)) continue;
        if (floorLow) {
            // Hold the drop until the probe window opens, so it is not re-added at once.
            const now = (typeof Game !== 'undefined' && Game.time) || 0;
            writeHold(name, {probe: now + MIN_SAMPLE, reset: 0, floor: true});
        }
        drop.push(name);
    }
    for (let i = 0; i < drop.length; i++) mining.dropRemoteFromColony(colonyName, drop[i]);
}

function stats() {
    const saved = read();
    let recovery = 0;
    try {
        recovery = require('module.energyGovernor').recoveryCount();
    } catch (e) {
        recovery = 0;
    }
    if (!saved) return {budget: 0, used: 0, yieldPerCPU: 0, recovery: recovery};
    return {
        budget: saved.budget || 0,
        used: saved.used || 0,
        yieldPerCPU: saved.yieldPerCPU || 0,
        recovery: recovery,
    };
}

module.exports = {
    INTERVAL: INTERVAL,
    DEAD_DELIVERED: DEAD_DELIVERED,
    IDLE_BLOCKED_PASSES: IDLE_BLOCKED_PASSES,
    deadWindow: deadWindow,
    BUDGET_SHARE: BUDGET_SHARE,
    LOW_BUCKET: LOW_BUCKET,
    LOW_BUCKET_SHARE: LOW_BUCKET_SHARE,
    HYSTERESIS: HYSTERESIS,
    HOLD_SLACK: HOLD_SLACK,
    DEFAULT_CPU: DEFAULT_CPU,
    MIN_SAMPLE: MIN_SAMPLE,
    SIZING_YIELD_SEED: SIZING_YIELD_SEED,
    NET_RESTORE: NET_RESTORE,
    ENERGY_PER_CPU_FLOOR: ENERGY_PER_CPU_FLOOR,
    ENERGY_PER_CPU_RESTORE: ENERGY_PER_CPU_RESTORE,
    floorBelow: floorBelow,
    netEnergy: netEnergy,
    netVeto: netVeto,
    netStaff: netStaff,
    applyNetDecision: applyNetDecision,
    netHeld: netHeld,
    cpuDropHeld: cpuDropHeld,
    netHeldBlocksRole: netHeldBlocksRole,
    empireBudget: empireBudget,
    refresh: refresh,
    yieldPerCpu: yieldPerCpu,
    admit: admit,
    dropUnchosen: dropUnchosen,
    stats: stats,
    collectRows: collectRows,
    selectRows: selectRows,
};
