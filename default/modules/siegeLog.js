/*
 * Per-op siege flight recorder.
 *
 * Heap during the tick, copied to Memory._slog when a fact changes or on the
 * segment 32 write. module.monitor puts the compact view on segment 32 as
 * `sg`. Nothing here chooses a target, a body, or a step.
 *
 * Boost code is the weakest tier on the wave, letters in order
 * h t m a r w (heal, tough, move, attack, ranged, work). 0 is unboosted,
 * 1/2/3 are T1/T2/T3. Example: h1t3m0r3 is LO heal, XGHO2 tough, plain
 * move, XKHO2 ranged.
 *
 * Idle keys: forming, renew, boostWait, moveBlocked, cannotTank.
 * One idle reason per op per tick. One event-log walk per engaged op,
 * and only while a leader is in the destination. No Game.cpu.getUsed.
 */

'use strict';

const MAX_OPS = 8;
const MAX_DEAD = 4;
const MAX_POS = 64;
const FAIL_MAX = 80;
const BOOST_MAX = 16;

const IDLE = {
    forming: 1,
    renew: 1,
    boostWait: 1,
    moveBlocked: 1,
    cannotTank: 1,
};

const PART = {
    heal: 'h',
    tough: 't',
    move: 'm',
    attack: 'a',
    ranged_attack: 'r',
    work: 'w',
};

const TIER = {
    LO: 1, LHO2: 2, XLHO2: 3,
    GO: 1, GHO2: 2, XGHO2: 3,
    ZO: 1, ZHO2: 2, XZHO2: 3,
    UH: 1, UH2O: 2, XUH2O: 3,
    KO: 1, KHO2: 2, XKHO2: 3,
    ZH: 1, ZH2O: 2, XZH2O: 3,
};

const LETTERS = ['h', 't', 'm', 'a', 'r', 'w'];

let bag = Object.create(null);
let pos = Object.create(null);
let posN = 0;
let loaded = false;
let bound = null;
let idleStamp = -1;
let idleDests = null;
let dmgStamp = -1;
let dmgDests = null;
let persistedTick = -1;

function now() {
    if (typeof Game === 'undefined' || Game.time == null) return 0;
    return Game.time;
}

function mem() {
    if (bound) return bound;
    if (typeof Memory !== 'undefined') return Memory;
    return null;
}

function blank(op) {
    return {
        op: op || '',
        formed: 0,
        formedT: 0,
        launch: 0,
        arrival: 0,
        ttl: 0,
        boost: '',
        hps: 0,
        inc: 0,
        dmg: 0,
        idle: null,
        dead: null,
        deadN: 0,
        fail: '',
        failN: 0,
        abort: '',
        tile: '',
        tileDmg: 0,
        ret: '',
        seen: 0,
    };
}

function copyRow(row) {
    const out = blank(row.op);
    out.formed = row.formed || 0;
    out.formedT = row.formedT || 0;
    out.launch = row.launch || 0;
    out.arrival = row.arrival || 0;
    out.ttl = row.ttl || 0;
    out.boost = row.boost || '';
    out.hps = row.hps || 0;
    out.inc = row.inc || 0;
    out.dmg = row.dmg || 0;
    out.deadN = row.deadN || 0;
    out.fail = row.fail || '';
    out.failN = row.failN || 0;
    out.abort = row.abort || '';
    out.tile = row.tile || '';
    out.tileDmg = row.tileDmg || 0;
    out.ret = row.ret || '';
    out.seen = row.seen || 0;
    if (row.idle) {
        out.idle = {};
        for (const k in row.idle) out.idle[k] = row.idle[k];
    }
    if (row.dead && row.dead.length) out.dead = row.dead.slice();
    return out;
}

function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    const saved = mem() && mem()._slog;
    if (!saved) return;
    for (const dest in saved) {
        const row = saved[dest];
        if (!row || bag[dest]) continue;
        bag[dest] = copyRow(row);
    }
}

function persist() {
    const M = mem();
    if (!M) return;
    const out = {};
    for (const dest in bag) out[dest] = copyRow(bag[dest]);
    M._slog = out;
}

function touch(immediate) {
    const t = (typeof Game !== 'undefined' && Game.time != null) ? Game.time : -1;
    if (!immediate) {
        if (t < 0) return;
        if (t % 100 !== 17) return;
        if (t === persistedTick) return;
    }
    persist();
    if (t >= 0) persistedTick = t;
}

function evict() {
    let n = 0;
    let oldest = '';
    let oldestSeen = Infinity;
    for (const dest in bag) {
        n++;
        const seen = (bag[dest] && bag[dest].seen) || 0;
        if (seen < oldestSeen) {
            oldestSeen = seen;
            oldest = dest;
        }
    }
    if (n >= MAX_OPS && oldest) delete bag[oldest];
}

function ensure(dest, op) {
    if (!dest || String(dest).length > 10) return null;
    ensureLoaded();
    let row = bag[dest];
    if (!row) {
        evict();
        row = bag[dest] = blank(op);
    } else if (op && !row.op) {
        row.op = op;
    }
    row.seen = now();
    return row;
}

function tierOf(boost) {
    if (!boost) return 0;
    const t = TIER[boost];
    return t == null ? 1 : t;
}

function boostCode(bodies) {
    if (!bodies || !bodies.length) return '';
    const min = Object.create(null);
    for (let b = 0; b < bodies.length; b++) {
        const body = bodies[b];
        if (!body || !body.length) continue;
        const seen = Object.create(null);
        for (let i = 0; i < body.length; i++) {
            const part = body[i];
            if (!part) continue;
            const letter = PART[part.type];
            if (!letter) continue;
            const tier = tierOf(part.boost);
            if (seen[letter] == null || tier < seen[letter]) seen[letter] = tier;
        }
        for (let L = 0; L < LETTERS.length; L++) {
            const letter = LETTERS[L];
            if (seen[letter] == null) continue;
            if (min[letter] == null || seen[letter] < min[letter]) min[letter] = seen[letter];
        }
    }
    let code = '';
    for (let L = 0; L < LETTERS.length; L++) {
        const letter = LETTERS[L];
        if (min[letter] == null) continue;
        code += letter + min[letter];
    }
    return code.slice(0, BOOST_MAX);
}

function sumDamage(events, ids) {
    if (!events || !events.length || !ids) return 0;
    const attack = (typeof EVENT_ATTACK === 'number') ? EVENT_ATTACK : 1;
    let n = 0;
    for (let i = 0; i < events.length; i++) {
        const e = events[i];
        if (!e || e.event !== attack || !e.data) continue;
        if (!ids[e.objectId]) continue;
        const d = e.data.damage;
        if (d > 0) n += d;
    }
    return n;
}

function noteBodyFail(dest, op, reason) {
    if (!dest || !reason) return;
    const row = ensure(dest, op);
    if (!row) return;
    const text = String(reason).slice(0, FAIL_MAX);
    const changed = row.fail !== text;
    row.fail = text;
    row.failN = Math.min(9999, (row.failN || 0) + 1);
    // The stall abort reads this count. Keep the 20th failure across a reset.
    touch(changed || row.failN === 20);
}

function noteFormed(dest, op, tick, boost) {
    const row = ensure(dest, op);
    if (!row) return;
    row.formed = Math.min(999, (row.formed || 0) + 1);
    row.formedT = tick || now();
    if (boost) row.boost = String(boost).slice(0, BOOST_MAX);
    touch(true);
}

function noteLaunch(dest, op, tick) {
    const row = ensure(dest, op);
    if (!row || row.launch) return;
    row.launch = tick || now();
    touch(true);
}

function noteArrival(dest, op, ttl, boost) {
    const row = ensure(dest, op);
    if (!row || row.arrival) return;
    row.arrival = now();
    row.ttl = ttl > 0 ? (ttl | 0) : 0;
    if (boost) row.boost = String(boost).slice(0, BOOST_MAX);
    touch(true);
}

function noteWork(dest, op, hps, inc) {
    const row = ensure(dest, op);
    if (!row) return;
    if (hps > 0) row.hps = hps | 0;
    if (inc >= 0) row.inc = Math.round(inc);
    touch(false);
}

function noteDamage(dest, op, amount) {
    if (!(amount > 0)) return;
    const t = now();
    if (t !== dmgStamp) {
        dmgStamp = t;
        dmgDests = Object.create(null);
    }
    if (dmgDests[dest]) return;
    dmgDests[dest] = 1;
    const row = ensure(dest, op);
    if (!row) return;
    row.dmg = Math.min(1e12, (row.dmg || 0) + (amount | 0));
    touch(false);
}

function noteIdle(dest, op, reason) {
    if (!IDLE[reason]) return;
    const t = now();
    if (t !== idleStamp) {
        idleStamp = t;
        idleDests = Object.create(null);
    }
    if (idleDests[dest]) return;
    idleDests[dest] = 1;
    const row = ensure(dest, op);
    if (!row) return;
    if (!row.idle) row.idle = {};
    row.idle[reason] = Math.min(999999, (row.idle[reason] || 0) + 1);
    touch(false);
}

function remember(name, roomName, x, y) {
    if (!name || roomName == null || x == null || y == null) return;
    if (!pos[name]) {
        posN++;
        if (posN > MAX_POS) {
            for (const k in pos) {
                if (k === name) continue;
                delete pos[k];
                posN--;
                break;
            }
        }
    }
    pos[name] = {roomName: roomName, x: x | 0, y: y | 0};
}

function rememberCreep(creep) {
    if (!creep || !creep.memory || !creep.pos) return;
    const op = creep.memory.operation;
    if (op !== 'roomDenial' && op !== 'stronghold') return;
    remember(creep.name, creep.pos.roomName, creep.pos.x, creep.pos.y);
}

function bodyFailCount(dest) {
    ensureLoaded();
    const row = dest && bag[dest];
    return (row && row.failN) || 0;
}

function noteTile(dest, op, tile) {
    if (!dest || !tile) return;
    const row = ensure(dest, op);
    if (!row) return;
    const key = tile.x + ',' + tile.y;
    if (row.tile === key && row.tileDmg === (tile.dmg || 0) && row.ret === (tile.ret || '')) return;
    row.tile = key;
    row.tileDmg = tile.dmg || 0;
    row.ret = tile.ret || '';
    touch(true);
}

function noteAbort(dest, op, reason) {
    if (!dest || !reason) return;
    const row = ensure(dest, op);
    if (!row) return;
    const text = String(reason).slice(0, 16);
    if (row.abort === text) return;
    row.abort = text;
    touch(true);
}

function noteDeath(name, memRow) {
    if (!memRow) return;
    const op = memRow.operation;
    if (op !== 'roomDenial' && op !== 'stronghold') return;
    const dest = memRow.destination;
    if (!dest) {
        if (name && pos[name]) {
            delete pos[name];
            posN--;
        }
        return;
    }
    const row = ensure(dest, op);
    if (!row) return;
    row.deadN = Math.min(9999, (row.deadN || 0) + 1);
    const at = (name && pos[name]) || memRow.lastPos;
    if (name && pos[name]) {
        delete pos[name];
        posN--;
    }
    if (at && at.roomName != null && at.x != null && at.y != null) {
        const label = at.roomName + ':' + (at.x | 0) + ',' + (at.y | 0);
        if (!row.dead) row.dead = [];
        row.dead.push(label);
        if (row.dead.length > MAX_DEAD) row.dead.shift();
    }
    touch(true);
}

function present(row) {
    if (!row) return null;
    const out = {};
    let n = 0;
    function put(k, v) {
        if (v) {
            out[k] = v;
            n++;
        }
    }
    put('op', row.op);
    put('formed', row.formed);
    put('formedT', row.formedT);
    put('launch', row.launch);
    put('arrive', row.arrival);
    put('ttl', row.ttl);
    put('boost', row.boost);
    if (row.hps) {
        out.hps = row.hps;
        out.inc = row.inc || 0;
        n++;
    }
    put('dmg', row.dmg);
    put('deadN', row.deadN);
    put('fail', row.fail);
    put('failN', row.failN);
    put('abort', row.abort);
    put('tile', row.tile);
    put('tileDmg', row.tileDmg);
    put('ret', row.ret);
    if (row.idle) {
        const idle = {};
        let m = 0;
        for (const k in row.idle) {
            if (row.idle[k] > 0) {
                idle[k] = row.idle[k];
                m++;
            }
        }
        if (m) {
            out.idle = idle;
            n++;
        }
    }
    if (row.dead && row.dead.length) {
        out.dead = row.dead.slice();
        n++;
    }
    return n ? out : null;
}

function snapshot() {
    ensureLoaded();
    const out = {};
    let n = 0;
    for (const dest in bag) {
        const row = present(bag[dest]);
        if (!row) continue;
        out[dest] = row;
        n++;
    }
    return n ? out : null;
}

function bindMemory(memory) {
    bound = memory || null;
}

function reset() {
    bag = Object.create(null);
    pos = Object.create(null);
    posN = 0;
    loaded = false;
    idleStamp = -1;
    idleDests = null;
    dmgStamp = -1;
    dmgDests = null;
    persistedTick = -1;
}

module.exports = {
    boostCode,
    sumDamage,
    noteBodyFail,
    bodyFailCount,
    noteAbort,
    noteTile,
    noteFormed,
    noteLaunch,
    noteArrival,
    noteWork,
    noteDamage,
    noteIdle,
    remember,
    rememberCreep,
    noteDeath,
    snapshot,
    persist,
    bindMemory,
    reset,
};
