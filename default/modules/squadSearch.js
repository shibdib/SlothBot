'use strict';

// Mask-aware A* search for squad footprints. Moved out of squadEngine.js
// as a pure move. Behaviour is unchanged.

let _squadGeometry;
try { _squadGeometry = require('squadGeometry'); } catch (e) {
    try { _squadGeometry = require('./squadGeometry.js'); } catch (e2) { _squadGeometry = require('./squadGeometry'); }
}
const {
    DX, DY, BLOCKED, dirFromDelta, chebyshev, footprintCost, stepCost,
} = _squadGeometry;

function heapPush(h, node) {
    h.push(node);
    let i = h.length - 1;
    while (i > 0) {
        const p = (i - 1) >> 1;
        if (h[p].cost <= h[i].cost) break;
        const tmp = h[p];
        h[p] = h[i];
        h[i] = tmp;
        i = p;
    }
}

function heapPop(h) {
    const top = h[0];
    const last = h.pop();
    if (!h.length || !top) return top;
    h[0] = last;
    let i = 0;
    for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let s = i;
        if (l < h.length && h[l].cost < h[s].cost) s = l;
        if (r < h.length && h[r].cost < h[s].cost) s = r;
        if (s === i) break;
        const tmp = h[s];
        h[s] = h[i];
        h[i] = tmp;
        i = s;
    }
    return top;
}

// Module-level buffers reused by every search. Each call rewrites all 2500
// entries before reading them, so no per-call typed-array allocation is needed.
const SP_DIST = new Uint32Array(2500);
const SP_PARENT = new Int16Array(2500);

// Memo of searchPath results, keyed per cached costAt grid. A new tick builds
// new grids, so the memo is dropped with them.
const SEARCH_MEMO = new WeakMap();

// Grids that came from costFor. Only these may be memoized by searchPath.
const CACHED_COSTS = new WeakSet();

function maskKey(mask) {
    let s = '';
    for (let i = 0; i < mask.length; i++) s += mask[i][0] + ',' + mask[i][1] + ';';
    return s;
}

// Same result as searchPathRaw. Only grids from the per-tick costFor cache are
// memoized. Callers get a copy of path, so the cached entry is never mutated.
function searchPath(start, goal, costAt, mask, range, maxOps) {
    if (!start || !goal || !costAt || !mask || !CACHED_COSTS.has(costAt)) {
        return searchPathRaw(start, goal, costAt, mask, range, maxOps);
    }
    let memo = SEARCH_MEMO.get(costAt);
    if (!memo) {
        memo = new Map();
        SEARCH_MEMO.set(costAt, memo);
    }
    const key = start.x + ',' + start.y + '>' + goal.x + ',' + goal.y
        + '|' + maskKey(mask) + '|' + range + '|' + maxOps;
    let hit = memo.get(key);
    if (!hit) {
        hit = searchPathRaw(start, goal, costAt, mask, range, maxOps);
        memo.set(key, hit);
    }
    return {dir: hit.dir, path: hit.path.slice(), incomplete: hit.incomplete, cost: hit.cost};
}

// First step of a mask path. incomplete when the goal is not reached.
function searchPathRaw(start, goal, costAt, mask, range, maxOps) {
    const out = {dir: 0, path: [], incomplete: true, cost: 0};
    if (!start || !goal || !costAt) return out;
    const limit = range > 0 ? range : 0;
    const goalOpen = footprintCost(goal.x, goal.y, mask, costAt) < BLOCKED;
    if (chebyshev(start.x, start.y, goal.x, goal.y) <= limit && footprintCost(start.x, start.y, mask, costAt) < BLOCKED) {
        out.incomplete = false;
        out.path = [{x: start.x, y: start.y}];
        return out;
    }
    const dist = SP_DIST;
    const parent = SP_PARENT;
    for (let i = 0; i < 2500; i++) {
        dist[i] = 0xffffffff;
        parent[i] = -1;
    }
    const startKey = start.y * 50 + start.x;
    dist[startKey] = 0;
    parent[startKey] = startKey;
    const open = [];
    heapPush(open, {cost: chebyshev(start.x, start.y, goal.x, goal.y), g: 0, x: start.x, y: start.y});
    const cap = maxOps > 0 ? maxOps : 2000;
    let ops = 0;
    let found = -1;
    while (open.length && ops < cap) {
        const node = heapPop(open);
        if (!node) break;
        const key = node.y * 50 + node.x;
        if (node.g !== dist[key]) continue;
        ops++;
        if (chebyshev(node.x, node.y, goal.x, goal.y) <= limit) {
            found = key;
            break;
        }
        for (let d = 1; d <= 8; d++) {
            const nx = node.x + DX[d];
            const ny = node.y + DY[d];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            const step = stepCost(node.x, node.y, d, mask, costAt);
            if (!step) continue;
            const nk = ny * 50 + nx;
            const next = node.g + step;
            if (next >= dist[nk]) continue;
            dist[nk] = next;
            parent[nk] = key;
            const estimate = next + chebyshev(nx, ny, goal.x, goal.y);
            heapPush(open, {cost: estimate, g: next, x: nx, y: ny});
        }
    }
    if (found < 0) {
        // No full path. Take the closest tile the mask can actually stand
        // on, which is range 1 of an exit the footprint cannot occupy, or
        // the last open step before a choke. The caller files only when
        // even that first step does not fit.
        let best = -1;
        let bestD = chebyshev(start.x, start.y, goal.x, goal.y);
        for (let i = 0; i < 2500; i++) {
            if (parent[i] < 0 || dist[i] === 0xffffffff) continue;
            const x = i % 50;
            const y = (i / 50) | 0;
            const d = chebyshev(x, y, goal.x, goal.y);
            if (d < bestD) {
                bestD = d;
                best = i;
            }
        }
        if (best >= 0) found = best;
    }
    if (found < 0) return out;
    // The whole parent chain. A 64-tile cap made path[1] a tile far down a
    // long route, and the sign of that delta was issued as the next step.
    const chain = [];
    let cursor = found;
    while (cursor >= 0 && cursor !== startKey && chain.length < 2500) {
        chain.push(cursor);
        const prev = parent[cursor];
        if (prev === cursor) break;
        cursor = prev;
    }
    const path = [{x: start.x, y: start.y}];
    for (let i = chain.length - 1; i >= 0; i--) {
        const key = chain[i];
        path.push({x: key % 50, y: (key / 50) | 0});
    }
    out.path = path;
    const end = path[path.length - 1];
    const reached = chebyshev(end.x, end.y, goal.x, goal.y) <= Math.max(limit, goalOpen ? 0 : 1);
    out.incomplete = !reached;
    out.cost = dist[found] === 0xffffffff ? 0 : dist[found];
    // A path that stops short of the goal is not a step. Callers file
    // instead of treating the closest standable tile as the destination.
    // A step is only the tile next to the start.
    if (!out.incomplete && path.length > 1
        && Math.max(Math.abs(path[1].x - start.x), Math.abs(path[1].y - start.y)) === 1) {
        out.dir = dirFromDelta(path[1].x - start.x, path[1].y - start.y);
    }
    return out;
}

module.exports = {
    searchPath: searchPath,
    CACHED_COSTS: CACHED_COSTS,
};
