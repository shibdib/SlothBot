/*
 * Exact energy ledger. Instrumentation only, no behavior change.
 *
 * Per tracked room (owned rooms plus visible assigned remotes):
 *   stock(now) - stock(prev tick) = income - spend, residual ~ 0
 *
 * Sampling: only on Game.time % 20 === 6 (snapshot stock) and
 * Game.time % 20 === 7 (snapshot again, read the event log of the tick
 * between, accumulate). Both ticks sit off the stats tick (13) and off the
 * % 5 / % 10 / % 20 === 0 gameplay cadences. Skipped entirely when the bucket
 * is under 3000. When a GRAFANA_PHASE override lands on phase 6 or 7 the pair
 * moves to phases 16 and 17, so sampling keeps running and never shares a tick
 * with Grafana publication.
 *
 * Stock = energy in storage, terminal, containers, links, spawns, extensions,
 * towers, labs, nuker, power spawn, factory, plus creep stores in the room,
 * dropped energy, tombstones and ruins.
 *
 * Income keys: hv harvest, tr terminal received, fa factory energy output,
 *              xin energy carried in by creeps that crossed a room border,
 *              cor corpse energy of our dead creeps (tombstone, or container
 *              spill; recycle or kill; net of the energy the creep carried),
 *              foreign energy foreign creeps (other players, invaders, source
 *                  keepers) put into our stock, incl. their tombstones and
 *                  spilled container energy.
 * Spend keys:  spn spawn body cost, bld build, rpr repair (creeps), upg upgrade,
 *              twr tower (attack/heal/repair, 10 each), lnk link loss,
 *              trm terminal send + fees + energy sold, snk lab/nuker/power/
 *              factory consumption (negative stock delta of that structure),
 *              dec decay of dropped piles still on the ground at close,
 *              rnw renewal (existing heap bag),
 *              xout energy carried out by creeps that crossed a room border,
 *              foreign (spend side; same name as the income key, separate
 *                  inc/sp maps) energy foreign creeps took out of our stock (pickup,
 *                  withdraw, transfer from our creep; net of their own
 *                  harvest and spend).
 * Foreign creeps: their harvest, build, repair and upgrade never count as
 * hv, bld, rpr or upg. Foreign cargo is never part of room stock.
 * Anything not measured (a creep dying on its border-crossing tick, energy
 * hauled to or from an untracked room, ...) stays in the residual.
 *
 * State lives in the module heap and is lost on global reset.
 */

const ENERGY = 'energy';
const PERIOD = 20;
// Close tick of the sample pair. The snapshot runs on LEDGER_PHASE - 1.
// 7 is not a multiple of 5 and is not the stats phase (13).
const LEDGER_PHASE = 7;
const SNAP_PHASE = LEDGER_PHASE - 1;
// Fallback pair, used only while a GRAFANA_PHASE override sits on the default pair.
const FALLBACK_LEDGER_PHASE = 17;
const FALLBACK_SNAP_PHASE = FALLBACK_LEDGER_PHASE - 1;
const SNAP_CPU_CAP = 4;
const sliceBudget = require('module.sliceBudget');
// Single schedule authority: the Grafana phase comes from the shared module.
const periodicJobs = require('module.periodicJobs');
const WINDOW = 50;
const MIN_BUCKET = 3000;
const SIZE_LIMIT = 1200;
const RM_CAP = 15;
const FLAG_CAP = 20;
const STALE_TICKS = PERIOD * WINDOW * 2;
const INC_KEYS = ['hv', 'tr', 'fa', 'xin', 'cor', 'foreign'];
const SP_KEYS = ['spn', 'bld', 'rpr', 'upg', 'twr', 'lnk', 'trm', 'snk', 'dec', 'rnw', 'xout', 'foreign'];
const CORPSE_PART_CAP = 125;
const CORPSE_BOOST_ENERGY = 20;
const CORPSE_RATE_RECYCLE = 1.0;
const CORPSE_RATE_KILL = 0.2;
const LIFE_TIME = 1500;
const CLAIM_LIFE_TIME = 600;
const SUM_LISTS = ['containers', 'links', 'towers', 'spawns', 'extensions', 'labs'];

// [accessor, structureType, minControllerLevel, isList]
const PLAN = [
    ['containers', 'container', 0, true],
    ['links', 'link', 5, true],
    ['towers', 'tower', 3, true],
    ['spawns', 'spawn', 1, true],
    ['extensions', 'extension', 2, true],
    ['labs', 'lab', 6, true],
    ['storage', 'storage', 0, false],
    ['terminal', 'terminal', 0, false],
    ['nuker', 'nuker', 8, false],
    ['powerSpawn', 'powerSpawn', 8, false],
    ['factory', 'factory', 7, false],
];
const NATIVE = {storage: true, terminal: true};

const heap = {
    prev: null,
    // Terminal send fees by sender room, accumulated since the last snapshot.
    sendFee: Object.create(null),
    rooms: Object.create(null),
    samples: 0,
    skipped: 0,
    errors: 0,
    lastError: null,
    lastCpu: 0,
};

function noteError(e) {
    heap.errors++;
    heap.lastError = (e && e.message) || String(e);
}

function reset() {
    heap.prev = null;
    heap.sendFee = Object.create(null);
    heap.rooms = Object.create(null);
    heap.samples = 0;
    heap.skipped = 0;
    heap.errors = 0;
    heap.lastError = null;
    heap.lastCpu = 0;
}

function towerCost() {
    return typeof TOWER_ENERGY_COST === 'number' ? TOWER_ENERGY_COST : 10;
}

function linkLoss() {
    return typeof LINK_LOSS_RATIO === 'number' ? LINK_LOSS_RATIO : 0.03;
}

function unpackRecipe() {
    let units = 50;
    let out = 500;
    try {
        const def = typeof COMMODITIES !== 'undefined' && COMMODITIES && COMMODITIES[ENERGY];
        const bats = def && def.components && def.components.battery;
        if (bats > 0 && def.amount > 0) {
            units = bats;
            out = def.amount;
        }
    } catch (e) { /* defaults */
    }
    return {units, out};
}

function energyOf(s) {
    const st = s && s.store;
    return st ? (st[ENERGY] || 0) : 0;
}

function ownEnergy(s) {
    if (!s || s.my === false) return 0;
    return energyOf(s);
}

function sumEnergy(list) {
    let n = 0;
    if (!list) return n;
    for (let i = 0; i < list.length; i++) n += ownEnergy(list[i]);
    return n;
}

function idSet(list) {
    const set = new Set();
    if (!list) return set;
    for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].id != null) set.add(list[i].id);
    }
    return set;
}

// Cached room accessors only. FIND_STRUCTURES before colony fill was an 18 CPU
// sample spike; missing lists count as empty for that sample.
function collect(room) {
    const out = Object.create(null);
    for (let i = 0; i < PLAN.length; i++) {
        const prop = PLAN[i][0];
        const v = room[prop];
        if (PLAN[i][3]) {
            out[prop] = Array.isArray(v) ? v : [];
        } else {
            out[prop] = v || null;
        }
    }
    return out;
}

function creepStockByRoom() {
    const map = Object.create(null);
    const creeps = Game.creeps;
    for (const name in creeps) {
        const c = creeps[name];
        const store = c && c.store;
        if (!store || !c.pos) continue;
        const e = store[ENERGY] || 0;
        if (e) map[c.pos.roomName] = (map[c.pos.roomName] || 0) + e;
    }
    return map;
}

function snapRoom(room, creepEnergy, wantLists, slice) {
    if (slice) slice.enter('snap.structs');
    const st = collect(room);
    let total = creepEnergy || 0;
    for (let i = 0; i < SUM_LISTS.length; i++) total += sumEnergy(st[SUM_LISTS[i]]);
    const lab = sumEnergy(st.labs);
    const nuk = ownEnergy(st.nuker);
    const pwr = ownEnergy(st.powerSpawn);
    const fac = ownEnergy(st.factory);
    const bat = st.factory && st.factory.store ? (st.factory.store.battery || 0) : 0;
    total += ownEnergy(st.storage) + ownEnergy(st.terminal) + nuk + pwr + fac;

    const spawning = {};
    const spawns = st.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        const sp = spawns[i];
        if (!sp) continue;
        spawning[sp.id || sp.name] = sp.spawning ? sp.spawning.name : null;
    }

    let ground = 0;
    const decay = Object.create(null); // pile id -> one tick of decay
    // FIND_DROPPED is a 10–20 CPU first-touch and cannot be split. Skip it
    // unless the slice still has ~3 CPU of headroom; residual absorbs the miss.
    // Tests with getUsed=0 still FIND (spent=0, remaining=cap).
    const remaining = slice ? slice.cap - slice.spent() : Infinity;
    const skipFind = slice && (slice.over() || slice.spent() > 0.5 || remaining < 3);
    if (!skipFind && room.find) {
        if (slice) slice.enter('snap.dropped');
        const res = room.find(FIND_DROPPED_RESOURCES) || [];
        for (let i = 0; i < res.length; i++) {
            if (res[i].resourceType !== ENERGY) continue;
            const amt = res[i].amount || 0;
            ground += amt;
            if (amt > 0 && res[i].id != null) decay[res[i].id] = Math.ceil(amt / 1000);
        }
    }
    total += ground;
    let tombs = [];
    if (!skipFind && room.find && !(slice && slice.over())) {
        if (slice) slice.enter('snap.tombs');
        tombs = room.find(FIND_TOMBSTONES) || [];
        for (let i = 0; i < tombs.length; i++) total += energyOf(tombs[i]);
        if (!(slice && slice.over())) {
            if (slice) slice.enter('snap.ruins');
            const ruins = room.find(FIND_RUINS) || [];
            for (let i = 0; i < ruins.length; i++) total += energyOf(ruins[i]);
        }
    }

    const cont = {};
    const conts = st.containers || [];
    for (let i = 0; i < conts.length; i++) {
        if (conts[i] && conts[i].id != null) cont[conts[i].id] = energyOf(conts[i]);
    }

    return {
        total, lab, nuk, pwr, fac, bat, spawning, decay, tombs, cont,
        lists: wantLists ?
            {towers: st.towers, links: st.links, spawns: st.spawns, containers: st.containers} : null,
    };
}

function trackedRooms() {
    const out = [];
    const seen = Object.create(null);
    const owned = global.MY_ROOMS || [];
    for (let i = 0; i < owned.length; i++) {
        const name = owned[i];
        const room = Game.rooms[name];
        if (!room || seen[name]) continue;
        seen[name] = 1;
        out.push({name, room, owned: true});
    }
    const targets = global.ROOM_REMOTE_TARGETS;
    if (targets) {
        for (let i = 0; i < owned.length; i++) {
            const list = targets[owned[i]];
            if (!list) continue;
            for (let j = 0; j < list.length; j++) {
                const s = list[j];
                if (!s || !s.room || seen[s.room]) continue;
                const room = Game.rooms[s.room];
                if (!room) continue;
                seen[s.room] = 1;
                out.push({name: s.room, room, owned: false});
            }
        }
    }
    return out;
}

// Transactions from the tick being closed. Newest first, last 100 only.
// time >= now - 1 tolerates either stamping convention; sample windows are
// 20 ticks apart so they never overlap.
function marketFlows() {
    const out = {tr: Object.create(null), trm: Object.create(null)};
    const mk = Game.market;
    if (!mk) return out;
    const since = Game.time - 1;
    const canCost = typeof mk.calcTransactionCost === 'function';
    const ours = function (order) {
        return !!(order && order.id && mk.orders && mk.orders[order.id]);
    };
    const inn = mk.incomingTransactions;
    if (inn) {
        for (let i = 0; i < inn.length; i++) {
            const t = inn[i];
            if (!t || !(t.time >= since) || !t.to) continue;
            if (t.resourceType === ENERGY) out.tr[t.to] = (out.tr[t.to] || 0) + (t.amount || 0);
            // We dealt someone else's order: our terminal paid the fee.
            if (t.order && !ours(t.order) && canCost && t.from) {
                out.trm[t.to] = (out.trm[t.to] || 0) + (mk.calcTransactionCost(t.amount || 0, t.from, t.to) || 0);
            }
        }
    }
    const outg = mk.outgoingTransactions;
    if (outg) {
        for (let i = 0; i < outg.length; i++) {
            const t = outg[i];
            if (!t || !(t.time >= since) || !t.from) continue;
            let cost = 0;
            if (t.resourceType === ENERGY) cost += t.amount || 0;
            // A deal on someone else's order: we pay the fee. Plain terminal
            // sends (no order) pay their fee through noteSendFee instead.
            if (t.order && !ours(t.order) && canCost && t.to) {
                cost += mk.calcTransactionCost(t.amount || 0, t.from, t.to) || 0;
            }
            if (cost) out.trm[t.from] = (out.trm[t.from] || 0) + cost;
        }
    }
    return out;
}

function bodyCost(creep) {
    const body = creep && creep.body;
    if (!body) return 0;
    let n = 0;
    for (let i = 0; i < body.length; i++) n += BODYPART_COST[body[i].type] || 0;
    return n;
}

/**
 * Energy dropped by a dead creep. body: array of part type strings or {type}.
 * rate 1.0 = recycleCreep, 0.2 = any other death (CREEP_CORPSE_RATE).
 */
function corpseEnergy(body, ttl, boostedParts, rate) {
    if (!body || !body.length || !(ttl > 0) || !(rate > 0)) return 0;
    const claim = typeof CLAIM !== 'undefined' ? CLAIM : 'claim';
    let life = LIFE_TIME;
    let total = 0;
    for (let i = 0; i < body.length; i++) {
        const p = body[i];
        if ((typeof p === 'string' ? p : p && p.type) === claim) {
            life = CLAIM_LIFE_TIME;
            break;
        }
    }
    for (let i = 0; i < body.length; i++) {
        const p = body[i];
        const type = typeof p === 'string' ? p : p && p.type;
        const cost = BODYPART_COST[type] || 0;
        total += Math.min(CORPSE_PART_CAP, cost * rate * ttl / life);
    }
    if (boostedParts > 0) total += boostedParts * CORPSE_BOOST_ENERGY * rate * ttl / life;
    // Epsilon guards float noise right below an exact integer total.
    return Math.floor(total + 1e-9);
}

/**
 * Border flows from creeps that changed room since the previous snapshot.
 * prevCreeps: {name: {r, e, b}}, nowList: [{name, room, e}] with the energy
 * carried NOW (the creep's own transfer/withdraw that tick happened in the old room).
 */
function borderFlows(prevCreeps, nowList) {
    const xin = Object.create(null);
    const xout = Object.create(null);
    if (!prevCreeps || !nowList) return {xin, xout};
    for (let i = 0; i < nowList.length; i++) {
        const c = nowList[i];
        const was = c && prevCreeps[c.name];
        if (!was || was.r === c.room || !(c.e > 0)) continue;
        xout[was.r] = (xout[was.r] || 0) + c.e;
        xin[c.room] = (xin[c.room] || 0) + c.e;
    }
    return {xin, xout};
}

// Compact per-creep snapshot: room, carried energy, boosted part count.
function creepSnapshot() {
    const out = Object.create(null);
    const creeps = Game.creeps;
    for (const name in creeps) {
        const c = creeps[name];
        if (!c || !c.pos) continue;
        let b = 0;
        const body = c.body;
        if (body) {
            for (let i = 0; i < body.length; i++) {
                if (body[i] && body[i].boost) b++;
            }
        }
        out[name] = {r: c.pos.roomName, e: (c.store && c.store[ENERGY]) || 0, b};
    }
    return out;
}

/** Container gain on the tombstone's tile since the snapshot. Each container counts once per room. */
function tileGain(tomb, conts, prevCont, used) {
    if (!tomb.pos) return 0;
    for (let j = 0; j < conts.length; j++) {
        const c = conts[j];
        if (!c || !c.pos || used.has(c.id) || prevCont[c.id] === undefined) continue;
        if (c.pos.x !== tomb.pos.x || c.pos.y !== tomb.pos.y) continue;
        used.add(c.id);
        return Math.max(0, energyOf(c) - prevCont[c.id]);
    }
    return 0;
}

/**
 * New tombstones in one room since the snapshot.
 * Our creeps: corpse income (cor), the exact rate (recycle 1.0 vs kill 0.2) is
 * inferred by picking the candidate closest to the observed gain.
 * Foreign creeps (creep.my === false): tombstone energy plus tile container gain
 * is foreign income. dead[creepId] keeps the cargo it died with (tombstone minus corpse)
 * so the caller can charge what the creep took from our stock.
 */
function tombFlows(name, cur, prev, used) {
    const out = {cor: 0, foreign: 0, dead: Object.create(null)};
    const tombs = cur.tombs;
    if (!tombs || !tombs.length) return out;
    const known = new Set((prev.tombs && prev.tombs[name]) || []);
    const prevCreeps = prev.creeps || {};
    const prevCont = (prev.cont && prev.cont[name]) || {};
    const prevForeign = prev.foreign || {};
    const conts = (cur.lists && cur.lists.containers) || [];
    for (let i = 0; i < tombs.length; i++) {
        const tomb = tombs[i];
        if (!tomb || known.has(tomb.id)) continue;
        const dead = tomb.creep;
        if (!dead) continue;
        const gain = tileGain(tomb, conts, prevCont, used);
        if (dead.my === false) {
            const amt = energyOf(tomb) + gain;
            out.foreign += amt;
            if (dead.id != null && prevForeign[dead.id]) {
                // Cargo at death = tombstone minus the body's corpse energy (killed, rate 0.2).
                let boosted = 0;
                const body = dead.body || [];
                for (let k = 0; k < body.length; k++) if (body[k] && body[k].boost) boosted++;
                const corpse = corpseEnergy(body, dead.ticksToLive, boosted, CORPSE_RATE_KILL);
                out.dead[dead.id] = Math.max(0, amt - corpse);
            }
            continue;
        }
        const was = prevCreeps[dead.name];
        const carried = was ? was.e : 0;
        const boosted = was ? was.b : 0;
        const observed = energyOf(tomb) + gain - carried;
        const full = corpseEnergy(dead.body, dead.ticksToLive, boosted, CORPSE_RATE_RECYCLE);
        const part = corpseEnergy(dead.body, dead.ticksToLive, boosted, CORPSE_RATE_KILL);
        out.cor += Math.abs(full - observed) < Math.abs(part - observed) ? full : part;
    }
    return out;
}

function addTo(map, id, v) {
    map[id] = (map[id] || 0) + v;
}

function isForeign(foreign, id) {
    return id != null && !!foreign[id];
}

/** Energy a foreign creep took out of our stock (>0) or put in (<0) since the snapshot. */
function foreignTaken(prevE, nowE, spend, harv) {
    return (nowE - prevE) + spend - harv;
}

function roomFlow(room, before, cur, mkt, border, prev, fees) {
    const inc = {hv: 0, tr: 0, fa: 0, xin: 0, cor: 0, foreign: 0};
    const sp = {spn: 0, bld: 0, rpr: 0, upg: 0, twr: 0, lnk: 0, trm: 0, snk: 0, dec: 0, rnw: 0, xout: 0, foreign: 0};
    const name = room.name;
    const lists = cur.lists || {};
    const foreign = prev.foreign || {};
    const used = new Set();
    const fHarv = Object.create(null);
    const fSpend = Object.create(null);
    const fWd = Object.create(null);
    const fTr = Object.create(null);
    const towerIds = idSet(lists.towers);
    const linkIds = idSet(lists.links);
    const sourceIds = idSet(Array.isArray(room.sources) ? room.sources : (room.find(FIND_SOURCES) || []));
    const tcost = towerCost();
    const loss = linkLoss();

    const events = room.getEventLog() || [];
    for (let i = 0; i < events.length; i++) {
        const e = events[i];
        const d = e && e.data;
        if (!d) continue;
        switch (e.event) {
            case EVENT_HARVEST:
                if (isForeign(foreign, e.objectId)) addTo(fHarv, e.objectId, d.amount || 0);
                else if (sourceIds.has(d.targetId)) inc.hv += d.amount || 0;
                break;
            case EVENT_BUILD:
                if (isForeign(foreign, e.objectId)) addTo(fSpend, e.objectId, d.energySpent || 0);
                else sp.bld += d.energySpent || 0;
                break;
            case EVENT_REPAIR:
                // Tower repairs are the flat tower cost, never also repair spend.
                if (towerIds.has(e.objectId)) sp.twr += tcost;
                else if (isForeign(foreign, e.objectId)) addTo(fSpend, e.objectId, d.energySpent || 0);
                else sp.rpr += d.energySpent || 0;
                break;
            case EVENT_ATTACK:
            case EVENT_HEAL:
                if (towerIds.has(e.objectId)) sp.twr += tcost;
                break;
            case EVENT_UPGRADE_CONTROLLER:
                if (isForeign(foreign, e.objectId)) addTo(fSpend, e.objectId, d.energySpent || 0);
                else sp.upg += d.energySpent || 0;
                break;
            case EVENT_TRANSFER:
                if (d.resourceType === ENERGY && linkIds.has(e.objectId) && linkIds.has(d.targetId)) {
                    sp.lnk += Math.ceil((d.amount || 0) * loss);
                }
                if (d.resourceType === ENERGY) {
                    const fromF = isForeign(foreign, e.objectId);
                    const toF = isForeign(foreign, d.targetId);
                    if (toF && !fromF) addTo(fWd, d.targetId, d.amount || 0);
                    else if (fromF && !toF) addTo(fTr, e.objectId, d.amount || 0);
                }
                break;
        }
    }

    // A spawn whose current creep differs from last tick's snapshot started
    // a body this tick; the energy left the extensions at that moment.
    const spawns = lists.spawns || [];
    for (let i = 0; i < spawns.length; i++) {
        const s = spawns[i];
        if (!s || !s.spawning) continue;
        const was = before.spawning[s.id || s.name];
        if (s.spawning.name !== was) sp.spn += bodyCost(Game.creeps[s.spawning.name]);
    }

    inc.tr = mkt.tr[name] || 0;
    // Deal fees from marketFlows, plus the fee of every terminal send this room made.
    sp.trm = (mkt.trm[name] || 0) + ((fees && fees[name]) || 0);
    inc.xin = border.xin[name] || 0;
    sp.xout = border.xout[name] || 0;
    const tf = tombFlows(name, cur, prev, used);
    inc.cor = tf.cor;
    inc.foreign = tf.foreign;

    // Foreign creeps last seen in this room. Their cargo is never our stock, so
    // the energy they moved is the change in the stock they touched.
    for (const id in foreign) {
        const f = foreign[id];
        if (f.r !== name) continue;
        const spend = fSpend[id] || 0;
        const harv = fHarv[id] || 0;
        let taken;
        if (tf.dead[id] !== undefined) {
            taken = foreignTaken(f.e, tf.dead[id], spend, harv);
        } else {
            const live = Game.getObjectById(id);
            if (live) taken = foreignTaken(f.e, energyOf(live), spend, harv);
            else taken = (fWd[id] || 0) - (fTr[id] || 0);
        }
        if (taken > 0) sp.foreign += taken;
        else if (taken < 0) inc.foreign -= taken;
    }

    // Sink consumption from the structure's own stock drop.
    const dLab = cur.lab - before.lab;
    const dNuk = cur.nuk - before.nuk;
    const dPwr = cur.pwr - before.pwr;
    if (dLab < 0) sp.snk += -dLab;
    if (dNuk < 0) sp.snk += -dNuk;
    if (dPwr < 0) sp.snk += -dPwr;
    const dBat = cur.bat - before.bat;
    const dFac = cur.fac - before.fac;
    if (dBat < 0) {
        const rec = unpackRecipe();
        const batches = Math.floor(-dBat / rec.units);
        if (batches > 0) inc.fa += batches * rec.out;
    } else if (dFac < 0) {
        sp.snk += -dFac;
    }

    // Decay only for piles still on the ground: a pile picked up this window did not decay.
    for (const pid in before.decay) {
        if (cur.decay[pid] !== undefined) sp.dec += before.decay[pid];
    }

    const bag = global.ENERGY_EXPENSE && global.ENERGY_EXPENSE.renewal;
    const rnw = bag && bag[name];
    if (rnw && isFinite(rnw)) sp.rnw = rnw;

    return {inc, sp, d: cur.total - before.total};
}

function newRoomState() {
    const inc = {};
    const sp = {};
    for (let i = 0; i < INC_KEYS.length; i++) inc[INC_KEYS[i]] = 0;
    for (let i = 0; i < SP_KEYS.length; i++) sp[SP_KEYS[i]] = 0;
    return {owned: false, ring: new Array(WINDOW), idx: 0, n: 0, seen: 0, sum: {inc, sp, d: 0}};
}

function applySample(sum, s, sign) {
    for (let i = 0; i < INC_KEYS.length; i++) sum.inc[INC_KEYS[i]] += sign * s.inc[INC_KEYS[i]];
    for (let i = 0; i < SP_KEYS.length; i++) sum.sp[SP_KEYS[i]] += sign * s.sp[SP_KEYS[i]];
    sum.d += sign * s.d;
}

function record(name, owned, flow) {
    let r = heap.rooms[name];
    if (!r) r = heap.rooms[name] = newRoomState();
    r.owned = owned;
    r.seen = Game.time;
    const old = r.ring[r.idx];
    if (old) applySample(r.sum, old, -1);
    r.ring[r.idx] = flow;
    applySample(r.sum, flow, 1);
    r.idx = (r.idx + 1) % WINDOW;
    if (r.n < WINDOW) r.n++;
}

function prune() {
    for (const name in heap.rooms) {
        if (Game.time - heap.rooms[name].seen > STALE_TICKS) delete heap.rooms[name];
    }
}

/**
 * Called by termTransfers after a terminal.send succeeds. The fee is the
 * sender's own cost; the payload is already counted from the transaction lists.
 */
function noteSendFee(roomName, fee) {
    if (!roomName || !(fee > 0)) return;
    heap.sendFee[roomName] = (heap.sendFee[roomName] || 0) + fee;
}

function takeSnapshots() {
    heap.sendFee = Object.create(null);
    const slice = sliceBudget.begin('energy', SNAP_CPU_CAP);
    slice.enter('creeps');
    const creepMap = creepStockByRoom();
    const tracked = trackedRooms();
    const rooms = Object.create(null);
    const tombs = Object.create(null);
    const cont = Object.create(null);
    const foreign = Object.create(null);
    for (let i = 0; i < tracked.length; i++) {
        if (slice.over()) break;
        const t = tracked[i];
        try {
            const snap = snapRoom(t.room, creepMap[t.name] || 0, false, slice);
            const hostiles = t.room.hostileCreeps
                || (t.room.find && t.room.find(FIND_HOSTILE_CREEPS))
                || [];
            for (let k = 0; k < hostiles.length; k++) {
                const h = hostiles[k];
                if (h && h.id != null) foreign[h.id] = {r: t.name, e: energyOf(h)};
            }
            const ids = [];
            for (let k = 0; k < snap.tombs.length; k++) {
                if (snap.tombs[k] && snap.tombs[k].id != null) ids.push(snap.tombs[k].id);
            }
            tombs[t.name] = ids;
            cont[t.name] = snap.cont;
            // Do not keep game objects or duplicate data in the heap.
            delete snap.tombs;
            delete snap.cont;
            rooms[t.name] = snap;
        } catch (e) {
            noteError(e);
        }
    }
    heap.prev = {tick: Game.time, rooms, creeps: creepSnapshot(), tombs, cont, foreign};
    slice.end();
    return true;
}

function closeSample() {
    const prev = heap.prev;
    heap.prev = null;
    const fees = heap.sendFee;
    heap.sendFee = Object.create(null);
    if (!prev || prev.tick !== Game.time - 1) {
        heap.skipped++;
        return false;
    }
    const slice = sliceBudget.begin('energy', SNAP_CPU_CAP);
    slice.enter('creeps');
    const creepMap = creepStockByRoom();
    const tracked = trackedRooms();
    const mkt = marketFlows();
    const nowList = [];
    for (const cname in Game.creeps) {
        const c = Game.creeps[cname];
        if (!c || !c.pos) continue;
        nowList.push({name: cname, room: c.pos.roomName, e: (c.store && c.store[ENERGY]) || 0});
    }
    const border = borderFlows(prev.creeps, nowList);
    let any = false;
    const remoteRows = [];
    for (let i = 0; i < tracked.length; i++) {
        if (slice.over()) break;
        const t = tracked[i];
        const before = prev.rooms[t.name];
        if (!before) continue;
        try {
            slice.enter('close');
            const cur = snapRoom(t.room, creepMap[t.name] || 0, true, slice);
            const flow = roomFlow(t.room, before, cur, mkt, border, prev, fees);
            record(t.name, t.owned, flow);
            if (!t.owned) remoteRows.push({name: t.name, flow});
            any = true;
        } catch (e) {
            noteError(e);
        }
    }
    // Long-window remote value for stage b (module.remoteLedger).
    try {
        require('module.remoteLedger').noteSamples(remoteRows);
    } catch (e) {
        noteError(e);
    }
    prune();
    if (any) heap.samples++;
    slice.end();
    return any;
}

function grafanaPhase() {
    return periodicJobs.grafanaPhase(PERIOD);
}

// Grafana publication owns its tick: the ledger never samples on it. When a
// GRAFANA_PHASE override lands on the default pair, the whole pair relocates
// instead of the ledger going silent.
function activePhases() {
    const g = grafanaPhase();
    if (g === SNAP_PHASE || g === LEDGER_PHASE) {
        return {snap: FALLBACK_SNAP_PHASE, close: FALLBACK_LEDGER_PHASE};
    }
    return {snap: SNAP_PHASE, close: LEDGER_PHASE};
}

function isSamplingTick(time) {
    const phase = time % PERIOD;
    const active = activePhases();
    return phase === active.snap || phase === active.close;
}

function run() {
    try {
        if (typeof Game === 'undefined') return false;
        const cpu = Game.cpu;
        if (cpu && cpu.bucket != null && cpu.bucket < MIN_BUCKET) {
            // A snapshot whose close tick is skipped can never close; drop it and count it.
            if (heap.prev) {
                heap.prev = null;
                heap.skipped++;
            }
            return false;
        }
        const phase = Game.time % PERIOD;
        const active = activePhases();
        if (phase !== active.snap && phase !== active.close) return false;
        const t0 = cpu && cpu.getUsed ? cpu.getUsed() : 0;
        const did = phase === active.snap ? takeSnapshots() : closeSample();
        if (cpu && cpu.getUsed) heap.lastCpu = cpu.getUsed() - t0;
        return did;
    } catch (e) {
        noteError(e);
        heap.prev = null;
        return false;
    }
}

function compactInts(src) {
    const out = {};
    for (const k in src) {
        const v = Math.round(src[k]);
        if (v) out[k] = v;
    }
    return out;
}

function fitSize(out) {
    let guard = 0;
    while (JSON.stringify(out).length > SIZE_LIMIT && guard++ < 200) {
        const rk = Object.keys(out.rm);
        if (rk.length) {
            delete out.rm[rk[rk.length - 1]];
            continue;
        }
        if (out.flag.length) {
            out.flag.pop();
            continue;
        }
        break;
    }
    return out;
}

function pctOf(res, thr) {
    return thr > 0 ? Math.round(1000 * res / thr) / 10 : 0;
}

/**
 * Window sums over every tracked room. Shared by summary() and graphite() so
 * res, resPct and the flagged rooms always agree. nets holds each room's
 * (sum of inc terms) - (sum of sp terms).
 */
function aggregate() {
    const t = {n: 0, d: 0, incAll: 0, spAll: 0, incT: {}, spT: {}, flagRows: [], rmRows: [], nets: []};
    for (const name in heap.rooms) {
        const r = heap.rooms[name];
        if (!r.n) continue;
        if (r.n > t.n) t.n = r.n;
        let ri = 0;
        let rs = 0;
        for (let i = 0; i < INC_KEYS.length; i++) {
            const v = r.sum.inc[INC_KEYS[i]];
            t.incT[INC_KEYS[i]] = (t.incT[INC_KEYS[i]] || 0) + v;
            ri += v;
        }
        for (let i = 0; i < SP_KEYS.length; i++) {
            const v = r.sum.sp[SP_KEYS[i]];
            t.spT[SP_KEYS[i]] = (t.spT[SP_KEYS[i]] || 0) + v;
            rs += v;
        }
        t.incAll += ri;
        t.spAll += rs;
        t.d += r.sum.d;
        t.nets.push({name, owned: r.owned, net: ri - rs});
        const res = r.sum.d - (ri - rs);
        if (r.owned) {
            if (Math.abs(res) > (ri + rs) * 0.01) t.flagRows.push({name, a: Math.abs(res)});
        } else {
            const net = r.sum.inc.hv - r.sum.sp.bld - r.sum.sp.rpr;
            if (net) t.rmRows.push({name, net});
        }
    }
    return t;
}

function roundAll(src, keys) {
    const out = {};
    for (let i = 0; i < keys.length; i++) out[keys[i]] = Math.round(src[keys[i]] || 0);
    return out;
}

/**
 * Graphite payload, or null before the first sample (same condition as
 * summary()). Window sums rounded to integers, every INC/SP key present.
 * rooms/remotes hold per-room net (inc minus sp), zero nets omitted.
 */
function graphite() {
    try {
        const t = aggregate();
        if (!t.n) return null;
        const res = t.d - (t.incAll - t.spAll);
        const rooms = {};
        const remotes = {};
        for (let i = 0; i < t.nets.length; i++) {
            const row = t.nets[i];
            const v = Math.round(row.net);
            if (!v) continue;
            if (row.owned) rooms[row.name] = v;
            else remotes[row.name] = v;
        }
        return {
            n: t.n,
            inc: roundAll(t.incT, INC_KEYS),
            sp: roundAll(t.spT, SP_KEYS),
            res: Math.round(res),
            resPct: pctOf(res, t.incAll + t.spAll),
            flagged: t.flagRows.length,
            rooms,
            remotes,
        };
    } catch (e) {
        noteError(e);
        return null;
    }
}

/**
 * Empire-level compact summary, or null before the first sample. Values are
 * sums over the n sampled ticks in the window.
 */
function summary() {
    try {
        const t = aggregate();
        const n = t.n;
        const incT = t.incT;
        const spT = t.spT;
        const flagRows = t.flagRows;
        const rmRows = t.rmRows;
        if (!n) return null;
        const res = t.d - (t.incAll - t.spAll);
        const thr = t.incAll + t.spAll;
        flagRows.sort((a, b) => b.a - a.a);
        rmRows.sort((a, b) => a.net - b.net);
        const rm = {};
        for (let i = 0; i < rmRows.length && i < RM_CAP; i++) rm[rmRows[i].name] = Math.round(rmRows[i].net);
        const flag = [];
        for (let i = 0; i < flagRows.length && i < FLAG_CAP; i++) flag.push(flagRows[i].name);
        return fitSize({
            n,
            inc: compactInts(incT),
            sp: compactInts(spT),
            res: Math.round(res),
            resPct: pctOf(res, thr),
            flag,
            rm,
        });
    } catch (e) {
        noteError(e);
        return null;
    }
}

module.exports = {
    run,
    summary,
    graphite,
    reset,
    corpseEnergy,
    noteSendFee,
    borderFlows,
    foreignTaken,
    PERIOD,
    WINDOW,
    SNAP_PHASE,
    LEDGER_PHASE,
    activePhases,
    isSamplingTick,
    _heap: function () {
        return heap;
    },
};
