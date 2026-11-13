/*
 * One work tile per siege. Outer ramparts, plus a flush 2×2 beside an
 * interior tower or spawn when that footprint walks, are scored once and
 * cached on the op. The quad moves there, dismantles, and steps back along
 * the retreat toward the setup pad when incoming beats heal. A wipe drops
 * that tile and tightens the cap. Memory._siegeOldTank keeps the old
 * cannot-tank freeze.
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

function pushAnchor(out, seen, x, y) {
    if (x < 1 || y < 1 || x > 47 || y > 47) return;
    const key = x + ',' + y;
    if (seen[key]) return;
    seen[key] = 1;
    out.push({x: x, y: y});
}

function isTowerOrSpawn(row) {
    if (!row) return false;
    const kind = row.kind || row.structureType;
    if (kind === 'tower' || kind === 'spawn') return true;
    if (typeof STRUCTURE_TOWER !== 'undefined' && kind === STRUCTURE_TOWER) return true;
    if (typeof STRUCTURE_SPAWN !== 'undefined' && kind === STRUCTURE_SPAWN) return true;
    return false;
}

// 2×2 top-lefts that touch the structure and do not cover its tile.
// `walkable(x, y)` drops a footprint that cannot stand.
function flushAnchors(sx, sy, walkable) {
    const out = [];
    for (let ax = sx - 2; ax <= sx + 1; ax++) {
        for (let ay = sy - 2; ay <= sy + 1; ay++) {
            if (ax < 1 || ay < 1 || ax > 47 || ay > 47) continue;
            if (sx >= ax && sx <= ax + 1 && sy >= ay && sy <= ay + 1) continue;
            let flush = false;
            let open = true;
            for (let t = 0; t < 4; t++) {
                const x = ax + (t & 1);
                const y = ay + (t >> 1);
                const dx = x > sx ? x - sx : sx - x;
                const dy = y > sy ? y - sy : sy - y;
                if ((dx > dy ? dx : dy) <= 1) flush = true;
                if (walkable && !walkable(x, y)) {
                    open = false;
                    break;
                }
            }
            if (flush && open) out.push({x: ax, y: ay});
        }
    }
    return out;
}

function anchorsFromRamparts(ramparts, options) {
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
        pushAnchor(out, seen, x, y);
    }
    const structures = (options && options.structures) || [];
    const walkable = options && options.walkable;
    for (let i = 0; i < structures.length; i++) {
        const structure = structures[i];
        if (!isTowerOrSpawn(structure)) continue;
        // Past the outer rampart ring: a tower or spawn still gets a flush
        // 2×2 where the quad can stand. Border ones are deduped by `seen`.
        const spots = flushAnchors(structure.x, structure.y, walkable);
        for (let s = 0; s < spots.length; s++) pushAnchor(out, seen, spots[s].x, spots[s].y);
    }
    return out;
}

// One tile along the retreat, including the exit (0 or 49). Null means the
// next tile would leave the room: the caller walks to the setup pad instead
// of freezing on the border.
function retreatStep(x, y, tile) {
    const dx = tile && tile.dx ? tile.dx : 0;
    const dy = tile && tile.dy ? tile.dy : 0;
    if (!dx && !dy) return null;
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx > 49 || ny > 49) return null;
    return {x: nx, y: ny};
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

function fingerprint(towers, structures) {
    let fp = '';
    for (let i = 0; i < towers.length; i++) {
        fp += towers[i].x + ',' + towers[i].y + ',' + Math.round((towers[i].mult || 1) * 10) + '|';
    }
    const extra = structures || [];
    for (let i = 0; i < extra.length; i++) {
        fp += (extra[i].kind || '') + extra[i].x + ',' + extra[i].y + '|';
    }
    return fp;
}

function markBlocked(block, x, y) {
    block[x + ',' + y] = 1;
}

function obstacleWalkable(room) {
    if (!room) return null;
    let terrain = null;
    if (typeof room.getTerrain === 'function') terrain = room.getTerrain();
    else if (typeof Game !== 'undefined' && Game.map && room.name) terrain = Game.map.getRoomTerrain(room.name);
    if (!terrain || typeof terrain.get !== 'function') return null;
    const block = Object.create(null);
    const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
    const list = room.structures || [];
    if (list.length) {
        for (let i = 0; i < list.length; i++) {
            const structure = list[i];
            if (!structure || !structure.pos) continue;
            const type = structure.structureType;
            const road = type === 'road' || (typeof STRUCTURE_ROAD !== 'undefined' && type === STRUCTURE_ROAD);
            const container = type === 'container' || (typeof STRUCTURE_CONTAINER !== 'undefined' && type === STRUCTURE_CONTAINER);
            if (road || container) continue;
            const rampart = type === 'rampart' || (typeof STRUCTURE_RAMPART !== 'undefined' && type === STRUCTURE_RAMPART);
            if (rampart && (structure.my || structure.isPublic)) continue;
            markBlocked(block, structure.pos.x, structure.pos.y);
        }
    } else {
        const towers = room.towers || [];
        for (let i = 0; i < towers.length; i++) {
            if (towers[i] && towers[i].pos) markBlocked(block, towers[i].pos.x, towers[i].pos.y);
        }
        const spawns = room.spawns || [];
        for (let i = 0; i < spawns.length; i++) {
            if (spawns[i] && spawns[i].pos) markBlocked(block, spawns[i].pos.x, spawns[i].pos.y);
        }
        const ramparts = room.ramparts || [];
        for (let i = 0; i < ramparts.length; i++) {
            const rampart = ramparts[i];
            if (!rampart || !rampart.pos || rampart.my || rampart.isPublic) continue;
            markBlocked(block, rampart.pos.x, rampart.pos.y);
        }
    }
    return function (x, y) {
        if (x < 1 || x > 48 || y < 1 || y > 48) return false;
        if (terrain.get(x, y) === wall) return false;
        return !block[x + ',' + y];
    };
}

function interiorStructures(room) {
    const out = [];
    const towers = (room && room.towers) || [];
    for (let i = 0; i < towers.length; i++) {
        const tower = towers[i];
        if (!tower || !tower.pos || tower.my) continue;
        out.push({x: tower.pos.x, y: tower.pos.y, kind: 'tower'});
    }
    const spawns = (room && room.spawns) || [];
    for (let i = 0; i < spawns.length; i++) {
        const spawn = spawns[i];
        if (!spawn || !spawn.pos || spawn.my) continue;
        out.push({x: spawn.pos.x, y: spawn.pos.y, kind: 'spawn'});
    }
    return out;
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
    const structures = interiorStructures(room);
    const fp = fingerprint(towers, structures);
    const fails = (fizzleOf(dest) && fizzleOf(dest).n) || 0;
    const margin = marginFor(fails);
    const band = hps > 0 ? Math.round(hps / 200) : 0;
    const cached = Memory.targetRooms[dest].workTile;
    if (cached && cached.fp === fp && cached.margin === margin && (cached.band || 0) === band) return cached;
    const tile = planWorkTile({
        towers: towers,
        anchors: anchorsFromRamparts(rampartList(room), {
            structures: structures,
            walkable: obstacleWalkable(room),
        }),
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
    tileDamage: tileDamage,
    footprintDamage: footprintDamage,
    retreatOf: retreatOf,
    marginFor: marginFor,
    anchorsFromRamparts: anchorsFromRamparts,
    flushAnchors: flushAnchors,
    retreatStep: retreatStep,
    planWorkTile: planWorkTile,
    stepOrder: stepOrder,
    damageFor: damageFor,
    remember: remember,
    noteFizzle: noteFizzle,
};
