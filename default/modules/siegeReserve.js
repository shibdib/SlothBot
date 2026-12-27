/*
 * One staging room holds a siege wave's T3 before that wave is queued.
 * Terminal keep demand pulls the minerals. A second destination waits while
 * this hold is fresh. Its tick is extended while the pad is still short, so
 * the reservation does not die on the same tick as the stall check. Other
 * staging rooms, and a launch pad that is short during a live siege, still
 * pull one wave through the export floor. The staging room is the op's
 * assignedRoom when it has one: that is where the wave spawns and boosts.
 * A missing heal or tough boost arms the hold when another room has that
 * mineral. since is when that wait started and does not extend. The op
 * aborts if the mineral has not arrived by HOLD_TICKS, or if the empire
 * does not have it. An in-range room that already holds a wave is the spawn.
 * Holders stage reserved T3 into their terminal and may send it below their
 * own launch keep until the staging room covers.
 *
 * Heal T3 (XLHO2) under one wave (2000) is made before other lab goals.
 * The wave is the staging / assigned room's stock when that room is known,
 * not only the empire sum. A staging room that already holds T3 but not
 * LHO2 makes the precursor. LHO2 is also the target when the caller says
 * the XLHO2 reaction still needs that reagent cooked locally.
 * Feedstock (X, LO) is not surplus-sold while empire heal T3 is under a wave.
 * Tough, move, ranged, and the other combat chains keep G, O, H, L, K, Z, X
 * and their intermediates while a launch or staging room is in a wave or
 * still short of that wave, even after the empire total passes 2000.
 */

'use strict';

const HEAL_WAVE = 2000;
const HOLD_TICKS = 3000;
const WAVE = {tough: 1000, heal: 2000, attack: 1000, ranged_attack: 1000, work: 1000, move: 1500};
const MELEE = ['tough', 'heal', 'attack', 'move'];
const RANGED = ['tough', 'heal', 'ranged_attack', 'move'];
const DISMANTLE = ['tough', 'heal', 'work', 'move'];
const T3 = {
    tough: 'XGHO2',
    heal: 'XLHO2',
    attack: 'XUH2O',
    ranged_attack: 'XKHO2',
    work: 'XZH2O',
    move: 'XZHO2',
};

// Heal and tough boosts by tier, best first. The tower/heal model asks for a
// minimum tier; any stocked tier at or above it covers the need.
const TIER_CHAIN = {
    tough: ['XGHO2', 'GHO2', 'GO'],
    heal: ['XLHO2', 'LHO2', 'LO'],
};
const TIER_POS = {t3: 0, t2: 1, t1: 2};

// The resource that stands in for a heal or tough part at the model's tier.
// The asked tier is preferred; when the pad is short of it but holds enough
// of a better tier, that better tier covers the need, so a T3-only pad is not
// held for a T2 mineral nobody makes. With no stock to go on (or none
// sufficient) it names the asked tier, which is what a shortfall reports.
function tierResource(part, tier, amt, stocks) {
    const chain = TIER_CHAIN[part];
    const pos = TIER_POS[tier];
    if (!chain || pos == null) return T3[part];
    if (stocks) {
        for (let i = pos; i >= 0; i--) {
            if ((stocks[chain[i]] || 0) >= amt) return chain[i];
        }
    }
    return chain[pos];
}

function waveNeed(loadout, waitFor, tier, stocks) {
    // An unboosted wave reserves nothing.
    if (tier === 'none') return {};
    const parts = loadout === 'melee' ? MELEE : (loadout === 'dismantle' ? DISMANTLE : RANGED);
    const scale = Math.max(1, waitFor || 1) / 4;
    const need = {};
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const amt = Math.ceil((WAVE[part] || 0) * scale);
        if (amt > 0) need[tierResource(part, tier, amt, stocks)] = amt;
    }
    return need;
}

function roomCovers(stocks, need) {
    const bag = stocks || {};
    for (const res in need) {
        if ((bag[res] || 0) < need[res]) return false;
    }
    return true;
}

// needArg is a need bag, or a function of a room's stocks that returns one.
function pickRoom(rooms, needArg, stocksOf) {
    let best = null;
    let bestScore = Infinity;
    const list = rooms || [];
    for (let i = 0; i < list.length; i++) {
        const room = list[i];
        if (!room || !room.name) continue;
        const stocks = stocksOf ? stocksOf(room.name) : null;
        const need = typeof needArg === 'function' ? needArg(stocks) : needArg;
        const covers = roomCovers(stocks, need) ? 0 : 1;
        const score = covers * 1000 + (room.launch ? 0 : 100) + (room.dist || 0);
        if (score < bestScore || (score === bestScore && best && room.name < best.name)) {
            bestScore = score;
            best = room;
        }
    }
    return best;
}

function holdFresh(hold, now) {
    return !!(hold && hold.dest && hold.room && (now || 0) - (hold.tick || 0) < HOLD_TICKS);
}

function decide(input) {
    const now = (input && input.now) || 0;
    const dest = input && input.dest;
    const needOf = (stocks) => waveNeed(input && input.loadout, input && input.waitFor, input && input.tier, stocks);
    const hold = input && input.hold;
    const fresh = holdFresh(hold, now);
    if (!dest) return {hold: fresh ? hold : null, queue: false, reason: 'no dest'};
    if (fresh && hold.dest !== dest) return {hold: hold, queue: false, reason: 'busy'};

    let room = fresh && hold.dest === dest ? hold.room : null;
    // The wave spawns in the op's assigned room. A hold anywhere else never
    // reaches the labs that boost it.
    if (input.spawnRoom) room = input.spawnRoom;
    if (!room) {
        const picked = pickRoom(input.rooms, needOf, input.stocksOf);
        room = picked && picked.name;
    }
    if (!room) return {hold: null, queue: false, reason: 'no room'};

    const stocks = input.stocksOf ? input.stocksOf(room) : null;
    const need = needOf(stocks);
    const covered = roomCovers(stocks, need);
    const same = fresh && hold.dest === dest && hold.room === room;
    // A stocked pad keeps its original tick. A pad that is still short
    // extends the hold before HOLD_TICKS, so stall (also 3000) cannot clear
    // it in the same tick. A different destination still takes an expired hold.
    let tick = now;
    if (same) {
        const age = now - (hold.tick || 0);
        if (covered || age < HOLD_TICKS - 50) tick = hold.tick;
    }
    const next = {room: room, dest: dest, tick: tick, need: need};
    if (covered) return {hold: next, queue: true, reason: 'ready'};
    return {hold: next, queue: false, reason: 'pull'};
}

function needSame(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    for (const k in a) if (a[k] !== b[k]) return false;
    for (const k in b) if (a[k] !== b[k]) return false;
    return true;
}

function readHold() {
    if (typeof Memory === 'undefined' || !Memory._boostHold) return null;
    return Memory._boostHold;
}

function dropHoldCaches() {
    stagingTick = -2;
    stagingSet = null;
    shortTick = -2;
    shortByRes = null;
    // The feedstock set and reserves depend on which rooms are staging, so a
    // changed hold must not leave them stale for the rest of the tick.
    feedTick = -2;
    feedSet = null;
    feedResTick = -2;
    feedResByRes = null;
    feedWaveTick = -2;
    feedHaveTick = -2;
    feedHaveByRes = null;
}

function publish(next) {
    if (typeof Memory === 'undefined') return;
    const cur = Memory._boostHold;
    if (!next) {
        if (cur) {
            delete Memory._boostHold;
            dropHoldCaches();
        }
        return;
    }
    // since is the first tick we asked for this pad. The stall path extends
    // tick while the room is short; since does not move, so the body wait
    // can still time out.
    let since = next.since;
    if (!(since > 0) && cur && cur.since && cur.dest === next.dest && cur.room === next.room) since = cur.since;
    if (!(since > 0)) since = (typeof Game !== 'undefined' && Game.time) || next.tick || 0;
    if (cur && cur.room === next.room && cur.dest === next.dest && cur.tick === next.tick
        && cur.since === since && needSame(cur.need, next.need)) return;
    Memory._boostHold = {room: next.room, dest: next.dest, tick: next.tick, since: since, need: next.need};
    dropHoldCaches();
}

let termKeepMod = null;
function termKeep() {
    if (termKeepMod) return termKeepMod;
    try {
        termKeepMod = require('termKeep');
    } catch (e) {
        return null;
    }
    return termKeepMod;
}

let reactionPlanMod = null;
function reactionPlan() {
    if (reactionPlanMod) return reactionPlanMod;
    try {
        reactionPlanMod = require('module.reactionPlan');
    } catch (e) {
        return null;
    }
    return reactionPlanMod;
}

function stocksOf(name) {
    if (!name || typeof Game === 'undefined' || !Game.rooms) return {};
    const room = Game.rooms[name];
    if (!room) return {};
    let bag = {};
    try {
        bag = termKeep().warehouseBag(room) || {};
    } catch (e) {
        bag = {};
    }
    // warehouseBag is storage + terminal. A room whose T3 is only on
    // room.store (the harness bag, or storage not grouped yet) still covers
    // the wave. One lookup per combat mineral, and only when the bag is short.
    if (room.store) {
        const keys = ['XGHO2', 'XLHO2', 'XKHO2', 'XZHO2', 'XZH2O', 'XUH2O'];
        for (let i = 0; i < keys.length; i++) {
            if ((bag[keys[i]] || 0) >= 1000) continue;
            let n = 0;
            try { n = room.store(keys[i], true) || 0; } catch (e2) { n = 0; }
            if (n > (bag[keys[i]] || 0)) bag[keys[i]] = n;
        }
    }
    return bag;
}

function stagingOk(room) {
    if (!room || !room.terminal) return false;
    if (room.controller && !room.controller.my) return false;
    const level = room.level || (room.controller && room.controller.level) || 0;
    return level >= 6;
}

function spawnRoomFor(dest) {
    if (!dest || typeof Memory === 'undefined' || typeof Game === 'undefined' || !Game.rooms) return null;
    const op = (Memory.targetRooms && Memory.targetRooms[dest])
        || (Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest]);
    const name = op && op.assignedRoom;
    if (!name) return null;
    const room = Game.rooms[name];
    if (!room) return null;
    const level = room.level || (room.controller && room.controller.level) || 0;
    // A terminal is how another room ships the minerals in. The assigned
    // room can boost from what it already holds without one.
    if (level < 6) return null;
    return name;
}

function listRooms(dest) {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let launchOf = null;
    const out = [];
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[name];
        if (!room || !room.terminal) continue;
        const level = room.level || (room.controller && room.controller.level) || 0;
        if (level < 6) continue;
        if (!launchOf) {
            try {
                launchOf = require('module.colonyProfile').isLaunchRoom;
            } catch (e) {
                launchOf = function () { return false; };
            }
        }
        out.push({
            name: name,
            launch: launchOf(room) ? 1 : 0,
            dist: (typeof Game !== 'undefined' && Game.map)
                ? Game.map.getRoomLinearDistance(name, dest)
                : 0,
        });
    }
    return out;
}

function stampQueueWhy(dest, reason) {
    if (!dest || typeof Memory === 'undefined') return;
    if (!Memory._siegeQueueWhy) Memory._siegeQueueWhy = {};
    Memory._siegeQueueWhy[dest] = reason;
}

function readyToQueue(dest, loadout, waitFor) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    // The op carries the tier the tower/heal model picked. Ops that never
    // went through the model (manual, older) keep the T3 requirement.
    const op = opFor(dest);
    const tier = (op && op.boostTier) || 't3';
    if (tier === 'none') {
        // Unboosted heal out-sustains the towers: nothing to reserve or wait on.
        clearHold(dest);
        clearBoostDecision(op);
        stampQueueWhy(dest, 'queue unboosted (model: heal out-sustains towers)');
        return true;
    }
    const hold = readHold();
    const fresh = holdFresh(hold, now) && hold.dest === dest;
    const decision = decide({
        dest: dest,
        loadout: loadout,
        waitFor: waitFor,
        now: now,
        hold: hold,
        tier: tier,
        rooms: fresh ? [] : listRooms(dest),
        spawnRoom: spawnRoomFor(dest),
        stocksOf: stocksOf,
    });
    // A mineral nobody can ship is not a reason to sit on the queue. Drop
    // it from this wave and cook it. Heal and tough still block the queue.
    if (!decision.queue && decision.reason === 'pull' && decision.hold && decision.hold.need) {
        const roomName = decision.hold.room;
        const empire = {};
        const rooms = listRooms(dest);
        for (let i = 0; i < rooms.length; i++) {
            if (!rooms[i] || rooms[i].name === roomName) continue;
            const stocks = stocksOf(rooms[i].name);
            for (const res in stocks) empire[res] = (empire[res] || 0) + (stocks[res] || 0);
        }
        const local = stocksOf(roomName);
        let relaxed = null;
        try {
            relaxed = require('module.boostClaim').relaxHold(decision.hold.need, (res) => ({
                room: (local && local[res]) || 0,
                empire: empire[res] || 0,
            }));
        } catch (e) {
            relaxed = null;
        }
        if (relaxed) {
            decision.hold.need = relaxed.need;
            if (relaxed.produce.length) decision.hold.produce = relaxed.produce;
            if (relaxed.queue) decision.queue = true;
        }
    }
    // Heal or tough that is neither on the pad nor shippable from anywhere
    // is a decision, not a wait: record it so the op can downgrade or abort
    // after HOLD_TICKS instead of clearing the queue every tick forever.
    let noStock = false;
    if (decision.queue) {
        clearBoostDecision(op);
    } else if (decision.reason === 'pull' && decision.hold && decision.hold.need) {
        const dry = dryBoosts(decision.hold.room, decision.hold.need);
        if (dry.length) {
            noStock = true;
            noteNoBoostStock(dest, dry, now);
        } else {
            clearBoostDecision(op);
        }
    }
    publish(decision.hold);
    const roomName = decision.hold && decision.hold.room;
    const need = (decision.hold && decision.hold.need) || {};
    const have = roomName ? stocksOf(roomName) : {};
    const miss = [];
    for (const res in need) {
        const got = (have && have[res]) || 0;
        if (got < need[res]) miss.push(res + ' ' + got + '/' + need[res]);
    }
    stampQueueWhy(dest, (noStock ? 'no-boost-stock ' : '') + (decision.queue ? 'queue' : 'blocked')
        + ' ' + (decision.reason || '')
        + ' room=' + (roomName || 'none')
        + (miss.length ? ' short=' + miss.join(',') : ' covered'));
    return !!decision.queue;
}

const SURVIVE_MARGIN = 0.1;
const TIER_ORDER = ['none', 't1', 't2', 't3'];
// BOOST_USE lists heal/tough boosts as [T3, T2, T1].
const TIER_INDEX = {t3: 0, t2: 1, t1: 2};
// Heal multiplier per tier (LO, LHO2, XLHO2) when game constants are absent.
const HEAL_MULT_FALLBACK = {none: 1, t1: 2, t2: 3, t3: 4};

function healMultiplier(tier) {
    if (tier === 'none') return 1;
    try {
        const boost = BOOST_USE[HEAL][TIER_INDEX[tier]];
        const entry = BOOSTS[HEAL][boost];
        if (entry && entry.heal > 0) return entry.heal;
    } catch (e) { /* constants not loaded: use the game values */
    }
    return HEAL_MULT_FALLBACK[tier];
}

/**
 * Minimal boost tier for a siege body, from the existing tower/defender
 * model (bodySiegeBoosts.getSiegeTowerDamage). Towers focus one body, so
 * the squad's heal is pooled: healParts * bodies at each tier, less the
 * same survive margin the squad checks use. 'none' means unboosted heal
 * out-sustains the dump. When no tier covers it, or the model has no
 * damage, T3 stays the requirement (today's behavior).
 * opts: {damage, healParts, bodies} override the model inputs.
 */
function siegeBoostPlan(intel, dest, opts) {
    const o = opts || {};
    let damage = o.damage;
    if (damage == null) {
        try {
            damage = require('bodySiegeBoosts').getSiegeTowerDamage(intel, dest);
        } catch (e) {
            damage = null;
        }
    }
    if (damage == null || !(damage > 0)) return {tier: 't3', damage: 0, reason: 'no modeled damage'};

    let healParts = o.healParts;
    if (!(healParts > 0)) {
        try {
            healParts = require('bodySiegeBoosts').getMaxSiegeHealParts(0, 5, 1);
        } catch (e) {
            healParts = 0;
        }
    }
    // 50 parts at 1 MOVE each: 25 combat parts, less 5 ranged.
    if (!(healParts > 0)) healParts = 20;
    // One body is the conservative pool: if it holds, any larger squad does.
    const bodies = o.bodies > 0 ? o.bodies : 1;
    const healPower = typeof HEAL_POWER !== 'undefined' ? HEAL_POWER : 12;

    for (let i = 0; i < TIER_ORDER.length; i++) {
        const tier = TIER_ORDER[i];
        const heal = healParts * bodies * healPower * healMultiplier(tier) * (1 - SURVIVE_MARGIN);
        if (heal >= damage) return {tier: tier, damage: damage, heal: heal};
    }
    return {tier: 't3', damage: damage, reason: 'no tier covers the dump'};
}

// The single place that sets an op's boost requirement. An unboosted plan
// leaves boosts/optionalBoosts undefined and drops any stale stock decision.
function assignSiegeBoosts(op, intel, dest, required, optional, opts) {
    if (!op) return null;
    const result = siegeBoostPlan(intel, dest, opts);
    op.boostTier = result.tier;
    if (result.tier === 'none') {
        op.boosts = undefined;
        op.optionalBoosts = undefined;
        clearBoostDecision(op);
    } else {
        op.boosts = (required || []).slice();
        op.optionalBoosts = (optional || []).slice();
    }
    return result;
}

function clearBoostDecision(op) {
    if (!op || !op.boostDecision) return;
    delete op.boostDecision;
    delete op.boostDecisionTick;
    delete op.boostShort;
}

// Needed minerals the pad lacks and no other room can ship.
function dryBoosts(roomName, need) {
    const have = stocksOf(roomName);
    const out = [];
    for (const res in need) {
        const want = need[res] || 0;
        if (!(want > 0)) continue;
        const got = (have && have[res]) || 0;
        if (got >= want) continue;
        if (amountElsewhere(res, roomName) >= SHIP_MIN) continue;
        out.push(res + ' ' + got + '/' + want);
    }
    return out;
}

function noteNoBoostStock(dest, short, now) {
    const op = opFor(dest);
    if (op) {
        // The tick marks when the decision began; it does not move while
        // the shortage lasts, so the bounded wait can run out.
        if (op.boostDecision !== 'no-boost-stock') {
            op.boostDecision = 'no-boost-stock';
            op.boostDecisionTick = now;
        }
        op.boostShort = short;
    }
    if (typeof Memory !== 'undefined') {
        if (!Memory._spawnWhy) Memory._spawnWhy = {};
        Memory._spawnWhy[dest] = 'no-boost-stock ' + short.join(',');
    }
}

function keepFor(roomName) {
    const hold = readHold();
    if (!hold || hold.room !== roomName || !hold.need) return null;
    return hold.need;
}

function keepAmount(roomName, resource) {
    const need = keepFor(roomName);
    if (!need || !resource) return 0;
    return need[resource] || 0;
}

// The staging room still lacks part of a fresh hold. Other rooms may stage
// and send this resource below their own keep until it covers.
function reservedElsewhere(roomName, resource, now) {
    const hold = readHold();
    if (!roomName || !resource || !hold || !hold.need || hold.room === roomName) return false;
    const tick = now != null ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    if (!holdFresh(hold, tick)) return false;
    const need = hold.need[resource] || 0;
    if (!(need > 0)) return false;
    const have = stocksOf(hold.room)[resource] || 0;
    return have < need;
}

function clearHold(dest) {
    if (typeof Memory === 'undefined' || !Memory._boostHold) return;
    if (!dest || Memory._boostHold.dest === dest) {
        delete Memory._boostHold;
        dropHoldCaches();
    }
}

function opNeedsBoosts(op) {
    if (!op || !op.assignedRoom) return false;
    return op.type === 'roomDenial' || op.type === 'stronghold';
}

let stagingTick = -2;
let stagingSet = null;

// Hold room, plus any live room-denial / stronghold spawn room.
// One walk per tick. Lab priority and terminal keep both read this.
function stagingRooms() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (stagingSet && stagingTick === now) return stagingSet;
    const set = Object.create(null);
    const hold = readHold();
    if (holdFresh(hold, now) && hold.room) set[hold.room] = 1;
    if (typeof Memory !== 'undefined') {
        const bags = [Memory.targetRooms, Memory.auxiliaryTargets];
        for (let b = 0; b < bags.length; b++) {
            const bag = bags[b];
            if (!bag) continue;
            for (const dest in bag) {
                const op = bag[dest];
                if (!opNeedsBoosts(op)) continue;
                set[op.assignedRoom] = 1;
            }
        }
    }
    stagingTick = now;
    stagingSet = set;
    return set;
}

function roomIsStaging(roomName) {
    return !!(roomName && stagingRooms()[roomName]);
}

function activeCombatOp() {
    if (typeof Memory === 'undefined') return false;
    const bags = [Memory.targetRooms, Memory.auxiliaryTargets];
    for (let b = 0; b < bags.length; b++) {
        const bag = bags[b];
        if (!bag) continue;
        for (const dest in bag) {
            const op = bag[dest];
            if (op && (op.type === 'roomDenial' || op.type === 'stronghold')) return true;
        }
    }
    return false;
}

let shortTick = -2;
let shortByRes = null;

// Rooms that still need combat T3 for a live siege: the staging pad, or a
// launch room under its working stock while any siege or stronghold is up.
// One walk per tick. The hub export floor and the stall check both read it.
function combatShortRooms() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (shortByRes && shortTick === now) return shortByRes;
    shortTick = now;
    const byRes = Object.create(null);
    const siege = activeCombatOp();
    const staging = stagingRooms();
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let stockOf = null;
    const roots = combatRoots();
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[name];
        if (!room) continue;
        const stagingHere = !!staging[name];
        if (!stagingHere && !(siege && roomIsLaunch(room))) continue;
        if (!stockOf) {
            try {
                stockOf = require('termKeep').combatWorkingStock;
            } catch (e) {
                stockOf = function () { return 0; };
            }
        }
        const have = stocksOf(name);
        for (let r = 0; r < roots.length; r++) {
            const res = roots[r];
            const need = stockOf(res) || waveAmount(res);
            if (!(need > 0)) continue;
            const gap = need - (have[res] || 0);
            if (!(gap > 0)) continue;
            let set = byRes[res];
            if (!set) set = byRes[res] = Object.create(null);
            set[name] = gap;
        }
    }
    shortByRes = byRes;
    return byRes;
}

// True when some other room still needs this combat T3 for a live op.
// The buffer room uses it to open the global shelf. The short room itself
// is not a donor.
function remoteCombatShort(donor, resource) {
    if (!donor || !resource) return false;
    const set = combatShortRooms()[resource];
    if (!set) return false;
    for (const name in set) {
        if (name !== donor) return true;
    }
    return false;
}

function combatDestShort(roomName, resource) {
    if (!roomName || !resource) return false;
    const set = combatShortRooms()[resource];
    return !!(set && set[roomName] > 0);
}

// The pad is short and another room holds spare above its own defense
// reserve. Stall and the "no boost" body abort wait instead of clearing
// the hold: the minerals are in the empire, they have not arrived.
function boostsEnRoute(dest, now) {
    if (!dest || typeof Game === 'undefined' || !Game.rooms) return false;
    const tick = now != null ? now : (Game.time || 0);
    let roomName = spawnRoomFor(dest);
    if (!roomName) {
        const hold = readHold();
        if (hold && hold.dest === dest && hold.room && tick - (hold.tick || 0) <= HOLD_TICKS) {
            roomName = hold.room;
        }
    }
    if (!roomName) return false;
    const shorts = combatShortRooms();
    const missing = Object.create(null);
    let any = false;
    for (const res in shorts) {
        const gap = shorts[res][roomName];
        if (!(gap > 0)) continue;
        missing[res] = gap;
        any = true;
    }
    if (!any) return false;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let reserveOf = null;
    for (const res in missing) {
        const want = missing[res];
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (name === roomName) continue;
            const room = Game.rooms[name];
            if (!room) continue;
            const have = stocksOf(name)[res] || 0;
            if (!reserveOf) {
                try {
                    reserveOf = require('termKeep').combatDefenseReserve;
                } catch (e) {
                    reserveOf = function () { return 0; };
                }
            }
            const reserve = reserveOf(room, res) || 0;
            if (have - reserve >= Math.min(want, 100)) return true;
        }
    }
    return false;
}

function activeStagingRoom() {
    const set = stagingRooms();
    const hold = readHold();
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (holdFresh(hold, now) && hold.room && set[hold.room]) return hold.room;
    for (const name in set) return name;
    return null;
}

// Spawn room for this destination: its assignedRoom, else a hold aimed here.
function stagingRoomFor(dest) {
    const pinned = spawnRoomFor(dest);
    if (pinned) return pinned;
    const hold = readHold();
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (dest && holdFresh(hold, now) && hold.dest === dest) return hold.room;
    return null;
}

function stagingStockNeed(roomName, resource) {
    if (!roomIsStaging(roomName) || !resource) return 0;
    try {
        return require('termKeep').combatWorkingStock(resource) || 0;
    } catch (e) {
        return 0;
    }
}

function namedResource(key, fallback) {
    if (typeof global !== 'undefined' && global[key]) return global[key];
    return fallback;
}

let leadTick = -2;
let leadCache = null;

// Heal, tough, ranged, attack, move, dismantle. Ahead of upgrade.
function combatLeadList() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (leadCache && leadTick === now) return leadCache;
    leadTick = now;
    leadCache = [
        namedResource('RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE', 'XLHO2'),
        namedResource('RESOURCE_CATALYZED_GHODIUM_ALKALIDE', 'XGHO2'),
        namedResource('RESOURCE_CATALYZED_KEANIUM_ALKALIDE', 'XKHO2'),
        namedResource('RESOURCE_CATALYZED_UTRIUM_ACID', 'XUH2O'),
        namedResource('RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE', 'XZHO2'),
        namedResource('RESOURCE_CATALYZED_ZYNTHIUM_ACID', 'XZH2O'),
    ];
    return leadCache;
}

function combatPriorityActive(now) {
    if (typeof HOSTILES !== 'undefined' && HOSTILES && HOSTILES.length) return true;
    const tick = now != null ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    return holdFresh(readHold(), tick);
}

function orderLabPriority(list, combatFirst) {
    const base = list || [];
    if (!combatFirst) return base.slice();
    const seen = Object.create(null);
    const out = [];
    const lead = combatLeadList();
    for (let i = 0; i < lead.length; i++) {
        const name = lead[i];
        if (!name || seen[name]) continue;
        seen[name] = 1;
        out.push(name);
    }
    for (let i = 0; i < base.length; i++) {
        const name = base[i];
        if (!name || seen[name]) continue;
        seen[name] = 1;
        out.push(name);
    }
    return out;
}

/**
 * Which heal compound to force, or null.
 * xlho2 / lho2 are empire totals. roomStock, when passed, is the staging
 * room: {xlho2, lho2, needsPrecursor}. A dry staging room still forces the
 * chain after the empire already holds a wave.
 */
function healLabTarget(xlho2, lho2, roomStock) {
    const room = roomStock && typeof roomStock === 'object' ? roomStock : null;
    if (room) {
        const roomXl = room.xlho2 || 0;
        const roomLh = room.lho2 || 0;
        if (roomXl < HEAL_WAVE) {
            // T3 is the product, unless this cook still has to make LHO2.
            if (room.needsPrecursor && roomLh < HEAL_WAVE) return 'LHO2';
            return 'XLHO2';
        }
        if (roomLh < HEAL_WAVE) return 'LHO2';
    }
    if ((xlho2 || 0) < HEAL_WAVE) return 'XLHO2';
    if ((lho2 || 0) < HEAL_WAVE) return 'LHO2';
    return null;
}

// X and LO are 1:1 with XLHO2: the heal wave's reagent input.
function holdHealFeed(resource, xlho2) {
    if (resource !== 'X' && resource !== 'LO') return false;
    return (xlho2 || 0) < HEAL_WAVE;
}

let xlTick = -1;
let xlAmt = 0;

function empireHealT3() {
    if (typeof Game !== 'undefined' && xlTick === Game.time) return xlAmt;
    if (typeof getResourceTotal !== 'function'
        || typeof RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE === 'undefined') return null;
    try {
        xlAmt = getResourceTotal(RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE) || 0;
    } catch (e) {
        return null;
    }
    if (typeof Game !== 'undefined') xlTick = Game.time;
    return xlAmt;
}

// Finite amount of a feedstock that stays home: the input for the missing
// heal wave, or one lab batch (at least one combat wave) when the resource
// feeds a live chain. Zero when the resource is not feedstock for anything
// live. Stock above this amount is ordinary surplus.
let feedResTick = -2;
let feedResByRes = null;

// Per-tick memo: every terminal asks for the same reserve each tick.
function feedstockReserve(resource) {
    if (!resource) return 0;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (!feedResByRes || feedResTick !== now) {
        feedResTick = now;
        feedResByRes = Object.create(null);
    }
    if (feedResByRes[resource] !== undefined) return feedResByRes[resource];
    const value = feedstockReserveUncached(resource);
    feedResByRes[resource] = value;
    return value;
}

let feedWaveTick = -2;
let feedWaveAmt = 0;

// Largest combat wave (at least one lab batch), decided once per tick
// instead of re-walking every root for every feedstock resource.
function combatWaveAmount() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (feedWaveTick === now) return feedWaveAmt;
    feedWaveTick = now;
    let wave = typeof REACTION_AMOUNT === 'number' ? REACTION_AMOUNT : 10000;
    const roots = combatRoots();
    for (let i = 0; i < roots.length; i++) {
        const amt = waveAmount(roots[i]);
        if (amt > wave) wave = amt;
    }
    feedWaveAmt = wave;
    return wave;
}

function feedstockReserveUncached(resource) {
    let reserve = 0;
    if (resource === 'X' || resource === 'LO') {
        const xl = empireHealT3();
        if (xl != null && holdHealFeed(resource, xl)) reserve = HEAL_WAVE - (xl || 0);
    }
    if (!feedstockSaleSet()[resource]) return reserve;
    const wave = combatWaveAmount();
    if (wave > reserve) reserve = wave;
    return reserve;
}

// Empire stock of a feedstock, memoized per tick. Every terminal asks the
// same question each tick; getResourceTotal walks the empire.
let feedHaveTick = -2;
let feedHaveByRes = null;

function empireFeedStock(resource) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (!feedHaveByRes || feedHaveTick !== now) {
        feedHaveTick = now;
        feedHaveByRes = Object.create(null);
    }
    if (feedHaveByRes[resource] !== undefined) return feedHaveByRes[resource];
    let have = 0;
    try {
        have = typeof getResourceTotal === 'function' ? (getResourceTotal(resource) || 0) : 0;
    } catch (e) {
        have = 0;
    }
    feedHaveByRes[resource] = have;
    return have;
}

// Only true when the empire stock is below the finite feedstock reserve.
// Kept for callers that still ask a yes/no question.
function blockHealFeedSale(resource, reserveArg) {
    const reserve = reserveArg != null ? reserveArg : feedstockReserve(resource);
    if (!(reserve > 0)) return false;
    return empireFeedStock(resource) < reserve;
}

function waveAmount(resource) {
    if (!resource) return 0;
    const heal = namedResource('RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE', 'XLHO2');
    if (resource === heal) return HEAL_WAVE;
    for (const part in T3) {
        if (resource === T3[part]) return WAVE[part] || 0;
    }
    return 0;
}

function combatRoots() {
    const lead = combatLeadList();
    return lead.length ? lead : [
        T3.tough, T3.heal, T3.ranged_attack, T3.attack, T3.move, T3.work,
    ];
}

let feedTick = -2;
let feedSet = null;

// One walk per tick. Sale checks are a set lookup, not a chain walk each.
function feedstockSaleSet() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (feedSet && feedTick === now) return feedSet;
    feedTick = now;
    feedSet = Object.create(null);
    const components = typeof BOOST_COMPONENTS !== 'undefined' ? BOOST_COMPONENTS : null;
    if (!components || typeof Game === 'undefined' || !Game.rooms) return feedSet;
    const plan = reactionPlan();
    if (!plan) return feedSet;
    const rooms = feedRooms();
    const roots = combatRoots();
    let markedAllRoots = false;
    const marked = Object.create(null);
    for (let i = 0; i < rooms.length; i++) {
        const row = rooms[i];
        if (row.underWave && !markedAllRoots) {
            markedAllRoots = true;
            for (let r = 0; r < roots.length; r++) {
                plan.markChainReagents(feedSet, components, roots[r]);
            }
        }
        if (markedAllRoots) continue;
        const short = row.short;
        if (!short) continue;
        for (const boost in short) {
            if (short[boost] && !marked[boost]) {
                marked[boost] = 1;
                plan.markChainReagents(feedSet, components, boost);
            }
        }
    }
    return feedSet;
}

let colonyProfileMod = null;
function colonyProfile() {
    if (colonyProfileMod) return colonyProfileMod;
    try {
        colonyProfileMod = require('module.colonyProfile');
    } catch (e) {
        return null;
    }
    return colonyProfileMod;
}

function roomIsLaunch(room) {
    if (!room) return false;
    if (room.memory && room.memory.forceRole === 'launch') return true;
    const profile = colonyProfile();
    if (!profile || typeof profile.isLaunchRoom !== 'function') return false;
    try {
        return profile.isLaunchRoom(room);
    } catch (e) {
        return false;
    }
}

function feedRooms() {
    const staging = stagingRooms();
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    const roots = combatRoots();
    const rows = [];
    let bagOf = null;
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const room = Game.rooms[name];
        if (!room) continue;
        const underWave = !!staging[name];
        const launch = roomIsLaunch(room);
        if (!underWave && !launch) continue;
        if (!bagOf) {
            try {
                bagOf = termKeep().warehouseAmount;
            } catch (e) {
                bagOf = function () { return 0; };
            }
        }
        const short = Object.create(null);
        let anyShort = false;
        for (let r = 0; r < roots.length; r++) {
            const boost = roots[r];
            const need = waveAmount(boost);
            if (!(need > 0)) continue;
            if ((bagOf(room, boost) || 0) < need) {
                short[boost] = 1;
                anyShort = 1;
            }
        }
        if (!underWave && !anyShort) continue;
        rows.push({
            role: launch ? 'launch' : 'staging',
            underWave: underWave,
            short: anyShort ? short : null,
        });
    }
    return rows;
}

let nukeTick = -2;
let nukeState = null;

// Loose G (storage, terminal, labs) and how much nuker space is still empty.
function nukerGhodiumState() {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (nukeState && nukeTick === now) return nukeState;
    nukeTick = now;
    const g = namedResource('RESOURCE_GHODIUM', 'G');
    let onHand = 0;
    let unfilled = 0;
    try {
        onHand = termKeep().warehouseEmpireAmount(g) || 0;
    } catch (e) {
        onHand = 0;
    }
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    for (let i = 0; i < names.length; i++) {
        const room = typeof Game !== 'undefined' && Game.rooms && Game.rooms[names[i]];
        const nuker = room && room.nuker;
        if (!nuker || !nuker.store || typeof nuker.store.getFreeCapacity !== 'function') continue;
        const free = nuker.store.getFreeCapacity(g) || 0;
        if (free > 0) unfilled += free;
    }
    nukeState = {onHand: onHand, unfilled: unfilled};
    return nukeState;
}

function nukerPlan() {
    return reactionPlan();
}

function nukerGhodiumShort() {
    const plan = nukerPlan();
    if (!plan) return false;
    const state = nukerGhodiumState();
    return plan.nukerGhodiumShort({
        unfilled: state.unfilled,
        onHand: state.onHand,
        batch: plan.NUKER_G_BATCH,
    });
}

function nukerGhodiumMeltBlocked() {
    const plan = nukerPlan();
    if (!plan) return false;
    return plan.nukerGhodiumMeltBlocked(nukerGhodiumState());
}

// One part of T3 is 30. A terminal send smaller than this is not a wave.
const SHIP_MIN = 100;
// Same cap spawn assignment uses for a room-denial or stronghold origin.
const SPAWN_RANGE = 6;

let waitTick = -2;
let waitList = null;
let preferTick = -2;
let preferKey = '';
let preferPick = null;

function opFor(dest) {
    if (!dest || typeof Memory === 'undefined') return null;
    return (Memory.targetRooms && Memory.targetRooms[dest])
        || (Memory.auxiliaryTargets && Memory.auxiliaryTargets[dest])
        || null;
}

function boostKind(reason) {
    if (!reason) return '';
    if (reason.indexOf('no heal boost') === 0) return 'heal';
    if (reason.indexOf('no tough boost') === 0) return 'tough';
    return '';
}

function tiersFor(kind) {
    const part = kind === 'tough'
        ? (typeof TOUGH !== 'undefined' ? TOUGH : 'tough')
        : (typeof HEAL !== 'undefined' ? HEAL : 'heal');
    const list = typeof BOOST_USE !== 'undefined' && BOOST_USE && BOOST_USE[part];
    if (list && list.length) return list;
    return [T3[kind] || kind];
}

function roomAmount(name, resource) {
    if (!name || !resource) return 0;
    return stocksOf(name)[resource] || 0;
}

// Hub first. The empire walk only runs when the hub is short of a send.
function empireAmount(resource) {
    if (!resource) return 0;
    if (typeof getResourceTotal === 'function') {
        try {
            return getResourceTotal(resource) || 0;
        } catch (e) { /* walk below */ }
    }
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let n = 0;
    for (let i = 0; i < names.length; i++) n += roomAmount(names[i], resource);
    return n;
}

function amountElsewhere(resource, room) {
    const hub = typeof Memory !== 'undefined' && Memory._banker && Memory._banker.marketHub;
    if (hub && hub !== room) {
        const hubAmt = roomAmount(hub, resource);
        if (hubAmt >= SHIP_MIN) return hubAmt;
    }
    const total = empireAmount(resource);
    const local = roomAmount(room, resource);
    return total > local ? total - local : 0;
}

function pickShipTier(kind, room) {
    const tiers = tiersFor(kind);
    for (let i = 0; i < tiers.length; i++) {
        const amt = amountElsewhere(tiers[i], room);
        if (amt >= SHIP_MIN) return {resource: tiers[i], amount: amt};
    }
    return null;
}

function waveShipAmount(kind, waitFor, available) {
    const scale = Math.max(1, waitFor || 4) / 4;
    let want = Math.ceil((WAVE[kind] || 0) * scale);
    if (!(want > 0)) want = SHIP_MIN;
    if (available > 0 && available < want) return available;
    return want;
}

function padHasSquad(roomName, dest) {
    const creeps = typeof Game !== 'undefined' && Game.creeps;
    if (!creeps || !roomName || !dest) return false;
    for (const name in creeps) {
        const creep = creeps[name];
        const mem = creep && creep.memory;
        if (!mem || mem.destination !== dest) continue;
        if (mem.colony === roomName) return true;
        if (creep.pos && creep.pos.roomName === roomName) return true;
    }
    return false;
}

// Closest in-range room that already holds a wave. One scan when the hold
// is first armed, not on every later miss.
function preferStockedOrigin(dest, current, resource, min) {
    if (!dest || !resource || typeof Game === 'undefined' || !Game.map
        || typeof Game.map.getRoomLinearDistance !== 'function') return null;
    const now = Game.time || 0;
    const key = dest + '|' + resource + '|' + min;
    if (preferTick === now && preferKey === key) return preferPick;
    preferTick = now;
    preferKey = key;
    preferPick = null;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let best = null;
    let bestDist = SPAWN_RANGE + 1;
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (!name || name === current || name === dest) continue;
        let dist = SPAWN_RANGE + 1;
        try {
            dist = Game.map.getRoomLinearDistance(name, dest);
        } catch (e) {
            continue;
        }
        if (!(dist < bestDist)) continue;
        if (!stagingOk(Game.rooms && Game.rooms[name])) continue;
        if (roomAmount(name, resource) < min) continue;
        best = name;
        bestDist = dist;
    }
    preferPick = best;
    return best;
}

function markSpawnWait(info) {
    if (!info) return;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (waitTick !== now || !waitList) {
        waitTick = now;
        waitList = [];
    }
    waitList.push(info);
}

function spawnWaited(info) {
    if (!info || !waitList) return false;
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (waitTick !== now) return false;
    for (let i = 0; i < waitList.length; i++) if (waitList[i] === info) return true;
    return false;
}

// 'wait' arms or keeps the hold and must not count as a body failure.
// 'move' switches the spawn to a room that already has the mineral.
// 'timeout' and 'lack' are real aborts.
function noteMissingBoost(dest, room, reason, waitFor) {
    const kind = boostKind(reason);
    if (!kind || !dest) return 'lack';
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    const hold = readHold();
    const op = opFor(dest);
    const assigned = op && op.assignedRoom;
    if (hold && hold.dest === dest && hold.since && now - hold.since >= HOLD_TICKS) {
        if (hold.need && !roomCovers(stocksOf(hold.room), hold.need)) {
            if (!assigned || assigned === room || hold.room === room) return 'timeout';
        }
    }
    const ship = room && room !== '?' ? pickShipTier(kind, room) : null;
    if (!ship) return 'lack';
    // A scoring probe of some other room is not this pad's failure.
    if (assigned && assigned !== room) return 'wait';
    if (!assigned || !op) return 'wait';

    const amount = waveShipAmount(kind, waitFor, ship.amount);
    if (!hold || hold.dest !== dest) {
        const better = preferStockedOrigin(dest, room, ship.resource, amount);
        if (better && better !== room && !padHasSquad(room, dest)) {
            op.assignedRoom = better;
            op.assignedAt = now;
            return 'move';
        }
    }
    if (hold && holdFresh(hold, now) && hold.dest !== dest) return 'wait';
    const since = (hold && hold.dest === dest && hold.room === room && hold.since) || now;
    const tick = (hold && hold.dest === dest && hold.room === room && hold.tick) || now;
    const need = {};
    need[ship.resource] = amount;
    publish({room: room, dest: dest, tick: tick, since: since, need: need});
    return 'wait';
}

// '' lets the normal stall and body checks run. 'wait' means the empire
// has the mineral and the hold has not expired. 'timeout' aborts.
function boostWaitState(dest, now) {
    const hold = readHold();
    const tick = now != null ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    // No stock anywhere for a required tier: the bounded wait is HOLD_TICKS
    // from the decision. The abort gate reads 'timeout' as 'body', which
    // downgrades to remoteDenial (dest has remotes) or aborts.
    const stockOp = opFor(dest);
    if (stockOp && stockOp.boostDecision === 'no-boost-stock'
        && tick - (stockOp.boostDecisionTick || 0) >= HOLD_TICKS) return 'timeout';
    if (!hold || !dest || hold.dest !== dest || !(hold.since > 0)) return '';
    const covered = !!(hold.need && roomCovers(stocksOf(hold.room), hold.need));
    if (tick - hold.since >= HOLD_TICKS) return covered ? '' : 'timeout';
    if (covered) return 'wait';
    const need = hold.need || {};
    for (const res in need) {
        if (!((need[res] || 0) > 0)) continue;
        if (amountElsewhere(res, hold.room) >= SHIP_MIN) return 'wait';
    }
    return '';
}

// The spawn pad holds at least one part of heal or tough boost. A stale
// missing-boost count should not abort once that is true.
function spawnBoostStocked(dest) {
    const name = spawnRoomFor(dest);
    if (!name) return false;
    const kinds = ['heal', 'tough'];
    for (let k = 0; k < kinds.length; k++) {
        const tiers = tiersFor(kinds[k]);
        for (let i = 0; i < tiers.length; i++) {
            if (roomAmount(name, tiers[i]) >= 30) return true;
        }
    }
    return false;
}

module.exports = {
    HEAL_WAVE: HEAL_WAVE,
    HOLD_TICKS: HOLD_TICKS,
    waveNeed: waveNeed,
    roomCovers: roomCovers,
    pickRoom: pickRoom,
    decide: decide,
    readyToQueue: readyToQueue,
    stampQueueWhy: stampQueueWhy,
    keepFor: keepFor,
    keepAmount: keepAmount,
    reservedElsewhere: reservedElsewhere,
    spawnRoomFor: spawnRoomFor,
    clearHold: clearHold,
    noteMissingBoost: noteMissingBoost,
    boostWaitState: boostWaitState,
    spawnBoostStocked: spawnBoostStocked,
    siegeBoostPlan: siegeBoostPlan,
    assignSiegeBoosts: assignSiegeBoosts,
    markSpawnWait: markSpawnWait,
    spawnWaited: spawnWaited,
    stagingRooms: stagingRooms,
    roomIsStaging: roomIsStaging,
    remoteCombatShort: remoteCombatShort,
    combatDestShort: combatDestShort,
    boostsEnRoute: boostsEnRoute,
    activeStagingRoom: activeStagingRoom,
    stagingRoomFor: stagingRoomFor,
    stagingStockNeed: stagingStockNeed,
    combatPriorityActive: combatPriorityActive,
    combatLeadList: combatLeadList,
    orderLabPriority: orderLabPriority,
    healLabTarget: healLabTarget,
    holdHealFeed: holdHealFeed,
    blockHealFeedSale: blockHealFeedSale,
    feedstockReserve: feedstockReserve,
    empireFeedStock: empireFeedStock,
    waveAmount: waveAmount,
    nukerGhodiumState: nukerGhodiumState,
    nukerGhodiumShort: nukerGhodiumShort,
    nukerGhodiumMeltBlocked: nukerGhodiumMeltBlocked,
};
