/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Lab placement primitives (split from planAnchors.js).
 *
 * Mask build, placeable-tile test, lab shape fitting, walk helpers and debug
 * counters. No dependency on planAnchors.js, so planAnchors.js can require this
 * module without a cycle.
 */

const {labTemplate, roomLayoutMode, geomForRoom, stampForRoom} = require('planTemplates');
const {getTowerHubs} = require('planDoc');

function resolveTowerHubs(room) {
    return getTowerHubs(room);
}

const LAB_M_PLACE = 1;
const LAB_M_WALL = 2;
const LAB_M_ROAD = 4;
const LAB_M_SPOT = 8;
const LAB_M_IN = 16;
const LAB_M_SOLID = 32;

function labMaskAt(mask, x, y) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return LAB_M_WALL;
    return mask[y * 50 + x];
}

/**
 * One pass over the room. Bytes are a free-tile mask: the 10-lab shape is a
 * count of placeable offsets, not a flood per candidate.
 */
function buildLabPlaceMask(room, hub) {
    const mask = new Uint8Array(2500);
    const labHere = new Uint8Array(2500);
    const terrain = Game.map.getRoomTerrain(room.name);
    for (let y = 0; y < 50; y++) {
        for (let x = 0; x < 50; x++) {
            if (terrain.get(x, y) & TERRAIN_MASK_WALL) mask[y * 50 + x] = LAB_M_WALL;
        }
    }
    const mark = (x, y, bit) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const i = y * 50 + x;
        if (mask[i] & LAB_M_WALL) return;
        mask[i] |= bit;
    };
    // A road on a wall tile is walkable. The traffic check treats it that way.
    const markRoad = (x, y) => {
        if (x < 0 || x > 49 || y < 0 || y > 49) return;
        const i = y * 50 + x;
        mask[i] |= LAB_M_ROAD;
        if (mask[i] & LAB_M_WALL) return;
        mask[i] |= LAB_M_PLACE;
    };
    const stampLabRoad = new Set();
    if (roomLayoutMode(room) === 'fastfill') {
        const geom = geomForRoom(room);
        const roads = (geom && geom.roads) || [];
        for (let i = 0; i < roads.length; i++) {
            if (roads[i].group !== 'lab') continue;
            stampLabRoad.add((hub.x + roads[i].x) + ',' + (hub.y + roads[i].y));
        }
    }
    const stamp = stampForRoom(room) || [];
    for (let e = 0; e < stamp.length; e++) {
        const entry = stamp[e];
        if (!entry || !entry.pos) continue;
        const road = entry.structureType === STRUCTURE_ROAD;
        for (let p = 0; p < entry.pos.length; p++) {
            const x = hub.x + entry.pos[p].x;
            const y = hub.y + entry.pos[p].y;
            if (road) {
                if (stampLabRoad.has(x + ',' + y)) continue;
                markRoad(x, y);
            } else {
                mark(x, y, LAB_M_SOLID | LAB_M_PLACE);
                if (roomLayoutMode(room) === 'fastfill'
                    && (entry.structureType === STRUCTURE_SPAWN
                        || entry.structureType === STRUCTURE_STORAGE
                        || entry.structureType === STRUCTURE_TERMINAL
                        || entry.structureType === STRUCTURE_FACTORY
                        || entry.structureType === STRUCTURE_NUKER
                        || entry.structureType === STRUCTURE_OBSERVER
                        || entry.structureType === STRUCTURE_POWER_SPAWN
                        || entry.structureType === STRUCTURE_LINK)) {
                    for (let dx = -1; dx <= 1; dx++) {
                        for (let dy = -1; dy <= 1; dy++) {
                            if (!dx && !dy) continue;
                            mark(x + dx, y + dy, LAB_M_PLACE);
                        }
                    }
                }
            }
        }
    }
    const roadPacked = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.roads && room.memory.plan.layers.roads.packed;
    if (roadPacked) {
        for (let i = 0; i < roadPacked.length; i++) {
            const n = roadPacked[i] | 0;
            markRoad(n % 50, Math.floor(n / 50));
        }
    }
    const extPacked = room.memory && room.memory.plan && room.memory.plan.layers
        && room.memory.plan.layers.extensions && room.memory.plan.layers.extensions.packed;
    if (extPacked) {
        for (let i = 0; i < extPacked.length; i++) {
            const n = extPacked[i] | 0;
            mark(n % 50, Math.floor(n / 50), LAB_M_SOLID | LAB_M_PLACE);
        }
    }
    for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) mark(hub.x + dx, hub.y + dy, LAB_M_PLACE);
    }
    const lists = [room.structures, room.constructionSites];
    for (let L = 0; L < lists.length; L++) {
        const list = lists[L] || [];
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            if (!s || !s.pos) continue;
            if (s.structureType === STRUCTURE_RAMPART || s.structureType === STRUCTURE_ROAD) continue;
            if (s.structureType === STRUCTURE_CONTAINER) continue;
            if (s.structureType === STRUCTURE_LAB) {
                labHere[s.pos.y * 50 + s.pos.x] = 1;
                continue;
            }
            mark(s.pos.x, s.pos.y, LAB_M_SOLID | LAB_M_PLACE);
        }
    }
    const towers = resolveTowerHubs(room) || [];
    const builtTowers = room.towers || [];
    for (let i = 0; i < builtTowers.length; i++) {
        const t = builtTowers[i];
        if (t && t.pos) towers.push({x: t.pos.x, y: t.pos.y});
    }
    for (let i = 0; i < towers.length; i++) {
        const t = towers[i];
        if (!t) continue;
        mark(t.x, t.y, LAB_M_SOLID | LAB_M_PLACE);
        // The open neighbor is how a creep reaches the tower. A lab there
        // seals the tower in.
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
                if (!dx && !dy) continue;
                if (labMaskAt(mask, t.x + dx, t.y + dy) & LAB_M_WALL) continue;
                mark(t.x + dx, t.y + dy, LAB_M_PLACE);
            }
        }
    }
    if (room.controller && room.controller.pos) {
        const c = room.controller.pos;
        for (let dx = -3; dx <= 3; dx++) {
            for (let dy = -3; dy <= 3; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) > 3) continue;
                mark(c.x + dx, c.y + dy, LAB_M_PLACE);
            }
        }
    }
    const sources = room.sources || [];
    for (let i = 0; i < sources.length; i++) {
        const s = sources[i] && sources[i].pos;
        if (!s) continue;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) mark(s.x + dx, s.y + dy, LAB_M_PLACE);
        }
    }
    if (room.mineral && room.mineral.pos) {
        const m = room.mineral.pos;
        for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) mark(m.x + dx, m.y + dy, LAB_M_PLACE);
        }
    }
    let spotN = 0;
    const spotXY = [];
    try {
        const spots = require('planGeomRamparts').getPerimeterSpots(room.name) || [];
        spotN = spots.length;
        for (let i = 0; i < spots.length; i++) {
            mark(spots[i].x, spots[i].y, LAB_M_SPOT);
            spotXY.push(spots[i].x, spots[i].y);
        }
    } catch (e) { /* optional */
    }
    // A tile beside a road with only one way through is a choke. A lab there
    // cuts the road.
    for (let y = 1; y <= 48; y++) {
        for (let x = 1; x <= 48; x++) {
            const b = mask[y * 50 + x];
            if (b & (LAB_M_WALL | LAB_M_SOLID)) continue;
            let roads = 0;
            let open = 0;
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    const nb = labMaskAt(mask, x + dx, y + dy);
                    if (nb & LAB_M_ROAD) roads++;
                    if (!(nb & (LAB_M_WALL | LAB_M_SOLID))) open++;
                }
            }
            if (roads && open <= 2) mask[y * 50 + x] |= LAB_M_PLACE;
        }
    }
    if (spotN) {
        // Same closure as the construction checker: flood in from the exits,
        // and stop on the rampart plan. Tiles the flood never reaches are
        // inside. No diagonal exception, so a generated room cannot leak.
        const outside = new Uint8Array(2500);
        const q = [];
        const pushOut = (x, y) => {
            if (x < 0 || x > 49 || y < 0 || y > 49) return;
            const i = y * 50 + x;
            if (outside[i]) return;
            const b = mask[i];
            if (b & (LAB_M_WALL | LAB_M_SPOT)) return;
            outside[i] = 1;
            q.push(x, y);
        };
        for (let i = 0; i < 50; i++) {
            pushOut(i, 0);
            pushOut(i, 49);
            pushOut(0, i);
            pushOut(49, i);
        }
        let qi = 0;
        while (qi < q.length) {
            const x = q[qi++];
            const y = q[qi++];
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    if (!dx && !dy) continue;
                    pushOut(x + dx, y + dy);
                }
            }
        }
        for (let i = 0; i < 2500; i++) {
            if (outside[i]) continue;
            if (mask[i] & (LAB_M_WALL | LAB_M_SPOT)) continue;
            mask[i] |= LAB_M_IN;
        }
    }
    const ctrl = room.controller && room.controller.pos;
    return {
        mask: mask, hasSeal: spotN > 0, labHere: labHere, spotXY: spotXY,
        controller: ctrl ? {x: ctrl.x, y: ctrl.y} : null,
        reserve: room._coreReserve || null,
    };
}

function labTilePlaceable(built, x, y) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const i = y * 50 + x;
    const b = built.mask[i];
    if (b & (LAB_M_WALL | LAB_M_PLACE | LAB_M_SOLID | LAB_M_SPOT)) return false;
    if (!built.hasSeal) return false;
    return (b & LAB_M_IN) !== 0;
}

// Identity, then the other three rotations, then the four mirrors. Chebyshev
// range is preserved, so each one is still one range-2 lab cluster.
const LAB_ROT = [
    [1, 0, 0, 1],
    [0, -1, 1, 0],
    [-1, 0, 0, -1],
    [0, 1, -1, 0],
    [-1, 0, 0, 1],
    [0, 1, 1, 0],
    [1, 0, 0, -1],
    [0, -1, -1, 0],
];
// Tiles inside range 2 of both inputs that the stamp does not use. One of
// these replaces a stamp tile that a road already owns.
const LAB_ALT = [
    [-2, -1], [-2, 0], [-2, 1], [-2, 2],
    [-1, -1], [1, 2],
    [2, -1], [2, 0], [2, 1], [2, 2],
];

function rotLabOff(rot, x, y) {
    const m = LAB_ROT[rot] || LAB_ROT[0];
    return [m[0] * x + m[1] * y, m[2] * x + m[3] * y];
}

function labShapeTiles(built, cx, cy, rot, allowSubstitute) {
    const tiles = [];
    let missing = -1;
    for (let i = 0; i < labTemplate.length; i++) {
        const off = rotLabOff(rot, labTemplate[i].x, labTemplate[i].y);
        const x = cx + off[0];
        const y = cy + off[1];
        if (!labTilePlaceable(built, x, y)) {
            if (!allowSubstitute || missing >= 0) return null;
            missing = tiles.length;
            tiles.push(null);
        } else {
            tiles.push({x: x, y: y});
        }
    }
    if (missing < 0) return tiles;
    for (let a = 0; a < LAB_ALT.length; a++) {
        const off = rotLabOff(rot, LAB_ALT[a][0], LAB_ALT[a][1]);
        const x = cx + off[0];
        const y = cy + off[1];
        if (!labTilePlaceable(built, x, y)) continue;
        let dup = false;
        for (let t = 0; t < tiles.length; t++) {
            if (tiles[t] && tiles[t].x === x && tiles[t].y === y) dup = true;
        }
        if (dup) continue;
        const copy = tiles.slice();
        copy[missing] = {x: x, y: y};
        return copy;
    }
    return null;
}

/**
 * Full rotated and mirrored stamps first, then a stamp with one road tile
 * replaced by another tile in range 2 of both inputs. Order is fixed.
 */
function fitLabAnchor(built, cx, cy) {
    let near = 0;
    for (let dy = -3; dy <= 3; dy++) {
        for (let dx = -3; dx <= 3; dx++) {
            if (labTilePlaceable(built, cx + dx, cy + dy)) near++;
        }
    }
    if (near < labTemplate.length) return null;
    for (let rot = 0; rot < LAB_ROT.length; rot++) {
        const tiles = labShapeTiles(built, cx, cy, rot, false);
        if (tiles) return {tiles: tiles, rot: rot};
    }
    for (let rot = 0; rot < LAB_ROT.length; rot++) {
        const tiles = labShapeTiles(built, cx, cy, rot, true);
        if (tiles) return {tiles: tiles, rot: rot};
    }
    return null;
}

function labJobWalk(built, labAt, x, y) {
    if (x < 0 || x > 49 || y < 0 || y > 49) return false;
    const i = y * 50 + x;
    if (labAt && labAt[i]) return false;
    if (built.labHere && built.labHere[i]) return false;
    const b = built.mask[i];
    if (b & LAB_M_SOLID) return false;
    if ((b & LAB_M_WALL) && !(b & LAB_M_ROAD)) return false;
    return true;
}

function labNear(labAt, x, y) {
    if (!labAt) return false;
    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = x + dx;
            const ny = y + dy;
            if (nx < 0 || nx > 49 || ny < 0 || ny > 49) continue;
            if (labAt[ny * 50 + nx]) return true;
        }
    }
    return false;
}

/**
 * One slice of the lab search. The cursor is the next anchor/rotation to
 * try. A slice stops after a few hundred flood steps so one buildRoom cannot
 * spend the tick inside the proof. none is written only by findLabHub once
 * this returns no chosen and more is not set.
 */
function labFreeCount(built) {
    if (built.freeCount != null) return built.freeCount;
    let n = 0;
    for (let y = 1; y <= 48; y++) {
        for (let x = 1; x <= 48; x++) {
            if (labTilePlaceable(built, x, y)) n++;
        }
    }
    built.freeCount = n;
    return n;
}

function labDbgAdd(room, key) {
    if (!room.memory) room.memory = {};
    const m = room.memory.labDbg || (room.memory.labDbg = {
        free: 0, pairs: 0, short: 0, noStand: 0, choke: 0, ok: 0,
    });
    m[key] = (m[key] || 0) + 1;
    room._labDbg = m;
    return m;
}

function labDbgFlush(room) {
    const d = room._labDbg;
    if (!d || d.logged) return;
    d.logged = 1;
    if (room.memory) {
        room.memory.labDbg = {
            free: d.free, pairs: d.pairs, short: d.short,
            noStand: d.noStand, choke: d.choke, ok: d.ok,
        };
    }
    console.log('[lab] ' + room.name
        + ' free=' + d.free + ' pairs=' + d.pairs
        + ' short=' + d.short + ' noStand=' + d.noStand
        + ' choke=' + d.choke + ' ok=' + d.ok);
}

function labDirectTile(built, x, y, hub, corridor, base) {
    if (x < 1 || x > 48 || y < 1 || y > 48) return false;
    const i = y * 50 + x;
    const b = built.mask[i];
    if (b & (LAB_M_WALL | LAB_M_SOLID | LAB_M_SPOT)) return false;
    if (Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) <= 1) return false;
    if (built.reserve && built.reserve[i]) return false;
    if (built.controller && Math.max(Math.abs(x - built.controller.x), Math.abs(y - built.controller.y)) <= 3) return false;
    if (corridor && corridor[i]) return false;
    if (base) {
        if (x < 2 || x > 47 || y < 2 || y > 47) return false;
        if (Math.max(Math.abs(x - hub.x), Math.abs(y - hub.y)) > 16) return false;
        if (b & (LAB_M_PLACE | LAB_M_ROAD)) return false;
        return true;
    }
    if (b & LAB_M_ROAD) return false;
    return labTilePlaceable(built, x, y);
}

module.exports = {
    LAB_M_PLACE,
    LAB_M_WALL,
    LAB_M_ROAD,
    LAB_M_SPOT,
    LAB_M_IN,
    LAB_M_SOLID,
    labMaskAt,
    buildLabPlaceMask,
    labTilePlaceable,
    fitLabAnchor,
    labJobWalk,
    labNear,
    labFreeCount,
    labDbgAdd,
    labDbgFlush,
    labDirectTile,
};
