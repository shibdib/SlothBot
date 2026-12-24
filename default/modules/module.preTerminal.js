/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Pre-terminal sponsorship. planFunnelEnergy can only feed a room that
 * already has a terminal. Until then an owned RCL 1–6 room is a child:
 * one healthy RCL 7–8 parent hauls energy in, and may send boosted
 * workers and a longbow. The job lives on Memory._preTerm and ends when
 * that terminal is up.
 */

'use strict';

/** Chebyshev room distance. Farther than this, the haul does not fit a life. */
const MAX_LINEAR = 8;
/** Cached route length, in room crossings. A maze can outrun the linear cap. */
const MAX_PATH = 10;
/** One parent does not grow three babies at once. */
const MAX_CHILDREN = 2;
/** Keep a sticky parent unless another is at least this many rooms closer. */
const STICKY_SLACK = 2;
/** An inactive plan's preHauler keeps working this long before it is recycled. */
const PRE_TERM_HOLD = 300;

/** Pause haulers and workers above this share of the CPU limit. */
const CPU_ECONOMY_RATIO = 0.9;
/** Pause them when the bucket is under this. */
const BUCKET_ECONOMY = 5000;
/** Economy opens only below these. Once open it stays open until the lines above. */
const CPU_ECONOMY_ON = 0.85;
const BUCKET_ECONOMY_ON = 6000;
/** A decaying threat waits out a tighter CPU line. Live hostiles do not. */
const CPU_GUARD_RATIO = 0.95;
const BUCKET_GUARD = 2000;

/** Live haulers stop withdrawing once the parent is down to this energy. */
const PARENT_KEEP = 20000;
/** Below half the raw target the parent is not a donor. No target: 50k. */
const LOW_ENERGY_FALLBACK = 50000;
const LOW_ENERGY_RATIO = 0.5;
/** Below this the parent cannot spare a guard either. */
const CRITICAL_ENERGY = 10000;
/** One boosted body is a few hundred mineral. 1200 is spare, not the war stock. */
const SURPLUS_MIN = 1200;

const CARRY_TIERS = ['XKH2O', 'KH2O', 'KH'];
const BUILD_TIERS = ['XLH2O', 'LH2O', 'LH'];
const MOVE_TIERS = ['XZHO2', 'ZHO2', 'ZO'];

/** Behind local haulers (2) and drones (3), ahead of remote haulers (4.5). */
const PRIORITY_HAULER = 4.25;
/** After the hauler that feeds them. */
const PRIORITY_BUILDER = 4.6;
/** A step behind the parent's own defender. */
const PRIORITY_GUARD = 3.1;

const WORKER_ROLES = {upgrader: 1, drone: 1, remoteBuilder: 1};

function roomXY(name) {
    if (!name || typeof name !== 'string') return null;
    const match = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!match) return null;
    let x = parseInt(match[2], 10);
    let y = parseInt(match[4], 10);
    if (match[1] === 'W') x = -x - 1;
    if (match[3] === 'N') y = -y - 1;
    return {x: x, y: y};
}

function roomLinearDistance(from, to) {
    const a = roomXY(from);
    const b = roomXY(to);
    if (!a || !b) return Infinity;
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function terminalReady(view) {
    return !!(view && view.terminal && (view.rcl || 0) >= 6);
}

function isSponsorChild(view) {
    if (!view || !view.owned) return false;
    const rcl = view.rcl || 0;
    if (rcl < 1 || rcl > 6) return false;
    return !terminalReady(view);
}

function towerCap(rcl) {
    if (rcl >= 8) return 6;
    if (rcl >= 7) return 3;
    if (rcl >= 5) return 2;
    if (rcl >= 3) return 1;
    return 0;
}

/** Towers at the level cap and at least one rampart. RCL 1–2 never qualify. */
function towerCovered(view) {
    if (!view) return false;
    const cap = towerCap(view.rcl || 0);
    if (!(cap > 0)) return false;
    if ((view.towers || 0) < cap) return false;
    if ((view.ramparts || 0) < 1) return false;
    return true;
}

/** Hysteresis gate: closed opens below the ON lines, open closes above the OFF lines. */
function economyGate(empire, wasOpen) {
    if (!empire || !empire.govOn) return false;
    const cpuLimit = wasOpen ? CPU_ECONOMY_RATIO : CPU_ECONOMY_ON;
    const bucketLimit = wasOpen ? BUCKET_ECONOMY : BUCKET_ECONOMY_ON;
    if ((empire.cpuRatio || 0) > cpuLimit) return false;
    if (empire.bucket != null && empire.bucket < bucketLimit) return false;
    return true;
}

function economyOpen(empire) {
    if (!empire || !empire.govOn) return false;
    if (typeof empire.econOpen === 'boolean') return empire.econOpen;
    if ((empire.cpuRatio || 0) > CPU_ECONOMY_RATIO) return false;
    if (empire.bucket != null && empire.bucket < BUCKET_ECONOMY) return false;
    return true;
}

function guardsAllowed(empire, view) {
    if (view && (view.hostiles || 0) > 0) return true;
    if (!empire) return true;
    if ((empire.cpuRatio || 0) > CPU_GUARD_RATIO) return false;
    if (empire.bucket != null && empire.bucket < BUCKET_GUARD) return false;
    return true;
}

function wantsGuard(view, empire) {
    if (!isSponsorChild(view) || towerCovered(view)) return false;
    const live = (view.hostiles || 0) > 0;
    const risk = !!(view && (view.invasionRisk || (view.threat || 0) > 0));
    if (!live && !risk) return false;
    return guardsAllowed(empire, view);
}

function guardBodies(view) {
    if ((view.hostiles || 0) >= 3 || (view.threat || 0) >= 3) return 2;
    return 1;
}

function parentCanHaul(parent) {
    if (!parent) return false;
    const rcl = parent.rcl || 0;
    if (rcl < 7 || rcl > 8) return false;
    if (parent.recovery || parent.siege || parent.lowEnergy || parent.critical) return false;
    return true;
}

function parentCanGuard(parent) {
    if (!parent) return false;
    const rcl = parent.rcl || 0;
    if (rcl < 7 || rcl > 8) return false;
    if (parent.recovery || parent.siege || parent.critical) return false;
    return true;
}

function compareChildren(a, b) {
    const aHot = (a.hostiles || 0) > 0 || a.invasionRisk || (a.threat || 0) > 0;
    const bHot = (b.hostiles || 0) > 0 || b.invasionRisk || (b.threat || 0) > 0;
    if (aHot !== bHot) return (bHot ? 1 : 0) - (aHot ? 1 : 0);
    return (a.rcl || 0) - (b.rcl || 0);
}

function separation(ctx, from, to) {
    let linear;
    if (ctx && ctx.distance) linear = ctx.distance(from, to);
    else linear = roomLinearDistance(from, to);
    let path = null;
    if (ctx && ctx.pathDistance && linear <= MAX_LINEAR) {
        const hops = ctx.pathDistance(from, to);
        if (hops != null && isFinite(hops)) path = hops;
    }
    return {linear: linear, path: path};
}

function inRange(sep) {
    if (!sep || !(sep.linear > 0) || sep.linear > MAX_LINEAR) return false;
    if (sep.path != null && sep.path > MAX_PATH) return false;
    return true;
}

function scoreParent(parent, sep, empire) {
    const energy = Math.min(parent.energy || 0, 1000000);
    // A parent that can actually send energy beats a closer room that can
    // only spare a guard. Distance still breaks ties between donors.
    let score = (1000 - sep.linear * 100) + (parent.rcl || 0) + energy / 100000;
    if (economyOpen(empire) && parentCanHaul(parent)) score += 10000;
    return score;
}

function coversPick(parent, bestParent, child, empire) {
    if (!parentFits(parent, child, empire)) return false;
    if (parentCanHaul(bestParent) && economyOpen(empire) && !parentCanHaul(parent)) return false;
    if (wantsGuard(child, empire) && parentCanGuard(bestParent) && !parentCanGuard(parent)) return false;
    return true;
}

function parentFits(parent, child, empire) {
    if (parentCanHaul(parent) && economyOpen(empire)) return true;
    return !!(parentCanGuard(parent) && wantsGuard(child, empire));
}

function underCap(load, name) {
    return (load[name] || 0) < MAX_CHILDREN;
}

function pickParent(child, parents, ctx, load) {
    const empire = ctx.empire;
    let best = null;
    for (let i = 0; i < parents.length; i++) {
        const parent = parents[i];
        if (!parent || !parent.name || parent.name === child.name) continue;
        if (!underCap(load, parent.name) || !parentFits(parent, child, empire)) continue;
        const sep = separation(ctx, parent.name, child.name);
        if (!inRange(sep)) continue;
        const score = scoreParent(parent, sep, empire);
        if (!best || score > best.score) best = {parent: parent, sep: sep, score: score};
    }
    if (!best) return null;
    const stickyName = ctx.sticky && ctx.sticky[child.name];
    if (!stickyName || stickyName === best.parent.name) return best;
    let sticky = null;
    for (let i = 0; i < parents.length; i++) {
        if (parents[i] && parents[i].name === stickyName) {
            sticky = parents[i];
            break;
        }
    }
    if (!sticky || !underCap(load, sticky.name) || !coversPick(sticky, best.parent, child, empire)) return best;
    const stickySep = separation(ctx, sticky.name, child.name);
    if (!inRange(stickySep)) return best;
    if (stickySep.linear <= best.sep.linear + STICKY_SLACK) {
        return {parent: sticky, sep: stickySep, score: scoreParent(sticky, stickySep, empire)};
    }
    return best;
}

function assignmentFor(child, parent, sep, empire) {
    const haul = parentCanHaul(parent) && economyOpen(empire);
    const guards = parentCanGuard(parent) && wantsGuard(child, empire) ? guardBodies(child) : 0;
    let haulers = 0;
    let builders = 0;
    let boosted = false;
    if (haul) {
        haulers = sep.linear <= 3 ? 1 : 2;
        builders = (child.rcl || 0) <= 3 ? 2 : 1;
        boosted = !!parent.surplusBoosts;
    }
    if (!haulers && !builders && !guards) return null;
    return {
        child: child.name,
        parent: parent.name,
        linear: sep.linear,
        path: sep.path,
        haulers: haulers,
        builders: builders,
        boosted: boosted,
        guards: guards,
    };
}

/**
 * Pair children with parents. `opts.empire` is {govOn, cpuRatio, bucket}.
 * `opts.distance(from, to)` overrides linear distance. `opts.pathDistance`
 * is room crossings when a route is already known. `opts.sticky` is
 * child name -> parent name.
 */
function planEmpire(children, parents, opts) {
    const kids = Array.isArray(children) ? children.slice() : [];
    const pads = Array.isArray(parents) ? parents : [];
    const ctx = opts || {};
    ctx.empire = ctx.empire || {govOn: false, cpuRatio: 0, bucket: 10000};
    kids.sort(compareChildren);
    const load = Object.create(null);
    const plans = [];
    for (let i = 0; i < kids.length; i++) {
        const child = kids[i];
        if (!child || !isSponsorChild(child)) continue;
        if (!economyOpen(ctx.empire) && !wantsGuard(child, ctx.empire)) continue;
        const pick = pickParent(child, pads, ctx, load);
        if (!pick) continue;
        const plan = assignmentFor(child, pick.parent, pick.sep, ctx.empire);
        if (!plan) continue;
        load[plan.parent] = (load[plan.parent] || 0) + 1;
        plans.push(plan);
    }
    return plans;
}

function boostList(parts) {
    return parts.slice();
}

function ordersFor(plans) {
    const orders = [];
    const list = plans || [];
    for (let i = 0; i < list.length; i++) {
        const plan = list[i];
        if (!plan) continue;
        if (plan.haulers > 0) {
            orders.push({
                role: 'preHauler',
                parent: plan.parent,
                child: plan.child,
                numberNeeded: plan.haulers,
                priority: PRIORITY_HAULER,
                operation: '',
                misc: plan.boosted
                    ? {boosts: boostList(['carry', 'move']), preTerm: 1}
                    : {preTerm: 1},
            });
        }
        if (plan.builders > 0) {
            orders.push({
                role: 'drone',
                parent: plan.parent,
                child: plan.child,
                numberNeeded: plan.builders,
                priority: PRIORITY_BUILDER,
                operation: '',
                misc: plan.boosted
                    ? {boosts: boostList(['work', 'carry', 'move']), preTerm: 1}
                    : {preTerm: 1},
            });
        }
        if (plan.guards > 0) {
            orders.push({
                role: 'longbow',
                parent: plan.parent,
                child: plan.child,
                numberNeeded: plan.guards,
                priority: PRIORITY_GUARD,
                operation: 'preTerm',
                misc: {preTerm: 1},
            });
        }
    }
    return orders;
}

function boostSig(misc) {
    const boosts = misc && misc.boosts;
    if (!boosts || !boosts.length) return '';
    return boosts.slice().sort().join(',');
}

function isPreTermEntry(entry) {
    if (!entry) return false;
    if (entry.role === 'preHauler') return true;
    if (entry.operation === 'preTerm') return true;
    return !!(entry.misc && entry.misc.preTerm);
}

function orderIndex(orders) {
    const index = Object.create(null);
    for (let i = 0; i < orders.length; i++) {
        const order = orders[i];
        index[order.role + '|' + order.child + '|' + (order.operation || '')] = order;
    }
    return index;
}

function sameOrder(entry, order, roomName) {
    if (!order || order.parent !== roomName) return false;
    if ((entry.destination || '') !== order.child) return false;
    if ((entry.numberNeeded || 1) !== order.numberNeeded) return false;
    if (boostSig(entry.misc) !== boostSig(order.misc)) return false;
    return true;
}

/** Drop sponsor queue rows that no longer match. Leaves claim drones alone. */
function prunePreTermQueues(queues, orders) {
    if (!queues) return 0;
    const index = orderIndex(orders || []);
    let removed = 0;
    for (const roomName in queues) {
        const cache = queues[roomName];
        if (!cache || typeof cache !== 'object') continue;
        const drop = [];
        for (const key in cache) {
            const entry = cache[key];
            if (!isPreTermEntry(entry)) continue;
            const id = (entry.role || '') + '|' + (entry.destination || '') + '|' + (entry.operation || '');
            if (roomName === 'global' || !sameOrder(entry, index[id], roomName)) drop.push(key);
        }
        for (let i = 0; i < drop.length; i++) {
            delete cache[drop[i]];
            removed++;
        }
    }
    return removed;
}

function applyMemory(plans, memory) {
    const mem = memory || {};
    if (!plans || !plans.length) {
        if (mem._preTerm) delete mem._preTerm;
        return mem;
    }
    const next = {};
    for (let i = 0; i < plans.length; i++) {
        const plan = plans[i];
        next[plan.child] = {
            parent: plan.parent,
            haulers: plan.haulers,
            builders: plan.builders,
            boosted: plan.boosted ? 1 : 0,
            guards: plan.guards,
        };
    }
    mem._preTerm = next;
    return mem;
}

function memoryRoot() {
    if (typeof Memory !== 'undefined' && Memory) return Memory;
    if (typeof global !== 'undefined' && global.Memory) return global.Memory;
    return null;
}

function preTermActive(memory, kind) {
    const root = memoryRoot();
    if (!memory || !root || !root._preTerm) return false;
    const plan = root._preTerm[memory.destination];
    if (!plan || plan.parent !== memory.colony) return false;
    if (kind === 'haul') return (plan.haulers || 0) > 0;
    if (kind === 'build') return (plan.builders || 0) > 0;
    if (kind === 'guard') return (plan.guards || 0) > 0;
    return false;
}

function energyKey() {
    return typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
}

function storeAmount(store, resource) {
    if (!store) return 0;
    return store[resource] || 0;
}

function roomLiquid(room) {
    const key = energyKey();
    return storeAmount(room.storage && room.storage.store, key)
        + storeAmount(room.terminal && room.terminal.store, key);
}

function bestTier(room, tiers) {
    let best = 0;
    const stores = [room.storage, room.terminal, room.factory];
    const filled = room._structuresByType && room._structuresByType._allFilled;
    if (filled && room.labs) {
        for (let i = 0; i < room.labs.length; i++) stores.push(room.labs[i]);
    }
    for (let t = 0; t < tiers.length; t++) {
        let n = 0;
        for (let s = 0; s < stores.length; s++) {
            const store = stores[s] && stores[s].store;
            n += storeAmount(store, tiers[t]);
        }
        if (n > best) best = n;
    }
    return best;
}

function surplusBoosts(room) {
    return bestTier(room, CARRY_TIERS) >= SURPLUS_MIN
        && bestTier(room, BUILD_TIERS) >= SURPLUS_MIN
        && bestTier(room, MOVE_TIERS) >= SURPLUS_MIN;
}

function terminalUp(room) {
    const term = room.terminal;
    if (!term || term.my === false) return false;
    if (typeof term.isActive === 'function') return !!term.isActive();
    return true;
}

function threatOf(room) {
    const intel = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[room.name] : null;
    let threat = 0;
    try {
        threat = require('module.threatDecay').readThreat(intel, Game.time) || 0;
    } catch (e) {
        threat = (intel && intel.threatLevel) || 0;
    }
    if (room.memory && room.memory.dangerousAttack && threat < 3) threat = 3;
    return threat;
}

function liveRoomView(room, asParent) {
    const controller = room.controller;
    const rcl = (controller && controller.level) || room.level || 0;
    const view = {
        name: room.name,
        owned: !!(controller && controller.my),
        rcl: rcl,
        terminal: terminalUp(room),
    };
    if (asParent) {
        const energy = roomLiquid(room);
        let target = 0;
        try {
            target = require('module.colonyProfile').rawEnergyTarget(room) || 0;
        } catch (e) {
            target = 0;
        }
        let recovery = false;
        try {
            recovery = !!require('module.energyGovernor').roomInEnergyRecovery(room);
        } catch (e) {
            recovery = !!(Memory && Memory._energyRecovery && Memory._energyRecovery[room.name]);
        }
        const threat = threatOf(room);
        view.energy = energy;
        view.recovery = recovery;
        view.lowEnergy = target > 0 ? energy < target * LOW_ENERGY_RATIO : energy < LOW_ENERGY_FALLBACK;
        view.critical = energy < CRITICAL_ENERGY;
        view.siege = threat >= 3;
        view.surplusBoosts = surplusBoosts(room);
        return view;
    }
    const intel = (typeof INTEL !== 'undefined' && INTEL) ? INTEL[room.name] : null;
    let hostiles = 0;
    if (room.hostileCreeps) hostiles = room.hostileCreeps.length;
    else if (intel && intel.numberOfHostiles) hostiles = intel.numberOfHostiles;
    const threat = threatOf(room);
    view.hostiles = hostiles;
    view.threat = threat;
    view.invasionRisk = threat > 0 || hostiles > 0;
    view.towers = (room.towers && room.towers.length) || (intel && intel.towers) || 0;
    view.ramparts = (room.ramparts && room.ramparts.length) || 0;
    return view;
}

function cachedPathHops(from, to) {
    try {
        const route = require('pathRoute').getRoute(from, to);
        if (!route || route === 'failed') return null;
        let list = route;
        if (typeof route === 'string') {
            if (route.charAt(0) !== '[') return null;
            list = JSON.parse(route);
        }
        if (!Array.isArray(list) || list.length < 2) return null;
        return list.length - 1;
    } catch (e) {
        return null;
    }
}

function liveLinear(from, to) {
    if (typeof Game !== 'undefined' && Game.map && Game.map.getRoomLinearDistance) {
        return Game.map.getRoomLinearDistance(from, to);
    }
    return roomLinearDistance(from, to);
}

function empireView() {
    const limit = (Game.cpu && Game.cpu.limit) || 20;
    let avg = 0;
    try {
        avg = require('hcReadiness').averageTickCpu() || 0;
    } catch (e) {
        avg = (Game.cpu && Game.cpu.getUsed) ? Game.cpu.getUsed() : 0;
    }
    const empire = {
        govOn: !!(Memory && Memory._energyGov === 1),
        cpuRatio: limit > 0 ? avg / limit : 0,
        bucket: (Game.cpu && Game.cpu.bucket != null) ? Game.cpu.bucket : 10000,
    };
    const wasOpen = !!(Memory && Memory._preTermEcon);
    empire.econOpen = economyGate(empire, wasOpen);
    if (Memory) Memory._preTermEcon = empire.econOpen ? 1 : 0;
    return empire;
}

function stickyMap() {
    const prev = Memory && Memory._preTerm;
    const sticky = Object.create(null);
    if (!prev) return sticky;
    for (const child in prev) {
        if (prev[child] && prev[child].parent) sticky[child] = prev[child].parent;
    }
    return sticky;
}

function planFromGame() {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const children = [];
    const parents = [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms && Game.rooms[names[i]];
        if (!room || !room.controller || !room.controller.my) continue;
        const rcl = room.controller.level || room.level || 0;
        let view = null;
        try {
            view = liveRoomView(room, rcl >= 7);
        } catch (e) {
            view = null;
        }
        if (!view) continue;
        if (rcl >= 7 && rcl <= 8) parents.push(view);
        else if (isSponsorChild(view)) children.push(view);
    }
    return planEmpire(children, parents, {
        empire: empireView(),
        sticky: stickyMap(),
        distance: liveLinear,
        pathDistance: cachedPathHops,
    });
}

function planSignature(plans) {
    let sig = '';
    for (let i = 0; i < plans.length; i++) {
        const plan = plans[i];
        sig += plan.child + ':' + plan.parent + ':' + plan.haulers + ':'
            + plan.builders + ':' + (plan.boosted ? 1 : 0) + ':' + plan.guards + ';';
    }
    return sig;
}

function notePlanChanges(prev, plans) {
    if (typeof log === 'undefined' || !log || !log.a) return;
    const was = Object.create(null);
    if (prev) {
        for (const name in prev) {
            if (prev[name] && prev[name].parent) was[name] = prev[name].parent;
        }
    }
    const link = typeof roomLink === 'function' ? roomLink : function (name) { return name; };
    for (let i = 0; i < plans.length; i++) {
        const plan = plans[i];
        if (was[plan.child] === plan.parent) {
            delete was[plan.child];
            continue;
        }
        log.a('Pre-terminal ' + link(plan.child) + ' sponsored by ' + link(plan.parent), 'EMPIRE:');
        delete was[plan.child];
    }
    for (const name in was) {
        log.a('Pre-terminal ' + link(name) + ' handed off', 'EMPIRE:');
    }
}

function enqueue(orders) {
    let queueCreepIfNeeded;
    try {
        queueCreepIfNeeded = require('spawnQueue').queueCreepIfNeeded;
    } catch (e) {
        return;
    }
    for (let i = 0; i < orders.length; i++) {
        const order = orders[i];
        const room = Game.rooms && Game.rooms[order.parent];
        if (!room) continue;
        try {
            queueCreepIfNeeded({
                role: order.role,
                room: room,
                destination: order.child,
                numberNeeded: order.numberNeeded,
                priority: order.priority,
                operation: order.operation || undefined,
                misc: order.misc,
            });
        } catch (e) {
            if (typeof log !== 'undefined' && log.e) {
                log.e('preTerminal ' + order.role + ': ' + (e && e.message || e));
            }
        }
    }
}

/** Demand is back: reset every demand-driven recycle timer on this body. */
function clearPreHaulerHold(creep, mem) {
    if (typeof creep.clearSurplusHold === 'function') creep.clearSurplusHold();
    delete mem.surplusSince;
    delete mem.quietSince;
}

/**
 * Inactive-plan preHaulers keep working until their surplus holds PRE_TERM_HOLD
 * ticks. Spawn gates still stop new bodies immediately: planEmpire/ordersFor
 * and the CPU/energy gates in queueSponsorship are unchanged, only the live
 * body's recycle is held. One rule: reset the timer whenever demand returns.
 */
function holdPreHaulerSurplus() {
    if (typeof Game === 'undefined' || !Game || !Game.creeps) return 0;
    let recycled = 0;
    for (const name in Game.creeps) {
        const creep = Game.creeps[name];
        if (!creep || !creep.memory || creep.memory.role !== 'preHauler' || creep.spawning) continue;
        const mem = creep.memory;
        if (preTermActive(mem, 'haul')) {
            clearPreHaulerHold(creep, mem);
            continue;
        }
        if (typeof creep.surplusHoldElapsed === 'function') {
            if (!creep.surplusHoldElapsed(PRE_TERM_HOLD)) continue;
        } else {
            if (mem.surplusSince === undefined) mem.surplusSince = Game.time;
            if (Game.time - mem.surplusSince < PRE_TERM_HOLD) continue;
            delete mem.surplusSince;
            delete mem.quietSince;
        }
        if (typeof creep.recycleCreep === 'function') {
            creep.recycleCreep();
            recycled++;
        }
    }
    return recycled;
}

let written = '';

function queueSponsorship() {
    if (typeof Game === 'undefined' || !Game || !Game.rooms || typeof Memory === 'undefined' || !Memory) {
        return [];
    }
    const plans = planFromGame();
    const sig = planSignature(plans);
    if (sig !== written) {
        notePlanChanges(Memory._preTerm, plans);
        applyMemory(plans, Memory);
        written = sig;
    }
    holdPreHaulerSurplus();
    const orders = ordersFor(plans);
    if (typeof CREEP_QUEUES !== 'undefined') prunePreTermQueues(CREEP_QUEUES, orders);
    enqueue(orders);
    return plans;
}

/** A hauler may withdraw this much without eating the parent's reserve. */
function withdrawBudget(room) {
    if (!room) return 0;
    const spare = roomLiquid(room) - PARENT_KEEP;
    return spare > 0 ? spare : 0;
}

module.exports = {
    MAX_LINEAR: MAX_LINEAR,
    MAX_PATH: MAX_PATH,
    MAX_CHILDREN: MAX_CHILDREN,
    CPU_ECONOMY_RATIO: CPU_ECONOMY_RATIO,
    BUCKET_ECONOMY: BUCKET_ECONOMY,
    CPU_GUARD_RATIO: CPU_GUARD_RATIO,
    BUCKET_GUARD: BUCKET_GUARD,
    PARENT_KEEP: PARENT_KEEP,
    SURPLUS_MIN: SURPLUS_MIN,
    PRIORITY_HAULER: PRIORITY_HAULER,
    PRIORITY_BUILDER: PRIORITY_BUILDER,
    PRIORITY_GUARD: PRIORITY_GUARD,
    WORKER_ROLES: WORKER_ROLES,
    PRE_TERM_HOLD: PRE_TERM_HOLD,
    roomLinearDistance: roomLinearDistance,
    terminalReady: terminalReady,
    isSponsorChild: isSponsorChild,
    towerCovered: towerCovered,
    towerCap: towerCap,
    economyOpen: economyOpen,
    parentCanHaul: parentCanHaul,
    parentCanGuard: parentCanGuard,
    wantsGuard: wantsGuard,
    planEmpire: planEmpire,
    ordersFor: ordersFor,
    prunePreTermQueues: prunePreTermQueues,
    applyMemory: applyMemory,
    preTermActive: preTermActive,
    queueSponsorship: queueSponsorship,
    holdPreHaulerSurplus: holdPreHaulerSurplus,
    withdrawBudget: withdrawBudget,
};
