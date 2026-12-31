/*
 * Event-log-based energy flow tracker.
 *
 * Per-room rolling ring buffers (WINDOW ticks) of:
 *   - income  (EVENT_HARVEST on a source)
 *   - expense (upgrade/build/repair/tower events + ENERGY_EXPENSE bumps from the
 *     previous tick: terminal, renewal, nuke, factory, power spawn, boost)
 *   - upgrade (EVENT_UPGRADE_CONTROLLER only — used for upgrader duty-cycle feedback)
 *
 * Per-colony ring buffer of summed (home + remotes) spareIncome per tick, so trend
 * detection works against a stable colony-aggregated signal rather than a single room's
 * noisy slice.
 *
 * Hourly Game.notify digest (heap accumulator, Memory.energyWatch last-send only)
 * splits into [E] empire, [Ec] colonies, [Er] remote leaks (up to MAX_ENERGY_MAILS)
 * so haul/idle/pad/on-pad SH fit. Room names lowercase N/S so Game.notify does
 * not expand them into live-room <a> links.
 *
 * State lives in module-heap (lost on global reset; refills over WINDOW ticks).
 */

const profiler = require("tools.profiler");

const WINDOW = 50;
const TRACKER = {};
const COLONY = {};
const FLOW_IDS = Object.create(null);
const REMOTE_LAST = Object.create(null);
const EXTRA_KINDS = ['terminal', 'renewal', 'nuke', 'factory', 'power', 'boost', 'attrition'];
const HOUR_BAG_KINDS = {
    terminal: 'trm',
    renewal: 'rnw',
    nuke: 'nuk',
    factory: 'fac',
    power: 'pwr',
    boost: 'bst',
    attrition: 'atr',
    spawn: 'eco',
    military: 'mil',
};
const EMAIL_LIMIT = 1000;
const MAX_ENERGY_MAILS = 6;
const MIN_HOUR_TICKS = 200;
const CAT_ORDER = ['upg', 'bld', 'rpr', 'twr', 'lnk', 'pwr', 'trm', 'fac', 'rnw', 'bst', 'nuk', 'atr'];
const EMPTY_SOURCE_SET = new Set();
const ROLE_ABBR = {
    remoteHauler: 'rh', remoteHarvester: 'rm', stationaryHarvester: 'sh',
    drone: 'dr', hauler: 'ha', upgrader: 'up', waller: 'wa', hubManager: 'hm',
    labTech: 'lt', remoteBuilder: 'rb', longbowSquad: 'lq', longbow: 'lb',
    SKAttacker: 'sk', commodityMiner: 'cm', reserver: 'rs', shuttle: 'st',
    roadBuilder: 'rd', explorer: 'ex', scout: 'sc', defender: 'df',
    attacker: 'atk', claimer: 'cl', powerHauler: 'ph', preHauler: 'pt',
};

/**
 * Shared tick schedule for sliced periodic jobs. The single resolver lives in
 * module.tickSchedule (pure), so the ledger, grafana and the other jobs all
 * read one algorithm: grafana is shifted away from the ledger snap/close
 * phases and from the terminal/remote/planner phases, under overrides too,
 * and collection slots never include a reserved phase.
 */
function resolveTickSchedule(overrides) {
    return require('module.tickSchedule').resolve(overrides);
}

function tickSchedule() {
    return resolveTickSchedule();
}

function isGrafanaPhase(phase, sched) {
    const s = sched || tickSchedule();
    return phase === s.grafanaPhase;
}

function isCollectionPhase(phase, sched) {
    const s = sched || tickSchedule();
    if (phase === s.grafanaPhase || s.reservedPhases.indexOf(phase) !== -1) return false;
    for (let i = 0; i < s.slots.length; i++) {
        if (s.slots[i].before === phase || s.slots[i].after === phase) return true;
    }
    return false;
}

function regenTicks() {
    return (typeof ENERGY_REGEN_TIME === 'number' && ENERGY_REGEN_TIME > 0) ? ENERGY_REGEN_TIME : 300;
}

// Regen-length EMA of per-sample harvest. Not used for owned rooms; see snapshot().
function updateIncomeRegen(s, inc) {
    const v = isFinite(inc) ? inc : 0;
    if (!s.regenSeeded || !isFinite(s.incRegen)) {
        s.incRegen = v;
        s.regenSeeded = true;
        return;
    }
    s.incRegen += (v - s.incRegen) / regenTicks();
}

function roomSlot(name, buckets) {
    let h = 5381;
    const s = name || '';
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
    return buckets > 0 ? h % buckets : 0;
}

let upgraderWorkTick = -1;
let upgraderWork = null;

function eachWorldCreep(fn) {
    const world = typeof global !== 'undefined' ? global.world : null;
    if (world && world.allCreeps) {
        const list = world.allCreeps;
        for (let i = 0; i < list.length; i++) fn(list[i]);
        return;
    }
    if (world && world.colonyCreeps) {
        for (const name in world.colonyCreeps) {
            const list = world.colonyCreeps[name];
            if (!list) continue;
            for (let i = 0; i < list.length; i++) fn(list[i]);
        }
        const mil = world.militaryCreeps;
        if (mil) {
            for (let i = 0; i < mil.length; i++) fn(mil[i]);
        }
        return;
    }
    const creeps = Game.creeps;
    for (const creepName in creeps) fn(creeps[creepName]);
}

function upgraderWorkIn(roomName) {
    if (upgraderWorkTick !== Game.time) {
        upgraderWorkTick = Game.time;
        upgraderWork = Object.create(null);
        eachWorldCreep((c) => {
            if (!c || c.spawning || !c.pos) return;
            const mem = c.memory;
            if (!mem || mem.role !== 'upgrader') return;
            upgraderWork[c.pos.roomName] = (upgraderWork[c.pos.roomName] || 0) + c.getActiveBodyparts(WORK);
        });
    }
    return (upgraderWork && upgraderWork[roomName]) || 0;
}

function flowIds(room) {
    const name = room.name;
    const hit = FLOW_IDS[name];
    if (hit && hit.until > Game.time) return hit;
    const sourceIds = new Set();
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) sourceIds.add(sources[i].id);
    const towerIds = new Set();
    const towers = room.towers || [];
    for (let i = 0; i < towers.length; i++) towerIds.add(towers[i].id);
    const linkIds = new Set();
    const links = room.links || [];
    for (let i = 0; i < links.length; i++) linkIds.add(links[i].id);
    const rec = {
        sourceIds: sourceIds,
        towerIds: towerIds,
        linkIds: linkIds,
        until: Game.time + 120 + roomSlot(name, 60),
    };
    FLOW_IDS[name] = rec;
    return rec;
}

function extraParts(roomName) {
    const parts = {
        terminal: 0, renewal: 0, nuke: 0, factory: 0, power: 0, boost: 0, attrition: 0,
    };
    const bags = typeof global !== 'undefined' && global.ENERGY_EXPENSE;
    if (!bags || !roomName) return parts;
    for (let i = 0; i < EXTRA_KINDS.length; i++) {
        const kind = EXTRA_KINDS[i];
        const bag = bags[kind];
        const n = bag && bag[roomName];
        if (n && isFinite(n)) parts[kind] = n;
    }
    return parts;
}

function getOrInit(roomName) {
    let s = TRACKER[roomName];
    if (!s) {
        s = TRACKER[roomName] = {
            income: new Array(WINDOW).fill(0),
            expense: new Array(WINDOW).fill(0),
            upgrade: new Array(WINDOW).fill(0),
            upgradeWork: new Array(WINDOW).fill(0),
            sumIncome: 0,
            sumExpense: 0,
            sumUpgrade: 0,
            sumUpgradeWork: 0,
            incRegen: 0,
            regenSeeded: false,
            attrition: new Array(WINDOW).fill(0),
            sumAttrition: 0,
            idx: 0,
            samples: 0,
            lastPot: 0,
            lastIdle: 0,
            lastWaste: 0,
            lastCont: 0,
            last: null,
        };
    }
    return s;
}

function colonyGetOrInit(homeName) {
    let c = COLONY[homeName];
    if (!c) {
        c = COLONY[homeName] = {
            spareIncome: new Array(WINDOW).fill(0),
            sum: 0,
            idx: 0,
            samples: 0,
        };
    }
    return c;
}

function containerById(room) {
    if (room._etContTick === Game.time) return room._etContMap;
    const map = Object.create(null);
    const list = room.containers || [];
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (s && s.id) map[s.id] = s;
    }
    room._etContTick = Game.time;
    room._etContMap = map;
    return map;
}

// Source audit and dropped-energy reads are diagnostics. They sample on a fixed
// per-room phase, and also on any tick where harvest or repair events make them
// useful. Event accounting (income/expense) still runs on every visit.
const DIAG_CADENCE = 4;

function diagnosticsDue(room, prior, harvestedIds, rpr) {
    if (!prior || prior.samples === 0) return true;
    if (harvestedIds || rpr > 0) return true;
    return Game.time % DIAG_CADENCE === roomSlot(room.name, DIAG_CADENCE);
}

// Last sampled diagnostics, reused on quiet ticks so the hourly averages stay stable.
function carriedAudit(prior) {
    return {
        pot: prior.lastPot,
        idle: prior.lastIdle,
        waste: prior.lastWaste,
        cont: prior.lastCont,
        padFull: prior.lastPadFull || 0,
    };
}

function sourceAudit(room, harvestedIds, assignedIds) {
    const sources = room.sources || [];
    const regen = (typeof ENERGY_REGEN_TIME === 'number' && ENERGY_REGEN_TIME) || 300;
    const fallbackCap = (typeof SOURCE_ENERGY_CAPACITY === 'number' && SOURCE_ENERGY_CAPACITY) || 3000;
    const padCap = (typeof CONTAINER_CAPACITY === 'number' && CONTAINER_CAPACITY) || 2000;
    const padFullAt = padCap * 0.9;
    const cmap = containerById(room);
    let pot = 0;
    let idle = 0;
    let waste = 0;
    let cont = 0;
    let padFull = 0;
    for (let i = 0; i < sources.length; i++) {
        const src = sources[i];
        if (!src) continue;
        if (assignedIds && !assignedIds.has(src.id)) continue;
        const cap = src.energyCapacity || fallbackCap;
        pot += cap / regen;
        const ttr = src.ticksToRegeneration;
        if (ttr === 1 && src.energy > 0) waste += src.energy;
        if (src.energy > 20 && !(harvestedIds && harvestedIds.has(src.id))) idle++;
        const mem = src.memory;
        const cid = mem && mem.container;
        if (cid) {
            const container = cmap[cid] || Game.getObjectById(cid);
            if (container && container.store) {
                const e = container.store[RESOURCE_ENERGY] || 0;
                cont += e;
                if (e >= padFullAt) padFull++;
            }
        }
    }
    return {pot, idle, waste, cont, padFull};
}

let liveHarvesterTick = -1;
let liveHarvesterMemo = null;

/**
 * Remote rooms that have a live (not spawning) remoteHarvester whose
 * destination is that room. Memoized per tick so spawn-side gates read one
 * map instead of walking Game.creeps once per candidate.
 */
function liveRemoteHarvesterRooms() {
    if (liveHarvesterTick === Game.time && liveHarvesterMemo) return liveHarvesterMemo;
    const map = Object.create(null);
    liveHarvesterTick = Game.time;
    liveHarvesterMemo = map;
    eachWorldCreep((c) => {
        if (!c || c.spawning) return;
        const mem = c.memory;
        if (!c.pos || c.pos.roomName !== (mem && mem.destination)) return;
        if (mem && mem.role === 'remoteHarvester' && mem.destination) map[mem.destination] = 1;
    });
    return map;
}

let liveHaulerTick = -1;
let liveHaulerMemo = null;

/**
 * Live (not spawning) remoteHauler counts keyed by the remote room they haul
 * from (other.remoteRoom). Memoized per tick so maturity checks read one map
 * instead of walking Game.creeps once per remote.
 */
function liveRemoteHaulerCounts() {
    if (liveHaulerTick === Game.time && liveHaulerMemo) return liveHaulerMemo;
    const map = Object.create(null);
    liveHaulerTick = Game.time;
    liveHaulerMemo = map;
    eachWorldCreep((c) => {
        if (!c || c.spawning) return;
        const mem = c.memory;
        if (!mem || mem.role !== 'remoteHauler') return;
        const remote = mem.other && mem.other.remoteRoom;
        if (remote) map[remote] = (map[remote] || 0) + 1;
    });
    return map;
}

let liveStaffedTick = -1;
let liveStaffedMemo = null;

/**
 * Source ids with a live, non-spawning remoteHarvester standing in its
 * destination room for that source. Memoized per tick.
 */
function liveStaffedSourceIds() {
    if (liveStaffedTick === Game.time && liveStaffedMemo) return liveStaffedMemo;
    const map = Object.create(null);
    liveStaffedTick = Game.time;
    liveStaffedMemo = map;
    eachWorldCreep((c) => {
        if (!c || c.spawning || !c.pos) return;
        const mem = c.memory;
        if (!mem || mem.role !== 'remoteHarvester' || !mem.destination) return;
        if (c.pos.roomName !== mem.destination) return;
        const sid = mem.other && mem.other.source;
        if (sid) map[sid] = 1;
    });
    return map;
}

let remoteAssignedTick = -1;
let remoteAssignedMemo = null;

function remoteAssignedByRoom() {
    if (remoteAssignedTick === Game.time && remoteAssignedMemo) return remoteAssignedMemo;
    const map = Object.create(null);
    const homes = global.MY_ROOMS || [];
    const targets = global.ROOM_REMOTE_TARGETS;
    remoteAssignedTick = Game.time;
    remoteAssignedMemo = map;
    if (!targets) return map;
    for (let i = 0; i < homes.length; i++) {
        const list = targets[homes[i]];
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
            const s = list[j];
            if (!s || !s.room || !s.source) continue;
            let set = map[s.room];
            if (!set) map[s.room] = set = new Set();
            set.add(s.source);
        }
    }
    return map;
}

// Barrier (rampart/wall) and infrastructure (road/container) id sets for the repair split.
// Cached per room. Each tick costs an O(1) count check. A full id walk runs only when a
// repaired id is not in the cached sets, and each such id is proven absent once.
// Structure ids never change category, so a known id keeps its classification.
const REPAIR_SET_CACHE = Object.create(null);
const REPAIR_ABSENT_MAX = 2000;

function repairIdsMatch(entry, bars, roads, conts) {
    const bIds = entry.barrierIds;
    const iIds = entry.infraIds;
    if (bars.length !== bIds.length || roads.length + conts.length !== iIds.length) return false;
    for (let i = 0; i < bars.length; i++) {
        if (bars[i].id !== bIds[i]) return false;
    }
    let k = 0;
    for (let i = 0; i < roads.length; i++, k++) {
        if (roads[i].id !== iIds[k]) return false;
    }
    for (let i = 0; i < conts.length; i++, k++) {
        if (conts[i].id !== iIds[k]) return false;
    }
    return true;
}

function repairTargetSets(room, targetId) {
    const bars = room.barriers || [];
    const roads = room.roads || [];
    const conts = room.containers || [];
    const hit = REPAIR_SET_CACHE[room.name];
    if (hit) {
        const sameCount = bars.length === hit.barrierIds.length &&
            roads.length + conts.length === hit.infraIds.length;
        if (sameCount && (hit.sets.barrier.has(targetId) || hit.sets.infra.has(targetId) || hit.absent.has(targetId))) {
            return hit.sets;
        }
        // Unknown target with unchanged counts: prove the id lists still match. A match means
        // the target is not a barrier or infra structure, so remember that and skip the walk later.
        if (sameCount) {
            // Diagnostic counter asserted by test/telemetry-harness.js (repair set cache).
            // Do not remove: it proves the id walk happens once per unknown target.
            global._etRepairWalks = (global._etRepairWalks || 0) + 1;
            if (repairIdsMatch(hit, bars, roads, conts)) {
                if (hit.absent.size >= REPAIR_ABSENT_MAX) hit.absent.clear();
                hit.absent.add(targetId);
                return hit.sets;
            }
        }
    }
    const barrier = new Set();
    const infra = new Set();
    const barrierIds = new Array(bars.length);
    const infraIds = new Array(roads.length + conts.length);
    for (let i = 0; i < bars.length; i++) {
        barrierIds[i] = bars[i].id;
        barrier.add(bars[i].id);
    }
    let k = 0;
    for (let i = 0; i < roads.length; i++, k++) {
        infraIds[k] = roads[i].id;
        infra.add(roads[i].id);
    }
    for (let i = 0; i < conts.length; i++, k++) {
        infraIds[k] = conts[i].id;
        infra.add(conts[i].id);
    }
    const sets = {barrier, infra};
    const entry = {sets, barrierIds, infraIds, absent: new Set()};
    if (!barrier.has(targetId) && !infra.has(targetId)) entry.absent.add(targetId);
    REPAIR_SET_CACHE[room.name] = entry;
    return sets;
}

// Per-tick memo of room.getEventLog(). The log is fixed for a tick, so the tracker, the
// grafana fold and the energy ledger share one read. Cached on the room object, like
// containerById and flowIds. module.energyLedger reads and writes the same
// _eventLogTick/_eventLog fields without requiring this module.
function roomEventLog(room) {
    if (room._eventLogTick === Game.time && room._eventLog) return room._eventLog;
    const events = room.getEventLog();
    room._eventLogTick = Game.time;
    room._eventLog = events;
    return events;
}

function tickRoom(room, assignedIds) {
    const events = roomEventLog(room);
    let inc = 0;
    let upg = 0;
    let bld = 0;
    let rpr = 0;
    let twr = 0;
    let lnk = 0;
    let rprBar = 0;
    let rprInf = 0;
    let harvestedIds = null;

    if (events.length) {
        const ids = flowIds(room);
        const sourceIds = ids.sourceIds;
        const towerIds = ids.towerIds;
        const linkIds = ids.linkIds;
        for (let i = 0; i < events.length; i++) {
            const e = events[i];
            const d = e.data;
            if (!d) continue;
            switch (e.event) {
                case EVENT_HARVEST:
                    if (sourceIds.has(d.targetId) && (!assignedIds || assignedIds.has(d.targetId))) {
                        inc += d.amount || 0;
                        if (!harvestedIds) harvestedIds = new Set();
                        harvestedIds.add(d.targetId);
                    }
                    break;
                case EVENT_UPGRADE_CONTROLLER: {
                    const es = d.energySpent || 0;
                    upg += es;
                    break;
                }
                case EVENT_BUILD:
                    bld += d.energySpent || 0;
                    break;
                case EVENT_REPAIR: {
                    const es = d.energySpent || 0;
                    rpr += es;
                    // Non-tower repairs only, split by what was repaired. Combined rpr is unchanged.
                    if (es > 0 && d.targetId && !towerIds.has(e.objectId)) {
                        const repairSets = repairTargetSets(room, d.targetId);
                        if (repairSets.barrier.has(d.targetId)) rprBar += es;
                        else if (repairSets.infra.has(d.targetId)) rprInf += es;
                    }
                    break;
                }
                case EVENT_ATTACK:
                    if (towerIds.has(e.objectId)) twr += TOWER_ENERGY_COST;
                    break;
                case EVENT_HEAL:
                    if (towerIds.has(e.objectId)) twr += TOWER_ENERGY_COST;
                    break;
                case EVENT_TRANSFER:
                    if (d.resourceType === RESOURCE_ENERGY &&
                        linkIds.has(e.objectId) && linkIds.has(d.targetId)) {
                        lnk += (d.amount || 0) * LINK_LOSS_RATIO;
                    }
                    break;
            }
        }
    }

    const parts = extraParts(room.name);
    let extra = 0;
    for (let k = 0; k < EXTRA_KINDS.length; k++) extra += parts[EXTRA_KINDS[k]] || 0;
    if (!isFinite(extra)) extra = 0;
    const eventExp = upg + bld + rpr + twr + lnk;
    let exp = eventExp + extra;
    let theoryUpg = (room.controller && room.controller.my) ? upgraderWorkIn(room.name) : 0;
    const prior = TRACKER[room.name];
    let audit;
    let drop = 0;
    if (diagnosticsDue(room, prior, harvestedIds, rpr)) {
        audit = sourceAudit(room, harvestedIds, assignedIds);
        const piles = room.droppedEnergy;
        if (piles) {
            for (let i = 0; i < piles.length; i++) drop += piles[i].amount || 0;
        }
    } else {
        audit = carriedAudit(prior);
        drop = prior.lastDrop || 0;
    }

    if (!isFinite(inc)) inc = 0;
    if (!isFinite(exp)) exp = 0;
    if (!isFinite(upg)) upg = 0;
    if (!isFinite(theoryUpg)) theoryUpg = 0;

    const s = getOrInit(room.name);
    updateIncomeRegen(s, inc);
    if (!isFinite(s.sumIncome)) s.sumIncome = s.income.reduce((a, b) => a + (isFinite(b) ? b : 0), 0);
    if (!isFinite(s.sumExpense)) s.sumExpense = s.expense.reduce((a, b) => a + (isFinite(b) ? b : 0), 0);
    if (!isFinite(s.sumUpgrade)) s.sumUpgrade = s.upgrade.reduce((a, b) => a + (isFinite(b) ? b : 0), 0);
    if (!isFinite(s.sumUpgradeWork)) s.sumUpgradeWork = s.upgradeWork.reduce((a, b) => a + (isFinite(b) ? b : 0), 0);
    s.sumIncome -= s.income[s.idx];
    s.sumExpense -= s.expense[s.idx];
    s.sumUpgrade -= s.upgrade[s.idx];
    s.sumUpgradeWork -= s.upgradeWork[s.idx];
    s.income[s.idx] = inc;
    s.expense[s.idx] = exp;
    s.upgrade[s.idx] = upg;
    s.upgradeWork[s.idx] = theoryUpg;
    s.sumIncome += inc;
    s.sumExpense += exp;
    s.sumUpgrade += upg;
    s.sumUpgradeWork += theoryUpg;
    // Attrition is the write-off that entered this tick's expense sample.
    // A parallel ring lets warBudget charge that tick and then drop it,
    // instead of leaving the lump in the 50-tick average.
    if (!s.attrition || s.attrition.length !== WINDOW) {
        s.attrition = new Array(WINDOW).fill(0);
        s.sumAttrition = 0;
    }
    const atr = isFinite(parts.attrition) ? parts.attrition : 0;
    if (!isFinite(s.sumAttrition)) s.sumAttrition = 0;
    s.sumAttrition -= s.attrition[s.idx] || 0;
    s.attrition[s.idx] = atr;
    s.sumAttrition += atr;
    s.idx = (s.idx + 1) % WINDOW;
    if (s.samples < WINDOW) s.samples++;
    s.lastPot = audit.pot;
    s.lastIdle = audit.idle;
    s.lastWaste = audit.waste;
    s.lastCont = audit.cont;
    s.lastPadFull = audit.padFull;
    s.lastDrop = drop;
    s.last = {
        upg, bld, rpr, rprBar, rprInf, twr, lnk, extra,
        terminal: parts.terminal, renewal: parts.renewal, nuke: parts.nuke,
        factory: parts.factory, power: parts.power, boost: parts.boost,
        attrition: parts.attrition,
    };

    return {
        inc, exp, eventExp, upg, bld, rpr, rprBar, rprInf, twr, lnk,
        pot: audit.pot, idle: audit.idle, waste: audit.waste, cont: audit.cont,
        padFull: audit.padFull, drop,
    };
}

function isOwnedName(name) {
    if (global.MY_ROOM_SET && typeof global.MY_ROOM_SET.has === 'function' && global.MY_ROOM_SET.has(name)) return true;
    const owned = global.MY_ROOMS;
    return !!(owned && owned.indexOf(name) !== -1);
}

function snapshot(roomName) {
    const s = TRACKER[roomName];
    if (!s || s.samples === 0) {
        return {
            income: 0, incomeRegen: 0, expense: 0, upgrade: 0, upgradeWork: 0, spareIncome: 0, samples: 0,
            attrition: 0,
            harvestPot: 0, idleSources: 0, regenWaste: 0, containerEnergy: 0, last: null,
        };
    }
    const safe = v => (isFinite(v) ? v : 0);
    const income50 = safe(s.sumIncome) / s.samples;
    const incomeRegen = safe(s.incRegen);
    // Owned rooms keep the 50-tick average. Remote rooms read the regen average,
    // which does not overshoot on a burst that drains a source early.
    const income = isOwnedName(roomName) ? income50 : incomeRegen;
    const expense = safe(s.sumExpense) / s.samples;
    const upgrade = safe(s.sumUpgrade) / s.samples;
    const upgradeWork = safe(s.sumUpgradeWork) / s.samples;
    const attrition = safe(s.sumAttrition) / s.samples;
    return {
        income,
        incomeRegen,
        expense,
        upgrade,
        upgradeWork,
        attrition,
        spareIncome: income - expense,
        samples: s.samples,
        harvestPot: safe(s.lastPot),
        idleSources: s.lastIdle || 0,
        regenWaste: safe(s.lastWaste),
        containerEnergy: safe(s.lastCont),
        last: s.last,
    };
}

function colonySnapshot(homeName) {
    const home = snapshot(homeName);
    let income = home.income;
    let expense = home.expense;
    let harvestPot = home.harvestPot || 0;
    let idleSources = home.idleSources || 0;
    let attrition = home.attrition || 0;

    const remotes = global.ROOM_REMOTE_TARGETS && global.ROOM_REMOTE_TARGETS[homeName];
    if (remotes && remotes.length) {
        const seen = new Set();
        for (let i = 0; i < remotes.length; i++) {
            const r = remotes[i].room;
            if (seen.has(r)) continue;
            seen.add(r);
            const rs = snapshot(r);
            income += rs.income;
            expense += rs.expense;
            harvestPot += rs.harvestPot || 0;
            idleSources += rs.idleSources || 0;
            attrition += rs.attrition || 0;
        }
    }

    return {
        income, expense, spareIncome: income - expense, harvestPot, idleSources,
        attrition, samples: home.samples,
    };
}

function colonyTrend(homeName) {
    const c = COLONY[homeName];
    if (!c || c.samples < WINDOW) return 0;
    const half = Math.floor(WINDOW / 2);
    let recent = 0;
    let older = 0;
    for (let i = 0; i < half; i++) {
        const recentIdx = (c.idx - 1 - i + WINDOW) % WINDOW;
        const olderIdx = (c.idx - 1 - half - i + WINDOW) % WINDOW;
        const r = c.spareIncome[recentIdx];
        const o = c.spareIncome[olderIdx];
        if (isFinite(r)) recent += r;
        if (isFinite(o)) older += o;
    }
    const t = (recent - older) / half;
    return isFinite(t) ? t : 0;
}

function aggregateColonyTick(homeName, inc, exp) {
    const c = colonyGetOrInit(homeName);
    let sp = inc - exp;
    if (!isFinite(sp)) sp = 0;
    if (!isFinite(c.sum)) c.sum = c.spareIncome.reduce((a, b) => a + (isFinite(b) ? b : 0), 0);
    c.sum -= c.spareIncome[c.idx];
    c.spareIncome[c.idx] = sp;
    c.sum += sp;
    c.idx = (c.idx + 1) % WINDOW;
    if (c.samples < WINDOW) c.samples++;
}

function pruneStale() {
    if (Game.time % 100 !== 0) return;
    if (!global.MY_ROOMS) return;

    const alive = new Set(global.MY_ROOMS);
    if (global.ROOM_REMOTE_TARGETS) {
        for (let i = 0; i < global.MY_ROOMS.length; i++) {
            const remotes = global.ROOM_REMOTE_TARGETS[global.MY_ROOMS[i]];
            if (!remotes) continue;
            for (let j = 0; j < remotes.length; j++) alive.add(remotes[j].room);
        }
    }
    pruneCache(TRACKER, alive);
    pruneCache(COLONY, alive);
    pruneCache(FLOW_IDS, alive);
    pruneCache(REMOTE_LAST, alive);
    pruneCache(REPAIR_SET_CACHE, alive);
}

// Deletes keys outright when the room is gone or the entry is falsy, so a key
// left with a null/undefined value never counts as an active room.
function pruneCache(cache, alive) {
    for (const name in cache) {
        if (!alive.has(name) || !cache[name]) delete cache[name];
    }
}

// --- hourly digest ----------------------------------------------------------

function notifyEnabled() {
    return typeof ENERGY_HOURLY_NOTIFY === 'undefined' || !!ENERGY_HOURLY_NOTIFY;
}

function hourSeconds() {
    const m = typeof ENERGY_HOURLY_MINUTES === 'number' ? ENERGY_HOURLY_MINUTES : 60;
    return Math.max(5, m) * 60;
}

function watchMem() {
    if (!Memory.energyWatch) Memory.energyWatch = {};
    return Memory.energyWatch;
}

function emptyHour() {
    return {
        startTick: Game.time,
        cat: {upg: 0, bld: 0, rpr: 0, twr: 0, lnk: 0, trm: 0, rnw: 0, nuk: 0, fac: 0, pwr: 0, bst: 0, eco: 0, mil: 0},
        ecoRoles: Object.create(null),
        milRoles: Object.create(null),
        rooms: Object.create(null),
        stock0: null,
    };
}

function roleAbbr(role) {
    return ROLE_ABBR[role] || (role ? String(role).slice(0, 3) : '?');
}

function noteSpawn(role, roomName, cost, military) {
    if (!(cost > 0)) return;
    const h = getHour();
    const abbr = roleAbbr(role);
    const bag = military ? h.milRoles : h.ecoRoles;
    if (!bag) return;
    bag[abbr] = (bag[abbr] || 0) + cost;
}

function getHour() {
    if (!global._energyHour || global._energyHour.startTick == null) {
        global._energyHour = emptyHour();
    }
    const h = global._energyHour;
    if (!h.ecoRoles) h.ecoRoles = Object.create(null);
    if (!h.milRoles) h.milRoles = Object.create(null);
    return h;
}

function hourRoom(name) {
    const h = getHour();
    let r = h.rooms[name];
    if (!r) {
        r = h.rooms[name] = {
            inc: 0, eventExp: 0, pot: 0, idle: 0, waste: 0, cont: 0,
            padFull: 0, drop: 0,
            samples: 0, home: false, colony: name,
        };
    }
    return r;
}

function noteEventFlow(name, flow, isHome, colony) {
    const r = hourRoom(name);
    r.inc += flow.inc;
    r.eventExp += flow.eventExp;
    r.pot += flow.pot;
    r.idle += flow.idle;
    r.waste += flow.waste;
    r.cont += flow.cont;
    r.padFull += flow.padFull || 0;
    r.drop += flow.drop || 0;
    r.samples++;
    r.home = isHome;
    r.colony = colony || name;
    if (isHome) {
        const h = getHour();
        h.cat.upg += flow.upg;
        h.cat.bld += flow.bld;
        h.cat.rpr += flow.rpr;
        h.cat.twr += flow.twr;
        h.cat.lnk += flow.lnk;
    }
}

function foldExpenseBags() {
    const bags = global.ENERGY_EXPENSE;
    if (!bags) return;
    const h = getHour();
    for (const kind in HOUR_BAG_KINDS) {
        const bag = bags[kind];
        if (!bag) continue;
        const cat = HOUR_BAG_KINDS[kind];
        for (const roomName in bag) {
            const amt = bag[roomName];
            // Owned dest credits are negative so empire trm nets to the fee.
            if (!amt || !isFinite(amt)) continue;
            h.cat[cat] = (h.cat[cat] || 0) + amt;
            const r = hourRoom(roomName);
            r.eventExp += amt;
            if (!r.colony) r.colony = roomName;
            if (r.home === false && global.MY_ROOM_SET && global.MY_ROOM_SET.has(roomName)) r.home = true;
        }
    }
    // Spawn/military are not rolled with the flow extras — zero after the hour
    // fold so the same egg is not counted every subsequent tick.
    if (bags.spawn) bags.spawn = {};
    if (bags.military) bags.military = {};
}

function empireStock() {
    let raw = 0;
    let battery = 0;
    const names = global.MY_ROOMS || [];
    let warehouseAmount;
    try {
        warehouseAmount = require('termKeep').warehouseAmount;
    } catch (e) {
        warehouseAmount = null;
    }
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (!room) continue;
        if (warehouseAmount) {
            raw += warehouseAmount(room, RESOURCE_ENERGY) || 0;
            battery += warehouseAmount(room, RESOURCE_BATTERY) || 0;
        } else {
            if (room.storage) raw += room.storage.store[RESOURCE_ENERGY] || 0;
            if (room.terminal) raw += room.terminal.store[RESOURCE_ENERGY] || 0;
        }
    }
    let batteryYield = 10;
    try {
        batteryYield = require('module.energyGovernor').batteryUnpackYield();
    } catch (e) { /* 10 */
    }
    const batteryEquiv = Math.floor(battery * batteryYield);
    return {raw, battery, total: raw + batteryEquiv};
}

function compact(n) {
    const v = Math.round(Number(n) || 0);
    const a = Math.abs(v);
    if (a >= 1000000) {
        const text = (v / 1000000).toFixed(1);
        return (text.endsWith('.0') ? text.slice(0, -2) : text) + 'M';
    }
    if (a >= 10000) return Math.round(v / 1000) + 'k';
    if (a >= 1000) {
        const text = (v / 1000).toFixed(1);
        return (text.endsWith('.0') ? text.slice(0, -2) : text) + 'k';
    }
    return String(v);
}

function signed(n) {
    const v = Math.round(Number(n) || 0);
    return (v > 0 ? '+' : '') + compact(v);
}

function pack(parts, limit) {
    let msg = '';
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part) continue;
        const add = msg ? '. ' + part : part;
        if (limit && msg.length + add.length > limit) break;
        msg += add;
    }
    return msg;
}

// Game.notify auto-links /[EW]\d+[NS]\d+/ (case-insensitive) into <a href>
// tags and truncates the HTML at 1000 chars. Underscore breaks the pattern.
function cloakRoom(name) {
    if (!name) return '';
    return String(name).replace(/([EW])(\d+)([NS])(\d+)/i, (_, ew, x, ns, y) => {
        return ew.toUpperCase() + x + '_' + ns.toLowerCase() + y;
    });
}

function cloakRooms(text) {
    return text.replace(/[EW]\d+[NS]\d+/g, cloakRoom);
}


function elapsedSeconds(h) {
    const tickLen = (Memory.tickInfo && Memory.tickInfo.tickLength) || 3.5;
    return Math.max(0, Game.time - h.startTick) * tickLen;
}

function roleTag(room) {
    if (!room) return '';
    try {
        const role = require('module.colonyProfile').getColonyRole(room);
        return {launch: 'L', frontier: 'F', core: 'C', outpost: 'O'}[role] || '';
    } catch (e) {
        return '';
    }
}

function stateMix() {
    const names = global.MY_ROOMS || [];
    const counts = [0, 0, 0, 0];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (!room) continue;
        const st = Math.min(3, Math.max(0, room.energyState || 0));
        counts[st]++;
    }
    const bits = [];
    for (let i = 0; i < counts.length; i++) {
        if (counts[i]) bits.push(`${i}:${counts[i]}`);
    }
    return bits.length ? 'st' + bits.join(',') : '';
}

function remoteVision() {
    const targets = global.ROOM_REMOTE_TARGETS;
    const homes = global.MY_ROOMS || [];
    if (!targets) return {assigned: 0, seen: 0};
    let assigned = 0;
    let seen = 0;
    const counted = new Set();
    for (let i = 0; i < homes.length; i++) {
        const remotes = targets[homes[i]];
        if (!remotes) continue;
        for (let j = 0; j < remotes.length; j++) {
            const name = remotes[j].room;
            if (counted.has(name)) continue;
            counted.add(name);
            assigned++;
            if (Game.rooms[name]) seen++;
        }
    }
    return {assigned, seen};
}

function buildRates(h) {
    const ticks = Math.max(1, Game.time - h.startTick);
    const colonies = Object.create(null);
    let harvest = 0;
    let pot = 0;
    let homeH = 0;
    let remH = 0;
    let homePot = 0;
    let remPot = 0;
    let idle = 0;
    let waste = 0;
    let cont = 0;
    let padFull = 0;
    let drop = 0;
    const remotes = [];

    for (const name in h.rooms) {
        const r = h.rooms[name];
        if (!r.samples) continue;
        const inc = r.inc / r.samples;
        const p = r.pot / r.samples;
        const idl = r.idle / r.samples;
        const w = r.waste / r.samples;
        const ctn = r.cont / r.samples;
        const pf = (r.padFull || 0) / r.samples;
        const dr = (r.drop || 0) / r.samples;
        const exp = r.eventExp / r.samples;
        harvest += inc;
        pot += p;
        idle += idl;
        waste += w;
        cont += ctn;
        padFull += pf;
        drop += dr;
        if (r.home) {
            homeH += inc;
            homePot += p;
        } else {
            remH += inc;
            remPot += p;
        }
        const colName = r.colony || name;
        let col = colonies[colName];
        if (!col) {
            col = colonies[colName] = {
                name: colName, inc: 0, pot: 0, idle: 0, exp: 0, waste: 0, cont: 0,
                padFull: 0, drop: 0,
                homeInc: 0, remInc: 0, homePot: 0, remPot: 0, homeIdle: 0, remIdle: 0,
            };
        }
        col.inc += inc;
        col.pot += p;
        col.idle += idl;
        col.exp += exp;
        col.waste += w;
        col.cont += ctn;
        col.padFull += pf;
        col.drop += dr;
        if (r.home) {
            col.homeInc += inc;
            col.homePot += p;
            col.homeIdle += idl;
        } else {
            col.remInc += inc;
            col.remPot += p;
            col.remIdle += idl;
            remotes.push({
                name, inc, pot: p, idle: idl, waste: w, cont: ctn,
                padFull: pf, drop: dr, colony: colName,
            });
        }
    }

    const cat = {};
    let spend = 0;
    for (const k in h.cat) {
        const v = h.cat[k] / ticks;
        cat[k] = v;
        spend += v;
    }
    return {
        ticks, harvest, pot, homeH, remH, homePot, remPot,
        idle, waste, cont, padFull, drop, spend, cat, colonies, remotes,
    };
}

function snapshotCoverage() {
    const assignedBySource = Object.create(null);
    const assignedByColony = Object.create(null);
    const homeNeedByColony = Object.create(null);
    const homes = global.MY_ROOMS || [];
    let homeNeed = 0;
    for (let i = 0; i < homes.length; i++) {
        const home = homes[i];
        const room = Game.rooms[home];
        const sources = room && room.sources ? room.sources.length : 0;
        homeNeedByColony[home] = sources;
        homeNeed += sources;
        const list = global.ROOM_REMOTE_TARGETS && global.ROOM_REMOTE_TARGETS[home];
        assignedByColony[home] = 0;
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
            const s = list[j];
            if (!s || !s.source) continue;
            assignedBySource[s.source] = {room: s.room, colony: home};
            assignedByColony[home]++;
        }
    }

    let skGuard = function () {
        return false;
    };
    let combatBlocks = function () {
        return false;
    };
    try {
        const rm = require('remoteMining');
        skGuard = rm.skGuardBlocksWork || skGuard;
        combatBlocks = rm.remoteCombatBlocksMining || combatBlocks;
    } catch (e) { /* optional */
    }

    let shLive = 0;
    let shTow = 0;
    let shWait = 0;
    let shOnPad = 0;
    let rmLive = 0;
    let rmTransit = 0;
    let rmSk = 0;
    let rmFlee = 0;
    let rmOrphan = 0;
    const rmByColony = Object.create(null);
    const rmStaffedByColony = Object.create(null);
    const rmOrphanByColony = Object.create(null);
    const rmStaffedSeen = Object.create(null);
    const rmBySource = Object.create(null);
    const rmByDest = Object.create(null);
    const rmFleeByDest = Object.create(null);
    const rmFleeByColony = Object.create(null);
    const rmSkByDest = Object.create(null);
    const rmSkByColony = Object.create(null);
    const shByColony = Object.create(null);
    const shTowByColony = Object.create(null);
    const shWaitByColony = Object.create(null);
    const shOnPadByColony = Object.create(null);
    const rhBySource = Object.create(null);
    const rhByDest = Object.create(null);
    const rhStaffedByColony = Object.create(null);
    const rhLiveByColony = Object.create(null);
    const rhStaffedSeen = Object.create(null);
    let rhLive = 0;
    let skaLive = 0;
    let skaOn = 0;
    const skaByDest = Object.create(null);
    const skaOnByDest = Object.create(null);

    eachWorldCreep((c) => {
        if (!c || !c.my || c.spawning) return;
        const mem = c.memory;
        if (!mem) return;
        if (mem.role === 'stationaryHarvester') {
            shLive++;
            const home = mem.colony || (c.room && c.room.name);
            if (home) shByColony[home] = (shByColony[home] || 0) + 1;
            if (mem.onContainer) {
                shOnPad++;
                if (home) shOnPadByColony[home] = (shOnPadByColony[home] || 0) + 1;
            } else if (!c.hasActiveBodyparts(MOVE)) {
                if (mem.towCreep) {
                    shTow++;
                    if (home) shTowByColony[home] = (shTowByColony[home] || 0) + 1;
                } else {
                    shWait++;
                    if (home) shWaitByColony[home] = (shWaitByColony[home] || 0) + 1;
                }
            }
        } else if (mem.role === 'remoteHarvester') {
            rmLive++;
            const dest = mem.destination;
            const colony = mem.colony;
            const sid = mem.other && mem.other.source;
            const assigned = sid && assignedBySource[sid];
            if (sid) rmBySource[sid] = (rmBySource[sid] || 0) + 1;
            if (colony) rmByColony[colony] = (rmByColony[colony] || 0) + 1;
            if (dest) rmByDest[dest] = (rmByDest[dest] || 0) + 1;
            if (assigned && assigned.colony) {
                if (sid && !rmStaffedSeen[sid]) {
                    rmStaffedSeen[sid] = 1;
                    rmStaffedByColony[assigned.colony] = (rmStaffedByColony[assigned.colony] || 0) + 1;
                }
            } else {
                rmOrphan++;
                if (colony) rmOrphanByColony[colony] = (rmOrphanByColony[colony] || 0) + 1;
            }
            if (dest && c.room.name !== dest) {
                rmTransit++;
                if (colony && c.room.name === colony) {
                    rmFlee++;
                    rmFleeByDest[dest] = (rmFleeByDest[dest] || 0) + 1;
                    rmFleeByColony[colony] = (rmFleeByColony[colony] || 0) + 1;
                }
            }
            if (dest && colony && skGuard(colony, dest)) {
                rmSk++;
                rmSkByDest[dest] = (rmSkByDest[dest] || 0) + 1;
                rmSkByColony[colony] = (rmSkByColony[colony] || 0) + 1;
            }
        } else if (mem.role === 'remoteHauler') {
            rhLive++;
            const sid = mem.other && mem.other.source;
            // destination is the colony; the mining room is other.remoteRoom.
            const dest = (mem.other && mem.other.remoteRoom) || mem.destination;
            const colony = mem.colony;
            const assigned = sid && assignedBySource[sid];
            if (sid) rhBySource[sid] = (rhBySource[sid] || 0) + 1;
            if (dest) rhByDest[dest] = (rhByDest[dest] || 0) + 1;
            if (colony) rhLiveByColony[colony] = (rhLiveByColony[colony] || 0) + 1;
            if (assigned && assigned.colony && sid && !rhStaffedSeen[sid]) {
                rhStaffedSeen[sid] = 1;
                rhStaffedByColony[assigned.colony] = (rhStaffedByColony[assigned.colony] || 0) + 1;
            }
        } else if (mem.role === 'SKAttacker') {
            skaLive++;
            const dest = mem.destination;
            if (dest) {
                skaByDest[dest] = (skaByDest[dest] || 0) + 1;
                if (mem.arrived && c.room.name === dest) {
                    skaOn++;
                    skaOnByDest[dest] = (skaOnByDest[dest] || 0) + 1;
                }
            }
        }
    });

    let rmNeed = 0;
    let rmMiss = 0;
    let rmStaffed = 0;
    let rmSkNeed = 0;
    let rmCmb = 0;
    let rhStaffed = 0;
    const rmSkNeedByColony = Object.create(null);
    for (const sid in assignedBySource) {
        rmNeed++;
        if (rhBySource[sid]) rhStaffed++;
        if (rmBySource[sid]) {
            rmStaffed++;
            continue;
        }
        rmMiss++;
        const a = assignedBySource[sid];
        if (a && a.colony && a.room && skGuard(a.colony, a.room)) {
            rmSkNeed++;
            rmSkNeedByColony[a.colony] = (rmSkNeedByColony[a.colony] || 0) + 1;
        } else if (a && a.room && combatBlocks(a.room)) rmCmb++;
    }

    let rhNeed = 0;
    const rhNeedByDest = Object.create(null);
    const rhNeedByColony = Object.create(null);
    const keeperHaulSeen = Object.create(null);
    try {
        const rm = require('remoteMining');
        const neededFn = rm.sourceHaulersNeeded;
        const bodyHelpers = require('bodyHelpers');
        const targets = global.ROOM_REMOTE_TARGETS;
        if (neededFn && targets) {
            for (let i = 0; i < homes.length; i++) {
                const home = homes[i];
                const room = Game.rooms[home];
                const list = targets[home];
                if (!room || !list) continue;
                for (let j = 0; j < list.length; j++) {
                    const s = list[j];
                    if (!s || !s.room) continue;
                    if (rm.foreignReservationTicks && rm.foreignReservationTicks(s.room) > 0) continue;
                    if (rm.remoteCombatBlocksMining && rm.remoteCombatBlocksMining(s.room)) continue;
                    if (rm.skGuardBlocksWork && rm.skGuardBlocksWork(home, s.room)) continue;
                    const keeper = rm.isKeeperYieldRoom && rm.isKeeperYieldRoom(s.room);
                    if (keeper) {
                        const key = home + '|' + s.room;
                        if (keeperHaulSeen[key]) continue;
                        keeperHaulSeen[key] = 1;
                    }
                    let n = keeper && rm.roomHaulersNeeded
                        ? rm.roomHaulersNeeded(room, s.room)
                        : neededFn(room, s);
                    if (!(n > 0) || !isFinite(n)) n = 1;
                    // One cap rule shared with the spawn side (bodyHelpers).
                    let cap = bodyHelpers.remoteHaulerCap(room, home, s.room);
                    // Pooled keeper fleet: the per-source cap scales with the sources it covers.
                    if (keeper && !(room.memory && room.memory.remotePenalty)) {
                        const sources = (INTEL[s.room] && INTEL[s.room].sources) || 3;
                        cap *= Math.max(1, sources);
                    }
                    n = Math.min(n, cap);
                    rhNeed += n;
                    rhNeedByDest[s.room] = (rhNeedByDest[s.room] || 0) + n;
                    rhNeedByColony[home] = (rhNeedByColony[home] || 0) + n;
                }
            }
        }
    } catch (e) { /* optional */
    }
    if (!rhNeed) rhNeed = rmNeed;

    return {
        shLive, homeNeed, rmLive, rmNeed, rmMiss, rmStaffed, rmTransit, rmSk, shTow, shWait, shOnPad,
        rmFlee, rmOrphan, rmByColony, rmStaffedByColony, rmOrphanByColony, rmFleeByColony, rmSkByColony,
        assignedByColony, homeNeedByColony, shByColony, shTowByColony, shWaitByColony, shOnPadByColony,
        rmByDest, rmFleeByDest, rmSkByDest,
        rmSkNeed, rmSkNeedByColony, rmCmb, rhLive, rhStaffed, rhStaffedByColony, rhLiveByColony,
        rhByDest, rhNeed, rhNeedByDest, rhNeedByColony,
        skaLive, skaOn, skaByDest, skaOnByDest,
    };
}

function empireRawTarget() {
    let target = 0;
    const names = global.MY_ROOMS || [];
    let rawEnergyTarget;
    try {
        rawEnergyTarget = require('module.colonyProfile').rawEnergyTarget;
    } catch (e) {
        return 0;
    }
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms[names[i]];
        if (!room) continue;
        target += rawEnergyTarget(room) || 0;
    }
    return target;
}

function roleBagLine(bag, ticks, prefix) {
    if (!bag || !ticks) return prefix || '';
    const rows = [];
    for (const k in bag) {
        const v = bag[k] / ticks;
        if (v >= 0.5) rows.push({k, v});
    }
    if (!rows.length) return prefix || '';
    rows.sort((a, b) => b.v - a.v);
    const bits = [];
    for (let i = 0; i < rows.length && i < 8; i++) bits.push(rows[i].k + compact(rows[i].v));
    return prefix ? prefix + '=' + bits.join(',') : bits.join(',');
}

/**
 * Expected suspensions for the digest only. These are not dead remotes:
 *   cd  - Memory._cpuDrop still active for this room
 *   ld  - remoteLedger has dropped the room after a long net-negative window
 *   nss - a stronghold on the mining route suspends staffing (derived from
 *         remoteMining exports, excluding Invader-owned controllers and ledger drops)
 *   skip - ranking skip reason (floor / allowance / hysteresis / safety)
 *   SK lifecycle: state, ss<staffingSince>, fh<firstHarvestTick>,
 *   park reason, g<guard>
 */
function expectedSuspendBits(name) {
    const out = [];
    if (!name) return out;
    try {
        const drops = typeof Memory !== 'undefined' && Memory ? Memory._cpuDrop : null;
        const entry = drops ? drops[name] : undefined;
        const until = entry && (entry.until || entry);
        if (until > Game.time) out.push('cd');
    } catch (e) { /* optional */
    }
    let ledger = false;
    try {
        ledger = !!require('module.remoteLedger').isDropped(name);
    } catch (e) {
        ledger = false;
    }
    if (ledger) out.push('ld');
    let rm = null;
    try {
        rm = require('remoteMining');
    } catch (e) {
        rm = null;
    }
    if (rm && rm.remoteEconomySuspended && rm.invaderOwnsController) {
        const suspended = !!rm.remoteEconomySuspended(name);
        const invader = !!rm.invaderOwnsController(name);
        if (suspended && !invader && !ledger) out.push('nss');
    }
    try {
        const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
        if (saved && saved.skip && saved.skip[name]) out.push(saved.skip[name]);
        if (saved && saved.estEpc && saved.estEpc[name] != null) out.push('epc' + saved.estEpc[name]);
    } catch (e) { /* optional */
    }
    try {
        const sk = require('remoteBudget').skLifePublish(name);
        if (sk) {
            if (sk.state) out.push(sk.state);
            if (sk.staffingSince) out.push('ss' + sk.staffingSince);
            if (sk.firstHarvestTick) out.push('fh' + sk.firstHarvestTick);
            if (sk.parkReason) out.push(sk.parkReason);
            if (sk.guard) out.push('g' + sk.guard);
        }
    } catch (e) { /* optional */
    }
    return out;
}

function remoteLeakReason(name, cov) {
    const bits = [];
    const live = (cov.rmByDest && cov.rmByDest[name]) || 0;
    bits.push('rm' + live);
    const rhLive = (cov.rhByDest && cov.rhByDest[name]) || 0;
    const rhNeed = (cov.rhNeedByDest && cov.rhNeedByDest[name]) || 0;
    bits.push('rh' + rhLive + (rhNeed ? '/' + rhNeed : ''));
    const flee = cov.rmFleeByDest && cov.rmFleeByDest[name];
    if (flee) bits.push('fl' + flee);
    try {
        const rm = require('remoteMining');
        if (rm.remoteCombatBlocksMining && rm.remoteCombatBlocksMining(name)) bits.push('cmb');
    } catch (e) { /* optional */
    }
    if (!Game.rooms[name]) bits.push('nv');
    const skg = cov.rmSkByDest && cov.rmSkByDest[name];
    if (skg) bits.push('skg');
    const skaLive = (cov.skaByDest && cov.skaByDest[name]) || 0;
    const skaOn = (cov.skaOnByDest && cov.skaOnByDest[name]) || 0;
    if (skaLive || skaOn) bits.push('ska' + skaOn + '/' + skaLive);
    const intel = typeof INTEL !== 'undefined' && INTEL[name];
    if (intel) {
        if ((intel.threatLevel || 0) >= 2) bits.push('th' + intel.threatLevel);
        if (intel.sk && !skg && !skaLive) bits.push('sk');
        if (intel.invaderCore) bits.push('core');
        if (intel.reservation && intel.reservation !== MY_USERNAME && intel.reservation !== 'Invader') bits.push('res');
    }
    return bits.concat(expectedSuspendBits(name)).join(' ');
}

function colonyIsFunnel(name) {
    try {
        const {isFunnelRoom, empireHasRcl8Terminal} = require('module.colonyProfile');
        return !!(isFunnelRoom(name) && empireHasRcl8Terminal());
    } catch (e) {
        return false;
    }
}

function colonyLine(col, cov) {
    const room = Game.rooms[col.name];
    const rcl = room && room.controller ? room.controller.level : '?';
    const tag = roleTag(room);
    const state = room && room.energyState != null ? room.energyState : '?';
    const net = col.inc - col.exp;
    const stressed = room && room.energyInfo && room.energyInfo.flowStressed ? '!' : '';
    const homeBit = col.homePot >= 1 ? ` h${compact(col.homeInc)}/${compact(col.homePot)}` : '';
    const hiBit = col.homeIdle >= 0.3 ? ` hi${compact(col.homeIdle)}` : '';
    const shNeed = cov && cov.homeNeedByColony ? (cov.homeNeedByColony[col.name] || 0) : 0;
    const shLive = cov && cov.shByColony ? (cov.shByColony[col.name] || 0) : 0;
    const shOn = cov && cov.shOnPadByColony ? (cov.shOnPadByColony[col.name] || 0) : 0;
    const shTow = cov && cov.shTowByColony ? (cov.shTowByColony[col.name] || 0) : 0;
    const shWait = cov && cov.shWaitByColony ? (cov.shWaitByColony[col.name] || 0) : 0;
    let shBit = '';
    if (shNeed) {
        shBit = shOn < shNeed || shLive < shNeed ? ` sh${shOn}/${shLive}/${shNeed}` : '';
    }
    const towBit = (shWait ? ` wait${shWait}` : '') + (shTow ? ` tow${shTow}` : '');
    const rmNeed = cov && cov.assignedByColony ? (cov.assignedByColony[col.name] || 0) : 0;
    const remBit = (rmNeed || col.remInc >= 1) && col.remPot >= 1
        ? ` r${compact(col.remInc)}/${compact(col.remPot)}` : '';
    const rmStaffed = cov && cov.rmStaffedByColony ? (cov.rmStaffedByColony[col.name] || 0) : 0;
    const rmOrphan = cov && cov.rmOrphanByColony ? (cov.rmOrphanByColony[col.name] || 0) : 0;
    const rmFlee = cov && cov.rmFleeByColony ? (cov.rmFleeByColony[col.name] || 0) : 0;
    const rmSk = cov && cov.rmSkByColony ? (cov.rmSkByColony[col.name] || 0) : 0;
    const rmSkNeed = cov && cov.rmSkNeedByColony ? (cov.rmSkNeedByColony[col.name] || 0) : 0;
    const rhLive = cov && cov.rhLiveByColony ? (cov.rhLiveByColony[col.name] || 0) : 0;
    const rhNeed = cov && cov.rhNeedByColony ? (cov.rhNeedByColony[col.name] || 0) : rmNeed;
    let rmBit = rmNeed || rmStaffed || rmOrphan || rmFlee || rmSk || rmSkNeed ? ` rm${rmStaffed}/${rmNeed}` : '';
    if (rmNeed && (rhLive < rhNeed || rhNeed > rmNeed)) rmBit += ` rh${rhLive}/${rhNeed}`;
    else if (rmNeed && rhLive === 0) rmBit += ` rh0/${rhNeed || rmNeed}`;
    if (rmOrphan) rmBit += ' o' + rmOrphan;
    if (rmFlee) rmBit += ' f' + rmFlee;
    if (rmSk) rmBit += ' sk' + rmSk;
    if (rmSkNeed) rmBit += ' skn' + rmSkNeed;
    if (room && room.memory) {
        if (room.memory.noRemote) rmBit += ' nr';
        else if (room.memory.remotePenalty) rmBit += ' pen';
        const cpuN = room.memory.cpuOverage || 0;
        if (cpuN >= 8) rmBit += ' cpu' + cpuN;
    }
    if (colonyIsFunnel(col.name)) rmBit += ' fn';
    const padBit = col.cont >= 500 ? ` p${compact(col.cont)}` : '';
    const wasteBit = col.waste >= 5 ? ` w${compact(col.waste)}` : '';
    const dropBit = col.drop >= 200 ? ` d${compact(col.drop)}` : '';
    const pfBit = col.padFull >= 0.5 ? ` pf${compact(col.padFull)}` : '';
    const eBit = state !== 0 && state !== '0' ? ` e${state}` : '';
    return `${stressed}${col.name} ${rcl}${tag}:${signed(net)}${homeBit}${hiBit}${shBit}${towBit}${remBit}${rmBit}${padBit}${wasteBit}${dropBit}${pfBit}${eBit}`;
}

function remoteLine(r, cov) {
    const why = remoteLeakReason(r.name, cov || {});
    const idle = r.idle >= 0.3 ? ' i' + compact(r.idle) : '';
    const waste = r.waste >= 1 ? ' w' + compact(r.waste) : '';
    const pad = r.cont >= 200 ? ' p' + compact(r.cont) : '';
    const drop = r.drop >= 100 ? ' d' + compact(r.drop) : '';
    const pf = r.padFull >= 0.5 ? ' pf' + compact(r.padFull) : '';
    return `${r.name} ${compact(r.inc)}/${compact(r.pot)} ${why}${idle}${waste}${pad}${drop}${pf}`;
}

function catLine(cat, h, ticks) {
    const parts = [];
    for (let i = 0; i < CAT_ORDER.length; i++) {
        const k = CAT_ORDER[i];
        const v = cat[k];
        if (!(v >= 0.5)) continue;
        parts.push(`${k}${compact(v)}`);
    }
    if (cat.eco >= 0.5) parts.push(roleBagLine(h.ecoRoles, ticks, 'eco' + compact(cat.eco)));
    if (cat.mil >= 0.5) parts.push(roleBagLine(h.milRoles, ticks, 'mil' + compact(cat.mil)));
    return parts.length ? parts.join(' ') : 'spend0';
}

function sortColonies(colonies) {
    const rows = [];
    const owned = global.MY_ROOM_SET;
    for (const name in colonies) {
        if (owned && !owned.has(name)) continue;
        rows.push(colonies[name]);
    }
    rows.sort((a, b) => {
        const aFn = colonyIsFunnel(a.name);
        const bFn = colonyIsFunnel(b.name);
        if (aFn !== bFn) return aFn ? 1 : -1;
        const aRatio = a.pot > 0 ? a.inc / a.pot : 1;
        const bRatio = b.pot > 0 ? b.inc / b.pot : 1;
        const aBad = aRatio < 0.85 || (a.inc - a.exp) < 5;
        const bBad = bRatio < 0.85 || (b.inc - b.exp) < 5;
        if (aBad !== bBad) return aBad ? -1 : 1;
        return aRatio - bRatio || (a.inc - a.exp) - (b.inc - b.exp);
    });
    return rows;
}

function coverageLine(cov, rates) {
    if (!cov) return '';
    const shLive = cov.shLive || 0;
    const shOn = cov.shOnPad != null ? cov.shOnPad : shLive;
    const bits = [
        shOn !== shLive ? `sh${shOn}/${shLive}/${cov.homeNeed}` : `sh${shLive}/${cov.homeNeed}`,
        `rm${cov.rmStaffed != null ? cov.rmStaffed : cov.rmLive}/${cov.rmNeed}`,
        `rh${cov.rhLive != null ? cov.rhLive : cov.rhStaffed}/${cov.rhNeed || cov.rmNeed}`,
    ];
    if (cov.rmMiss) bits.push('miss' + cov.rmMiss);
    if (cov.rmSkNeed) bits.push('skn' + cov.rmSkNeed);
    if (cov.rmCmb) bits.push('cmb' + cov.rmCmb);
    if (cov.rmOrphan) bits.push('orph' + cov.rmOrphan);
    if (cov.rmFlee) bits.push('fl' + cov.rmFlee);
    if (cov.rmTransit) bits.push('walk' + cov.rmTransit);
    if (cov.rmSk) bits.push('sk' + cov.rmSk);
    if (cov.shWait) bits.push('wait' + cov.shWait);
    if (cov.shTow) bits.push('tow' + cov.shTow);
    if (cov.skaLive || cov.rmSkNeed) bits.push('ska' + (cov.skaOn || 0) + '/' + (cov.skaLive || 0));
    const idleBit = rates.idle >= 0.5 ? ` idle${compact(rates.idle)}` : '';
    const contBit = rates.cont >= 1000 ? ` pad${compact(rates.cont)}` : '';
    const wasteBit = rates.waste >= 50 ? ` waste${compact(rates.waste)}/t` : '';
    const dropBit = rates.drop >= 500 ? ` drop${compact(rates.drop)}` : '';
    const pfBit = rates.padFull >= 0.5 ? ` pf${compact(rates.padFull)}` : '';
    return bits.join(' ') + idleBit + contBit + wasteBit + dropBit + pfBit;
}

function buildEmpireMessage(h, rates, stock1, cov, cloak) {
    const secs = elapsedSeconds(h);
    const mins = Math.max(1, Math.round(secs / 60));
    const net = rates.harvest - rates.spend;
    const pct = rates.pot > 0 ? Math.round(100 * rates.harvest / rates.pot) : 0;
    const stock0 = h.stock0 || stock1;
    const dRaw = (stock1.raw || 0) - (stock0.raw || 0);
    const dBat = (stock1.battery || 0) - (stock0.battery || 0);
    const vis = remoteVision();
    const visBit = vis.assigned ? ` vis${vis.seen}/${vis.assigned}` : '';
    const batBit = Math.abs(dBat) >= 1000 ? ` bat${signed(dBat)}` : '';
    const stBit = stateMix();
    const tgt = empireRawTarget();
    const tgtBit = tgt > 0 ? '/' + compact(tgt) : '';
    const homePct = rates.homePot > 0 ? Math.round(100 * rates.homeH / rates.homePot) : 0;
    const remPct = rates.remPot > 0 ? Math.round(100 * rates.remH / rates.remPot) : 0;
    const head = `[E] t${Game.time} ${mins}m ${rates.ticks}t ${signed(rates.harvest)}/-${compact(rates.spend)} n${signed(net)} stk${signed(dRaw)}${batBit} raw${compact(stock1.raw)}${tgtBit} ${stBit}`;
    const hv = `hv h${compact(rates.homeH)}/${compact(rates.homePot)} ${homePct}% r${compact(rates.remH)}/${compact(rates.remPot)} ${remPct}% t${pct}% ${coverageLine(cov, rates)}${visBit}`;
    const spend = catLine(rates.cat, h, rates.ticks);
    let msg = pack([head, hv, spend], EMAIL_LIMIT);
    return cloak ? cloakRooms(msg) : msg;
}

function paginateMails(tag, items, sep, limit, maxPages) {
    const mails = [];
    if (!items.length || !(maxPages > 0)) return mails;
    let i = 0;
    let page = 0;
    while (i < items.length && page < maxPages) {
        page++;
        const head = page === 1 ? `[${tag}] ` : `[${tag}${page}] `;
        let msg = head;
        let n = 0;
        while (i < items.length) {
            const add = (n === 0 ? '' : sep) + items[i];
            if (msg.length + add.length > limit) break;
            msg += add;
            n++;
            i++;
        }
        if (!n) {
            msg = (head + items[i]).slice(0, limit);
            i++;
        }
        mails.push(msg);
    }
    if (i < items.length && mails.length) {
        const tagLeft = ' +' + (items.length - i);
        const last = mails[mails.length - 1];
        if (last.length + tagLeft.length <= limit) mails[mails.length - 1] = last + tagLeft;
    }
    return mails;
}

function leakRemoteCorrectlyPaused(r) {
    if (!Game.rooms[r.name]) return true;
    try {
        const rm = require('remoteMining');
        if (rm.foreignReservationTicks && rm.foreignReservationTicks(r.name) > 0) return true;
        if (r.inc < 1 && rm.remoteCombatBlocksMining && rm.remoteCombatBlocksMining(r.name)) return true;
    } catch (e) { /* optional */
    }
    return false;
}

function leakRemotes(rates) {
    const remotes = rates.remotes.filter(r => r.pot >= 5 && r.inc / r.pot < 0.7 && !leakRemoteCorrectlyPaused(r));
    remotes.sort((a, b) => (a.inc / Math.max(1, a.pot)) - (b.inc / Math.max(1, b.pot)));
    return remotes;
}

// Energy digests go to report segment 33 instead of Game.notify. The leading [Tag] of the
// line picks the segment tag (E, Ec, Er, with paged forms such as Ec2).
function reportLine(message) {
    const m = /^\[([A-Za-z]+\d*)\]/.exec(message);
    try {
        require('module.segmentManager').reportLog(m ? m[1] : 'E', message);
    } catch (e) { /* report segment optional */
    }
}

function sendHour(h, rates, stock1) {
    const cov = snapshotCoverage();
    const empire = buildEmpireMessage(h, rates, stock1, cov, true);
    const empireFull = buildEmpireMessage(h, rates, stock1, cov, false);

    const cols = sortColonies(rates.colonies);
    const colCloak = [];
    const colFull = [];
    for (let i = 0; i < cols.length; i++) {
        const line = colonyLine(cols[i], cov);
        colFull.push(line);
        colCloak.push(cloakRooms(line));
    }

    const remotes = leakRemotes(rates);
    const remCloak = [];
    const remFull = [];
    for (let i = 0; i < remotes.length; i++) {
        const line = remoteLine(remotes[i], cov);
        remFull.push(line);
        remCloak.push(cloakRooms(line));
    }

    const mails = [empire.length > EMAIL_LIMIT ? empire.slice(0, EMAIL_LIMIT) : empire];
    let left = MAX_ENERGY_MAILS - mails.length;
    // Split remaining pages; remotes used to get one mail and lose the tail.
    const colPages = remCloak.length ? Math.max(1, Math.ceil(left / 2)) : left;
    const colMails = paginateMails('Ec', colCloak, ';', EMAIL_LIMIT, colPages);
    mails.push.apply(mails, colMails);
    left = MAX_ENERGY_MAILS - mails.length;
    const remMails = paginateMails('Er', remCloak, ';', EMAIL_LIMIT, left);
    mails.push.apply(mails, remMails);

    for (let i = 0; i < mails.length; i++) reportLine(mails[i]);

    const textParts = [empireFull];
    if (colFull.length) textParts.push(colFull.join('; '));
    if (remFull.length) textParts.push('leak ' + remFull.join('; '));
    const text = textParts.join('\n');
    if (typeof log !== 'undefined' && log.a) log.a(empireFull, 'ENERGY: ');
    else console.log(empireFull);
    const watch = watchMem();
    watch.lastNotify = Game.time;
    watch.last = text;
    watch.mails = mails.length;
}

function maybeNotifyHourly(force) {
    const h = getHour();
    const ticks = Game.time - h.startTick;
    if (!force) {
        if (!notifyEnabled()) return false;
        if (ticks < MIN_HOUR_TICKS) return false;
        const sinceReset = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 99;
        if (sinceReset < 50) return false;
        if (elapsedSeconds(h) < hourSeconds()) return false;
    } else if (ticks < 1) {
        return false;
    }
    const stock1 = empireStock();
    if (!h.stock0) h.stock0 = stock1;
    const rates = buildRates(h);
    sendHour(h, rates, stock1);
    global._energyHour = emptyHour();
    global._energyHour.stock0 = empireStock();
    return true;
}

function finishTick() {
    const h = getHour();
    if (!h.stock0) h.stock0 = empireStock();
    // Market payloads land after terminal.send bumps. Same bag, next tick's ring.
    try {
        require('energySinks').noteMarketEnergy();
    } catch (e) { /* harness / boot */
    }
    foldExpenseBags();
    maybeNotifyHourly(false);
}

function runAll() {
    if (!global.MY_ROOMS) return;

    pruneStale();

    const colonyInc = {};
    const colonyExp = {};
    const seen = new Set();
    const assignedRemotes = remoteAssignedByRoom();

    for (let i = 0; i < global.MY_ROOMS.length; i++) {
        const name = global.MY_ROOMS[i];
        const room = Game.rooms[name];
        if (!room) continue;
        try {
            const flow = tickRoom(room, null);
            colonyInc[name] = (colonyInc[name] || 0) + flow.inc;
            colonyExp[name] = (colonyExp[name] || 0) + flow.exp;
            noteEventFlow(name, flow, true, name);
        } catch (e) {
            log.e(`energyTracker.tickRoom failed for ${name}: ${e && e.message || e}`);
            if (e && e.stack) log.d(e.stack);
        }
        seen.add(name);
    }

    if (global.ROOM_REMOTE_TARGETS) {
        for (let i = 0; i < global.MY_ROOMS.length; i++) {
            const home = global.MY_ROOMS[i];
            const remotes = global.ROOM_REMOTE_TARGETS[home];
            if (!remotes) continue;
            for (let j = 0; j < remotes.length; j++) {
                const rName = remotes[j].room;
                if (seen.has(rName)) continue;
                seen.add(rName);
                const room = Game.rooms[rName];
                if (!room) {
                    delete REMOTE_LAST[rName];
                    continue;
                }
                const allowed = assignedRemotes[rName] || EMPTY_SOURCE_SET;
                if (roomSlot(rName, 3) !== (Game.time % 3)) {
                    const last = REMOTE_LAST[rName];
                    if (last && last.tick > Game.time - 5) {
                        colonyInc[home] = (colonyInc[home] || 0) + last.inc;
                        colonyExp[home] = (colonyExp[home] || 0) + last.exp;
                    }
                    continue;
                }
                try {
                    const flow = tickRoom(room, allowed);
                    colonyInc[home] = (colonyInc[home] || 0) + flow.inc;
                    colonyExp[home] = (colonyExp[home] || 0) + flow.exp;
                    REMOTE_LAST[rName] = {inc: flow.inc, exp: flow.exp, tick: Game.time};
                    noteEventFlow(rName, flow, false, home);
                } catch (e) {
                    log.e(`energyTracker.tickRoom failed for remote ${rName}: ${e && e.message || e}`);
                    if (e && e.stack) log.d(e.stack);
                }
            }
        }
    }

    for (let i = 0; i < global.MY_ROOMS.length; i++) {
        const home = global.MY_ROOMS[i];
        aggregateColonyTick(home, colonyInc[home] || 0, colonyExp[home] || 0);
    }
}

function status() {
    const h = global._energyHour;
    const watch = Memory.energyWatch || {};
    if (!h) {
        console.log('energyWatch: no hour accumulator (runAll has not fired this global)');
        return watch;
    }
    const rates = buildRates(h);
    const secs = elapsedSeconds(h);
    console.log(`energyWatch: ${Math.round(secs / 60)}m ${rates.ticks}t hv ${compact(rates.homeH)}+${compact(rates.remH)}/${compact(rates.pot)} spend ${compact(rates.spend)} lastNotify ${watch.lastNotify || '—'}`);
    if (watch.last) console.log(`  last: ${watch.last}`);
    return watch;
}

function testNotify() {
    const h = getHour();
    if (!h.stock0) h.stock0 = empireStock();
    foldExpenseBags();
    const ok = maybeNotifyHourly(true);
    return ok ? 'sent energy hour email' : 'energy hour email not sent (no samples yet)';
}

if (typeof global !== 'undefined') {
    global.energyHourStatus = status;
    global.energyHourTest = testNotify;
    global.noteEnergySpawn = noteSpawn;
}

profiler.registerObject({
    tickRoom,
    snapshot,
    colonySnapshot,
    colonyTrend,
    runAll,
    finishTick,
    noteSpawn
}, 'EnergyTracker');

module.exports = {
    tickRoom, roomEventLog, flowIds, snapshot, colonySnapshot, colonyTrend, runAll, roomSlot, finishTick,
    noteSpawn, status, testNotify, remoteLeakReason,
    sourceAudit, upgraderWorkIn, liveRemoteHarvesterRooms, liveStaffedSourceIds,
    liveRemoteHaulerCounts,
    resolveTickSchedule, tickSchedule, isGrafanaPhase, isCollectionPhase,
};
