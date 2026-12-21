/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Shared hauler-walk predicate: is a tile within the hop cap of the storage.
 * planValidate (failHop12) and planExtensions / planGeomExtensions (backfill
 * guard) all answer "within hop N" through this module so they cannot drift.
 * Depends only on planTemplates (no cycle with the planner modules).
 */

const {FASTFILL_HAULER_WALK_MAX} = require('planTemplates');

const DIRS8 = [];
for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
        if (dx || dy) DIRS8.push([dx, dy]);
    }
}

const SOLID = {
    spawn: 1, extension: 1, link: 1, storage: 1, observer: 1, tower: 1,
    powerSpawn: 1, lab: 1, terminal: 1, factory: 1, nuker: 1,
    constructedWall: 1, source: 1, mineral: 1, controller: 1,
};

/** Hauler walk cap (tiles). Single source for every hop-12 check. */
function hopCap() {
    return FASTFILL_HAULER_WALK_MAX || 12;
}

function terrainWall(terrain, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return true;
    if (terrain && typeof terrain.get === 'function') {
        return !!(terrain.get(x, y) & 1);
    }
    const ch = terrain[y * 50 + x];
    if (typeof ch === 'number') return (ch & 1) !== 0;
    return ch === 1 || ch === '1';
}

function tileMap(objects) {
    const m = {};
    for (let i = 0; i < (objects || []).length; i++) {
        const o = objects[i];
        if (!o || o.x == null) continue;
        const k = o.x + ',' + o.y;
        if (!m[k]) m[k] = [];
        m[k].push(o);
    }
    return m;
}

function ownerWalkable(terrain, tiles, x, y, blocked) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return false;
    if (blocked && blocked[x + ',' + y]) return false;
    const list = tiles[x + ',' + y] || [];
    if (terrainWall(terrain, x, y)) {
        for (let i = 0; i < list.length; i++) if (list[i].type === 'road') return true;
        return false;
    }
    for (let i = 0; i < list.length; i++) {
        const t = list[i].type;
        if (SOLID[t]) return false;
    }
    return true;
}

function flood(starts, walk) {
    const dist = Object.create(null);
    const q = [];
    for (let i = 0; i < starts.length; i++) {
        const s = starts[i];
        if (!s || !walk(s.x, s.y)) continue;
        const k = s.x + ',' + s.y;
        if (dist[k] != null) continue;
        dist[k] = 0;
        q.push(s.x, s.y);
    }
    let qi = 0;
    while (qi < q.length) {
        const x = q[qi++];
        const y = q[qi++];
        const d = dist[x + ',' + y];
        for (let i = 0; i < DIRS8.length; i++) {
            const nx = x + DIRS8[i][0];
            const ny = y + DIRS8[i][1];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const nk = nx + ',' + ny;
            if (dist[nk] != null) continue;
            if (!walk(nx, ny)) continue;
            dist[nk] = d + 1;
            q.push(nx, ny);
        }
    }
    return dist;
}

/** The eight tiles around the storage: where the hauler walk starts. */
function storageStarts(storage) {
    const starts = [];
    for (let i = 0; i < DIRS8.length; i++) {
        starts.push({x: storage.x + DIRS8[i][0], y: storage.y + DIRS8[i][1]});
    }
    return starts;
}

/**
 * Walk distance from the storage over owner-walkable tiles.
 * @param {*} terrain
 * @param {{x:number,y:number,type:string}[]} objects  obstacles and roads
 * @param {{x:number,y:number}} storage
 * @returns {Object<string, number>} "x,y" -> hops
 */
function hopDistances(terrain, objects, storage) {
    if (!storage) return Object.create(null);
    const tiles = tileMap(objects);
    const walk = (x, y) => ownerWalkable(terrain, tiles, x, y, null);
    return flood(storageStarts(storage), walk);
}

/**
 * True when the tile, or a tile next to it, is reached within `cap` hops.
 * An extension beside a reached tile still counts: its stand is the hauler's.
 */
function tileWithinHop(dist, x, y, cap) {
    const limit = cap != null ? cap : hopCap();
    let best = dist[x + ',' + y];
    if (best == null) best = Infinity;
    for (let i = 0; i < DIRS8.length; i++) {
        const d = dist[(x + DIRS8[i][0]) + ',' + (y + DIRS8[i][1])];
        if (d != null && d < best) best = d;
    }
    return isFinite(best) && best <= limit;
}

module.exports = {
    hopCap,
    terrainWall,
    tileMap,
    ownerWalkable,
    flood,
    storageStarts,
    hopDistances,
    tileWithinHop,
};
