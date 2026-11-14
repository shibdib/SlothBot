/*
 * One work tile per siege. Outer ramparts, plus a flush 2×2 beside an
 * interior tower or spawn when that footprint walks, are scored once and
 * cached on the op. The quad moves there, dismantles, and steps back along
 * the retreat toward the setup pad when incoming beats heal. A wipe drops
 * that tile and tightens the cap. Memory._siegeOldTank keeps the old
 * cannot-tank freeze.
 *
 * In the destination the quad also sticks to one structure that has a flush
 * 2×2 (soft terminal, exposed tower, spawn, then anything else). That
 * structure's tile becomes the work tile until it dies, a fizzle clears it,
 * or the tile stays hotter than heal for RETARGET_COOLDOWN ticks.
 */

'use strict';

const HPS_MARGIN = 0.8;
// A rampart at or under this is soft (terminal) or exposed (tower).
const SOFT_HITS = 200000;
// Ticks a sticky tile may stay over heal before the quad picks another structure.
const RETARGET_COOLDOWN = 10;

let stickMemo = {tick: -1, dest: '', tile: null};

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

// A defender model may replace the raw dump. A missing or NaN answer falls
// back to every tower hitting the hottest corner.
function anchorDamage(x, y, towers, incoming) {
    if (typeof incoming === 'function') {
        const dmg = incoming(x, y);
        if (dmg != null && dmg === dmg) return dmg;
    }
    return footprintDamage(x, y, towers);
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
        const dmg = anchorDamage(anchor.x, anchor.y, towers, input && input.incoming);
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

// Heal this dump, not n×600, once a work tile is planned. The step-back
// margin starts at 0.8 and tightens after each recorded fizzle, so the
// heal target grows (floor 2× at margin 0.5).
function healTarget(dest) {
    const dmg = damageFor(dest);
    if (!(dmg > 0)) return 0;
    const fails = (fizzleOf(dest) && fizzleOf(dest).n) || 0;
    const margin = marginFor(fails);
    if (!(margin > 0)) return dmg;
    return Math.ceil(dmg / margin);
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

function structureKind(type) {
    if (type === 'terminal' || type === 'tower' || type === 'spawn' || type === 'extension'
        || type === 'storage' || type === 'link' || type === 'lab' || type === 'nuker'
        || type === 'factory' || type === 'observer' || type === 'powerSpawn'
        || type === 'invaderCore') return type;
    return '';
}

// Soft terminal, then any tower (even under a fat rampart), then spawn.
// A covered tower used to share a band with extensions, so the squad
// chewed the nearest wall and never reached the tower or the spawn.
function structureBand(row) {
    const kind = row && (row.kind || structureKind(row.structureType));
    const cover = row && row.rampartHits > 0 ? row.rampartHits : 0;
    const soft = cover <= SOFT_HITS;
    if (kind === 'terminal' && soft) return 0;
    if (kind === 'tower') return 1;
    if (kind === 'spawn' || kind === 'invaderCore') return 2;
    return 3;
}

function chebyshev(ax, ay, bx, by) {
    const dx = ax > bx ? ax - bx : bx - ax;
    const dy = ay > by ? ay - by : by - ay;
    return dx > dy ? dx : dy;
}

function rampartCover(room) {
    const cover = Object.create(null);
    const add = (rampart) => {
        if (!rampart || !rampart.pos || rampart.my || rampart.isPublic) return;
        const owner = rampart.owner && rampart.owner.username;
        if (owner && typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner)) return;
        cover[rampart.pos.x + ',' + rampart.pos.y] = rampart.hits || 0;
    };
    const ramparts = (room && room.ramparts) || [];
    for (let i = 0; i < ramparts.length; i++) add(ramparts[i]);
    if (!ramparts.length) {
        const list = (room && room.structures) || [];
        const rampart = typeof STRUCTURE_RAMPART !== 'undefined' ? STRUCTURE_RAMPART : 'rampart';
        for (let i = 0; i < list.length; i++) {
            const structure = list[i];
            if (structure && (structure.structureType === rampart || structure.structureType === 'rampart')) add(structure);
        }
    }
    return cover;
}

function combatStructures(room) {
    const cover = rampartCover(room);
    let list = room && room.hostileStructures;
    if (!list || !list.length) list = (room && room.structures) || [];
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const structure = list[i];
        if (!structure || !structure.pos || structure.my || !structure.id) continue;
        const owner = structure.owner && structure.owner.username;
        if (owner && typeof FRIENDLIES !== 'undefined' && FRIENDLIES.includes(owner)) continue;
        const kind = structure.kind || structureKind(structure.structureType);
        if (!kind || kind === 'rampart') continue;
        const key = structure.pos.x + ',' + structure.pos.y;
        out.push({
            id: structure.id,
            x: structure.pos.x,
            y: structure.pos.y,
            kind: kind,
            hits: structure.hits || 0,
            rampartHits: cover[key] || structure.rampartHits || 0,
        });
    }
    return out;
}

// Best flush 2×2 per structure. A structure with no open side is omitted.
// `avoid` drops a fizzled side so another side of the same structure can win.
function rankFlushTargets(structures, walkable, towers, from, avoid, extra) {
    const out = [];
    const list = structures || [];
    const skip = avoid || {};
    const incoming = extra && extra.incoming;
    const repairAt = extra && extra.repairAt;
    const dps = extra && extra.dps > 0 ? extra.dps : 0;
    for (let i = 0; i < list.length; i++) {
        const structure = list[i];
        if (!structure || structure.x == null || !structure.id) continue;
        const anchors = flushAnchors(structure.x, structure.y, walkable);
        let best = null;
        for (let a = 0; a < anchors.length; a++) {
            const anchor = anchors[a];
            if (skip[anchor.x + ',' + anchor.y]) continue;
            const dmg = anchorDamage(anchor.x, anchor.y, towers, incoming);
            const retreat = retreatOf(anchor.x, anchor.y);
            if (!best || dmg < best.dmg || (dmg === best.dmg && retreat.dist < best.dist)) {
                best = {
                    x: anchor.x, y: anchor.y, dmg: dmg, ret: retreat.ret,
                    dx: retreat.dx, dy: retreat.dy, dist: retreat.dist,
                };
            }
        }
        if (!best) continue;
        let dist = 0;
        if (from && from.x != null) dist = chebyshev(from.x, from.y, structure.x, structure.y);
        out.push({
            id: structure.id,
            x: structure.x,
            y: structure.y,
            kind: structure.kind,
            hits: structure.hits || 0,
            rampartHits: structure.rampartHits || 0,
            dist: dist,
            tx: best.x,
            ty: best.y,
            dmg: best.dmg,
            ret: best.ret,
            dx: best.dx,
            dy: best.dy,
            band: structureBand(structure),
        });
        if (repairAt && dps > 0 && repairAt(structure.x, structure.y) >= dps) {
            out[out.length - 1].band += 5;
        }
    }
    out.sort(function (a, b) {
        if (a.band !== b.band) return a.band - b.band;
        if (a.rampartHits !== b.rampartHits) return a.rampartHits - b.rampartHits;
        if (a.dist !== b.dist) return a.dist - b.dist;
        return a.hits - b.hits;
    });
    return out;
}

// 'drop' when the same tile has been over heal for the cooldown. A missing
// incoming leaves the timer alone so a spawn-time refresh cannot retarget.
function hotOf(prev, state) {
    if (!state || typeof state.incoming !== 'number') return (prev && prev.hot) || 0;
    const margin = state.margin > 0 ? state.margin : HPS_MARGIN;
    const heal = state.heal || 0;
    const cap = heal > 0 ? heal * margin : 0;
    const hotNow = cap > 0 && state.incoming > cap;
    if (!hotNow) return 0;
    const since = prev && prev.hot ? prev.hot : (state.now || 0);
    if (prev && prev.hot && (state.now || 0) - prev.hot >= RETARGET_COOLDOWN) return 'drop';
    return since;
}

// Keep `prev` while it still has a flush side. A hot tile is held until the
// cooldown elapses, then the next ranked structure is taken.
function chooseStick(prev, ranked, state) {
    const list = ranked || [];
    let held = null;
    for (let i = 0; i < list.length; i++) {
        if (prev && list[i] && list[i].id === prev.id) held = list[i];
    }
    if (held) {
        const tileOk = !state || state.prevTileOk !== false;
        const tx = tileOk && prev.tx != null ? prev.tx : held.tx;
        const ty = tileOk && prev.ty != null ? prev.ty : held.ty;
        const same = prev.tx === tx && prev.ty === ty;
        const hot = hotOf(same ? prev : {hot: 0}, state);
        if (hot !== 'drop') {
            return {id: held.id, x: held.x, y: held.y, tx: tx, ty: ty, hot: hot || 0};
        }
    }
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row || (held && row.id === held.id)) continue;
        return {id: row.id, x: row.x, y: row.y, tx: row.tx, ty: row.ty, hot: 0};
    }
    return null;
}

function tileStillFlush(x, y, tx, ty, walkable, avoid) {
    if (tx == null || ty == null) return false;
    if (avoid && avoid[tx + ',' + ty]) return false;
    const anchors = flushAnchors(x, y, walkable);
    for (let i = 0; i < anchors.length; i++) {
        if (anchors[i].x === tx && anchors[i].y === ty) return true;
    }
    return false;
}

function incomingOn(tile, towers, ctx) {
    if (!tile || tile.tx == null) return null;
    if (ctx && typeof ctx.incoming === 'number') return ctx.incoming;
    const towersDmg = (ctx && typeof ctx.tileIncoming === 'function')
        ? anchorDamage(tile.tx, tile.ty, towers, ctx.tileIncoming)
        : footprintDamage(tile.tx, tile.ty, towers);
    if (ctx && typeof ctx.creepDamage === 'function') {
        return towersDmg + (ctx.creepDamage(tile.tx, tile.ty) || 0);
    }
    return null;
}

function modelStamp(dest) {
    try {
        const dm = require('defenderModel');
        const model = dm.forRoom(dest);
        if (!dm.ready(model)) return '';
        return '|m' + (dm.focusMode(model) || '') + Math.round((model.ss || 100) / 20);
    } catch (e) {
        return '';
    }
}

function modelHooks(dest, towers) {
    try {
        const dm = require('defenderModel');
        const model = dm.forRoom(dest);
        if (!dm.ready(model)) return {};
        return {
            incoming: function (x, y) { return dm.footprintIncoming(model, x, y, towers); },
            repairAt: function (x, y) { return dm.repairAt(model, x, y); },
        };
    } catch (e) {
        return {};
    }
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

function engageStick(dest, hps, ctx) {
    const op = Memory.targetRooms[dest];
    const room = Game.rooms[dest];
    const towers = towerList(room);
    const walkable = obstacleWalkable(room);
    const avoid = avoidOf(dest);
    const structures = combatStructures(room);
    const from = ctx && ctx.fromX != null ? {x: ctx.fromX, y: ctx.fromY} : null;
    const hooks = modelHooks(dest, towers);
    const ranked = rankFlushTargets(structures, walkable, towers, from, avoid, {
        incoming: hooks.incoming,
        repairAt: hooks.repairAt,
        dps: ctx && ctx.dps,
    });
    const prev = op.stick;
    let prevTileOk = false;
    if (prev && prev.id) {
        for (let i = 0; i < ranked.length; i++) {
            if (ranked[i].id !== prev.id) continue;
            prevTileOk = tileStillFlush(ranked[i].x, ranked[i].y, prev.tx, prev.ty, walkable, avoid);
            break;
        }
    }
    const fails = (fizzleOf(dest) && fizzleOf(dest).n) || 0;
    const margin = marginFor(fails);
    const probe = prevTileOk ? prev : (prev ? {tx: null, ty: null, hot: 0} : null);
    let incoming = null;
    if (prev && prev.id) {
        const row = probe && probe.tx != null ? probe : null;
        let tile = row;
        if (!tile) {
            for (let i = 0; i < ranked.length; i++) {
                if (ranked[i].id === prev.id) tile = {tx: ranked[i].tx, ty: ranked[i].ty};
            }
        }
        incoming = incomingOn(tile, towers, ctx ? {
            incoming: ctx.incoming,
            creepDamage: ctx.creepDamage,
            tileIncoming: hooks.incoming,
        } : null);
    }
    const choice = chooseStick(prev, ranked, {
        prevTileOk: prevTileOk,
        incoming: incoming,
        heal: hps || 0,
        margin: margin,
        now: Game.time,
    });
    if (!choice) {
        if (op.stick) op.stick = undefined;
        return null;
    }
    const retreat = retreatOf(choice.tx, choice.ty);
    const dmg = anchorDamage(choice.tx, choice.ty, towers, hooks.incoming);
    const cap = hps > 0 ? hps * margin : 0;
    op.stick = {
        id: choice.id, x: choice.x, y: choice.y,
        tx: choice.tx, ty: choice.ty, hot: choice.hot || 0,
    };
    const tile = {
        x: choice.tx,
        y: choice.ty,
        dmg: dmg,
        ret: retreat.ret,
        dx: retreat.dx,
        dy: retreat.dy,
        over: cap > 0 && dmg > cap ? 1 : 0,
        margin: margin,
        fp: fingerprint(towers, structures) + '|k' + choice.id + modelStamp(dest),
        band: hps > 0 ? Math.round(hps / 200) : 0,
    };
    publish(dest, tile, hps);
    const stored = op.workTile;
    if (stored) stored.band = tile.band;
    return stored;
}

function remember(dest, hps, ctx) {
    if (!dest || typeof Game === 'undefined' || !Game.rooms || !Game.rooms[dest]) return null;
    if (typeof Memory === 'undefined' || !Memory.targetRooms || !Memory.targetRooms[dest]) return null;
    const op = Memory.targetRooms[dest];
    const engage = ctx && ctx.engage;
    if (engage || (op.stick && op.stick.id)) {
        if (stickMemo.tick === Game.time && stickMemo.dest === dest && stickMemo.tile) return stickMemo.tile;
        const stuck = engageStick(dest, hps, ctx || {});
        if (stuck) {
            stickMemo = {tick: Game.time, dest: dest, tile: stuck};
            return stuck;
        }
        stickMemo = {tick: -1, dest: '', tile: null};
    }
    const room = Game.rooms[dest];
    const towers = towerList(room);
    const structures = interiorStructures(room);
    const fp = fingerprint(towers, structures) + modelStamp(dest);
    const fails = (fizzleOf(dest) && fizzleOf(dest).n) || 0;
    const margin = marginFor(fails);
    const band = hps > 0 ? Math.round(hps / 200) : 0;
    const cached = op.workTile;
    if (cached && cached.fp === fp && cached.margin === margin && (cached.band || 0) === band) return cached;
    const hooks = modelHooks(dest, towers);
    const tile = planWorkTile({
        towers: towers,
        anchors: anchorsFromRamparts(rampartList(room), {
            structures: structures,
            walkable: obstacleWalkable(room),
        }),
        hps: hps,
        margin: margin,
        avoid: avoidOf(dest),
        incoming: hooks.incoming,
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
    if (op && op.stick) op.stick = undefined;
    if (op && op.workTile) {
        const key = op.workTile.x + ',' + op.workTile.y;
        if (!row.tiles) row.tiles = key;
        else if (row.tiles.indexOf(key) < 0 && row.tiles.length < 40) row.tiles += '|' + key;
        op.workTile = undefined;
    }
    stickMemo = {tick: -1, dest: '', tile: null};
}

module.exports = {
    HPS_MARGIN: HPS_MARGIN,
    SOFT_HITS: SOFT_HITS,
    RETARGET_COOLDOWN: RETARGET_COOLDOWN,
    towerHit: towerHit,
    tileDamage: tileDamage,
    footprintDamage: footprintDamage,
    retreatOf: retreatOf,
    marginFor: marginFor,
    anchorsFromRamparts: anchorsFromRamparts,
    flushAnchors: flushAnchors,
    retreatStep: retreatStep,
    planWorkTile: planWorkTile,
    structureBand: structureBand,
    rankFlushTargets: rankFlushTargets,
    chooseStick: chooseStick,
    stepOrder: stepOrder,
    damageFor: damageFor,
    healTarget: healTarget,
    remember: remember,
    noteFizzle: noteFizzle,
};
