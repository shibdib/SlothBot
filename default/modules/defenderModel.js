/*
 * Per-room defender model for room-denial and stronghold sieges.
 *
 * While a squad is in the target or standing on its exit, one sample every
 * 4 ticks (one room, and skipped when the tick is already out of CPU) reads
 * the event log and learns how that room fights: which of our creeps the
 * towers focus, whether they spread or alternate, how many rampart hits they
 * repair per tick and which rampart, whether the defender creeps heal or
 * attack and at what range, and whether tower energy is spent on shots or
 * on repair. Scores are an exponential average. The compact row is written
 * to INTEL[room]._dm (or the siege op, if intel is not open yet) when it
 * first becomes usable and about every 100 ticks after that. A row older
 * than 8000 ticks is ignored and deleted.
 *
 * Until 6 samples agree, every caller keeps the raw tower dump. A confident
 * model assigns each tower to one body instead of charging the full dump to
 * every tile, adds the defenders' expected damage, and that number sizes the
 * next wave's heal. Repair that meets or beats our dismantle or ranged
 * output marks that wall not breakable. A packed quad uses the same map to
 * side-slip one tile or to rotate the toughest body toward the fire.
 */

'use strict';

const SAMPLE_EVERY = 4;
const MIN_N = 6;
const CONFIDENT = 60;
const EXPIRE = 8000;
const KEEP = 0.75;
const SLIP_KEEP = 0.8;
const FACE_KEEP = 0.85;

const stats = {samples: 0};
const rows = Object.create(null);
let hydrated = false;
let slotTick = -1;
let slotRoom = '';

function ema(prev, sample, keep) {
    if (prev == null || prev !== prev) return sample;
    return keep * prev + (1 - keep) * sample;
}

function pct(value) {
    return Math.round(value || 0);
}

function chebyshev(ax, ay, bx, by) {
    const dx = ax > bx ? ax - bx : bx - ax;
    const dy = ay > by ? ay - by : by - ay;
    return dx > dy ? dx : dy;
}

function towerPower(range, base) {
    const power = base > 0 ? base : 600;
    if (typeof TOWER_POWER_FROM_RANGE === 'function') return TOWER_POWER_FROM_RANGE(range, power);
    if (range <= 5) return power;
    if (range >= 20) return Math.round(power * 0.25);
    return Math.round(power - (power * 0.75 * (range - 5)) / 15);
}

function freshRow() {
    return {
        n: 0, t: 0,
        lo: 0, cl: 0, he: 0, la: 0, sp: 0, al: 0,
        rp: 0, rx: -1, ry: -1,
        ak: 0, hl: 0, rg: 3, md: 0, rd: 0,
        ss: 100, dr: 0,
        lastId: null, lastDistinct: 0,
        repairs: null,
    };
}

function pack(row) {
    return [
        row.n | 0,
        pct(row.lo), pct(row.cl), pct(row.he), pct(row.la), pct(row.sp), pct(row.al),
        Math.round(row.rp || 0),
        row.rx == null ? -1 : row.rx | 0,
        row.ry == null ? -1 : row.ry | 0,
        pct(row.ak), pct(row.hl),
        row.rg || 0,
        Math.round(row.md || 0),
        Math.round(row.rd || 0),
        pct(row.ss == null ? 100 : row.ss),
        Math.round(row.dr || 0),
        row.t | 0,
    ].join(',');
}

function unpack(packed) {
    const parts = String(packed || '').split(',');
    if (parts.length < 18) return null;
    const row = freshRow();
    row.n = +parts[0] || 0;
    row.lo = +parts[1] || 0;
    row.cl = +parts[2] || 0;
    row.he = +parts[3] || 0;
    row.la = +parts[4] || 0;
    row.sp = +parts[5] || 0;
    row.al = +parts[6] || 0;
    row.rp = +parts[7] || 0;
    row.rx = +parts[8];
    row.ry = +parts[9];
    row.ak = +parts[10] || 0;
    row.hl = +parts[11] || 0;
    row.rg = +parts[12] || 3;
    row.md = +parts[13] || 0;
    row.rd = +parts[14] || 0;
    row.ss = +parts[15];
    if (row.ss !== row.ss) row.ss = 100;
    row.dr = +parts[16] || 0;
    row.t = +parts[17] || 0;
    return row;
}

function expired(row) {
    if (!row || !(row.t > 0)) return false;
    if (typeof Game === 'undefined' || !(Game.time >= 0)) return false;
    return Game.time - row.t > EXPIRE;
}

function load() {
    if (hydrated) return;
    hydrated = true;
    const intel = typeof INTEL !== 'undefined' && INTEL;
    if (intel) {
        for (const name in intel) {
            const packed = intel[name] && intel[name]._dm;
            if (!packed || typeof packed !== 'string') continue;
            const row = unpack(packed);
            if (!row) continue;
            if (expired(row)) {
                delete intel[name]._dm;
                continue;
            }
            rows[name] = row;
        }
    }
    const ops = typeof Memory !== 'undefined' && Memory && Memory.targetRooms;
    if (!ops) return;
    for (const name in ops) {
        if (rows[name] || !ops[name] || typeof ops[name]._dm !== 'string') continue;
        const row = unpack(ops[name]._dm);
        if (!row || expired(row)) {
            if (ops[name]._dm) ops[name]._dm = undefined;
            continue;
        }
        rows[name] = row;
    }
}

function persist(name, row) {
    const packed = pack(row);
    const intel = typeof INTEL !== 'undefined' && INTEL;
    if (intel && intel[name]) intel[name]._dm = packed;
    const ops = typeof Memory !== 'undefined' && Memory && Memory.targetRooms;
    if (ops && ops[name]) ops[name]._dm = packed;
}

function touch(name) {
    let row = rows[name];
    if (!row) row = rows[name] = freshRow();
    return row;
}

function forRoom(roomName) {
    if (!roomName) return null;
    load();
    const row = rows[roomName];
    if (!row || expired(row)) return null;
    return row;
}

function focusMode(model) {
    if (!model) return null;
    const cl = model.cl || 0;
    const sp = model.sp || 0;
    if (sp >= CONFIDENT && sp > cl + 10) return 'spread';
    const al = model.al || 0;
    const la = model.la || 0;
    if (al >= CONFIDENT && al > la + 10) return 'alt';
    const order = [['low', model.lo || 0], ['heal', model.he || 0], ['close', cl], ['last', la]];
    let best = null;
    let score = CONFIDENT - 1;
    for (let i = 0; i < order.length; i++) {
        if (order[i][1] > score) {
            score = order[i][1];
            best = order[i][0];
        }
    }
    return best;
}

function ready(model) {
    return !!(model && model.n >= MIN_N && focusMode(model));
}

function shotScale(model) {
    const ss = model && model.ss != null ? model.ss : 100;
    return 0.5 + 0.5 * (ss / 100);
}

function defenderDps(model) {
    if (!model) return 0;
    const ak = (model.ak || 0) / 100;
    const melee = model.md || 0;
    const ranged = model.rd || 0;
    const hit = (model.rg || 3) <= 1 ? melee : Math.max(melee, ranged);
    return Math.round(ak * hit);
}

// Towers already scored on a work tile stay as they are. Learned defender
// damage is added on top so the next heal covers the bodies that shoot.
function addDefenders(model, raw) {
    if (!ready(model)) return raw || 0;
    return Math.round((raw || 0) + defenderDps(model));
}

// No tile yet: one body does not eat every tower when they spread or shoot
// the nearest, and the floor keeps a bad read from sending a naked wave.
function waveDump(model, towerDump) {
    if (!ready(model) || !(towerDump > 0)) return towerDump || 0;
    const mode = focusMode(model);
    const spread = mode === 'spread' ? 0.65 : (mode === 'close' ? 0.85 : 1);
    const towers = towerDump * Math.max(0.7, shotScale(model) * spread);
    return Math.round(towers + defenderDps(model));
}

// ours is boost-weighted combat parts (a T3 heal counts as 4). 12 energy
// of heal per weighted part matches a real T3 body. Only a squad that is
// already in the room and losing that trade asks for a bigger wave.
function escalationParts(model, enemy, ours, towerDump) {
    const e = enemy || 0;
    const o = ours || 0;
    if (!ready(model) || !(o > 0)) return e;
    const dump = waveDump(model, towerDump || 0);
    if (dump > o * 12 * 1.1 && e <= o * 1.1) return Math.ceil(o * 1.5);
    return e;
}

function wallBreakable(hits, dps, repair, ttl) {
    if (!(hits > 0)) return true;
    const net = (dps || 0) - (repair || 0);
    if (!(net > 0)) return false;
    const limit = ttl > 0 ? ttl : 1000;
    return hits / net <= limit;
}

function repairAt(model, x, y) {
    if (!model) return 0;
    if (model.repairs) {
        const cell = model.repairs[x + ',' + y];
        if (cell > 0) return cell;
    }
    if (model.rx === x && model.ry === y) return model.rp || 0;
    return 0;
}

function closestIndex(members, x, y) {
    let best = 0;
    let bestRange = 999;
    for (let i = 0; i < members.length; i++) {
        const range = chebyshev(x, y, members[i].x, members[i].y);
        if (range < bestRange) {
            bestRange = range;
            best = i;
        }
    }
    return best;
}

function focusIndex(model, members, towers) {
    const mode = focusMode(model);
    const n = members.length;
    if (!n) return 0;
    if (mode === 'low') {
        let best = 0;
        let ratio = 2;
        for (let i = 0; i < n; i++) {
            const max = members[i].hitsMax > 0 ? members[i].hitsMax : 1;
            const hits = members[i].hits == null ? max : members[i].hits;
            const next = hits / max;
            if (next < ratio) {
                ratio = next;
                best = i;
            }
        }
        return best;
    }
    if (mode === 'heal') {
        let best = -1;
        let parts = 0;
        for (let i = 0; i < n; i++) {
            if ((members[i].heal || 0) > parts) {
                parts = members[i].heal;
                best = i;
            }
        }
        if (best >= 0) return best;
    }
    if (mode === 'last' && model.lastId) {
        for (let i = 0; i < n; i++) {
            if (members[i].id === model.lastId) return i;
        }
    }
    let tx = 0;
    let ty = 0;
    const list = towers || [];
    if (!list.length) return 0;
    for (let i = 0; i < list.length; i++) {
        tx += list[i].x;
        ty += list[i].y;
    }
    return closestIndex(members, tx / list.length, ty / list.length);
}

// Tower damage each body should expect. Null when the model is not ready,
// so the caller keeps the raw dump.
function assignDamage(model, members, towers) {
    if (!ready(model) || !members || !members.length) return null;
    const mode = focusMode(model);
    const scale = shotScale(model);
    const n = members.length;
    const out = [];
    for (let i = 0; i < n; i++) out[i] = 0;
    const list = towers || [];
    if (!list.length) return out;
    if (mode === 'spread') {
        const order = [];
        for (let i = 0; i < n; i++) order.push(i);
        order.sort(function (a, b) {
            return members[a].x - members[b].x || members[a].y - members[b].y;
        });
        for (let t = 0; t < list.length; t++) {
            const mi = order[t % order.length];
            const range = chebyshev(list[t].x, list[t].y, members[mi].x, members[mi].y);
            out[mi] += towerPower(range, 600) * (list[t].mult > 0 ? list[t].mult : 1) * scale;
        }
        return out;
    }
    if (mode === 'close') {
        for (let t = 0; t < list.length; t++) {
            const mi = closestIndex(members, list[t].x, list[t].y);
            const range = chebyshev(list[t].x, list[t].y, members[mi].x, members[mi].y);
            out[mi] += towerPower(range, 600) * (list[t].mult > 0 ? list[t].mult : 1) * scale;
        }
        return out;
    }
    if (mode === 'alt') {
        const tick = (typeof Game !== 'undefined' && Game.time) || 0;
        const mi = tick % n;
        for (let t = 0; t < list.length; t++) {
            const range = chebyshev(list[t].x, list[t].y, members[mi].x, members[mi].y);
            out[mi] += towerPower(range, 600) * (list[t].mult > 0 ? list[t].mult : 1) * scale;
        }
        return out;
    }
    const mi = focusIndex(model, members, list);
    for (let t = 0; t < list.length; t++) {
        const range = chebyshev(list[t].x, list[t].y, members[mi].x, members[mi].y);
        out[mi] += towerPower(range, 600) * (list[t].mult > 0 ? list[t].mult : 1) * scale;
    }
    return out;
}

// Worst body on a 2×2. Spread and closest use the real assignment. A single
// focus can be rotated onto the cold corner, so that tile is scored by the
// cold corner. Alternate still has to survive the hot corner.
function footprintIncoming(model, x, y, towers) {
    if (!ready(model)) return null;
    const members = [
        {id: 'a', x: x, y: y, hits: 100, hitsMax: 100, heal: 1},
        {id: 'b', x: x + 1, y: y, hits: 100, hitsMax: 100, heal: 0},
        {id: 'c', x: x, y: y + 1, hits: 100, hitsMax: 100, heal: 0},
        {id: 'd', x: x + 1, y: y + 1, hits: 100, hitsMax: 100, heal: 0},
    ];
    const mode = focusMode(model);
    if (mode === 'spread' || mode === 'close' || mode === 'alt') {
        const assigned = assignDamage(model, members, towers);
        if (!assigned) return null;
        let worst = 0;
        for (let i = 0; i < assigned.length; i++) if (assigned[i] > worst) worst = assigned[i];
        return Math.round(worst);
    }
    const scale = shotScale(model);
    let best = Infinity;
    const list = towers || [];
    for (let s = 0; s < 4; s++) {
        const sx = x + (s & 1);
        const sy = y + (s >> 1);
        let dump = 0;
        for (let t = 0; t < list.length; t++) {
            const range = chebyshev(list[t].x, list[t].y, sx, sy);
            dump += towerPower(range, 600) * (list[t].mult > 0 ? list[t].mult : 1);
        }
        dump *= scale;
        if (dump < best) best = dump;
    }
    return best === Infinity ? 0 : Math.round(best);
}

// Same list, or a copy whose attack is discounted when they spend the tick
// healing and whose ranged shot is dropped when they only walk into melee.
function scaleThreats(model, hostiles) {
    const list = hostiles || [];
    if (!ready(model) || !list.length) return list;
    const meleeOnly = (model.rg || 3) <= 1;
    const healers = (model.hl || 0) >= CONFIDENT && (model.hl || 0) > (model.ak || 0) + 10;
    const scale = healers ? Math.max(0.25, (model.ak || 0) / 100) : 1;
    if (!meleeOnly && scale === 1) return list;
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile) continue;
        out.push({
            x: hostile.x,
            y: hostile.y,
            roomName: hostile.roomName,
            fatigue: hostile.fatigue || 0,
            melee: Math.round((hostile.melee || 0) * scale),
            ranged: meleeOnly ? 0 : Math.round((hostile.ranged || 0) * scale),
            heal: hostile.heal || 0,
            onRampart: hostile.onRampart,
        });
    }
    return out;
}

function creepIncoming(model, x, y, hostiles) {
    if (!ready(model)) return null;
    const list = scaleThreats(model, hostiles);
    let dmg = 0;
    for (let i = 0; i < list.length; i++) {
        const hostile = list[i];
        if (!hostile) continue;
        const range = chebyshev(x, y, hostile.x, hostile.y);
        if (hostile.melee > 0 && range <= 1) dmg += hostile.melee;
        else if (hostile.melee > 0 && range === 2 && !(hostile.fatigue > 0)) dmg += hostile.melee;
        if (hostile.ranged > 0 && range <= 3) dmg += hostile.ranged;
    }
    return dmg;
}

function exposure(model, members, towers, hostiles) {
    const tower = assignDamage(model, members, towers);
    if (!tower) return 0;
    let score = 0;
    for (let i = 0; i < members.length; i++) {
        let dmg = tower[i] || 0;
        if (hostiles && hostiles.length) dmg += creepIncoming(model, members[i].x, members[i].y, hostiles) || 0;
        const armor = members[i].tough > 0 ? members[i].tough
            : ((members[i].hitsMax > 0 ? members[i].hits / members[i].hitsMax : 1) * 100);
        score += dmg / (1 + armor);
    }
    return score;
}

function centroid(list, dxKey, dyKey) {
    let x = 0;
    let y = 0;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        x += list[i][dxKey];
        y += list[i][dyKey];
        n++;
    }
    if (!n) return null;
    return {x: x / n, y: y / n};
}

function noteSlip(entry) {
    if (typeof Memory === 'undefined' || !Memory || Memory.dojoDebug !== true) return;
    try { require('dojoDebug').dbg('slip', entry); } catch (e) { /* log only */ }
}

function planSideSlip(model, members, towers, hostiles, walkable) {
    if (!ready(model) || !members || members.length !== 4) {
        noteSlip({why: 'not-ready', n: model && model.n, members: members && members.length});
        return null;
    }
    const base = exposure(model, members, towers, hostiles);
    if (!(base > 0)) {
        noteSlip({why: 'no-exposure', base: base, towers: towers && towers.length});
        return null;
    }
    const from = centroid(members, 'x', 'y');
    const toward = (towers && towers.length) ? centroid(towers, 'x', 'y')
        : centroid(hostiles || [], 'x', 'y');
    if (!from || !toward) {
        noteSlip({why: 'no-centroid', base: base});
        return null;
    }
    const adx = toward.x - from.x;
    const ady = toward.y - from.y;
    const approach = Math.abs(adx) + Math.abs(ady);
    const shifts = [{dx: 1, dy: 0}, {dx: -1, dy: 0}, {dx: 0, dy: 1}, {dx: 0, dy: -1}];
    let gain = null;
    let gainScore = base;
    let lateral = null;
    let lateralScore = Infinity;
    let away = null;
    let awayScore = Infinity;
    let into = null;
    let intoScore = Infinity;
    const tried = [];
    for (let s = 0; s < shifts.length; s++) {
        const shift = shifts[s];
        const dot = shift.dx * adx + shift.dy * ady;
        const towardFire = dot > 0;
        const backing = approach > 0 && dot < -approach * 0.5;
        let open = true;
        let blocked = '';
        const moved = [];
        for (let i = 0; i < members.length; i++) {
            const nx = members[i].x + shift.dx;
            const ny = members[i].y + shift.dy;
            if (nx < 1 || ny < 1 || nx > 48 || ny > 48) {
                open = false;
                blocked = 'edge';
                break;
            }
            if (walkable && !walkable(nx, ny)) {
                open = false;
                blocked = nx + ',' + ny;
                break;
            }
            moved.push({
                id: members[i].id,
                x: nx, y: ny,
                hits: members[i].hits, hitsMax: members[i].hitsMax,
                heal: members[i].heal, tough: members[i].tough,
            });
        }
        if (!open) {
            tried.push({dx: shift.dx, dy: shift.dy, why: 'blocked', at: blocked});
            continue;
        }
        // A slip must not step back onto the tiles left last tick, or the
        // square swings between two positions.
        const slipMoves = [];
        for (let i = 0; i < members.length; i++) {
            slipMoves.push({id: members[i].id, dx: shift.dx, dy: shift.dy});
        }
        if (backsUp(members, slipMoves)) {
            tried.push({dx: shift.dx, dy: shift.dy, why: 'back'});
            continue;
        }
        const score = exposure(model, moved, towers, hostiles);
        if (towardFire) {
            tried.push({dx: shift.dx, dy: shift.dy, why: 'toward', score: score, base: base});
            if (score < intoScore) {
                intoScore = score;
                into = shift;
            }
            continue;
        }
        if (backing) {
            tried.push({dx: shift.dx, dy: shift.dy, why: 'retreat', score: score, base: base});
            if (score < awayScore) {
                awayScore = score;
                away = shift;
            }
            continue;
        }
        // Flat tower damage used to reject this as no-gain and the square
        // parked. A legal step still beats standing still.
        if (score < gainScore) {
            tried.push({dx: shift.dx, dy: shift.dy, why: 'take', score: score, base: base});
            gainScore = score;
            gain = shift;
        } else {
            tried.push({dx: shift.dx, dy: shift.dy, why: 'no-gain', score: score, base: base});
            if (score < lateralScore) {
                lateralScore = score;
                lateral = shift;
            }
        }
    }
    const best = gain || lateral || away || into;
    const tier = gain ? 'gain' : lateral ? 'lateral' : away ? 'away' : into ? 'into' : '';
    noteSlip({why: best ? 'slip' : 'none', tier: tier, dx: best && best.dx, dy: best && best.dy, base: base, tried: tried});
    if (!best) return null;
    return {dx: best.dx, dy: best.dy, tier: tier};
}

// A rotate must not step a body back onto the tile it left last tick.
function backsUp(members, moves) {
    const list = members || [];
    const steps = moves || [];
    for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (!step || (!step.dx && !step.dy)) continue;
        for (let j = 0; j < list.length; j++) {
            const m = list[j];
            if (!m || m.id !== step.id || !m.back) continue;
            if (m.x + step.dx === m.back.x && m.y + step.dy === m.back.y) return true;
        }
    }
    return false;
}

// In-place quarter turn. Used when every side-slip is walled so the square
// still changes shape instead of parking under towers.
function planSpin(members) {
    const box = squareBox(members);
    if (!box) return null;
    const turned = applyPerm(members, box, ROTATE.cw);
    if (!turned || backsUp(members, turned.moves)) return null;
    return {kind: 'cw', moves: turned.moves};
}

function squareBox(members) {
    if (!members || members.length !== 4) return null;
    let minX = 49;
    let minY = 49;
    let maxX = 0;
    let maxY = 0;
    const seen = Object.create(null);
    for (let i = 0; i < 4; i++) {
        const spot = members[i];
        if (!spot || spot.x <= 0 || spot.x >= 49 || spot.y <= 0 || spot.y >= 49) return null;
        const key = spot.x + ',' + spot.y;
        if (seen[key]) return null;
        seen[key] = 1;
        if (spot.x < minX) minX = spot.x;
        if (spot.y < minY) minY = spot.y;
        if (spot.x > maxX) maxX = spot.x;
        if (spot.y > maxY) maxY = spot.y;
    }
    if (maxX !== minX + 1 || maxY !== minY + 1) return null;
    return {x: minX, y: minY};
}

function squareIndex(box, spot) {
    return (spot.x === box.x + 1 ? 1 : 0) + (spot.y === box.y + 1 ? 2 : 0);
}

function squareTile(box, index) {
    return {
        x: box.x + (index === 1 || index === 3 ? 1 : 0),
        y: box.y + (index === 2 || index === 3 ? 1 : 0),
    };
}

const ROTATE = {
    cw: [1, 3, 0, 2],
    ccw: [2, 0, 3, 1],
    flip: [3, 2, 1, 0],
};

function applyPerm(members, box, perm) {
    const at = [null, null, null, null];
    for (let i = 0; i < members.length; i++) {
        const idx = squareIndex(box, members[i]);
        if (at[idx]) return null;
        at[idx] = members[i];
    }
    const moved = [];
    const moves = [];
    for (let i = 0; i < 4; i++) {
        if (!at[i]) return null;
        const tile = squareTile(box, perm[i]);
        moved.push({
            id: at[i].id, x: tile.x, y: tile.y,
            hits: at[i].hits, hitsMax: at[i].hitsMax,
            heal: at[i].heal, tough: at[i].tough,
        });
        moves.push({id: at[i].id, dx: tile.x - at[i].x, dy: tile.y - at[i].y});
    }
    return {members: moved, moves: moves};
}

// A tower that has two equally close bodies may pick either, so each of
// those tiles carries the full shot. Armor on every one of them counts.
function faceScore(model, members, towers, hostiles) {
    const heat = [];
    for (let i = 0; i < members.length; i++) heat[i] = 0;
    const list = towers || [];
    const scale = shotScale(model);
    for (let t = 0; t < list.length; t++) {
        let best = 999;
        const tied = [];
        for (let i = 0; i < members.length; i++) {
            const range = chebyshev(list[t].x, list[t].y, members[i].x, members[i].y);
            if (range < best) {
                best = range;
                tied.length = 0;
                tied.push(i);
            } else if (range === best) tied.push(i);
        }
        if (!tied.length) continue;
        const hit = towerPower(best, 600) * (list[t].mult > 0 ? list[t].mult : 1) * scale;
        for (let i = 0; i < tied.length; i++) heat[tied[i]] += hit;
    }
    let score = 0;
    for (let i = 0; i < members.length; i++) {
        let dmg = heat[i];
        if (hostiles && hostiles.length) dmg += creepIncoming(model, members[i].x, members[i].y, hostiles) || 0;
        const armor = members[i].tough > 0 ? members[i].tough
            : ((members[i].hitsMax > 0 ? members[i].hits / members[i].hitsMax : 1) * 100);
        score += dmg / (1 + armor);
    }
    return score;
}

function planFireFace(model, members, towers, hostiles) {
    if (!ready(model) || !members) return null;
    const box = squareBox(members);
    if (!box) return null;
    const base = faceScore(model, members, towers, hostiles);
    if (!(base > 0)) return null;
    const kinds = ['cw', 'ccw', 'flip'];
    let best = null;
    let bestScore = base * FACE_KEEP;
    let better = false;
    for (let k = 0; k < kinds.length; k++) {
        const turned = applyPerm(members, box, ROTATE[kinds[k]]);
        if (!turned || backsUp(members, turned.moves)) continue;
        const score = faceScore(model, turned.members, towers, hostiles);
        if (score < base) better = true;
        if (score < bestScore) {
            bestScore = score;
            best = {kind: kinds[k], moves: turned.moves};
        }
    }
    if (best && !backsUp(members, best.moves)) return best;
    // Already the safest facing. A small gap still lets the weapon turn run.
    if (!better) return {kind: 'hold', moves: null};
    return null;
}

function sampleSlot(roomName) {
    let hash = 0;
    const name = roomName || '';
    for (let i = 0; i < name.length; i++) hash = (hash + name.charCodeAt(i)) % SAMPLE_EVERY;
    return hash;
}

function sampleDue(roomName) {
    if (typeof Game === 'undefined' || !(Game.time >= 0)) return false;
    return ((Game.time + sampleSlot(roomName)) % SAMPLE_EVERY) === 0;
}

function cpuStarved() {
    const cpu = typeof Game !== 'undefined' && Game.cpu;
    if (!cpu || typeof cpu.getUsed !== 'function') return false;
    const limit = cpu.tickLimit || cpu.limit;
    if (!(limit > 0)) return false;
    return cpu.getUsed() > limit - 1;
}

function takeSlot(roomName) {
    if (slotTick !== Game.time) {
        slotTick = Game.time;
        slotRoom = roomName;
        return true;
    }
    return slotRoom === roomName;
}

function readEvents(room) {
    if (!room) return [];
    if (room._evtTick === Game.time) return room._evtLog || [];
    let events = [];
    try {
        events = (typeof room.getEventLog === 'function' && room.getEventLog()) || [];
    } catch (e) {
        events = [];
    }
    room._evtTick = Game.time;
    room._evtLog = events;
    return events;
}

function partHits(creep, type, word) {
    const body = creep && creep.body;
    if (!body) return 0;
    let n = 0;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part || !(part.hits > 0)) continue;
        if (part.type === type || part.type === word) n++;
    }
    return n;
}

function boostMult(type, boost, key) {
    if (!boost || typeof BOOSTS === 'undefined' || !BOOSTS[type] || !BOOSTS[type][boost]) return 1;
    return BOOSTS[type][boost][key] || 1;
}

function bodyDps(creep) {
    const body = creep && creep.body;
    if (!body) return {melee: 0, ranged: 0};
    const attack = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
    const ranged = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
    const attackPower = typeof ATTACK_POWER === 'number' ? ATTACK_POWER : 30;
    const rangedPower = typeof RANGED_ATTACK_POWER === 'number' ? RANGED_ATTACK_POWER : 10;
    let melee = 0;
    let rangedDps = 0;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part || !(part.hits > 0)) continue;
        if (part.type === attack || part.type === 'attack') melee += attackPower * boostMult(attack, part.boost, 'attack');
        else if (part.type === ranged || part.type === 'ranged_attack') {
            rangedDps += rangedPower * boostMult(ranged, part.boost, 'rangedAttack');
        }
    }
    return {melee: melee, ranged: rangedDps};
}

function structureEnergy(structure) {
    const store = structure && structure.store;
    if (!store) return 0;
    if (typeof RESOURCE_ENERGY !== 'undefined' && store[RESOURCE_ENERGY] != null) return store[RESOURCE_ENERGY];
    return store.energy || 0;
}

function armedTowers(room) {
    const list = (room && room.towers) || [];
    const cost = typeof TOWER_ENERGY_COST === 'number' ? TOWER_ENERGY_COST : 10;
    const out = [];
    let energy = 0;
    for (let i = 0; i < list.length; i++) {
        const tower = list[i];
        if (!tower || !tower.pos || tower.my) continue;
        const have = structureEnergy(tower);
        energy += have;
        if (have >= cost) out.push(tower);
    }
    return {list: out, energy: energy};
}

function isRampart(obj) {
    if (!obj) return false;
    const rampart = typeof STRUCTURE_RAMPART !== 'undefined' ? STRUCTURE_RAMPART : 'rampart';
    return obj.structureType === rampart || obj.structureType === 'rampart';
}

function learn(room, row, friendlies, events, towers) {
    const attackEvent = typeof EVENT_ATTACK === 'number' ? EVENT_ATTACK : 1;
    const healEvent = typeof EVENT_HEAL === 'number' ? EVENT_HEAL : 6;
    const repairEvent = typeof EVENT_REPAIR === 'number' ? EVENT_REPAIR : 7;
    const meleeType = typeof EVENT_ATTACK_TYPE_MELEE === 'number' ? EVENT_ATTACK_TYPE_MELEE : 1;
    const rangedType = typeof EVENT_ATTACK_TYPE_RANGED === 'number' ? EVENT_ATTACK_TYPE_RANGED : 2;
    const towerIds = Object.create(null);
    for (let i = 0; i < towers.list.length; i++) towerIds[towers.list[i].id] = towers.list[i];
    const friends = Object.create(null);
    let lowest = null;
    let lowestRatio = 2;
    for (let i = 0; i < friendlies.length; i++) {
        const creep = friendlies[i];
        if (!creep || !creep.id || !creep.pos) continue;
        friends[creep.id] = creep;
        const max = creep.hitsMax > 0 ? creep.hitsMax : 1;
        const ratio = (creep.hits == null ? max : creep.hits) / max;
        if (ratio < lowestRatio) {
            lowestRatio = ratio;
            lowest = creep.id;
        }
    }
    const shots = [];
    let repairHits = 0;
    let repairEnergy = 0;
    let shotCost = 0;
    let defAttacks = 0;
    let defHeals = 0;
    let defMelee = 0;
    let defRanged = 0;
    const repaired = Object.create(null);
    for (let i = 0; i < events.length; i++) {
        const event = events[i];
        if (!event || !event.data) continue;
        if (event.event === attackEvent && towerIds[event.objectId]) {
            const type = event.data.attackType;
            if (type != null && type !== rangedType) continue;
            shots.push({tower: towerIds[event.objectId], targetId: event.data.targetId});
            shotCost += typeof TOWER_ENERGY_COST === 'number' ? TOWER_ENERGY_COST : 10;
        } else if (event.event === attackEvent && !towerIds[event.objectId]) {
            defAttacks++;
            if (event.data.attackType === meleeType) defMelee++;
            else defRanged++;
        } else if (event.event === healEvent && !towerIds[event.objectId] && !friends[event.objectId]) {
            defHeals++;
        } else if (event.event === repairEvent) {
            const amount = event.data.amount || 0;
            repairHits += amount;
            repairEnergy += event.data.energySpent || 0;
            repaired[event.data.targetId] = (repaired[event.data.targetId] || 0) + amount;
        }
    }
    let learned = false;
    if (shots.length && friendlies.length) {
        let lowHits = 0;
        let closeHits = 0;
        let closeKnown = 0;
        let healHits = 0;
        let healKnown = 0;
        const counts = Object.create(null);
        for (let i = 0; i < shots.length; i++) {
            const shot = shots[i];
            counts[shot.targetId] = (counts[shot.targetId] || 0) + 1;
            if (shot.targetId === lowest) lowHits++;
            const target = friends[shot.targetId];
            const tower = shot.tower;
            if (target && tower && tower.pos && target.pos) {
                let best = null;
                let bestRange = 999;
                for (let f = 0; f < friendlies.length; f++) {
                    const creep = friendlies[f];
                    if (!creep || !creep.pos || creep.pos.roomName !== tower.pos.roomName) continue;
                    const range = chebyshev(tower.pos.x, tower.pos.y, creep.pos.x, creep.pos.y);
                    if (range < bestRange) {
                        bestRange = range;
                        best = creep.id;
                    }
                }
                if (best) {
                    closeKnown++;
                    if (best === shot.targetId) closeHits++;
                }
            }
            if (target) {
                healKnown++;
                const heal = typeof HEAL !== 'undefined' ? HEAL : 'heal';
                if (partHits(target, heal, 'heal') > 0) healHits++;
            }
        }
        let focus = null;
        let focusN = 0;
        let distinct = 0;
        for (const id in counts) {
            distinct++;
            if (counts[id] > focusN) {
                focusN = counts[id];
                focus = id;
            }
        }
        const oneTarget = distinct === 1;
        row.lo = ema(row.lo, (lowHits / shots.length) * 100, KEEP);
        if (closeKnown) row.cl = ema(row.cl, (closeHits / closeKnown) * 100, KEEP);
        if (healKnown) row.he = ema(row.he, (healHits / healKnown) * 100, KEEP);
        row.la = ema(row.la, (oneTarget && row.lastId && focus === row.lastId) ? 100 : 0, KEEP);
        const spread = distinct >= 2 ? 100 : 0;
        row.sp = ema(row.sp, spread, KEEP);
        const alt = (oneTarget && row.lastDistinct === 1 && row.lastId && focus !== row.lastId) ? 100 : 0;
        row.al = ema(row.al, alt, KEEP);
        row.lastId = oneTarget ? focus : null;
        row.lastDistinct = distinct;
        learned = true;
    }
    const dt = row.energyTick > 0 ? Game.time - row.energyTick : 0;
    if (row.energy != null && dt > 0 && dt <= 8) {
        row.dr = ema(row.dr, (row.energy - towers.energy) / dt, KEEP);
        const spent = shotCost + repairEnergy;
        if (spent > 0) row.ss = ema(row.ss, (shotCost / spent) * 100, KEEP);
        learned = true;
    }
    row.energy = towers.energy;
    row.energyTick = Game.time;
    if (repairHits > 0 || row.rp > 0) {
        if (!row.repairs) row.repairs = Object.create(null);
        for (const key in row.repairs) {
            row.repairs[key] *= KEEP;
            if (row.repairs[key] < 1) delete row.repairs[key];
        }
        let top = 0;
        let topId = null;
        for (const id in repaired) {
            if (repaired[id] > top) {
                top = repaired[id];
                topId = id;
            }
        }
        let rampartHits = 0;
        if (topId && typeof Game !== 'undefined' && typeof Game.getObjectById === 'function') {
            for (const id in repaired) {
                const obj = Game.getObjectById(id);
                if (!obj || !obj.pos || !isRampart(obj)) continue;
                rampartHits += repaired[id];
                const key = obj.pos.x + ',' + obj.pos.y;
                row.repairs[key] = (row.repairs[key] || 0) + repaired[id];
            }
        } else {
            rampartHits = repairHits;
        }
        const perTick = dt > 0 && dt <= 8 ? rampartHits / dt : rampartHits;
        row.rp = ema(row.rp, perTick, KEEP);
        let bestKey = null;
        let bestHeat = 0;
        for (const key in row.repairs) {
            if (row.repairs[key] > bestHeat) {
                bestHeat = row.repairs[key];
                bestKey = key;
            }
        }
        if (bestKey) {
            const xy = bestKey.split(',');
            row.rx = +xy[0];
            row.ry = +xy[1];
        }
        learned = true;
    }
    const hostiles = (room && room.hostileCreeps) || [];
    if (defAttacks + defHeals > 0) {
        const total = defAttacks + defHeals;
        row.ak = ema(row.ak, (defAttacks / total) * 100, KEEP);
        row.hl = ema(row.hl, (defHeals / total) * 100, KEEP);
        if (defMelee + defRanged > 0) row.rg = defRanged > defMelee ? 3 : 1;
        learned = true;
    }
    let melee = 0;
    let ranged = 0;
    for (let i = 0; i < hostiles.length; i++) {
        const dps = bodyDps(hostiles[i]);
        melee += dps.melee;
        ranged += dps.ranged;
    }
    if (hostiles.length) {
        row.md = ema(row.md, melee, KEEP);
        row.rd = ema(row.rd, ranged, KEEP);
        learned = true;
    } else if (row.md > 0 || row.rd > 0) {
        row.md *= KEEP;
        row.rd *= KEEP;
        learned = true;
    }
    return learned;
}

function observeInner(room, friendlies) {
    if (!room || !room.name || (room.controller && room.controller.my)) return;
    if (typeof Game === 'undefined') return;
    load();
    const row = touch(room.name);
    if (row.seenTick === Game.time) return;
    row.seenTick = Game.time;
    const due = row.want || sampleDue(room.name);
    if (!due) return;
    if (cpuStarved() || !takeSlot(room.name)) {
        row.want = true;
        return;
    }
    row.want = false;
    const towers = armedTowers(room);
    const learned = learn(room, row, friendlies || [], readEvents(room), towers);
    row.t = Game.time;
    if (learned) {
        row.n = Math.min(99, (row.n || 0) + 1);
        stats.samples++;
        if (row.n === MIN_N || row.n === MIN_N * 2 || Game.time % 100 === 0) persist(room.name, row);
    } else if (Game.time % 100 === 0 && row.n >= MIN_N) {
        persist(room.name, row);
    }
}

function observe(room, friendlies) {
    try {
        observeInner(room, friendlies);
    } catch (e) { /* a bad sample must not break the tick */
    }
}

function clearDefenderModel() {
    for (const name in rows) delete rows[name];
    hydrated = false;
    slotTick = -1;
    slotRoom = '';
    stats.samples = 0;
}

module.exports = {
    MIN_N: MIN_N,
    CONFIDENT: CONFIDENT,
    observe: observe,
    forRoom: forRoom,
    ready: ready,
    focusMode: focusMode,
    assignDamage: assignDamage,
    footprintIncoming: footprintIncoming,
    scaleThreats: scaleThreats,
    creepIncoming: creepIncoming,
    planSideSlip: planSideSlip,
    planFireFace: planFireFace,
    planSpin: planSpin,
    waveDump: waveDump,
    addDefenders: addDefenders,
    escalationParts: escalationParts,
    wallBreakable: wallBreakable,
    repairAt: repairAt,
    pack: pack,
    unpack: unpack,
    clearDefenderModel: clearDefenderModel,
    stats: stats,
};
