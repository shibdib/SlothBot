/*
 * Per-player intel. One compact record per enemy, refreshed when a room is
 * scanned or a fight is recorded. Not touched on quiet ticks.
 *
 * Memory._pi[user]:
 *   h hate 0..100, ht decay anchor, k our creeps they killed, r remote hits
 *   n owned rooms, g GCL floor (rooms seen; GCL is at least that),
 *   rcl highest-first controller digits, e stored energy in thousands,
 *   eco sources x level
 *   b boosted creeps recently seen, bt last sighting
 *   lab / stk / term summed from rooms we have actually looked at
 *   sm[room] safe mode: c charges, d cooldown-until, u last use, lab, stk
 *   x[room] struggle: f failures, l losses, a aborts, y reason, t tick,
 *           c charges then, d cooldown then, hp rampart millions, boost 1
 *           if we already held T3 heal and tough
 *   seen last strength rollup
 *
 * Memory._px[room] is the same struggle row for a room with no player
 * (invader strongholds). Capped, and dropped after the same quiet window.
 *
 * Eight players, six safe-mode rooms, four struggle rooms. A missed write
 * returns a zero and never throws into the main loop.
 */

'use strict';

const PLAYERS = 8;
const SM_ROOMS = 6;
const STRUGGLE_ROOMS = 4;
const PX_ROOMS = 8;
const HATE_CAP = 100;
const DECAY_TICKS = 3000;
const STRUGGLE_TTL = 50000;
const COLD_TICKS = 100000;
const BOOST_GAP = 500;
const BOOST_READY = 1000;
const AVOID_HARD = 80000;
const AVOID_SOFT = 12000;
const NUKE_LAND = 50000;
const SAFE_DURATION = 20000;

const NPC = {Invader: 1, 'Source Keeper': 1};

let boostTick = -2;
let boostReady = false;
let blockTick = -2;
const blockCache = Object.create(null);

function nowTick(now) {
    if (now != null) return now;
    return typeof Game !== 'undefined' ? Game.time : 0;
}

function readPi() {
    if (typeof Memory === 'undefined' || !Memory._pi) return null;
    return Memory._pi;
}

function writePi() {
    if (typeof Memory === 'undefined') return null;
    if (!Memory._pi) Memory._pi = {};
    return Memory._pi;
}

function skipUser(user) {
    if (!user || user === 'undefined' || user.length < 2) return true;
    if (NPC[user]) return true;
    if (typeof MY_USERNAME !== 'undefined' && user === MY_USERNAME) return true;
    if (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.indexOf(user) !== -1) return true;
    return false;
}

function decay(rec, now) {
    if (!rec) return rec;
    const anchor = rec.ht || now;
    const steps = Math.floor((now - anchor) / DECAY_TICKS);
    if (steps <= 0) return rec;
    rec.ht = anchor + steps * DECAY_TICKS;
    rec.h = Math.max(0, (rec.h || 0) - steps);
    rec.k = Math.max(0, (rec.k || 0) - steps);
    rec.r = Math.max(0, (rec.r || 0) - steps);
    rec.b = Math.max(0, (rec.b || 0) - steps);
    if (!rec.h) delete rec.h;
    if (!rec.k) delete rec.k;
    if (!rec.r) delete rec.r;
    if (!rec.b) delete rec.b;
    const x = rec.x;
    if (x) {
        for (const room in x) {
            const row = x[room];
            if (!row || (row.t && now - row.t > STRUGGLE_TTL)) delete x[room];
        }
        if (!Object.keys(x).length) delete rec.x;
    }
    return rec;
}

function peek(user, now) {
    if (skipUser(user)) return null;
    const bag = readPi();
    const rec = bag && bag[user];
    if (!rec) return null;
    return decay(rec, nowTick(now));
}

function evict(bag, important) {
    let worst = null;
    let worstH = important ? Infinity : 1;
    for (const name in bag) {
        const rec = bag[name];
        const h = (rec && rec.h) || 0;
        const seen = (rec && rec.seen) || 0;
        if (!worst || h < worstH || (h === worstH && seen < ((bag[worst] && bag[worst].seen) || 0))) {
            worst = name;
            worstH = h;
        }
    }
    if (!worst) return false;
    if (!important && worstH > 0) return false;
    delete bag[worst];
    return true;
}

function slot(user, now, important) {
    if (skipUser(user)) return null;
    const bag = writePi();
    if (!bag) return null;
    if (bag[user]) return decay(bag[user], now);
    const names = Object.keys(bag);
    if (names.length >= PLAYERS && !evict(bag, important)) return null;
    bag[user] = {ht: now, seen: now};
    return bag[user];
}

function bump(rec, key, amount, cap) {
    const next = Math.min(cap, (rec[key] || 0) + amount);
    if (next > 0) rec[key] = next;
    else delete rec[key];
}

function noteHit(user, remote, now) {
    const t = nowTick(now);
    const rec = slot(user, t, true);
    if (!rec) return 0;
    bump(rec, 'h', remote ? 2 : 6, HATE_CAP);
    if (remote) bump(rec, 'r', 1, 40);
    rec.ht = t;
    return rec.h || 0;
}

function noteKill(user, now) {
    const t = nowTick(now);
    const rec = slot(user, t, true);
    if (!rec) return 0;
    bump(rec, 'h', 8, HATE_CAP);
    bump(rec, 'k', 1, 40);
    rec.ht = t;
    return rec.h || 0;
}

function noteHarass(user, now) {
    const t = nowTick(now);
    const rec = slot(user, t, true);
    if (!rec) return 0;
    bump(rec, 'h', 3, HATE_CAP);
    bump(rec, 'r', 1, 40);
    rec.ht = t;
    return rec.h || 0;
}

function noteBoost(user, now) {
    const t = nowTick(now);
    const rec = slot(user, t, true);
    if (!rec) return 0;
    if ((rec.bt || 0) + BOOST_GAP > t) return rec.b || 0;
    bump(rec, 'b', 2, 20);
    rec.bt = t;
    return rec.b || 0;
}

function hateOf(user, now) {
    const rec = peek(user, now);
    return (rec && rec.h) || 0;
}

function knownBooster(user, now) {
    const rec = peek(user, now);
    return !!((rec && rec.b) >= 2);
}

function economyNudge(user, now) {
    const rec = peek(user, now);
    if (!rec || rec.e == null) return 0;
    if (rec.e < 20) return 12;
    if (rec.e > 400) return -8;
    return 0;
}

function rclSpread(levels) {
    const list = [];
    const src = levels || [];
    for (let i = 0; i < src.length; i++) {
        const n = src[i] | 0;
        if (n > 0) list.push(n > 8 ? 8 : n);
    }
    list.sort(function (a, b) { return b - a; });
    let s = '';
    const n = list.length < 8 ? list.length : 8;
    for (let i = 0; i < n; i++) s += String(list[i]);
    return s;
}

function seal(user, stats, now) {
    const t = nowTick(now);
    const view = stats || {};
    const owned = view.n | 0;
    if (!owned) return null;
    const rec = slot(user, t, false);
    if (!rec) return null;
    rec.n = owned > 99 ? 99 : owned;
    rec.g = rec.n;
    const spread = rclSpread(view.levels);
    if (spread) rec.rcl = spread;
    else delete rec.rcl;
    const energy = view.energy || 0;
    rec.e = Math.min(9999, Math.round(energy / 1000));
    rec.eco = Math.min(999, view.eco | 0);
    rec.seen = t;
    return rec;
}

function capMap(map, cap, keep) {
    const names = Object.keys(map);
    while (names.length > cap) {
        let oldest = null;
        let age = Infinity;
        for (let i = 0; i < names.length; i++) {
            if (names[i] === keep) continue;
            const t = (map[names[i]] && map[names[i]].t) || 0;
            if (!oldest || t < age) {
                oldest = names[i];
                age = t;
            }
        }
        if (!oldest) break;
        delete map[oldest];
        names.splice(names.indexOf(oldest), 1);
    }
}

function terminalStock(room) {
    const terminal = room && room.terminal;
    const store = terminal && terminal.store;
    if (!store) return 0;
    let sum = 0;
    let n = 0;
    const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    for (const key in store) {
        if (++n > 16) break;
        if (key === energy || key === 'energy') continue;
        sum += store[key] || 0;
    }
    const thousands = Math.round(sum / 1000);
    return thousands > 999 ? 999 : thousands;
}

function bodyBoosted(creep) {
    const body = creep && creep.body;
    if (!body) return false;
    const n = body.length < 50 ? body.length : 50;
    for (let i = 0; i < n; i++) {
        if (body[i] && body[i].boost) return true;
    }
    return false;
}

function resum(rec) {
    const sm = rec && rec.sm;
    if (!sm) {
        delete rec.lab;
        delete rec.stk;
        delete rec.term;
        return;
    }
    let labs = 0;
    let stk = 0;
    let term = 0;
    for (const room in sm) {
        const row = sm[room];
        if (!row) continue;
        labs += row.lab || 0;
        stk += row.stk || 0;
        if (row.term) term++;
    }
    if (labs) rec.lab = labs > 60 ? 60 : labs;
    else delete rec.lab;
    if (stk) rec.stk = stk > 999 ? 999 : stk;
    else delete rec.stk;
    if (term) rec.term = term > 9 ? 9 : term;
    else delete rec.term;
}

function observe(room, intel, now) {
    if (!room || !intel || !intel.owner || skipUser(intel.owner)) return;
    const t = nowTick(now);
    const rec = slot(intel.owner, t, false);
    if (!rec) return;
    if (!rec.sm) rec.sm = {};
    const roomName = room.name || intel.name;
    if (!roomName) return;
    const prev = rec.sm[roomName] || {};
    const charges = intel.safeModeAvailable || 0;
    const cd = intel.safeModeCooldown || 0;
    const active = intel.safemode > t;
    let used = prev.u || 0;
    if (active && !(prev.end > t)) used = t;
    if (!active && (prev.c || 0) > charges) used = t;
    const row = {c: charges > 9 ? 9 : charges, t: t};
    if (cd > t) row.d = cd;
    if (used) row.u = used;
    if (active) row.end = intel.safemode;
    let labs = 0;
    if (!(typeof global !== 'undefined' && global._intelSkipHeavy)) {
        const list = room.labs;
        labs = list && list.length || 0;
    } else if (prev.lab) {
        labs = prev.lab;
    }
    if (labs) row.lab = labs > 60 ? 60 : labs;
    if (room.terminal) row.term = 1;
    const stk = terminalStock(room);
    if (stk) row.stk = stk;
    rec.sm[roomName] = row;
    capMap(rec.sm, SM_ROOMS, roomName);
    resum(rec);

    if (room._piBoostTick === t) return;
    const creeps = room.hostileCreeps;
    if (!creeps || !creeps.length) return;
    const seen = Object.create(null);
    const n = creeps.length < 6 ? creeps.length : 6;
    for (let i = 0; i < n; i++) {
        const creep = creeps[i];
        const user = creep && creep.owner && creep.owner.username;
        if (!user || seen[user] || skipUser(user)) continue;
        if (!bodyBoosted(creep)) continue;
        seen[user] = 1;
        noteBoost(user, t);
    }
}

function pxBag(create) {
    if (typeof Memory === 'undefined') return null;
    if (!Memory._px) {
        if (!create) return null;
        Memory._px = {};
    }
    return Memory._px;
}

function struggleRow(room, user) {
    if (user && !skipUser(user)) {
        const rec = peek(user);
        const row = rec && rec.x && rec.x[room];
        if (row) return row;
    }
    const px = pxBag(false);
    return px && px[room] || null;
}

function writeStruggle(room, user, now) {
    if (!room) return null;
    const t = nowTick(now);
    if (user && !skipUser(user)) {
        const rec = slot(user, t, true);
        if (!rec) return null;
        if (!rec.x) rec.x = {};
        if (!rec.x[room]) rec.x[room] = {t: t};
        capMap(rec.x, STRUGGLE_ROOMS, room);
        return rec.x[room];
    }
    const px = pxBag(true);
    if (!px) return null;
    if (!px[room]) px[room] = {t: t};
    capMap(px, PX_ROOMS, room);
    return px[room];
}

function ourBoostsReady() {
    const t = typeof Game !== 'undefined' ? Game.time : 0;
    if (boostTick === t) return boostReady;
    boostTick = t;
    boostReady = false;
    try {
        if (typeof getResourceTotal !== 'function') return false;
        const heal = getResourceTotal('XLHO2') || 0;
        const tough = getResourceTotal('XGHO2') || 0;
        boostReady = heal >= BOOST_READY && tough >= BOOST_READY;
    } catch (e) {
        boostReady = false;
    }
    return boostReady;
}

function whyChar(why) {
    if (!why) return 's';
    const c = String(why).charAt(0);
    if (c === 'b' || c === 's' || c === 'l' || c === 'w' || c === 'c') return c;
    return 's';
}

function noteStruggle(room, user, why, losses, now, intel) {
    if (!room) return null;
    const t = nowTick(now);
    const row = writeStruggle(room, user, t);
    if (!row) return null;
    row.f = Math.min(15, (row.f || 0) + 1);
    row.a = Math.min(9, (row.a || 0) + 1);
    const lost = losses | 0;
    if (lost > (row.l || 0)) row.l = lost > 30 ? 30 : lost;
    row.y = whyChar(why);
    row.t = t;
    const charges = intel && intel.safeModeAvailable || 0;
    row.c = charges > 9 ? 9 : charges;
    const cd = intel && intel.safeModeCooldown || 0;
    if (cd > t) row.d = cd;
    else delete row.d;
    const hp = intel && intel.rampartMedHP || 0;
    if (hp) row.hp = Math.min(999, Math.round(hp / 1000000));
    else delete row.hp;
    if (ourBoostsReady()) row.boost = 1;
    else delete row.boost;
    blockTick = -2;
    return row;
}

function noteLoss(room, user, now) {
    if (!room) return 0;
    const row = writeStruggle(room, user, now);
    if (!row) return 0;
    row.l = Math.min(30, (row.l || 0) + 1);
    row.t = nowTick(now);
    return row.l;
}

function changed(row, intel, now) {
    if (!row) return false;
    if (!row.boost && ourBoostsReady()) return true;
    if (intel) {
        if (intel.safeModeAvailable != null && (row.c || 0) > (intel.safeModeAvailable || 0)) return true;
        const cd = intel.safeModeCooldown || 0;
        if (cd > now && cd > (row.d || 0)) return true;
        const hp = intel.rampartMedHP || 0;
        if (row.hp && hp > 0 && hp / 1000000 < row.hp * 0.7) return true;
    }
    return false;
}

function avoidScore(room, user, intel, now) {
    const t = nowTick(now);
    if (blockTick !== t) {
        blockTick = t;
        for (const key in blockCache) delete blockCache[key];
    }
    const cached = blockCache[room];
    if (cached != null) return cached;
    const row = struggleRow(room, user || (intel && intel.owner));
    let score = 0;
    if (row && row.f > 0 && !(row.t && t - row.t > STRUGGLE_TTL) && !changed(row, intel, t)) {
        score = row.f >= 2 ? AVOID_HARD : AVOID_SOFT;
    }
    blockCache[room] = score;
    return score;
}

function blocked(room, user, intel, now) {
    return avoidScore(room, user, intel, now) >= AVOID_HARD;
}

function safeCoversImpact(intel, now) {
    if (!intel) return false;
    const t = nowTick(now);
    const land = typeof NUKE_LAND_TIME === 'number' ? NUKE_LAND_TIME : NUKE_LAND;
    const duration = typeof SAFE_MODE_DURATION === 'number' ? SAFE_MODE_DURATION : SAFE_DURATION;
    if (intel.safemode > t + land) return true;
    const charges = intel.safeModeAvailable || 0;
    if (charges <= 0) return false;
    const cd = intel.safeModeCooldown || 0;
    if (cd > t + Math.max(0, land - duration)) return false;
    return true;
}

function wantsNuke(room, user, intel, now) {
    const t = nowTick(now);
    const row = struggleRow(room, user || (intel && intel.owner));
    if (!row || (row.f || 0) < 2) return false;
    if (row.t && t - row.t > STRUGGLE_TTL) return false;
    return !safeCoversImpact(intel, t);
}

function nukeDelta(room, user, intel, now) {
    const t = nowTick(now);
    let delta = safeCoversImpact(intel, t) ? 600 : -500;
    const row = struggleRow(room, user || (intel && intel.owner));
    if (row && (row.f || 0) >= 2 && !(row.t && t - row.t > STRUGGLE_TTL)) delta -= 400;
    return delta;
}

function sizedWait(user, wait, gated, now) {
    const w = wait >= 4 ? 4 : (wait >= 2 ? wait : 2);
    if (gated) return w;
    if (!knownBooster(user, now)) return w;
    return 4;
}

function killerOf(mem) {
    if (!mem) return '';
    const harass = mem.harassOwner || (mem.other && mem.other.harassOwner);
    if (harass && !skipUser(harass)) return harass;
    if (mem.operation === 'remoteDenial' && mem.other && mem.other.opRoom
        && typeof INTEL !== 'undefined' && INTEL[mem.other.opRoom]) {
        const owner = INTEL[mem.other.opRoom].owner;
        if (!skipUser(owner)) return owner;
    }
    const dest = mem.destination;
    if (!dest || typeof INTEL === 'undefined' || !INTEL[dest]) return '';
    const owner = INTEL[dest].owner;
    if (skipUser(owner)) return '';
    return owner || '';
}

function noteDeath(mem, now) {
    const user = killerOf(mem);
    if (!user) return '';
    const op = mem.operation;
    const remote = op === 'harass' || op === 'contestRemote' || op === 'remoteDenial'
        || mem.role === 'remoteHarvester' || mem.role === 'remoteHauler';
    if (remote) noteHarass(user, now);
    else noteKill(user, now);
    if (mem.destination && (op === 'roomDenial' || op === 'stronghold')) noteLoss(mem.destination, user, now);
    return user;
}

function keepUsers() {
    const set = Object.create(null);
    const list = typeof WAR_TARGETS !== 'undefined' ? WAR_TARGETS : null;
    if (list) {
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].user) set[list[i].user] = 1;
        }
    }
    const camp = typeof Memory !== 'undefined' && Memory._campaign;
    if (camp && camp.user) set[camp.user] = 1;
    return set;
}

function prunePx(now) {
    const px = pxBag(false);
    if (!px) return;
    for (const room in px) {
        const row = px[room];
        if (!row || (row.t && now - row.t > STRUGGLE_TTL)) delete px[room];
    }
    capMap(px, PX_ROOMS);
    if (!Object.keys(px).length && typeof Memory !== 'undefined') delete Memory._px;
}

function prune(now) {
    const t = nowTick(now);
    const bag = readPi();
    if (bag) {
        const keep = keepUsers();
        const names = Object.keys(bag);
        for (let i = 0; i < names.length; i++) {
            const name = names[i];
            decay(bag[name], t);
            if (keep[name]) continue;
            const rec = bag[name];
            if (!rec) continue;
            const quiet = !(rec.h > 0) && !(rec.b > 0) && !(rec.k > 0);
            const old = !rec.seen || t - rec.seen > COLD_TICKS;
            if (quiet && old && !rec.x) delete bag[name];
        }
        while (Object.keys(bag).length > PLAYERS) {
            if (!evict(bag, true)) break;
        }
    }
    prunePx(t);
}

function struggleCount(rec) {
    const x = rec && rec.x;
    if (!x) return 0;
    let n = 0;
    for (const room in x) {
        if (x[room] && x[room].f >= 2) n++;
    }
    return n > 9 ? 9 : n;
}

function monitorRows(now) {
    const bag = readPi();
    if (!bag) return null;
    const t = nowTick(now);
    const ranked = [];
    for (const user in bag) {
        const rec = decay(bag[user], t);
        if (!rec) continue;
        if (!(rec.h > 0) && !(rec.b > 0) && !(rec.n > 0)) continue;
        ranked.push({user: user, rec: rec});
    }
    ranked.sort(function (a, b) {
        return (b.rec.h || 0) - (a.rec.h || 0);
    });
    const out = [];
    const n = ranked.length < 3 ? ranked.length : 3;
    for (let i = 0; i < n; i++) {
        const rec = ranked[i].rec;
        const row = {u: String(ranked[i].user).slice(0, 12), h: rec.h || 0};
        if (rec.n) row.n = rec.n;
        if (rec.e) row.e = rec.e;
        if (rec.b) row.b = rec.b > 9 ? 9 : rec.b;
        const stuck = struggleCount(rec);
        if (stuck) row.x = stuck;
        out.push(row);
    }
    return out.length ? out : null;
}

function guard(fn, fallback) {
    return function () {
        try {
            return fn.apply(null, arguments);
        } catch (e) {
            return fallback;
        }
    };
}

module.exports = {
    noteHit: guard(noteHit, 0),
    noteKill: guard(noteKill, 0),
    noteHarass: guard(noteHarass, 0),
    noteBoost: guard(noteBoost, 0),
    noteDeath: guard(noteDeath, ''),
    noteStruggle: guard(noteStruggle, null),
    noteLoss: guard(noteLoss, 0),
    observe: guard(observe, undefined),
    seal: guard(seal, null),
    prune: guard(prune, undefined),
    hateOf: guard(hateOf, 0),
    knownBooster: guard(knownBooster, false),
    economyNudge: guard(economyNudge, 0),
    avoidScore: guard(avoidScore, 0),
    blocked: guard(blocked, false),
    wantsNuke: guard(wantsNuke, false),
    nukeDelta: guard(nukeDelta, 0),
    safeCoversImpact: guard(safeCoversImpact, false),
    sizedWait: function (user, wait, gated, now) {
        try {
            return sizedWait(user, wait, gated, now);
        } catch (e) {
            return wait || 2;
        }
    },
    monitorRows: guard(monitorRows, null),
    rclSpread: rclSpread,
    AVOID_HARD: AVOID_HARD,
    DECAY_TICKS: DECAY_TICKS,
};
