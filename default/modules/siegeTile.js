/*
 * One work tile per siege. Outer 2×2 anchors are scored by tower damage
 * once, then cached on the op. The quad moves there, dismantles, and steps
 * back along the retreat when incoming beats heal. A wipe drops that tile
 * and tightens the cap. Memory._siegeOldTank keeps the old cannot-tank freeze.
 */

'use strict';

const HPS_MARGIN = 0.8;

function towerHit(range, power) {
    const base = power > 0 ? power : 600;
    if (typeof TOWER_POWER_FROM_RANGE === 'function') return TOWER_POWER_FROM_RANGE(range, base);
    if (range <= 5) return base;
    if (range >= 20) return Math.round(base * 0.25);
    return Math.round(base - (base * 0.75 * (range - 5)) / 15);
}

function rangeOf(x, y, tower) {
    const dx = x > tower.x ? x - tower.x : tower.x - x;
    const dy = y > tower.y ? y - tower.y : tower.y - y;
    return dx > dy ? dx : dy;
}

function tileDamage(x, y, towers) {
    let dmg = 0;
    const list = towers || [];
    for (let i = 0; i < list.length; i++) {
        const tower = list[i];
        if (!tower) continue;
        const mult = tower.mult > 0 ? tower.mult : 1;
        dmg += towerHit(rangeOf(x, y, tower), 600) * mult;
    }
    return Math.round(dmg);
}

function footprintDamage(x, y, towers) {
    let worst = 0;
    const spots = [[0, 0], [1, 0], [0, 1], [1, 1]];
    for (let s = 0; s < spots.length; s++) {
        const dmg = tileDamage(x + spots[s][0], y + spots[s][1], towers);
        if (dmg > worst) worst = dmg;
    }
    return worst;
}

function retreatOf(x, y) {
    const north = y;
    const south = 49 - y;
    const west = x;
    const east = 49 - x;
    let best = north;
    let ret = 'n';
    let dx = 0;
    let dy = -1;
    if (south < best) { best = south; ret = 's'; dx = 0; dy = 1; }
    if (west < best) { best = west; ret = 'w'; dx = -1; dy = 0; }
    if (east < best) { ret = 'e'; dx = 1; dy = 0; }
    return {ret: ret, dx: dx, dy: dy, dist: best};
}

function marginFor(fails) {
    const n = fails > 0 ? fails : 0;
    const margin = Math.round((HPS_MARGIN - 0.1 * n) * 10) / 10;
    return margin < 0.5 ? 0.5 : margin;
}

function anchorsFromRamparts(ramparts) {
    const out = [];
    const seen = Object.create(null);
    const list = ramparts || [];
    for (let i = 0; i < list.length; i++) {
        const rampart = list[i];
        if (!rampart) continue;
        const edge = Math.min(rampart.x, rampart.y, 49 - rampart.x, 49 - rampart.y);
        if (edge > 3) continue;
        let x = rampart.x;
        let y = rampart.y;
        if (rampart.x <= 2) x = rampart.x + 1;
        else if (rampart.x >= 47) x = rampart.x - 2;
        if (rampart.y <= 2) y = rampart.y + 1;
        else if (rampart.y >= 47) y = rampart.y - 2;
        if (x < 1) x = 1;
        if (y < 1) y = 1;
        if (x > 47) x = 47;
        if (y > 47) y = 47;
        const key = x + ',' + y;
        if (seen[key]) continue;
        seen[key] = 1;
        out.push({x: x, y: y});
    }
    return out;
}

function planWorkTile(input) {
    const towers = (input && input.towers) || [];
    const anchors = (input && input.anchors) || [];
    const hps = (input && input.hps) || 0;
    const margin = input && input.margin > 0 ? input.margin : HPS_MARGIN;
    const cap = hps > 0 ? hps * margin : 0;
    const avoid = (input && input.avoid) || {};
    let best = null;
    let fallback = null;
    for (let i = 0; i < anchors.length; i++) {
        const anchor = anchors[i];
        if (!anchor) continue;
        const key = anchor.x + ',' + anchor.y;
        if (avoid[key]) continue;
        const dmg = footprintDamage(anchor.x, anchor.y, towers);
        const retreat = retreatOf(anchor.x, anchor.y);
        const row = {
            x: anchor.x, y: anchor.y, dmg: dmg, ret: retreat.ret,
            dx: retreat.dx, dy: retreat.dy, dist: retreat.dist,
        };
        if (!fallback || dmg < fallback.dmg || (dmg === fallback.dmg && retreat.dist < fallback.dist)) fallback = row;
        if (cap > 0 && dmg > cap) continue;
        if (!best || dmg < best.dmg || (dmg === best.dmg && retreat.dist < best.dist)) best = row;
    }
    const picked = best || fallback;
    if (!picked) return null;
    return {
        x: picked.x,
        y: picked.y,
        dmg: picked.dmg,
        ret: picked.ret,
        dx: picked.dx,
        dy: picked.dy,
        over: best ? 0 : 1,
        margin: margin,
    };
}

function stepOrder(hot, dist) {
    if (hot) return 'back';
    if (dist > 0) return 'in';
    return 'work';
}

function fizzleBag() {
    if (typeof Memory === 'undefined') return null;
    if (!Memory._siegeFizzle) Memory._siegeFizzle = {};
    return Memory._siegeFizzle;
}

function fizzleOf(dest) {
    const bag = typeof Memory !== 'undefined' && Memory._siegeFizzle;
    return (bag && dest && bag[dest]) || null;
}

function damageFor(dest) {
    if (!dest || typeof Memory === 'undefined' || !Memory.targetRooms) return 0;
    const op = Memory.targetRooms[dest];
    const dmg = op && op.workTile && op.workTile.dmg;
    return dmg > 0 ? dmg : 0;
}

function avoidOf(dest) {
    const row = fizzleOf(dest);
    const out = Object.create(null);
    const tiles = row && row.tiles;
    if (!tiles) return out;
    const parts = String(tiles).split('|');
    for (let i = 0; i < parts.length; i++) if (parts[i]) out[parts[i]] = 1;
    return out;
}

function towerList(room) {
    const list = (room && room.towers) || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const tower = list[i];
        if (!tower || !tower.pos || tower.my) continue;
        let mult = 1;
        const effects = tower.effects;
        if (effects) {
            for (let e = 0; e < effects.length; e++) {
                if (effects[e].effect === PWR_OPERATE_TOWER && effects[e].level
                    && typeof POWER_INFO !== 'undefined' && POWER_INFO[PWR_OPERATE_TOWER]) {
                    mult = 1 + (POWER_INFO[PWR_OPERATE_TOWER].effect[effects[e].level - 1] / 100);
                    break;
                }
            }
        }
        out.push({x: tower.pos.x, y: tower.pos.y, mult: mult});
    }
    return out;
}

function rampartList(room) {
    const list = (room && room.ramparts) || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const rampart = list[i];
        if (!rampart || !rampart.pos || rampart.my) continue;
        out.push({x: rampart.pos.x, y: rampart.pos.y});
    }
    return out;
}

function fingerprint(towers) {
    let fp = '';
    for (let i = 0; i < towers.length; i++) {
        fp += towers[i].x + ',' + towers[i].y + ',' + Math.round((towers[i].mult || 1) * 10) + '|';
    }
    return fp;
}

function publish(dest, tile, hps) {
    if (!dest || !tile || typeof Memory === 'undefined' || !Memory.targetRooms) return;
    const op = Memory.targetRooms[dest];
    if (!op) return;
    op.workTile = {
        x: tile.x, y: tile.y, dmg: tile.dmg, ret: tile.ret,
        dx: tile.dx, dy: tile.dy, over: tile.over || 0,
        margin: tile.margin, hps: hps || 0, fp: tile.fp || '',
    };
    try {
        require('siegeLog').noteTile(dest, op.type, op.workTile);
    } catch (e) { /* log is optional */
    }
}

function remember(dest, hps) {
    if (!dest || typeof Game === 'undefined' || !Game.rooms || !Game.rooms[dest]) return null;
    if (typeof Memory === 'undefined' || !Memory.targetRooms || !Memory.targetRooms[dest]) return null;
    const room = Game.rooms[dest];
    const towers = towerList(room);
    const fp = fingerprint(towers);
    const fails = (fizzleOf(dest) && fizzleOf(dest).n) || 0;
    const margin = marginFor(fails);
    const band = hps > 0 ? Math.round(hps / 200) : 0;
    const cached = Memory.targetRooms[dest].workTile;
    if (cached && cached.fp === fp && cached.margin === margin && (cached.band || 0) === band) return cached;
    const tile = planWorkTile({
        towers: towers,
        anchors: anchorsFromRamparts(rampartList(room)),
        hps: hps,
        margin: margin,
        avoid: avoidOf(dest),
    });
    if (!tile) return cached || null;
    tile.fp = fp;
    tile.band = band;
    publish(dest, tile, hps);
    const stored = Memory.targetRooms[dest].workTile;
    stored.band = band;
    return stored;
}

function noteFizzle(mem, pos) {
    if (!mem) return;
    if (mem.operation !== 'roomDenial' && mem.operation !== 'stronghold') return;
    const dest = mem.destination;
    if (!dest || typeof Memory === 'undefined') return;
    const room = pos && (pos.roomName || pos.room);
    if (room && room !== dest) return;
    const bag = fizzleBag();
    if (!bag) return;
    const row = bag[dest] || (bag[dest] = {n: 0, tiles: ''});
    row.n = Math.min(9, (row.n || 0) + 1);
    const op = Memory.targetRooms && Memory.targetRooms[dest];
    if (op && op.workTile) {
        const key = op.workTile.x + ',' + op.workTile.y;
        if (!row.tiles) row.tiles = key;
        else if (row.tiles.indexOf(key) < 0 && row.tiles.length < 40) row.tiles += '|' + key;
        op.workTile = undefined;
    }
}

module.exports = {
    HPS_MARGIN: HPS_MARGIN,
    towerHit: towerHit,
    footprintDamage: footprintDamage,
    retreatOf: retreatOf,
    marginFor: marginFor,
    anchorsFromRamparts: anchorsFromRamparts,
    planWorkTile: planWorkTile,
    stepOrder: stepOrder,
    damageFor: damageFor,
    remember: remember,
    noteFizzle: noteFizzle,
};
