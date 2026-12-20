/*
 * Pure grid geometry and cost helpers for squadEngine. Moved from
 * squadEngine.js without behavior change. No state, no game API calls
 * (costAt is passed in by the caller).
 */

'use strict';

const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

// Leader at the anchor. Same corners as QUAD_FOLLOWER_OFFSETS.
const MASKS = {
    0: [[0, 0], [0, 1], [1, 0], [1, 1]],
    1: [[0, 0], [0, -1], [-1, 0], [-1, -1]],
    2: [[0, 0], [0, 1], [-1, 0], [-1, 1]],
    3: [[0, 0], [0, -1], [1, 0], [1, -1]],
};
const FILE_MASK = [[0, 0]];

const PLAIN = 1;
const ROAD = 3;
const SWAMP = 5;
const BLOCKED = 255;

function dirFromDelta(dx, dy) {
    if (!dx && !dy) return 0;
    const sx = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const sy = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    for (let d = 1; d <= 8; d++) {
        if (DX[d] === sx && DY[d] === sy) return d;
    }
    return 0;
}

function chebyshev(ax, ay, bx, by) {
    return Math.max(Math.abs(ax - bx), Math.abs(ay - by));
}

function edgeDepth(x, y) {
    if (x == null || y == null) return 99;
    const dx = x < 49 - x ? x : 49 - x;
    const dy = y < 49 - y ? y : 49 - y;
    return dx < dy ? dx : dy;
}

function onEdge(x, y) {
    return x === 0 || x === 49 || y === 0 || y === 49;
}

// Search cost that matches whether a step is allowed. Without allowEdge,
// exit tiles are impassable, so search never returns a step the filter
// would reject. With allowEdge, only the destination slot on the ring
// is walkable — not a path along the exit row.
// Derived grids are memoized per base costAt. Same base grid, same allowEdge,
// same slot returns the same function, so searchPath can memoize its results.
const DERIVED_GRIDS = new WeakMap();
const DERIVED_KEY_EDGE_OFF = 'off';

function inRoomCost(costAt, allowEdge, slot) {
    const base = costAt || null;
    const key = (allowEdge ? 'on' : DERIVED_KEY_EDGE_OFF)
        + ':' + (slot ? slot.x + ',' + slot.y : '-');
    let byKey = base ? DERIVED_GRIDS.get(base) : null;
    if (base && !byKey) {
        byKey = new Map();
        DERIVED_GRIDS.set(base, byKey);
    }
    const known = byKey ? byKey.get(key) : undefined;
    if (known) return known;
    const grid = function (x, y) {
        if (onEdge(x, y) && !(allowEdge && slot && x === slot.x && y === slot.y)) return BLOCKED;
        return costAt ? costAt(x, y) : PLAIN;
    };
    if (byKey) byKey.set(key, grid);
    return grid;
}

function slotStepLegal(nx, ny, slot, costAt, allowEdge) {
    if (nx < 0 || ny < 0 || nx > 49 || ny > 49) return false;
    if (costAt && costAt(nx, ny) >= BLOCKED) return false;
    if (onEdge(nx, ny) && !(allowEdge && slot && nx === slot.x && ny === slot.y)) return false;
    return true;
}

// A step off the tile the creep is standing on. The other room's terrain
// is not this room's wall.
function edgeExitStep(x, y, dir) {
    if (!(dir >= 1 && dir <= 8)) return false;
    if (y === 0 && DY[dir] < 0) return true;
    if (y === 49 && DY[dir] > 0) return true;
    if (x === 0 && DX[dir] < 0) return true;
    if (x === 49 && DX[dir] > 0) return true;
    return false;
}

function roomCoord(name) {
    if (!name || typeof name !== 'string') return null;
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return null;
    const x = m[1] === 'W' ? -Number(m[2]) - 1 : Number(m[2]);
    const y = m[3] === 'N' ? -Number(m[4]) - 1 : Number(m[4]);
    return {x: x, y: y};
}

function exitToward(from, to) {
    const a = roomCoord(from);
    const b = roomCoord(to);
    if (!a || !b || from === to) return null;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    if (!dx && !dy) return null;
    let dir;
    if (Math.abs(dy) >= Math.abs(dx)) dir = dy < 0 ? 1 : 5;
    else dir = dx > 0 ? 3 : 7;
    const tile = dir === 1 ? {x: 25, y: 0}
        : dir === 5 ? {x: 25, y: 49}
        : dir === 3 ? {x: 49, y: 25}
        : {x: 0, y: 25};
    return {dir: dir, x: tile.x, y: tile.y, room: from};
}

function roomNameFrom(x, y) {
    const we = x < 0 ? 'W' + (-x - 1) : 'E' + x;
    const ns = y < 0 ? 'N' + (-y - 1) : 'S' + y;
    return we + ns;
}

function neighborRoom(room, dir) {
    const c = roomCoord(room);
    if (!c || !(dir >= 1 && dir <= 8)) return '';
    let x = c.x;
    let y = c.y;
    if (dir === 1 || dir === 2 || dir === 8) y -= 1;
    if (dir === 4 || dir === 5 || dir === 6) y += 1;
    if (dir === 2 || dir === 3 || dir === 4) x += 1;
    if (dir === 6 || dir === 7 || dir === 8) x -= 1;
    if ((dir === 2 || dir === 4 || dir === 6 || dir === 8)) return '';
    return roomNameFrom(x, y);
}

function maskFor(shape, facing) {
    if (shape === 'file') return FILE_MASK;
    return MASKS[facing] || MASKS[0];
}

// Cost of standing the mask on this anchor. 255 if any tile is blocked
// or off the map. 5 if any tile is swamp. Otherwise 1.
function footprintCost(anchorX, anchorY, mask, costAt) {
    let swamp = false;
    for (let i = 0; i < mask.length; i++) {
        const x = anchorX + mask[i][0];
        const y = anchorY + mask[i][1];
        if (x < 0 || y < 0 || x > 49 || y > 49) return BLOCKED;
        const cost = costAt(x, y);
        if (cost >= BLOCKED) return BLOCKED;
        if (cost >= SWAMP) swamp = true;
    }
    return swamp ? SWAMP : PLAIN;
}

// A step is legal when every mask tile lands in-room and open, or the
// whole mask leaves across the same edge. A corner step is not a step.
function stepCost(anchorX, anchorY, dir, mask, costAt) {
    if (!(dir >= 1 && dir <= 8)) return 0;
    const dx = DX[dir];
    const dy = DY[dir];
    let swamp = false;
    let side = 0;
    for (let i = 0; i < mask.length; i++) {
        const x = anchorX + mask[i][0] + dx;
        const y = anchorY + mask[i][1] + dy;
        const outX = x < 0 || x > 49;
        const outY = y < 0 || y > 49;
        if (outX && outY) return 0;
        if (outX || outY) {
            const edge = outX ? (x < 0 ? 7 : 3) : (y < 0 ? 1 : 5);
            if (side && side !== edge) return 0;
            side = edge;
            continue;
        }
        const cost = costAt(x, y);
        if (cost >= BLOCKED) return 0;
        if (cost >= SWAMP) swamp = true;
    }
    return swamp ? SWAMP : PLAIN;
}

module.exports = {
    DX: DX,
    DY: DY,
    MASKS: MASKS,
    FILE_MASK: FILE_MASK,
    PLAIN: PLAIN,
    ROAD: ROAD,
    SWAMP: SWAMP,
    BLOCKED: BLOCKED,
    dirFromDelta: dirFromDelta,
    chebyshev: chebyshev,
    edgeDepth: edgeDepth,
    onEdge: onEdge,
    inRoomCost: inRoomCost,
    slotStepLegal: slotStepLegal,
    edgeExitStep: edgeExitStep,
    roomCoord: roomCoord,
    exitToward: exitToward,
    roomNameFrom: roomNameFrom,
    neighborRoom: neighborRoom,
    maskFor: maskFor,
    footprintCost: footprintCost,
    stepCost: stepCost,
};
