/*
 * One movement owner for a grouped squad. The leader calls run() once
 * per tick. Every member gets one move() or none. Followers do not path.
 *
 * Phases live on leader.memory.sq and change on an explicit reason.
 * A 2x2 mask paths as one footprint. A step that does not fit drops the
 * mask and the squad snakes until a 2x2 step has fit for two ticks.
 *
 * Move model: world facts (rooms, door band, live fatigue, swamp landing)
 * are read once. squadMoveMode classifies from those facts and returns a
 * mode. Each mode writes every body's intent once. Formed bodies all step
 * toward the target square or all hold. A body not on that square paths
 * toward its slot — including across an exit — and is never rewritten
 * inland off a door it still needs. Exit crossing is the same model with
 * the next square one step through the door. Any tired member holds the
 * whole 2x2 so the square stays a square.
 *
 * Invariants (not intent rules — cost grids, traffic, issue time):
 *   ownPass  — shove-able own creeps are passable on the target-square grid
 *   yieldTiles / shoveOff — own creeps step off a landing; shove onto
 *              passable tiles only
 *   one engine intent per body
 *   _movedThisTick / engineIssueBlocked — at most one move() per body per
 *              tick; a prior hold/reform does not cancel the issued step
 *   searchPath uses the same legality as the later step filter (without
 *              allowEdge, exit tiles are impassable in the search itself)
 */

'use strict';

let _squadHeal;
try { _squadHeal = require('squadHeal'); } catch (e) {
    try { _squadHeal = require('./squadHeal.js'); } catch (e2) { _squadHeal = require('./squadHeal'); }
}
const {squadHealAction, squadHealOutput} = _squadHeal;

let _siegeSquad;
try { _siegeSquad = require('siegeSquad'); } catch (e) {
    try { _siegeSquad = require('./siegeSquad.js'); } catch (e2) { _siegeSquad = require('./siegeSquad'); }
}

let _squadGeometry;
try { _squadGeometry = require('squadGeometry'); } catch (e) {
    try { _squadGeometry = require('./squadGeometry.js'); } catch (e2) { _squadGeometry = require('./squadGeometry'); }
}
const {
    DX, DY, MASKS, FILE_MASK, PLAIN, ROAD, SWAMP, BLOCKED,
    dirFromDelta, chebyshev, edgeDepth, onEdge, inRoomCost, slotStepLegal,
    edgeExitStep, roomCoord, exitToward, roomNameFrom, neighborRoom, maskFor,
    footprintCost, stepCost,
} = _squadGeometry;
const FAR_BLOCK_TICKS = 10;
const STRAGGLER_TICKS = 40;
const REFORM_TICKS = 15;
const LATCH_TICKS = 2;

const heap = {
    plans: Object.create(null),
    paths: Object.create(null),
    tiles: Object.create(null),
};

function resetHeap() {
    heap.plans = Object.create(null);
    heap.holdRun = Object.create(null);
    heap.paths = Object.create(null);
    heap.tiles = Object.create(null);
}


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

// Masks are constant arrays or short-lived per-call arrays. Key strings are
// cached per array identity so the same mask is not re-stringified each search.
const MASK_KEYS = new WeakMap();

function maskKey(mask) {
    const known = MASK_KEYS.get(mask);
    if (known !== undefined) return known;
    let s = '';
    for (let i = 0; i < mask.length; i++) s += mask[i][0] + ',' + mask[i][1] + ';';
    MASK_KEYS.set(mask, s);
    return s;
}

// Same result as searchPathRaw. Only grids from the per-tick costFor cache are
// memoized. Callers get a copy of path, so the cached entry is never mutated.
function searchPath(start, goal, costAt, mask, range, maxOps) {
    if (!start || !goal || !costAt || !mask || !isCacheableGrid(costAt)) {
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
    dist.fill(0xffffffff);
    parent.fill(-1);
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

function isSquare(members) {
    if (!members || members.length !== 4) return false;
    const room = members[0].room;
    let minX = 49;
    let minY = 49;
    let maxX = 0;
    let maxY = 0;
    const seen = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m || m.room !== room) return false;
        if (seen[m.x + ',' + m.y]) return false;
        seen[m.x + ',' + m.y] = 1;
        if (m.x < minX) minX = m.x;
        if (m.y < minY) minY = m.y;
        if (m.x > maxX) maxX = m.x;
        if (m.y > maxY) maxY = m.y;
    }
    return (maxX - minX) === 1 && (maxY - minY) === 1;
}

// One transition. The previous phase is sticky until a row in the design matches.
function stepPhase(sq, facts, time) {
    const prev = (sq && sq.phase) || 'assemble';
    const since = sq && sq.since != null ? sq.since : time;
    const age = time - since;
    const f = facts || {};
    let shape = f.duo ? 'file' : ((sq && sq.shape) || 'pack');
    let next = prev;
    let why = (sq && sq.why) || '';

    if (f.choke) shape = 'file';
    if (!f.duo && shape === 'file' && (f.fittingTicks || 0) >= LATCH_TICKS && !f.onEdge && !f.split) {
        shape = 'pack';
    }
    if (f.reformTimeout) shape = 'file';

    const latched = !!(f.retreating || f.latch);
    if (!f.committed && !latched) {
        next = 'assemble';
        why = 'form';
    } else if (f.pullback || f.intentPull) {
        // Even on the exit ring, and even while split. Exit-cross is what
        // walked a pullback out of the combat room.
        next = 'retreat';
        why = 'pullback';
    } else if (latched) {
        // In the staging room the squad regroups, including while it is
        // still one tile off the door. Travel does not resume from here.
        if (f.inSafe && !f.split) {
            next = 'regroup';
            why = (f.safeDepth || 0) >= 2 && !f.onEdge ? 'staging' : 'inland';
        } else if (f.onEdge || f.split || f.nearExit) {
            next = 'exit-cross';
            why = 'retreat-exit';
        } else {
            next = 'retreat';
            why = 'latched';
        }
    } else if (f.square === false && !f.duo && !f.choke && !f.onEdge && !f.split && !f.inSafe) {
        // Unformed, including beside a door: assemble before engage, travel, or the exit.
        // A retreat is not this. Reforming beside the home door walks the square
        // along the edge, away from the exit.
        next = 'reform';
        why = 'pack';
    } else if (f.reformGaveUp && !f.inDest && !f.inSafe) {
        next = 'travel';
        why = 'reform-timeout';
        shape = 'file';
    } else if (f.nearGoalEdge && !f.inDest && !f.inSafe) {
        // Shallow tiles on the exit the squad is leaving through are not an
        // arrival. Reforming here walks the anchor back into the room.
        if (f.onEdge || f.nearExit || f.split) {
            next = 'exit-cross';
            why = 'crossing';
        } else {
            next = 'travel';
            why = 'route';
        }
    } else if (f.inDest && f.inRange && !f.onEdge) {
        // In dest and already in ranged range of the combat goal: shoot in
        // place. Reforming here parks a 2x2 on the spawn tile and loops
        // travel/reform-timeout (lowtower-0-def, dealt=0 after t1110).
        next = 'engage';
        why = 'in-range';
    } else if (f.inDest && f.square && !f.onEdge) {
        // Any 2×2 is formed, whichever body sits on which corner.
        next = 'engage';
        why = 'in-dest';
    } else if (f.inDest && (f.onEdge || !f.square)) {
        // Roll-in at the dest edge is one crossing, not reform/enter every
        // tick. Bodies still on y=49 (or a mate still in the near room)
        // stay on exit-cross until the arrival ring is clear.
        if (f.onEdge && (f.anyOutsideDest || prev === 'exit-cross')) {
            next = 'exit-cross';
            why = 'roll-in';
        } else {
            next = 'reform';
            why = 'inland';
        }
    } else if (f.anyInsideDest && f.anyOutsideDest) {
        next = 'exit-cross';
        why = 'door-hold';
    } else if (f.inDest && (f.edgeDepth || 0) >= 3 && !f.onEdge) {
        if (prev === 'reform' && (f.squareTicks || 0) < LATCH_TICKS && age < REFORM_TICKS) {
            next = 'reform';
            why = 'square';
        } else if (prev === 'exit-cross' || prev === 'reform') {
            if ((f.squareTicks || 0) >= LATCH_TICKS) {
                next = 'travel';
                why = 'square-held';
            } else if (age >= REFORM_TICKS) {
                next = 'travel';
                why = 'reform-timeout';
                shape = 'file';
            } else {
                next = 'reform';
                why = 'square';
            }
        } else {
            next = 'engage';
            why = 'in-dest';
        }
    } else if (f.split || f.onEdge || f.nearExit) {
        const ashore = !f.split && !f.onEdge && (f.edgeDepth || 0) >= 1 && prev === 'exit-cross';
        const waited = (f.crossAge || 0) >= STRAGGLER_TICKS && (f.majorityAcross || (f.edgeDepth || 0) >= 1);
        if ((ashore || waited) && !f.onEdge) {
            next = 'reform';
            why = waited && f.split ? 'straggler' : 'ashore';
        } else {
            next = 'exit-cross';
            why = 'crossing';
        }
    } else if (prev === 'exit-cross' || prev === 'reform') {
        if ((f.squareTicks || 0) >= LATCH_TICKS) {
            next = 'travel';
            why = 'square-held';
        } else if (age >= REFORM_TICKS) {
            next = 'travel';
            why = 'reform-timeout';
            shape = 'file';
        } else {
            next = 'reform';
            why = 'square';
        }
    } else if (prev === 'regroup' || prev === 'assemble') {
        next = 'travel';
        why = prev === 'regroup' ? 'latch-clear' : 'committed';
    } else {
        next = 'travel';
        why = f.choke ? 'choke' : 'route';
    }

    if (f.choke && (next === 'travel' || next === 'reform')) why = 'choke';
    if (f.duo) shape = 'file';
    // Low-tower transit is explicit and sticky inside plan(), not just a
    // post-hoc phase rewrite in run(): while held, a transient cover or
    // tower reread must not flip the quad to retreat/pullback or park it
    // in regroup/engage on the door band. It stays on the crossing route
    // (exit-cross), travelling as a square, or reforming inland until
    // siegeLowTower releases it or the sweep confirms sustained failure.
    if (f.transit && (next === 'retreat' || next === 'regroup' || next === 'engage' || next === 'assemble' || next === 'travel')) {
        if (f.split || f.onEdge || f.nearExit) next = 'exit-cross';
        else if (f.inDest && (f.edgeDepth || 0) < 3) next = 'reform';
        else if (f.square && f.footprintClear !== false) next = 'travel';
        else next = 'reform';
        why = 'lowtower-transit';
    }

    const changed = next !== prev;
    return {
        phase: next,
        why: why,
        shape: shape,
        since: changed ? time : since,
        changed: changed,
        from: prev,
    };
}

function outwardDir(x, y) {
    if (y === 0) return 1;
    if (y === 49) return 5;
    if (x === 0) return 7;
    if (x === 49) return 3;
    return 0;
}

// Committed dest combat never ends the tick on an exit tile. Screeps
// auto-transfers a body that stands on y=49 / y=0 even with dir 0, which
// bounced the rear pair back into W0N3 (lowtower-1-def / stage4 oscillate).
// Blocking dir 5 is not enough: they must step inland off the exit.
function keepInDest(intents, members, dest, retreating, leaveDir, pullback) {
    if (!dest || !intents) return intents;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const step = intents[m.name];
        const dir = step && step.dir || 0;
        if (m.room === dest && onEdge(m.x, m.y)) {
            if (retreating) continue;
            const nx = dir ? m.x + DX[dir] : m.x;
            const ny = dir ? m.y + DY[dir] : m.y;
            const offExit = !!(dir && !edgeExitStep(m.x, m.y, dir) && !onEdge(nx, ny)
                && nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49);
            if (offExit) continue;
            // A slide along the exit toward a clear inland column is progress.
            // Rewriting it to a blocked inland step is the 1-def bounce.
            const alongEdge = !!(dir && !edgeExitStep(m.x, m.y, dir) && onEdge(nx, ny)
                && nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49);
            if (alongEdge) continue;
            const back = inlandDir(m.x, m.y);
            intents[m.name] = back
                ? {dir: back, source: 'pack', action: 'inland', reason: 'keep-dest'}
                : {dir: 0, source: 'hold', action: 'hold', reason: 'keep-dest'};
            if (!back) continue;
            const occ = memberOn(list, dest, m.x + DX[back], m.y + DY[back]);
            if (!occ || occ.name === m.name) continue;
            const os = intents[occ.name];
            const od = os && os.dir || 0;
            const leaves = !!(od && (occ.x + DX[od] !== m.x + DX[back] || occ.y + DY[od] !== m.y + DY[back]));
            if (leaves) continue;
            const push = inlandDir(occ.x, occ.y) || back;
            if (push) {
                intents[occ.name] = {dir: push, source: 'pack', action: 'inland', reason: 'keep-dest'};
            }
            continue;
        }
        // Near-side dest-ward exit: holding here auto-transfers into dest
        // and then bounces (stage4 oscillate pack on y=0). A pullback or
        // retreat that already left dest must not be pulled back in.
        if (leaveDir && onEdge(m.x, m.y) && outwardDir(m.x, m.y) === leaveDir && m.room !== dest) {
            if (retreating || pullback) continue;
            if (!dir) {
                intents[m.name] = {dir: leaveDir, source: 'pack', action: 'cross', reason: 'keep-dest'};
            }
        }
    }
    return intents;
}

function stayInGoalRoom(intents, members, inDest) {
    const list = members || [];
    // Dest: only the arrival ring inlands. Yanking a formed 2x2 at y=46
    // fought reform's chain step and oscillated 46↔47 (lowtower-0-def).
    // Home regroup still chains the whole squad so a y=1 body can step
    // onto a vacating mate.
    if (inDest) {
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m) continue;
            if (edgeDepth(m.x, m.y) > 1) continue;
            const inland = inlandDir(m.x, m.y);
            if (!inland) continue;
            intents[m.name] = {dir: inland, source: 'pack', action: 'inland', reason: 'stay'};
        }
    } else {
        let inland = 0;
        let shallow = 99;
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m) continue;
            const depth = edgeDepth(m.x, m.y);
            if (depth <= 1 && depth < shallow) {
                shallow = depth;
                inland = inlandDir(m.x, m.y);
            }
        }
        if (inland) {
            for (let i = 0; i < list.length; i++) {
                const m = list[i];
                if (!m) continue;
                intents[m.name] = {dir: inland, source: 'pack', action: 'inland', reason: 'stay'};
            }
        }
    }
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const step = m && intents[m.name];
        if (!m || !step || !step.dir) continue;
        const nx = m.x + DX[step.dir];
        const ny = m.y + DY[step.dir];
        if (!edgeExitStep(m.x, m.y, step.dir) && !onEdge(nx, ny) && nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49) continue;
        const back = inlandDir(m.x, m.y);
        intents[m.name] = back
            ? {dir: back, source: 'pack', action: 'inland', reason: 'stay'}
            : {dir: 0, source: 'hold', action: 'hold', reason: 'stay'};
    }
}

// Away from the nearest edge. 0 once the tile is 3 inland.
// Goal is this room. Do not step onto an exit tile. Off an exit-adjacent
// tile, inland comes before any other step.
function inlandDir(x, y) {
    const top = y;
    const bottom = 49 - y;
    const left = x;
    const right = 49 - x;
    const nearest = Math.min(top, bottom, left, right);
    if (nearest >= 3) return 0;
    if (nearest === top) return 5;
    if (nearest === bottom) return 1;
    if (nearest === left) return 3;
    return 7;
}

// A body that should remain in this room never finishes the tick on an
// exit tile, and never steps back out through it.
function forbidExitHold(intents, members, leaveDir) {
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || !onEdge(m.x, m.y)) continue;
        const out = outwardDir(m.x, m.y);
        if (leaveDir && out === leaveDir) continue;
        const inland = inlandDir(m.x, m.y);
        const intent = intents[m.name] || {dir: 0, source: 'hold'};
        const leaving = intent.dir && edgeExitStep(m.x, m.y, intent.dir);
        if (!intent.dir || leaving) {
            intents[m.name] = {dir: inland, source: 'exit', action: 'inland'};
        }
    }
    return intents;
}

// The home-door band: someone is within 4 of the staging exit, and the
// closest body is already off the exit row. A square still crossing in
// (depth 0-2) is not this. Slip along that band is a retreat, not engage.
function doorBand(members, exit) {
    if (!exit || !members) return false;
    let near = false;
    let minDepth = 99;
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m) continue;
        let dist = 99;
        if (exit.dir === 1) dist = m.y;
        else if (exit.dir === 5) dist = 49 - m.y;
        else if (exit.dir === 3) dist = 49 - m.x;
        else if (exit.dir === 7) dist = m.x;
        if (dist <= 4) near = true;
        if (dist < minDepth) minDepth = dist;
    }
    return near && minDepth >= 3 && minDepth <= 6;
}

// Anyone already within 4 of the home exit, including the exit row.
// doorBand skips that row so a cross can finish. A slide along the row
// is not a cross.
function homeEdge(members, exit) {
    if (!exit || !members) return false;
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m) continue;
        let dist = 99;
        if (exit.dir === 1) dist = m.y;
        else if (exit.dir === 5) dist = 49 - m.y;
        else if (exit.dir === 3) dist = 49 - m.x;
        else if (exit.dir === 7) dist = m.x;
        if (dist <= 4) return true;
    }
    return false;
}

// South exit: north is into the room. A west slide along that edge is not.
function movesInward(dir, exit) {
    if (!dir || !exit) return false;
    if (exit.dir === 5) return DY[dir] < 0;
    if (exit.dir === 1) return DY[dir] > 0;
    if (exit.dir === 3) return DX[dir] < 0;
    if (exit.dir === 7) return DX[dir] > 0;
    return false;
}

// A pullback hold that is not healing. Hits unchanged this many ticks
// means the park is over and the square steps back toward the towers.
const PULL_HOLD_TICKS = 4;

function nearGoalEdge(members, hop) {
    if (!hop || !members) return false;
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m) continue;
        if (hop.dir === 1 && m.y <= 4) return true;
        if (hop.dir === 5 && m.y >= 45) return true;
        if (hop.dir === 7 && m.x <= 4) return true;
        if (hop.dir === 3 && m.x >= 45) return true;
    }
    return false;
}

function slotsOpen(ax, ay, costAt) {
    const offs = [[0, 0], [1, 0], [0, 1], [1, 1]];
    for (let i = 0; i < offs.length; i++) {
        const x = ax + offs[i][0];
        const y = ay + offs[i][1];
        if (x < 0 || y < 0 || x > 49 || y > 49) return false;
        if (costAt && costAt(x, y) >= BLOCKED) return false;
    }
    return true;
}

function pickAnchor(members, costAt, minDepth, opts) {
    const depth = minDepth > 0 ? minDepth : 3;
    const lo = depth;
    const hi = 49 - depth - 1;
    let sx = 0;
    let sy = 0;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        sx += list[i].x;
        sy += list[i].y;
    }
    let cx = list.length ? Math.round(sx / list.length) : 25;
    let cy = list.length ? Math.round(sy / list.length) : 25;
    if (cx < lo) cx = lo;
    if (cy < lo) cy = lo;
    if (cx > hi) cx = hi;
    if (cy > hi) cy = hi;
    function acceptable(ax, ay) {
        return slotsOpen(ax, ay, costAt) && slotFormOk(ax, ay, costAt, opts);
    }
    if (acceptable(cx, cy)) return {x: cx, y: cy};
    let fallback = null;
    for (let r = 1; r <= 20; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                const ax = cx + dx;
                const ay = cy + dy;
                if (ax < lo || ay < lo || ax > hi || ay > hi) continue;
                if (acceptable(ax, ay)) return {x: ax, y: ay};
                // Home form-up (avoidSwamp) must not lock onto a nearby
                // swamp 2x2 and skip the plains search (lowtower-1-def s3
                // stuck reform-free on W0N1 24-26,14-16 swamp).
                if (!fallback && slotsOpen(ax, ay, costAt)
                    && (!opts || slotFormOk(ax, ay, costAt, opts))) {
                    fallback = {x: ax, y: ay};
                }
            }
        }
    }
    if (fallback) return fallback;
    // Whole room: never return a wall/structure 2x2 even when the
    // centroid is blocked (lowtower-1-def s3: slots on terrain walls).
    // Prefer a form-ok (plains) footprint over the nearest swamp.
    let nearest = null;
    let nearestD = 999;
    let nearestOk = null;
    let nearestOkD = 999;
    for (let y = 1; y <= 47; y++) {
        for (let x = 1; x <= 47; x++) {
            if (!slotsOpen(x, y, costAt)) continue;
            const d = chebyshev(x, y, cx, cy);
            if (d < nearestD) {
                nearestD = d;
                nearest = {x: x, y: y};
            }
            if (opts && slotFormOk(x, y, costAt, opts) && d < nearestOkD) {
                nearestOkD = d;
                nearestOk = {x: x, y: y};
            }
        }
    }
    return nearestOk || nearest || fallback || {x: cx, y: cy};
}

function landingFree(x, y, dir, self, occupied, allowEdge) {
    if (!dir) return false;
    const nx = x + DX[dir];
    const ny = y + DY[dir];
    if (nx < 0 || ny < 0 || nx > 49 || ny > 49) return false;
    if (onEdge(nx, ny) && !allowEdge) return false;
    const who = occupied[nx + ',' + ny];
    return !who || who === self;
}

// One step toward a slot. An occupied landing is skipped. Equal Chebyshev
// steps prefer the shorter Euclidean landing, then the one with more
// squad-mates already within range 1, so a diagonal closes both axes
// instead of walking up the outside of the square.
function stepTowardSlot(m, slot, occupied, costAt, allowEdge, friends) {
    if (!slot || (m.x === slot.x && m.y === slot.y)) return 0;
    const ontoEdge = !!(allowEdge && onEdge(slot.x, slot.y));
    const now = chebyshev(m.x, m.y, slot.x, slot.y);
    const pals = friends || [];
    let best = 0;
    let bestD = now;
    let bestLen = 0xffffffff;
    let bestNear = -1;
    for (let dir = 1; dir <= 8; dir++) {
        const nx = m.x + DX[dir];
        const ny = m.y + DY[dir];
        if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
        if (costAt && costAt(nx, ny) >= BLOCKED) continue;
        if (onEdge(nx, ny) && !ontoEdge) continue;
        if (!landingFree(m.x, m.y, dir, m.name, occupied, ontoEdge)) continue;
        const next = chebyshev(nx, ny, slot.x, slot.y);
        const nowLen = (m.x - slot.x) * (m.x - slot.x) + (m.y - slot.y) * (m.y - slot.y);
        if (next > now || next > bestD) continue;
        if (next === now && (nx - slot.x) * (nx - slot.x) + (ny - slot.y) * (ny - slot.y) >= nowLen) continue;
        const dx = nx - slot.x;
        const dy = ny - slot.y;
        const len = dx * dx + dy * dy;
        let near = 0;
        for (let i = 0; i < pals.length; i++) {
            const p = pals[i];
            if (!p || p.name === m.name || p.room !== m.room) continue;
            if (chebyshev(nx, ny, p.x, p.y) <= 1) near++;
        }
        if (next < bestD || len < bestLen || (len === bestLen && near > bestNear)) {
            bestD = next;
            bestLen = len;
            bestNear = near;
            best = dir;
        }
    }
    return best;
}

function slotList(anchor) {
    return [
        {x: anchor.x, y: anchor.y},
        {x: anchor.x + 1, y: anchor.y},
        {x: anchor.x, y: anchor.y + 1},
        {x: anchor.x + 1, y: anchor.y + 1},
    ];
}

function sameAnchor(saved, anchor) {
    return !!(saved && saved.ax === anchor.x && saved.ay === anchor.y && saved.assign);
}

function assignmentCovers(assign, members) {
    if (!assign) return false;
    for (let i = 0; i < members.length; i++) {
        if (!assign[members[i].name]) return false;
    }
    return true;
}

function slotOnEdge(x, y) {
    return onEdge(x, y) || onEdge(x + 1, y) || onEdge(x, y + 1) || onEdge(x + 1, y + 1);
}

// Colony form-up stays off swamp, roads, and the tiles next to a spawn.
function slotFormOk(x, y, costAt, opts) {
    if (!opts) return true;
    const tiles = [[0, 0], [1, 0], [0, 1], [1, 1]];
    const hubs = opts.hubs || [];
    for (let i = 0; i < tiles.length; i++) {
        const tx = x + tiles[i][0];
        const ty = y + tiles[i][1];
        const cost = costAt ? costAt(tx, ty) : 0;
        if (opts.avoidSwamp && cost === SWAMP) return false;
        if (opts.avoidRoad && cost === ROAD) return false;
        for (let h = 0; h < hubs.length; h++) {
            if (chebyshev(tx, ty, hubs[h].x, hubs[h].y) <= 2) return false;
        }
    }
    return true;
}

function seatedCount(saved, members) {
    const assign = saved && saved.assign;
    if (!assign) return 0;
    let n = 0;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const slot = m && assign[m.name];
        if (slot && m.x === slot.x && m.y === slot.y) n++;
    }
    return n;
}

// True when a creep can path onto the slot. Squadmates are not walls.
function slotReachable(member, slot, costAt) {
    if (!member || !slot) return false;
    if (member.x === slot.x && member.y === slot.y) return true;
    if (!costAt) return true;
    const found = searchPath(
        {x: member.x, y: member.y},
        {x: slot.x, y: slot.y},
        inRoomCost(costAt, false, slot),
        FILE_MASK,
        0,
        800
    );
    return !!(found && !found.incomplete);
}

// Each member's assigned slot, and whether a wall-aware path reaches it.
function reachReport(members, anchor, costAt) {
    const slots = slotList(anchor);
    const assign = assignMinTotal(members, slots);
    const parts = [];
    let ok = true;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const slot = m && assign[m.name];
        const reach = slotReachable(m, slot, costAt);
        if (!reach) ok = false;
        parts.push((m && m.name || i) + ':' + (slot ? slot.x + ',' + slot.y : '?') + ':' + (reach ? 'yes' : 'no'));
    }
    return {ok: ok, assign: assign, parts: parts};
}

// Nearest walkable 2×2 to the centroid that every member can path to.
// Ties, and a blocked nearest quad, go to the one closer to the exit.
// A saved anchor stays put until the squad occupies it.
function assemblyAnchor(members, goal, costAt, saved, opts) {
    const list = members || [];
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < list.length; i++) {
        sx += list[i].x;
        sy += list[i].y;
    }
    const cx = list.length ? Math.round(sx / list.length) : 25;
    const cy = list.length ? Math.round(sy / list.length) : 25;
    const pinned = opts && opts.pin && opts.pin.x != null;
    const ox = pinned ? opts.pin.x : cx;
    const oy = pinned ? opts.pin.y : cy;
    let gx = pinned ? ox : (goal && goal.x != null ? goal.x : cx);
    let gy = pinned ? oy : (goal && goal.y != null ? goal.y : cy);
    // A saved spot that has already followed the leader off the pin is not kept.
    if (pinned && saved && saved.ax != null && chebyshev(saved.ax, saved.ay, ox, oy) > 2) saved = null;
    if (saved && saved.ax != null && !slotOnEdge(saved.ax, saved.ay)
        && slotsOpen(saved.ax, saved.ay, costAt)) {
        // Once a body is on its slot, the anchor does not jump to a nearer quad,
        // even when colony traffic is standing on one of the other slots.
        // A square counts as formed only with all 4 seated. With 3 seated the
        // last body still has to reach its slot, or the anchor is re-picked.
        // A saved 2x2 on a spawn/wall is dropped (lowtower-0-def goal 26,45).
        const seated = seatedCount(saved, list);
        if (seated > 0 && (seated < list.length - 1
            || reachReport(list, {x: saved.ax, y: saved.ay}, costAt).ok)) {
            dbg('reform', {ax: saved.ax, ay: saved.ay, reach: 'seated', why: 'saved', goal: gx + ',' + gy});
            return {x: saved.ax, y: saved.ay, assign: saved.assign, reach: [], ok: true};
        }
    }
    if (saved && saved.ax != null && !slotOnEdge(saved.ax, saved.ay) && slotsOpen(saved.ax, saved.ay, costAt)) {
        const kept = reachReport(list, {x: saved.ax, y: saved.ay}, costAt);
        if (kept.ok && slotFormOk(saved.ax, saved.ay, costAt, opts)) {
            dbg('reform', {ax: saved.ax, ay: saved.ay, reach: kept.parts.join(' '), why: 'saved', goal: gx + ',' + gy});
            return {x: saved.ax, y: saved.ay, assign: kept.assign, reach: kept.parts, ok: true};
        }
    }
    let best = null;
    let bestCent = 999;
    let bestGoal = 999;
    let plain = null;
    let plainCent = 999;
    let plainGoal = 999;
    const alts = [];
    for (let y = 1; y <= 47; y++) {
        for (let x = 1; x <= 47; x++) {
            if (slotOnEdge(x, y) || !slotsOpen(x, y, costAt)) continue;
            const cent = chebyshev(x, y, ox, oy);
            // Forming keeps the spot it started on. The leader walking off
            // does not pull a new quad across the room.
            if (pinned && cent > 2) continue;
            const dist = chebyshev(x, y, gx, gy);
            if (cent < bestCent || (cent === bestCent && dist < bestGoal)) {
                bestCent = cent;
                bestGoal = dist;
                best = {x: x, y: y};
            }
            if (slotFormOk(x, y, costAt, opts) && (cent < plainCent || (cent === plainCent && dist < plainGoal))) {
                plainCent = cent;
                plainGoal = dist;
                plain = {x: x, y: y};
            }
            if (cent <= (pinned ? 2 : 8)) alts.push({x: x, y: y, cent: cent, dist: dist});
        }
    }
    if (opts && plain) best = plain;
    if (opts && !plain) {
        // no plain quad; keep the nearest open one
    }
    if (!best && pinned) {
        const hold = Object.create(null);
        for (let i = 0; i < list.length; i++) hold[list[i].name] = {x: list[i].x, y: list[i].y};
        dbg('reform', {ax: ox, ay: oy, reach: '', why: 'pin', goal: gx + ',' + gy});
        return {x: ox, y: oy, assign: hold, reach: [], ok: false};
    }
    if (!best) {
        const open = pickAnchor(list, costAt, 1, opts);
        best = (open && slotsOpen(open.x, open.y, costAt)) ? open : {x: cx, y: cy};
        if (!slotsOpen(best.x, best.y, costAt)) {
            const hold = Object.create(null);
            for (let i = 0; i < list.length; i++) hold[list[i].name] = {x: list[i].x, y: list[i].y};
            dbg('reform', {ax: best.x, ay: best.y, reach: '', why: 'blocked', goal: gx + ',' + gy});
            return {x: best.x, y: best.y, assign: hold, reach: [], ok: false};
        }
    }
    const first = reachReport(list, best, costAt);
    if (first.ok) {
        dbg('reform', {ax: best.x, ay: best.y, reach: first.parts.join(' '), why: 'near', goal: gx + ',' + gy});
        return {x: best.x, y: best.y, assign: first.assign, reach: first.parts, ok: true};
    }
    alts.sort(function (a, b) {
        if (a.dist !== b.dist) return a.dist - b.dist;
        return a.cent - b.cent;
    });
    let tried = 0;
    for (let i = 0; i < alts.length && tried < 8; i++) {
        const alt = alts[i];
        if (alt.x === best.x && alt.y === best.y) continue;
        tried++;
        const report = reachReport(list, alt, costAt);
        if (!report.ok) continue;
        dbg('reform', {ax: alt.x, ay: alt.y, reach: report.parts.join(' '), why: 'toward', goal: gx + ',' + gy});
        return {x: alt.x, y: alt.y, assign: report.assign, reach: report.parts, ok: true};
    }
    dbg('reform', {ax: best.x, ay: best.y, reach: first.parts.join(' '), why: 'blocked', goal: gx + ',' + gy});
    return {x: best.x, y: best.y, assign: first.assign, reach: first.parts, ok: false};
}

// Minimum total Chebyshev. Equal totals keep the lexicographically smaller slot list.
function assignMinTotal(members, slots) {
    const list = (members || []).slice().sort(function (a, b) {
        if (a.name < b.name) return -1;
        if (a.name > b.name) return 1;
        return 0;
    });
    let best = null;
    let bestCost = 1e9;
    let bestKey = null;
    const used = [];
    function walk(i, cost, key) {
        if (i === list.length) {
            if (cost < bestCost || (cost === bestCost && (bestKey == null || key < bestKey))) {
                bestCost = cost;
                bestKey = key;
                best = Object.create(null);
                for (let k = 0; k < list.length; k++) best[list[k].name] = slots[used[k]];
            }
            return;
        }
        for (let s = 0; s < slots.length; s++) {
            let taken = false;
            for (let k = 0; k < i; k++) if (used[k] === s) taken = true;
            if (taken) continue;
            const slot = slots[s];
            used[i] = s;
            walk(
                i + 1,
                cost + chebyshev(list[i].x, list[i].y, slot.x, slot.y),
                key + slot.x + ',' + slot.y + ';'
            );
        }
    }
    walk(0, 0, '');
    return occupyOwnSlots(list, best || Object.create(null));
}

function packSaved(sq, gap, goal, costAt) {
    if (!gap && sq && sq.fileGap) {
        const anchor = pastGapAnchor({
            horizontal: !!sq.fileGap.horizontal,
            line: sq.fileGap.line,
            open: sq.fileGap.open,
        }, goal, costAt);
        if (anchor) {
            const same = sq.reform && sq.reform.ax === anchor.x && sq.reform.ay === anchor.y;
            return {ax: anchor.x, ay: anchor.y, assign: same ? sq.reform.assign : undefined};
        }
    }
    return sq && sq.reform;
}

// A body that is not standing on its slot always gets a closer step.
// Occupied tiles of bodies that are holding are left alone.
function ensureSlotSteps(intents, members, assign, costAt) {
    if (!assign) return;
    const list = members || [];
    const still = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const intent = intents[m.name];
        if ((m.fatigue || 0) > 0 || !intent || !intent.dir) still[m.x + ',' + m.y] = m.name;
    }
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || (m.fatigue || 0) > 0) continue;
        const slot = assign[m.name];
        if (!slot || (m.x === slot.x && m.y === slot.y)) continue;
        const intent = intents[m.name];
        if (intent && intent.dir) continue;
        const dir = closerOpen(m, slot, costAt, still);
        if (!dir) continue;
        intents[m.name] = {dir: dir, source: 'reform', action: 'square', slot: slot};
        delete still[m.x + ',' + m.y];
        still[(m.x + DX[dir]) + ',' + (m.y + DY[dir])] = m.name;
    }
}

function assembleSquad(members, goal, costAt, saved, opts) {
    const anchor = assemblyAnchor(members, goal, costAt, saved, opts);
    const assign = anchor.assign
        || ((saved && saved.ax === anchor.x && saved.ay === anchor.y && assignmentCovers(saved.assign, members))
            ? saved.assign
            : assignMinTotal(members, slotList(anchor)));
    return {
        intents: stepsToSlots(members, assign, costAt, false),
        anchor: anchor,
        assign: assign,
        reachable: anchor.ok !== false,
    };
}

// Next 2×2 step. A closer footprint wins when it is also what the route
// would do. The failure mode is a closer step that reverses last tick's
// detour: the route already left the pocket, and greedy walks back in.
// With no closer step, the route's first step is the move.
function squareTravelDir(ax, ay, goal, costAt, prevDir) {
    // Dojo SB-24 seed 4: leaving the lab apron at 38,19 the closer step is
    // north-east, into the swamp cul-de-sac under the cliff at 39-41,16. Greedy
    // walked in, the route walked it out, and the pair repeated for 500 ticks
    // (the undo check never fires across the swamp's fatigue waits). When the
    // route to the goal is complete its first step is the move; greedy is only
    // for goals the search cannot finish.
    if (goal && costAt) {
        // squareCanAdvance is the same stepCost grid searchPath already used.
        const whole = searchPath(
            {x: ax, y: ay}, goal, costAt, SQUARE_MASK, goal.range || 0, 2000
        );
        if (whole.path && whole.path.length > 1 && !whole.incomplete) {
            const tile = whole.path[1];
            const beside = tile && Math.max(Math.abs(tile.x - ax), Math.abs(tile.y - ay)) === 1;
            const first = beside ? dirFromDelta(tile.x - ax, tile.y - ay) : 0;
            if (first && squareCanAdvance({x: ax, y: ay}, first, costAt)) return first;
        }
    }
    const direct = squareStepToward(ax, ay, goal, costAt);
    const undo = !!(prevDir && direct && direct === oppositeDir(prevDir));
    // Open ground does not search. The search is the detour, and the check
    // that a closer step is not walking that detour back.
    if (direct && !undo) return direct;
    let route = 0;
    if (goal && costAt) {
        const found = searchPath(
            {x: ax, y: ay}, goal, costAt, SQUARE_MASK, goal.range || 0, 2000
        );
        if (found.path && found.path.length > 1) {
            const tile = found.path[1];
            const beside = tile && Math.max(Math.abs(tile.x - ax), Math.abs(tile.y - ay)) === 1;
            const step = beside ? dirFromDelta(tile.x - ax, tile.y - ay) : 0;
            if (step && squareCanAdvance({x: ax, y: ay}, step, costAt)) route = step;
        }
    }
    if (undo && route && route !== direct) return route;
    if (undo && !route && squareCanAdvance({x: ax, y: ay}, prevDir, costAt)) return prevDir;
    if (direct) return direct;
    return route || 0;
}

// Forming may close the wave. It may not translate it. Two tiles from the
// first centroid is the whole budget; after that the square holds.
function waveCentroid(members) {
    const list = members || [];
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        sx += m.x;
        sy += m.y;
        n++;
    }
    if (!n) return null;
    return {x: Math.round(sx / n), y: Math.round(sy / n)};
}

function pastFormStart(members, origin, dir) {
    if (!origin || origin.x == null || !dir) return false;
    const c = waveCentroid(members);
    if (!c) return false;
    const nx = c.x + DX[dir];
    const ny = c.y + DY[dir];
    return Math.max(Math.abs(nx - origin.x), Math.abs(ny - origin.y)) > 2;
}

// The row or column directly in front of the footprint is under 2 tiles wide.
function aheadNarrow(ax, ay, goal, costAt) {
    if (!goal) return false;
    const vertical = Math.abs(goal.y - ay) >= Math.abs(goal.x - ax);
    if (vertical) {
        const y = goal.y < ay ? ay - 1 : ay + 2;
        if (y < 0 || y > 49) return false;
        const run = openRun(costAt, y, true);
        return run > 0 && run < 2;
    }
    const x = goal.x < ax ? ax - 1 : ax + 2;
    if (x < 0 || x > 49) return false;
    const run = openRun(costAt, x, false);
    return run > 0 && run < 2;
}

// One 2×2 step that gets closer to the goal. 0 when the next footprint does not fit.
function squareStepToward(ax, ay, goal, costAt) {
    if (!goal) return 0;
    const now = chebyshev(ax, ay, goal.x, goal.y);
    let best = 0;
    let bestD = now;
    for (let dir = 1; dir <= 8; dir++) {
        if (!squareCanAdvance({x: ax, y: ay}, dir, costAt)) continue;
        const dist = chebyshev(ax + DX[dir], ay + DY[dir], goal.x, goal.y);
        if (dist < bestD) {
            bestD = dist;
            best = dir;
        }
    }
    return best;
}

// Bodies already standing on assigned slots hold a legal square. If they
// occupy a permutation of their own assignments (2-cycle or longer), give
// each the tile it holds instead of issuing a rotation.
function occupyOwnSlots(members, assign) {
    if (!assign) return assign;
    const list = members || [];
    const names = Object.keys(assign);
    const slotOwner = Object.create(null);
    for (let i = 0; i < names.length; i++) {
        const s = assign[names[i]];
        if (s) slotOwner[s.x + ',' + s.y] = names[i];
    }
    const sitting = [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || !assign[m.name]) continue;
        if (slotOwner[m.x + ',' + m.y]) sitting.push(m);
    }
    if (sitting.length < 2) return assign;
    const occupied = Object.create(null);
    const claimed = Object.create(null);
    for (let i = 0; i < sitting.length; i++) {
        const m = sitting[i];
        occupied[m.x + ',' + m.y] = 1;
        const s = assign[m.name];
        claimed[s.x + ',' + s.y] = 1;
    }
    for (let i = 0; i < sitting.length; i++) {
        const m = sitting[i];
        if (!claimed[m.x + ',' + m.y]) return assign;
        const s = assign[m.name];
        if (!occupied[s.x + ',' + s.y]) return assign;
    }
    for (let i = 0; i < sitting.length; i++) {
        const m = sitting[i];
        assign[m.name] = {x: m.x, y: m.y};
    }
    return assign;
}

function assignSlots(members, slots, saved, anchor) {
    if (sameAnchor(saved, anchor) && assignmentCovers(saved.assign, members)) {
        return occupyOwnSlots(members, saved.assign);
    }
    const list = members || [];
    const assign = Object.create(null);
    const taken = Object.create(null);
    const left = [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        let sit = -1;
        for (let s = 0; s < slots.length; s++) {
            if (!taken[s] && slots[s].x === m.x && slots[s].y === m.y) {
                sit = s;
                break;
            }
        }
        if (sit >= 0) {
            assign[m.name] = slots[sit];
            taken[sit] = 1;
        } else {
            left.push(m);
        }
    }
    for (let s = 0; s < slots.length && left.length; s++) {
        if (taken[s]) continue;
        let best = 0;
        let bd = 99;
        for (let i = 0; i < left.length; i++) {
            const d = chebyshev(left[i].x, left[i].y, slots[s].x, slots[s].y);
            if (d < bd) {
                bd = d;
                best = i;
            }
        }
        assign[left[best].name] = slots[s];
        taken[s] = 1;
        left.splice(best, 1);
    }
    return occupyOwnSlots(list, assign);
}

// A seated mate steps off the tile someone needs. The yield is a step
// that closes range to the blocker's own slot (same Chebyshev / euclidean
// measure as closestAnyStep). Swap onto the mover only when neither body
// has a progress step that is not the other's tile.
function yieldDir(blocker, mover, assign, costAt, claimed) {
    const own = assign && assign[blocker.name];
    const avoid = mover ? {x: mover.x, y: mover.y} : null;
    if (own) {
        const toward = closestAnyStep(blocker, own, costAt, claimed, avoid);
        if (toward) return toward;
    }
    const moverSlot = assign && mover && assign[mover.name];
    const moverProgress = mover && moverSlot
        ? closestAnyStep(mover, moverSlot, costAt, claimed, {x: blocker.x, y: blocker.y})
        : 0;
    if (mover && !moverProgress && avoid) {
        if (avoid.x >= 0 && avoid.y >= 0 && avoid.x <= 49 && avoid.y <= 49
            && !(costAt && costAt(avoid.x, avoid.y) >= BLOCKED)) {
            const key = avoid.x + ',' + avoid.y;
            if (!(claimed[key] && claimed[key] !== blocker.name)) {
                const dir = dirFromDelta(avoid.x - blocker.x, avoid.y - blocker.y);
                if (dir) return dir;
            }
        }
    }
    return 0;
}

// Last resort for a body that is still off its slot and has no path step:
// the legal neighbor that strictly closes range, with the euclidean
// tie-break. Only empty walkable tiles qualify. A tile occupied by a
// non-squad creep is not a step: issuing move() onto it does not advance the
// body, so the square would repeat a doomed step instead of re-forming.
function closestAnyStep(m, slot, costAt, claimed, avoid) {
    if (!m || !slot) return 0;
    const now = chebyshev(m.x, m.y, slot.x, slot.y);
    const nowSq = (m.x - slot.x) * (m.x - slot.x) + (m.y - slot.y) * (m.y - slot.y);
    let best = 0;
    let bestD = now;
    let bestSq = nowSq;
    for (let dir = 1; dir <= 8; dir++) {
        const nx = m.x + DX[dir];
        const ny = m.y + DY[dir];
        if (nx < 1 || ny < 1 || nx > 48 || ny > 48) continue;
        if (avoid && nx === avoid.x && ny === avoid.y) continue;
        if (costAt && costAt(nx, ny) >= BLOCKED) continue;
        if (claimed && claimed[nx + ',' + ny] && claimed[nx + ',' + ny] !== m.name) continue;
        const d = chebyshev(nx, ny, slot.x, slot.y);
        const sq = (nx - slot.x) * (nx - slot.x) + (ny - slot.y) * (ny - slot.y);
        if (d < bestD || (d === bestD && sq < bestSq)) {
            bestD = d;
            bestSq = sq;
            best = dir;
        }
    }
    return best;
}

// One step onto the assigned slot. A free next tile, or a mate who leaves
// it this tick, is a legal step. Swaps and short chains are issued together.
function stepsToSlots(members, assign, costAt, allowEdge) {
    const intents = Object.create(null);
    const list = members || [];
    const by = Object.create(null);
    const at = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        by[m.name] = m;
        at[m.x + ',' + m.y] = m;
    }
    const pref = Object.create(null);
    const dir = Object.create(null);
    const why = Object.create(null);
    const taken = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const slot = assign && assign[m.name];
        const slotBad = slot && (slot.x === 0 || slot.y === 0 || slot.x === 49 || slot.y === 49
            || (costAt && costAt(slot.x, slot.y) >= BLOCKED));
        if (!slot || slotBad || (m.x === slot.x && m.y === slot.y)) {
            pref[m.name] = 0;
            dir[m.name] = 0;
            why[m.name] = 'seated';
            continue;
        }
        let step = 0;
        if (costAt) {
            const found = searchPath(
                {x: m.x, y: m.y}, {x: slot.x, y: slot.y},
                inRoomCost(costAt, allowEdge, slot), FILE_MASK, 0, 800
            );
            if (found && !found.incomplete) step = found.dir || 0;
        }
        if (step && !slotStepLegal(m.x + DX[step], m.y + DY[step], slot, costAt, allowEdge)) step = 0;
        if (!step) step = stepTowardSlot(m, slot, Object.create(null), costAt, allowEdge, list);
        // Last resort for an off-slot body: any walkable tile that closes the
        // range. Collisions are settled by the swap and yield pass below.
        if (!step) step = closerOpen(m, slot, costAt, Object.create(null)) || 0;
        if (!step) step = closestAnyStep(m, slot, costAt) || 0;
        pref[m.name] = step || 0;
    }
    for (let pass = 0; pass < list.length + 1; pass++) {
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m || dir[m.name] || why[m.name] === 'seated') continue;
            let step = pref[m.name] || 0;
            if (!step) {
                why[m.name] = 'no-step';
                continue;
            }
            let nx = m.x + DX[step];
            let ny = m.y + DY[step];
            const slot = assign && assign[m.name];
            if (!slotStepLegal(nx, ny, slot, costAt, allowEdge)) {
                step = slot
                    ? (closerOpen(m, slot, costAt, Object.create(null))
                        || closestAnyStep(m, slot, costAt) || 0)
                    : 0;
                pref[m.name] = step;
                if (!step) {
                    why[m.name] = (costAt && nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49
                        && costAt(nx, ny) >= BLOCKED) ? 'wall' : 'edge';
                    continue;
                }
                nx = m.x + DX[step];
                ny = m.y + DY[step];
                if (!slotStepLegal(nx, ny, slot, costAt, allowEdge)) {
                    pref[m.name] = 0;
                    why[m.name] = 'edge';
                    continue;
                }
            }
            const occ = at[nx + ',' + ny];
            if (!occ || occ.name === m.name) {
                // Two bodies onto one empty (or shove-able) tile is the
                // overlap/oscillate: the move onto plain is not realized.
                if (taken[nx + ',' + ny] && taken[nx + ',' + ny] !== m.name) continue;
                dir[m.name] = step;
                taken[nx + ',' + ny] = m.name;
                why[m.name] = 'free';
                continue;
            }
            const occDir = dir[occ.name] || 0;
            const swap = occDir && occ.x + DX[occDir] === m.x && occ.y + DY[occDir] === m.y;
            const gone = occDir && (occ.x + DX[occDir] !== nx || occ.y + DY[occDir] !== ny);
            if (swap || gone) {
                dir[m.name] = step;
                taken[nx + ',' + ny] = m.name;
                why[m.name] = swap ? 'swap' : 'chain';
                continue;
            }
            if (occDir) continue;
            const claimed = Object.create(null);
            const names = Object.keys(dir);
            for (let c = 0; c < names.length; c++) {
                const who = by[names[c]];
                const d = dir[names[c]] || 0;
                if (!who) continue;
                const lx = d ? who.x + DX[d] : who.x;
                const ly = d ? who.y + DY[d] : who.y;
                claimed[lx + ',' + ly] = who.name;
            }
            const vac = yieldDir(occ, m, assign, costAt, claimed);
            if (!vac) {
                const own = assign && assign[m.name];
                const around = own
                    ? closestAnyStep(m, own, costAt, claimed, {x: occ.x, y: occ.y})
                    : 0;
                if (around) {
                    const ax = m.x + DX[around];
                    const ay = m.y + DY[around];
                    if (!(taken[ax + ',' + ay] && taken[ax + ',' + ay] !== m.name)) {
                        dir[m.name] = around;
                        taken[ax + ',' + ay] = m.name;
                        why[m.name] = 'free';
                    } else {
                        why[m.name] = 'blocked';
                    }
                    continue;
                }
                why[m.name] = 'blocked';
                continue;
            }
            dir[occ.name] = vac;
            why[occ.name] = 'yield';
            taken[(occ.x + DX[vac]) + ',' + (occ.y + DY[vac])] = occ.name;
            dir[m.name] = step;
            taken[nx + ',' + ny] = m.name;
            why[m.name] = 'chain';
        }
    }
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const step = dir[m.name] || 0;
        const slot = assign && assign[m.name];
        if (!why[m.name]) why[m.name] = step ? 'free' : 'hold';
        dbg('reform', {
            name: m.name,
            from: m.x + ',' + m.y,
            slot: slot ? slot.x + ',' + slot.y : '',
            dir: step,
            why: why[m.name],
        });
        intents[m.name] = {
            dir: step,
            source: step ? 'reform' : 'hold',
            action: step ? 'square' : 'hold',
            slot: slot,
            reason: why[m.name],
        };
    }
    return intents;
}

// Pull a loose group onto a 2×2 whose tiles are all at least minDepth inland.
// The anchor and the name-to-slot map are kept until the anchor has to move.
function squareInland(members, costAt, minDepth, saved, opts) {
    const list = members || [];
    if (isSquare(list)) {
        const assign = Object.create(null);
        const intents = Object.create(null);
        let ax = 49;
        let ay = 49;
        let shallow = 99;
        let push = 0;
        const need = minDepth > 0 ? minDepth : 3;
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            assign[m.name] = {x: m.x, y: m.y};
            if (m.x < ax) ax = m.x;
            if (m.y < ay) ay = m.y;
            const depth = edgeDepth(m.x, m.y);
            if (depth < need && depth < shallow) {
                shallow = depth;
                push = inlandDir(m.x, m.y);
            }
        }
        // Keep stepping until every tile is minDepth off an exit. Depth 1
        // is not on the edge tile, and it is not deep enough to clear regroup.
        if (push && squareCanStep(list, push, costAt, false)) {
            for (let i = 0; i < list.length; i++) {
                intents[list[i].name] = {dir: push, source: 'reform', action: 'inland'};
            }
            return {intents: intents, anchor: {x: ax, y: ay}, assign: assign};
        }
        if (push) {
            // The inland push is blocked (wall/rampart/creep on a front
            // tile, e.g. the low-tower entry at depth 1): slide the square
            // sideways toward an open footprint instead of holding forever.
            const candidates = [];
            if (push === 1 || push === 5) {
                candidates.push(dirFromDelta(1, DY[push]), dirFromDelta(-1, DY[push]), 3, 7);
            } else {
                candidates.push(dirFromDelta(DX[push], 1), dirFromDelta(DX[push], -1), 1, 5);
            }
            for (let c = 0; c < candidates.length; c++) {
                const dir = candidates[c];
                if (!dir || !squareCanStep(list, dir, costAt, false)) continue;
                for (let i = 0; i < list.length; i++) {
                    intents[list[i].name] = {dir: dir, source: 'reform', action: 'inland', reason: 'slide'};
                }
                return {intents: intents, anchor: {x: ax, y: ay}, assign: assign};
            }
            // No square step fits: reform onto the nearest reachable open
            // 2x2 instead of holding a blocked square forever. Bodies path
            // around the blocked front tile to that anchor.
            const altAnchor = pickAnchor(list, costAt, minDepth, opts);
            if (altAnchor && slotsOpen(altAnchor.x, altAnchor.y, costAt)) {
                const altAssign = assignSlots(list, slotList(altAnchor), null, altAnchor);
                return {
                    intents: stepsToSlots(list, altAssign, costAt),
                    anchor: altAnchor,
                    assign: altAssign,
                };
            }
        }
        for (let i = 0; i < list.length; i++) {
            intents[list[i].name] = {dir: 0, source: 'hold', action: 'formed'};
        }
        return {intents: intents, anchor: {x: ax, y: ay}, assign: assign};
    }
    let anchor = null;
    const savedOk = !!(saved && saved.ax != null
        && (!opts || slotFormOk(saved.ax, saved.ay, costAt, opts)));
    if (savedOk && seatedCount(saved, list) > 0) {
        anchor = {x: saved.ax, y: saved.ay};
    } else if (savedOk && slotsOpen(saved.ax, saved.ay, costAt)
        && slotFormOk(saved.ax, saved.ay, costAt, opts)) {
        anchor = {x: saved.ax, y: saved.ay};
    }
    const seated = !!(anchor && saved && anchor.x === saved.ax && anchor.y === saved.ay && seatedCount(saved, list) > 0);
    if (!anchor) anchor = pickAnchor(list, costAt, minDepth, opts);
    if (!seated && !slotsOpen(anchor.x, anchor.y, costAt)) anchor = pickAnchor(list, costAt, Math.max(1, (minDepth || 3) - 1));
    const slots = slotList(anchor);
    const assign = assignSlots(list, slots, saved, anchor);
    return {
        intents: stepsToSlots(list, assign, costAt),
        anchor: anchor,
        assign: assign,
    };
}

// Edge tile, the tile directly behind it, and the landing tile in the next room.
function rankTile(dir, along) {
    if (dir === 1) return {ex: along, ey: 0, bx: along, by: 1, fx: along, fy: 49};
    if (dir === 5) return {ex: along, ey: 49, bx: along, by: 48, fx: along, fy: 0};
    if (dir === 3) return {ex: 49, ey: along, bx: 48, by: along, fx: 0, fy: along};
    if (dir === 7) return {ex: 0, ey: along, bx: 1, by: along, fx: 49, fy: along};
    return null;
}

function tileOpen(costAt, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return false;
    if (!costAt) return true;
    return costAt(x, y) < BLOCKED;
}

function farInland(dir, along, depth) {
    const t = rankTile(dir, along);
    if (!t) return null;
    if (dir === 1) return {x: t.fx, y: t.fy - depth};
    if (dir === 5) return {x: t.fx, y: t.fy + depth};
    if (dir === 3) return {x: t.fx + depth, y: t.fy};
    if (dir === 7) return {x: t.fx - depth, y: t.fy};
    return null;
}

// Engine terrain rates. Edge entry adds none. Road beats swamp and plain.
function terrainRate(costAt, x, y) {
    if (!costAt) return 2;
    if (!tileOpen(costAt, x, y)) return -1;
    const cost = costAt(x, y);
    if (cost >= SWAMP) return 10;
    if (cost === ROAD) return 1;
    return 2;
}

function pairFits(costAt, dir, along, costAtFar) {
    const a = rankTile(dir, along);
    const b = rankTile(dir, along + 1);
    if (!a || !b) return false;
    if (!tileOpen(costAt, a.ex, a.ey) || !tileOpen(costAt, b.ex, b.ey)) return false;
    if (!tileOpen(costAt, a.bx, a.by) || !tileOpen(costAt, b.bx, b.by)) return false;
    if (!costAtFar) return true;
    if (!tileOpen(costAtFar, a.fx, a.fy) || !tileOpen(costAtFar, b.fx, b.fy)) return false;
    // One lane rule: both columns clear from the far edge to transit
    // depth (depth 1 and 2 here, so the square can step to depth 3).
    const left = farInland(dir, along, 1);
    const right = farInland(dir, along + 1, 1);
    if (!left || !right) return false;
    if (!tileOpen(costAtFar, left.x, left.y) || !tileOpen(costAtFar, right.x, right.y)) return false;
    const left2 = farInland(dir, along, 2);
    const right2 = farInland(dir, along + 1, 2);
    if (!left2 || !right2) return false;
    return tileOpen(costAtFar, left2.x, left2.y) && tileOpen(costAtFar, right2.x, right2.y);
}

// Steps of one body's roll. Exit entry from inside the room is 0. The
// roll-in is the last step: leftover fatigue there does not block the
// cross, because the body does not have to move again to stay in formation.
// An approach step that leaves fatigue does, and waiting cannot change it.
function rollSteps(m, dir, costAt, costAtFar) {
    const col = (dir === 1 || dir === 5) ? m.x : m.y;
    const steps = [];
    if (exitDistance(m, dir) > 1) {
        const tile = rankTile(dir, col);
        const rate = tile ? terrainRate(costAt, tile.bx, tile.by) : 2;
        steps.push({tag: 'approach', fat: fatigueAfterStep(m, rate < 0 ? 2 : rate)});
    }
    steps.push({tag: 'exit', fat: 0});
    let rollRate = 2;
    if (costAtFar) {
        const land = farInland(dir, col, 1);
        if (land) {
            const rate = terrainRate(costAtFar, land.x, land.y);
            rollRate = rate < 0 ? 2 : rate;
        }
    }
    steps.push({tag: 'roll', fat: fatigueAfterStep(m, rollRate)});
    return steps;
}

function predictRoll(members, dir, costAt, costAtFar) {
    const list = members || [];
    const parts = [];
    let structural = false;
    let resting = false;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if ((m.fatigue || 0) > 0) resting = true;
        const steps = rollSteps(m, dir, costAt, costAtFar);
        let text = (m.name || i) + ':';
        for (let s = 0; s < steps.length; s++) {
            if (s < steps.length - 1 && steps[s].fat > 0) structural = true;
            if (s) text += ',';
            text += steps[s].tag + steps[s].fat;
        }
        parts.push(text);
    }
    return {
        clean: !structural && !resting,
        waitHelps: !structural && resting,
        text: parts.join(' '),
    };
}

// A formed square moves on a tick only when every body can move.
function squareFatigued(members) {
    if (!members || members.length !== 4 || !isSquare(members)) return false;
    for (let i = 0; i < members.length; i++) {
        if (members[i] && (members[i].fatigue || 0) > 0) return true;
    }
    return false;
}

function anyFatigue(members) {
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        if (list[i] && (list[i].fatigue || 0) > 0) return true;
    }
    return false;
}

function terrainSwamp(costAt, x, y) {
    if (!costAt || x < 0 || y < 0 || x > 49 || y > 49) return false;
    const cost = costAt(x, y);
    return cost >= SWAMP && cost < BLOCKED;
}

// Any non-edge step that touches swamp. The fatigue number can show up a
// tick later, so the landing itself is what holds the next tick.
function stepTires(m, dir, costAt) {
    if (!m || !dir) return false;
    const nx = m.x + DX[dir];
    const ny = m.y + DY[dir];
    if (edgeExitStep(m.x, m.y, dir)) return false;
    if (nx <= 0 || ny <= 0 || nx >= 49 || ny >= 49) return false;
    return terrainSwamp(costAt, nx, ny);
}

function swampCost(m, leader, costAt, costAtFrom) {
    if (costAtFrom && leader && m && m.room !== leader.room) return costAtFrom;
    return costAt;
}

// True when a body is on swamp now and was not on this tile last tick.
// That is the tick fatigue can still read 0.
function justReachedSwamp(members, posKey, leader, costAt, costAtFrom) {
    if (!posKey) return false;
    const have = Object.create(null);
    const parts = String(posKey).split('|');
    for (let i = 0; i < parts.length; i++) have[parts[i]] = 1;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const cost = swampCost(m, leader, costAt, costAtFrom);
        if (!terrainSwamp(cost, m.x, m.y)) continue;
        const token = (m.name || i) + '@' + m.room + ':' + m.x + ',' + m.y;
        if (!have[token]) return true;
    }
    return false;
}

function stepWouldTire(members, intents, leader, costAt, costAtFrom) {
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const intent = intents && intents[m.name];
        const dir = intent && intent.dir;
        const costFn = (costAtFrom && leader && m.room !== leader.room) ? costAtFrom : costAt;
        if (stepTires(m, dir, costFn)) return true;
    }
    return false;
}

// Fatigue still on the creep when the next tick's user code runs.
// movement.js sets fatigue to (non-MOVE parts, plus filled CARRY) times the
// DESTINATION terrain: road 1, plain 2, swamp 10. It does not divide by MOVE.
// tick.js then subtracts 2 * MOVE effectiveness (XZHO2 counts as 4) in the
// same tick. A step onto an exit from inside the room sets fatigue to 0;
// callers pass factor 0 for that step. Above 0 means the next tick cannot move.
function fatigueAfterStep(m, factor) {
    if (!m || m.movePower == null || m.weight == null) return 0;
    const move = m.movePower;
    const weight = m.weight;
    if (move <= 0) return weight > 0 ? 99 : 0;
    const left = weight * factor - 2 * move;
    return left > 0 ? left : 0;
}

// Tower shot at Chebyshev range. Same falloff the game uses: 600 inside 5,
// 150 at 20 and beyond.
function towerShot(dist) {
    if (dist <= 5) return 600;
    if (dist >= 20) return 150;
    return 600 - (450 * (dist - 5)) / 15;
}

// Tower focus-fire on one tile, plus a threat that can reach it.
function tileIncoming(x, y, towers, threats) {
    const towerList = towers || [];
    const threatList = threats || [];
    let dmg = 0;
    for (let i = 0; i < towerList.length; i++) {
        const tower = towerList[i];
        const mult = tower.mult > 0 ? tower.mult : 1;
        dmg += towerShot(chebyshev(x, y, tower.x, tower.y)) * mult;
    }
    for (let i = 0; i < threatList.length; i++) {
        const reach = threatList[i].range > 0 ? threatList[i].range : 3;
        if (chebyshev(x, y, threatList[i].x, threatList[i].y) <= reach) dmg += 600;
    }
    return dmg;
}

// Heal that can land on one member. Own heal counts in full. A squadmate
// first keeps enough to cover the focus-fire on their own tile, and only
// the spare moves: full at range 1, a third at range 2–3.
function memberCover(slots, ax, ay, towers, threats) {
    const n = slots.length;
    const pos = [];
    const incoming = [];
    for (let i = 0; i < n; i++) {
        const x = ax + slots[i].ox;
        const y = ay + slots[i].oy;
        pos.push({x: x, y: y, heal: slots[i].heal || 0, name: slots[i].name});
        incoming.push(tileIncoming(x, y, towers, threats));
    }
    let worst = 0;
    const deliver = [];
    const parts = [];
    for (let i = 0; i < n; i++) {
        let got = pos[i].heal;
        for (let j = 0; j < n; j++) {
            if (j === i) continue;
            const spare = pos[j].heal - incoming[j];
            if (!(spare > 0)) continue;
            const range = chebyshev(pos[i].x, pos[i].y, pos[j].x, pos[j].y);
            if (range <= 1) got += spare;
            else if (range <= 3) got += spare / 3;
        }
        deliver.push(got);
        if (incoming[i] > incoming[worst]) worst = i;
        parts.push((pos[i].name || i) + ':' + Math.round(incoming[i]) + '/' + Math.round(got));
    }
    return {
        dmg: incoming[worst] || 0,
        heal: deliver[worst] || 0,
        covered: n > 0 && deliver[worst] >= incoming[worst],
        creeps: parts.join(' '),
    };
}

function focusPoint(towers, threats, fallback) {
    const focus = (towers && towers.length) ? towers : (threats || []);
    let x = 0;
    let y = 0;
    for (let i = 0; i < focus.length; i++) {
        x += focus[i].x;
        y += focus[i].y;
    }
    if (!focus.length) return {x: fallback.x, y: fallback.y};
    return {x: x / focus.length, y: y / focus.length};
}

function stepFurther(min, cx, cy, costAt) {
    let best = 0;
    let bestAway = chebyshev(min.x, min.y, cx, cy);
    for (let d = 1; d <= 8; d++) {
        const nx = min.x + DX[d];
        const ny = min.y + DY[d];
        if (nx < 2 || ny < 2 || nx > 46 || ny > 46) continue;
        if (!slotsOpen(nx, ny, costAt)) continue;
        const away = chebyshev(nx, ny, cx, cy);
        if (away > bestAway) {
            bestAway = away;
            best = d;
        }
    }
    return best;
}

// Nearest 2×2 where the hottest creep's focus-fire is covered by the heal
// that can reach that creep. A fresh pullback, or one whose hits are still
// falling, takes a step even when the current tile is already covered.
// noSafe means no in-room tile covers that creep.
function pullbackPark(members, costAt, towers, threats, heal) {
    const list = members || [];
    const opts = heal && typeof heal === 'object' ? heal : null;
    const budget = opts ? (opts.heal || 0) : (heal > 0 ? heal : 0);
    const mustStep = !!(opts && opts.mustStep);
    if (!isSquare(list)) {
        let hot = 0;
        let healSum = 0;
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m) continue;
            healSum += m.heal > 0 ? m.heal : 0;
            const dmg = tileIncoming(m.x, m.y, towers, threats);
            if (dmg > hot) hot = dmg;
        }
        const heal = healSum > 0 ? healSum : budget;
        const alt = pickAnchor(list, costAt, 3, null);
        if (alt && slotsOpen(alt.x, alt.y, costAt)) {
            return {
                x: alt.x, y: alt.y, dmg: hot, heal: heal, next: hot, nextHeal: heal,
                dir: 0, hold: false, covered: heal >= hot, noSafe: false, creeps: '',
            };
        }
        return {x: 0, y: 0, dmg: hot, heal: heal, next: hot, nextHeal: heal, dir: 0, hold: false, covered: false, noSafe: true, creeps: ''};
    }
    const min = squareMin(list);
    const slots = [];
    let anyHeal = false;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const part = m.heal > 0 ? m.heal : 0;
        if (part > 0) anyHeal = true;
        slots.push({ox: m.x - min.x, oy: m.y - min.y, heal: part, name: m.name});
    }
    if (!anyHeal && budget > 0) {
        for (let i = 0; i < slots.length; i++) slots[i].heal = budget;
    }
    const here = memberCover(slots, min.x, min.y, towers, threats);
    const bare = {x: min.x, y: min.y, dmg: here.dmg, heal: here.heal, next: here.dmg, nextHeal: here.heal, dir: 0, hold: false, covered: here.covered, noSafe: false, creeps: here.creeps};
    if (!anyHeal && !(budget > 0)) return bare;
    const center = focusPoint(towers, threats, min);
    if (here.covered && !mustStep) {
        bare.hold = true;
        return bare;
    }
    if (here.covered && mustStep) {
        const dir = stepFurther(min, center.x, center.y, costAt);
        const nx = dir ? min.x + DX[dir] : min.x;
        const ny = dir ? min.y + DY[dir] : min.y;
        const nxt = memberCover(slots, nx, ny, towers, threats);
        return {
            x: nx, y: ny, dmg: here.dmg, heal: here.heal, next: nxt.dmg, nextHeal: nxt.heal,
            dir: dir, hold: false, covered: true, noSafe: false, creeps: here.creeps,
        };
    }
    const awayNow = chebyshev(min.x, min.y, center.x, center.y);
    let best = null;
    for (let y = 2; y <= 46; y++) {
        for (let x = 2; x <= 46; x++) {
            if (!slotsOpen(x, y, costAt)) continue;
            const report = memberCover(slots, x, y, towers, threats);
            if (!report.covered) continue;
            const away = chebyshev(x, y, center.x, center.y);
            if (away < awayNow && report.dmg >= here.dmg) continue;
            const dist = chebyshev(x, y, min.x, min.y);
            if (!best || dist < best.dist || (dist === best.dist && report.dmg < best.dmg)) {
                best = {x: x, y: y, dmg: report.dmg, heal: report.heal, dist: dist};
            }
        }
    }
    if (!best) {
        bare.noSafe = true;
        return bare;
    }
    const dx = best.x === min.x ? 0 : (best.x > min.x ? 1 : -1);
    const dy = best.y === min.y ? 0 : (best.y > min.y ? 1 : -1);
    const options = Math.abs(best.x - min.x) >= Math.abs(best.y - min.y)
        ? [dirFromDelta(dx, 0), dirFromDelta(dx, dy), dirFromDelta(0, dy)]
        : [dirFromDelta(0, dy), dirFromDelta(dx, dy), dirFromDelta(dx, 0)];
    let dir = 0;
    for (let i = 0; i < options.length; i++) {
        const d = options[i];
        if (!d) continue;
        const nx = min.x + DX[d];
        const ny = min.y + DY[d];
        if (nx < 2 || ny < 2 || nx > 46 || ny > 46) continue;
        if (!slotsOpen(nx, ny, costAt)) continue;
        dir = d;
        break;
    }
    const nx = dir ? min.x + DX[dir] : min.x;
    const ny = dir ? min.y + DY[dir] : min.y;
    const nxt = memberCover(slots, nx, ny, towers, threats);
    return {
        x: best.x, y: best.y, dmg: here.dmg, heal: here.heal, next: nxt.dmg, nextHeal: nxt.heal,
        dir: dir, hold: false, covered: false, noSafe: false, creeps: here.creeps,
    };
}

// On the room edge that dir leaves through (1 top, 3 right, 5 bottom, 7 left).
function onFacingEdge(x, y, dir) {
    if (dir === 1) return y === 0;
    if (dir === 5) return y === 49;
    if (dir === 3) return x === 49;
    if (dir === 7) return x === 0;
    return false;
}

function roomsOf(members) {
    const counts = Object.create(null);
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || !m.room) continue;
        counts[m.room] = (counts[m.room] || 0) + 1;
    }
    return counts;
}

function majorityRoom(members, goalRoom) {
    const counts = roomsOf(members);
    const names = Object.keys(counts);
    if (!names.length) return goalRoom || '';
    let best = names[0];
    let n = counts[best] || 0;
    for (let i = 1; i < names.length; i++) {
        const room = names[i];
        const c = counts[room] || 0;
        if (c > n || (c === n && goalRoom && room === goalRoom)) {
            best = room;
            n = c;
        }
    }
    return best;
}

function doorBandSplit(members, cross) {
    if (!cross || !cross.dir || !cross.to) return false;
    const list = members || [];
    let here = 0;
    let there = 0;
    let hereDoor = 0;
    let thereDoor = 0;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (m.room === cross.to) {
            there++;
            if (entryDepth(m, cross.dir) <= 1) thereDoor++;
        } else if (!cross.from || m.room === cross.from) {
            here++;
            if (exitDistance(m, cross.dir) <= 2) hereDoor++;
        }
    }
    return here > 0 && there > 0 && hereDoor === here && thereDoor === there;
}

// True when any body is on the door this cross is using (approach, exit,
// or first inland tiles in dest). A live door-band is a roll even if the
// four are already a 2x2 in one room.
function inDoorBand(members, cross) {
    if (!cross || !cross.dir) return false;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (cross.to && m.room === cross.to && entryDepth(m, cross.dir) <= 2) return true;
        if ((!cross.from || m.room === cross.from) && exitDistance(m, cross.dir) <= 2) return true;
    }
    return false;
}

// Read swamp and fatigue once. derive* and the stall clock consume these
// fields; they do not walk the cost grid again.
function fillSquadFacts(members, facts) {
    const f = facts || {};
    if (f.worldReady) return f;
    const list = members || [];
    const live = f.cross && !f.cross.done ? f.cross : null;
    const sq = f.sq || {};
    const leader = f.leader;
    let same = f.sameRoom;
    if (!same) {
        same = [];
        const room = (leader && leader.room) || (list[0] && list[0].room);
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].room === room) same.push(list[i]);
        }
        f.sameRoom = same;
    }
    const tired = anyFatigue(list);
    f.anyFatigue = tired;
    f.lateSwamp = !!(live && sq.rollSwamp && !live.blocked);
    f.swampArrival = !!(live && !live.blocked
        && justReachedSwamp(list, sq.posKey, leader, f.costAt, f.costAtFrom));
    f.rollHold = f.lateSwamp || f.swampArrival || !!(live && tired && !live.blocked);
    f.squareSwamp = !live && isSquare(same)
        && justReachedSwamp(same, sq.posKey, leader, f.costAt, f.costAtFrom);
    f.fatigueWait = f.rollHold || f.squareSwamp
        || !!(live && live.wait && !live.blocked) || squareFatigued(same);
    f.worldReady = 1;
    return f;
}

// formed: 2x2 in one room, not on a live door. roll: door-band this tick
// (split or still on the exit). catchup: at least one body is not in the
// target room. file: a gap under 2 wide. form: assembling a 2x2. A retreat
// split whose cross.to is not the goal room is catch-up toward staging.
// Formed and roll are the 2x2: any tired member holds the whole square.
// A straggler is not that square. Pure: facts are already filled.
function squadMoveMode(members, cross, facts) {
    const f = facts || {};
    const list = members || [];
    if (list.length !== 4) return list.length ? 'form' : '';
    if (f.gap) return 'file';
    const counts = roomsOf(list);
    const split = Object.keys(counts).length > 1;
    if (split) {
        if (f.retreating && f.goalRoom && cross && cross.to && cross.to !== f.goalRoom) {
            return 'catchup';
        }
        return doorBandSplit(list, cross) ? 'roll' : 'catchup';
    }
    if (cross && inDoorBand(list, cross)) return 'roll';
    if (isSquare(list)) return 'formed';
    return 'form';
}

// A formed square in dest leaves together or not at all. This is the
// all-four-or-hold rule applied to the exit, not a geometry latch.
function leaveTogetherIntents(intents, members, combatRoom, exitDir) {
    if (!combatRoom || !members || members.length !== 4) return null;
    const onto = [];
    let inCombat = 0;
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m || m.room !== combatRoom) continue;
        inCombat++;
        const step = intents[m.name];
        const dir = step && step.dir;
        const nx = dir ? m.x + DX[dir] : m.x;
        const ny = dir ? m.y + DY[dir] : m.y;
        const onRow = m.x === 0 || m.y === 0 || m.x === 49 || m.y === 49;
        const landRow = nx === 0 || ny === 0 || nx === 49 || ny === 49;
        const touch = (dir && (edgeExitStep(m.x, m.y, dir) || landRow)) || onRow;
        if (touch) onto.push(m);
    }
    if (inCombat !== 4 || !onto.length || onto.length === 4) return null;
    let shared = -1;
    let same = true;
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m || m.room !== combatRoom) continue;
        const step = intents[m.name];
        const dir = step && step.dir || 0;
        if (shared < 0) shared = dir;
        else if (dir !== shared) same = false;
    }
    if (same && shared > 0) return null;
    const over = Object.create(null);
    for (let i = 0; i < onto.length; i++) {
        const m = onto[i];
        const step = intents[m.name];
        const inland = inlandDir(m.x, m.y);
        const filing = step && (step.source === 'file' || step.action === 'exit' || step.action === 'stage');
        let worsens = false;
        if (exitDir && inland) {
            const nx = m.x + DX[inland];
            const ny = m.y + DY[inland];
            if (nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49) {
                worsens = exitDistance({x: nx, y: ny}, exitDir) > exitDistance(m, exitDir);
            }
        }
        const onExit = m.x === 0 || m.y === 0 || m.x === 49 || m.y === 49;
        if (onExit && inland) {
            over[m.name] = {dir: inland, source: 'pack', action: 'inland', reason: 'together'};
        } else if (filing || worsens) {
            over[m.name] = {dir: 0, source: 'hold', action: 'stage', reason: 'together'};
        } else {
            over[m.name] = inland
                ? {dir: inland, source: 'pack', action: 'inland', reason: 'together'}
                : {dir: 0, source: 'hold', action: 'hold', reason: 'together'};
        }
    }
    return over;
}

function formedLeaveTogether(intents, members, combatRoom, exitDir) {
    const over = leaveTogetherIntents(intents, members, combatRoom, exitDir);
    if (!over) return;
    const names = Object.keys(over);
    for (let i = 0; i < names.length; i++) intents[names[i]] = over[names[i]];
}

function copyIntent(step) {
    if (!step) return {dir: 0, source: 'hold', action: 'hold'};
    const out = Object.create(null);
    const keys = Object.keys(step);
    for (let i = 0; i < keys.length; i++) out[keys[i]] = step[keys[i]];
    if (out.dir == null) out.dir = 0;
    return out;
}

function takeProposed(members, proposed) {
    const intents = Object.create(null);
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        intents[m.name] = copyIntent(proposed && proposed[m.name]);
    }
    return intents;
}

function replaceIntents(dst, src) {
    if (!dst || !src) return;
    const old = Object.keys(dst);
    for (let i = 0; i < old.length; i++) delete dst[old[i]];
    const names = Object.keys(src);
    for (let i = 0; i < names.length; i++) dst[names[i]] = src[names[i]];
}

function holdIntent(reason, fat) {
    const step = {dir: 0, source: 'hold', action: 'wait', reason: reason || 'hold'};
    if (fat) step.fat = fat;
    return step;
}

function inlandIntent(m, reason) {
    const inland = inlandDir(m.x, m.y);
    return inland
        ? {dir: inland, source: 'pack', action: 'inland', reason: reason || 'inland'}
        : holdIntent(reason);
}

function landsOnExit(m, dir) {
    if (!m || !dir) return false;
    const nx = m.x + DX[dir];
    const ny = m.y + DY[dir];
    return nx <= 0 || ny <= 0 || nx >= 49 || ny >= 49;
}

function stampCrossReason(step, m, cross) {
    if (!step || !cross || cross.sub !== 'cross' || step.dir !== cross.dir) return step;
    if (cross.to && m && m.room === cross.to) return step;
    if (cross.forced) {
        step.reason = 'lane-forced';
        step.scan = cross.scan || '';
    } else if (cross.body) {
        step.reason = 'body-forced';
        step.predict = cross.predict || '';
    }
    return step;
}

function markChain(chain, list, m, inward) {
    if (!m || chain[m.name]) return;
    chain[m.name] = 1;
    if (edgeExitStep(m.x, m.y, inward)) return;
    const nx = m.x + DX[inward];
    const ny = m.y + DY[inward];
    if (nx < 0 || ny < 0 || nx > 49 || ny > 49 || onEdge(nx, ny)) return;
    const occ = memberOn(list, m.room, nx, ny);
    if (occ) markChain(chain, list, occ, inward);
}

// Dest-room geometry for a roll: who is outside, rear depth, inland chain,
// and whether the four across are still unformed. Each dest body reads this
// once; nothing later overwrites it.
function destGeometry(members, cross, goalRoom) {
    const list = members || [];
    const info = cross && cross.dir && cross.to ? cross : inferCross(list, goalRoom);
    const g = {
        info: info, inward: 0, outside: false, rear: 99, skip: false,
        unformed: false, back: 0, dir: 0, chain: Object.create(null),
        noInfo: false, room: '',
    };
    if (info && info.to) {
        const backHop = info.from ? exitToward(info.to, info.from) : null;
        g.inward = backHop ? oppositeDir(backHop.dir) : info.dir;
        if (!g.inward) return g;
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m) continue;
            if (m.room !== info.to) g.outside = true;
            else {
                const depth = entryDepth(m, g.inward);
                if (depth < g.rear) g.rear = depth;
            }
        }
        if (!g.outside && g.rear >= 3 && !(cross && cross.to)) g.skip = true;
        if (!g.skip) {
            for (let i = 0; i < list.length; i++) {
                const m = list[i];
                if (!m || (m.fatigue || 0) > 0 || m.room !== info.to) continue;
                const depth = entryDepth(m, g.inward);
                if (g.outside && depth > 0) continue;
                if (depth !== 0 && (g.outside || depth !== g.rear)) continue;
                markChain(g.chain, list, m, g.inward);
            }
        }
        if (cross && cross.to && cross.dir && !g.outside) {
            const inside = [];
            for (let i = 0; i < list.length; i++) {
                if (list[i] && list[i].room === cross.to) inside.push(list[i]);
            }
            if (inside.length === 4 && !isSquare(inside)) {
                g.unformed = true;
                g.dir = cross.dir;
                g.back = 1e9;
                for (let i = 0; i < inside.length; i++) {
                    const s = inside[i].x * DX[g.dir] + inside[i].y * DY[g.dir];
                    if (s < g.back) g.back = s;
                }
            }
        }
        return g;
    }
    g.noInfo = true;
    let inward = 0;
    let room = goalRoom || '';
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || !onEdge(m.x, m.y)) continue;
        if (goalRoom && m.room !== goalRoom) continue;
        inward = inlandDir(m.x, m.y);
        room = m.room;
        break;
    }
    if (!inward) return g;
    g.inward = inward;
    g.room = room;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.room !== room) continue;
        const depth = entryDepth(m, inward);
        if (depth < g.rear) g.rear = depth;
    }
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || (m.fatigue || 0) > 0 || m.room !== room) continue;
        if (entryDepth(m, inward) !== 0) continue;
        markChain(g.chain, list, m, inward);
    }
    return g;
}

function destCostFor(destRoom, f) {
    if (!destRoom || !f) return null;
    const leaderRoom = f.leader && f.leader.room;
    if (!leaderRoom || destRoom === leaderRoom) return f.costAt || null;
    if (f.costAtFar && ((f.cross && f.cross.to === destRoom) || f.goalRoom === destRoom)) {
        return f.costAtFar;
    }
    return null;
}

function destSlideCandidates(inward) {
    if (inward === 1) return [2, 8, 3, 7];
    if (inward === 5) return [4, 6, 3, 7];
    if (inward === 3) return [2, 4, 1, 5];
    if (inward === 7) return [8, 6, 1, 5];
    return [];
}

function destStepDir(m, inward, list, costAt, claimed, out, allowEdge) {
    if (!inward) return 0;
    const nx = m.x + DX[inward];
    const ny = m.y + DY[inward];
    const directOpen = nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49
        && !onEdge(nx, ny)
        && !edgeExitStep(m.x, m.y, inward)
        && (!costAt || costAt(nx, ny) < BLOCKED);
    if (directOpen && !(claimed && claimed[nx + ',' + ny] && claimed[nx + ',' + ny] !== m.name)) {
        return inward;
    }
    const cands = destSlideCandidates(inward);
    for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < cands.length; i++) {
            const d = cands[i];
            const tx = m.x + DX[d];
            const ty = m.y + DY[d];
            const inlandTile = tx >= 1 && ty >= 1 && tx <= 48 && ty <= 48;
            const edgeSlide = !!(allowEdge && onEdge(m.x, m.y) && tx >= 0 && ty >= 0 && tx <= 49 && ty <= 49
                && onEdge(tx, ty) && !edgeExitStep(m.x, m.y, d));
            if (!inlandTile && !edgeSlide) continue;
            if (costAt && costAt(tx, ty) >= BLOCKED) continue;
            const key = tx + ',' + ty;
            if (claimed && claimed[key] && claimed[key] !== m.name) continue;
            const occ = memberOn(list, m.room, tx, ty);
            if (occ && occ.name !== m.name) {
                if (pass === 0) continue;
                const os = out && out[occ.name];
                const leaves = !!(os && os.dir && (occ.x + DX[os.dir] !== tx || occ.y + DY[os.dir] !== ty));
                if (!leaves) continue;
            }
            return d;
        }
    }
    return 0;
}

function resolveDestIntents(list, geom, costAt, fallbackFn) {
    const out = Object.create(null);
    const destRoom = (geom.info && geom.info.to) || (geom.noInfo && geom.room) || '';
    if (!destRoom || !geom.inward) return out;
    const claimed = Object.create(null);
    const blocked = [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.room !== destRoom) continue;
        const intent = destBodyIntent(m, geom);
        if (!intent) continue;
        if (intent.action === 'inland' && intent.reason === 'roll-in' && costAt) {
            const nx = m.x + DX[intent.dir];
            const ny = m.y + DY[intent.dir];
            const open = nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49
                && !onEdge(nx, ny)
                && !edgeExitStep(m.x, m.y, intent.dir)
                && costAt(nx, ny) < BLOCKED;
            if (!open) {
                blocked.push(m);
                continue;
            }
            claimed[nx + ',' + ny] = m.name;
        }
        out[m.name] = intent;
    }
    for (let i = 0; i < blocked.length; i++) {
        const m = blocked[i];
        const dir = destStepDir(m, geom.inward, list, costAt, claimed, out, geom.outside);
        if (dir) {
            claimed[(m.x + DX[dir]) + ',' + (m.y + DY[dir])] = m.name;
            out[m.name] = {dir: dir, source: 'pack', action: 'inland', reason: dir === geom.inward ? 'roll-in' : 'roll-slide'};
        } else {
            out[m.name] = holdIntent('blocked');
        }
    }
    if (fallbackFn) {
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m || m.room !== destRoom || out[m.name]) continue;
            out[m.name] = fallbackFn(m);
        }
    }
    // Cascade: a roll-in step onto a tile whose occupant is holding
    // (blocked inland, tired, or waiting in the room) cannot be realized.
    // Cancel it to a hold instead of issuing a doomed move into the holder
    // every tick; columnReady() then correctly holds the near-side pair
    // at the door instead of waving it onto the exit tile.
    let changed = true;
    while (changed) {
        changed = false;
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m || m.room !== destRoom) continue;
            const intent = out[m.name];
            if (!intent || !intent.dir || intent.action !== 'inland') continue;
            const nx = m.x + DX[intent.dir];
            const ny = m.y + DY[intent.dir];
            const occ = memberOn(list, destRoom, nx, ny);
            if (!occ || occ.name === m.name) continue;
            const occIntent = out[occ.name];
            const occDir = occIntent && occIntent.dir || 0;
            const leaves = occDir && (occ.x + DX[occDir] !== nx || occ.y + DY[occDir] !== ny);
            const swap = occDir && occ.x + DX[occDir] === m.x && occ.y + DY[occDir] === m.y;
            if (!leaves && !swap) {
                out[m.name] = holdIntent('blocked');
                changed = true;
            }
        }
    }
    return out;
}

function destBodyIntent(m, g) {
    if (!m || !g) return null;
    if (g.info && g.info.to) {
        if (m.room !== g.info.to) return null;
        if (g.unformed && (m.x * DX[g.dir] + m.y * DY[g.dir]) > g.back + 1 && !onEdge(m.x, m.y)
            && entryDepth(m, g.inward) >= 2) {
            return holdIntent('reform', m.fatigue || 0);
        }
        if (g.skip) return null;
        if ((m.fatigue || 0) > 0) return holdIntent('tired', m.fatigue);
        const depth = entryDepth(m, g.inward);
        // Depth 1 (first inland row) must roll when the rear is still on
        // the exit or still crossing. Holding it cancelled the y=49
        // roll-in onto a holder, which auto-transferred (stage4 oscillate).
        if (g.chain[m.name] || depth === 0 || (depth === 1 && !g.outside && g.rear === 0)
            || (!g.outside && depth === g.rear)) {
            return {dir: g.inward, source: 'pack', action: 'inland', reason: 'roll-in'};
        }
        if (g.outside || depth > g.rear) {
            return holdIntent(g.outside ? 'room' : 'reform', m.fatigue || 0);
        }
        return null;
    }
    if (g.noInfo && g.inward && m.room === g.room) {
        if ((m.fatigue || 0) > 0) return null;
        const depth = entryDepth(m, g.inward);
        if (g.chain[m.name] || depth === 0) {
            return {dir: g.inward, source: 'pack', action: 'inland', reason: 'roll-in'};
        }
        if (depth > g.rear) return holdIntent('reform', m.fatigue || 0);
    }
    return null;
}

// One rule for a formed or rolling 2x2: any tired member holds the square.
// Dest-room arrivals still step inland off an exit. A straggler is not this square.
function tiredSquareIntents(members, facts) {
    const f = facts || {};
    const list = members || [];
    if (!(anyFatigue(list) || f.squareSwamp || f.rollHold)) return null;
    const geom = destGeometry(list, f.cross, f.goalRoom || f.safeRoom);
    const intents = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const dest = destBodyIntent(m, geom);
        if (dest) intents[m.name] = dest;
        else if ((!geom.info || !geom.info.to || m.room === geom.info.to) && onEdge(m.x, m.y) && (m.fatigue || 0) === 0) {
            intents[m.name] = inlandIntent(m, 'roll-in');
        } else {
            intents[m.name] = holdIntent('tired', m.fatigue);
        }
    }
    return intents;
}

function continueRollCross(members, cross, goalRoom) {
    if (anyFatigue(members)) return null;
    const info = cross && cross.dir && cross.to ? cross : inferCross(members, goalRoom);
    if (!info || !info.dir || !info.to) return null;
    const dir = info.dir;
    const back = info.from ? exitToward(info.to, info.from) : null;
    const list = members || [];
    let inside = 0;
    let outside = 0;
    let shallow = false;
    let stepped = false;
    let along = 49;
    const horizontal = dir === 1 || dir === 5;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (m.room === info.to) {
            inside++;
            if (entryDepth(m, dir) <= 1) shallow = true;
            const column = horizontal ? m.x : m.y;
            if (column < along) along = column;
            if (entryDepth(m, dir) !== 0) continue;
            if (back && dir === back.dir) continue;
            if (edgeExitStep(m.x, m.y, dir)) continue;
            const nx = m.x + DX[dir];
            const ny = m.y + DY[dir];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49 || onEdge(nx, ny)) continue;
            stepped = true;
        } else outside++;
    }
    if (!inside || (!outside && !shallow) || !stepped) return null;
    return {dir: dir, from: info.from, to: info.to, along: info.along != null ? info.along : along};
}

function columnHoldIntent(m, list, step, cross, destIntents, goalRoom) {
    const info = cross && cross.dir && cross.to ? cross : inferCross(list, goalRoom);
    if (!m || !info || !info.to || m.room === info.to) return null;
    const dir = step && step.dir || 0;
    if (!dir) return null;
    const hop = exitToward(m.room, info.to);
    if (!hop || dir !== hop.dir) return null;
    const nx = m.x + DX[dir];
    const ny = m.y + DY[dir];
    if (!(edgeExitStep(m.x, m.y, dir) || onEdge(nx, ny))) return null;
    const col = destColumn(m, dir);
    if (!col || columnReady(list, col.tiles, info.to, col.inward, destIntents)) return null;
    // Hold on the exit tile instead of stepping back inland: stepping back
    // and then re-approaching when the column flickers ready oscillates
    // the near-side pair on the door band (y=1 <-> y=0) without progress.
    // The cross resumes from here once the dest column actually clears.
    return holdIntent('column');
}

// File: per-body steps through a gap under 2 wide. Stay in this room
// until the gap is clear — do not step onto an exit.
function deriveFile(members, facts) {
    const f = facts || {};
    const intents = takeProposed(members, f.proposed);
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const step = m && intents[m.name];
        const dir = step && step.dir;
        if (!m || !dir || onEdge(m.x, m.y)) continue;
        if (landsOnExit(m, dir)) intents[m.name] = holdIntent('wait');
    }
    return {intents: intents, cross: null};
}

// Roll: door-band split. Front pair crosses, back pair moves up, arrivals
// step inland. Any tired member holds the whole 2x2. Never sit on an
// exit. Column must be free before the next body steps onto it. Far-side
// landing walls hold the packed square until plan() gives up that door.
function deriveRoll(members, facts) {
    const f = facts || {};
    const list = members || [];
    const goalRoom = f.goalRoom || f.safeRoom;
    let nextCross = f.cross;
    const tired = !!(f.anyFatigue || f.squareSwamp || f.rollHold);
    if (!tired && !nextCross) {
        const inferred = continueRollCross(list, f.cross, goalRoom);
        if (inferred) nextCross = inferred;
    }
    const geom = destGeometry(list, nextCross, goalRoom);
    const destRoom = (geom.info && geom.info.to) || (geom.noInfo && geom.room) || '';
    const destCost = destCostFor(destRoom, f);
    const destIntents = resolveDestIntents(
        list,
        geom,
        destCost,
        tired ? null : function (m) { return copyIntent(f.proposed && f.proposed[m.name]); }
    );
    const blocked = !!(nextCross && nextCross.blocked && !nextCross.forced);
    const intents = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (tired) {
            const dest = destIntents[m.name];
            if (dest) intents[m.name] = dest;
            // Only a dest-room body on the arrival edge steps inland. A
            // non-dest body standing on the old room's exit tile must hold:
            // stepping "inland" there walks it back out of the crossing,
            // which oscillated the roll at the door and stalled the quad.
            else if (destRoom && m.room === destRoom && onEdge(m.x, m.y) && (m.fatigue || 0) === 0) {
                const inward = geom.inward || inlandDir(m.x, m.y);
                const ed = destStepDir(m, inward, list, destCost, null, destIntents);
                intents[m.name] = ed
                    ? {dir: ed, source: 'pack', action: 'inland', reason: ed === inward ? 'roll-in' : 'roll-slide'}
                    : holdIntent('blocked');
            } else {
                intents[m.name] = holdIntent('tired', m.fatigue);
            }
            continue;
        }
        if (destIntents[m.name]) {
            intents[m.name] = destIntents[m.name];
            continue;
        }
        // Dest inland blocked: still finish the near-side cross once anyone
        // is already in dest. Holding the near pair here is the 2+2 door
        // stall (lowtower-1-def dealt=0). Only hold before the first body
        // lands, so nobody walks onto a walled dest exit.
        if (blocked) {
            let destHas = false;
            for (let j = 0; j < list.length; j++) {
                if (list[j] && destRoom && list[j].room === destRoom) destHas = true;
            }
            if (!destHas) {
                intents[m.name] = holdIntent('blocked');
                continue;
            }
        }
        const proposed = f.proposed && f.proposed[m.name];
        const held = columnHoldIntent(m, list, proposed, nextCross, destIntents, goalRoom);
        intents[m.name] = stampCrossReason(held || copyIntent(proposed), m, nextCross);
    }
    return {intents: intents, cross: nextCross};
}

// Catch-up: at least one body is not in the target room. Each body not
// there hops toward it. Bodies already there wait, or step inland if
// they are on an exit. Target room is goalRoom when retreating, else
// the majority room. A straggler is never rewritten off an exit it
// still needs. No facing-edge test.
function deriveCatchup(members, facts) {
    const f = facts || {};
    const list = members || [];
    const goalRoom = f.goalRoom || f.safeRoom;
    const want = (f.retreating && goalRoom) ? goalRoom : majorityRoom(list, goalRoom);
    let fromRoom = '';
    for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].room !== want) fromRoom = list[i].room;
    }
    const into = fromRoom ? exitToward(fromRoom, want) : null;
    const arrival = into ? {dir: into.dir, from: fromRoom, to: want} : f.cross;
    const geom = destGeometry(list, arrival, want);
    const destCost = destCostFor(want, f);
    const destIntents = resolveDestIntents(list, geom, destCost, function (m) {
        if (onEdge(m.x, m.y) && (m.fatigue || 0) === 0) {
            const inward = geom.inward || inlandDir(m.x, m.y);
            const ed = destStepDir(m, inward, list, destCost, null, null);
            return ed
                ? {dir: ed, source: 'pack', action: 'inland', reason: ed === inward ? 'stay' : 'roll-slide'}
                : holdIntent('blocked');
        }
        return holdIntent('room', m.fatigue || 0);
    });
    const intents = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (m.room !== want) {
            if ((m.fatigue || 0) > 0) {
                intents[m.name] = holdIntent('tired', m.fatigue);
                continue;
            }
            const hop = exitToward(m.room, want);
            intents[m.name] = hop
                ? {dir: hop.dir, source: 'pack', action: 'cross', reason: 'catchup'}
                : holdIntent('catchup');
            continue;
        }
        intents[m.name] = destIntents[m.name] || holdIntent('room', m.fatigue || 0);
    }
    return {intents: intents, cross: f.cross};
}

// Form: assembling a 2x2 in this room. Keep proposed slot steps. Do not
// land on an exit (form one tile back). A body already on an exit steps
// inland. Dest-leave-together if all four are already in dest.
function deriveForm(members, facts) {
    const f = facts || {};
    const list = members || [];
    const dest = f.dest;
    const here = list[0] && list[0].room;
    const geom = destGeometry(list, f.cross, here || f.goalRoom || f.safeRoom);
    const destRoom = (geom.info && geom.info.to) || (geom.noInfo && geom.room) || here || '';
    const destCost = destCostFor(destRoom, f);
    const destIntents = resolveDestIntents(list, geom, destCost);
    const draft = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const fromDest = destIntents[m.name];
        let step = (fromDest && fromDest.reason !== 'blocked')
            ? fromDest
            : copyIntent(f.proposed && f.proposed[m.name]);
        if (onEdge(m.x, m.y) && (m.fatigue || 0) === 0 && (!step || !step.dir)) {
            const inward = geom.inward || inlandDir(m.x, m.y);
            const ed = destStepDir(m, inward, list, destCost, null, destIntents);
            step = ed
                ? {dir: ed, source: 'pack', action: 'inland', reason: ed === inward ? 'roll-in' : 'roll-slide'}
                : holdIntent('blocked');
        }
        const dir = step && step.dir || 0;
        if (dest && m.room !== dest && landsOnExit(m, dir)) step = holdIntent('stage');
        draft[m.name] = step;
    }
    const together = dest ? leaveTogetherIntents(draft, list, dest, f.exitDir) : null;
    const intents = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        intents[m.name] = (together && together[m.name]) || draft[m.name];
    }
    return {intents: intents, cross: f.cross};
}

// Formed: 2x2 in one room. Shared step or all hold. Any tired member
// holds the whole square. In dest, all four leave together or none do.
// Retreating in the goal room: dest-ward is not the target, so those
// bodies hold or step inland.
function deriveFormed(members, facts) {
    const f = facts || {};
    const list = members || [];
    const held = tiredSquareIntents(list, f);
    if (held) return {intents: held, cross: f.cross};
    const dest = f.dest;
    const goalRoom = f.goalRoom || f.safeRoom;
    const proposed = takeProposed(list, f.proposed);
    const together = dest ? leaveTogetherIntents(proposed, list, dest, f.exitDir) : null;
    const leave = (f.retreating && goalRoom && dest && goalRoom !== dest)
        ? exitToward(goalRoom, dest) : null;
    const intents = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const step = proposed[m.name];
        const dir = step && step.dir || 0;
        if (leave && m.room === goalRoom && dir === leave.dir) {
            intents[m.name] = onEdge(m.x, m.y) ? inlandIntent(m, 'stay') : holdIntent('stay');
        } else {
            intents[m.name] = (together && together[m.name]) || step;
        }
    }
    return {intents: intents, cross: f.cross};
}

// Classify once from filled facts, then each mode writes every body's
// intent once. plan() may pass a proposed target (travel dir, assemble
// slots, file path); modes copy it into the write, they do not stack
// rewrites on a shared draft. Catch-up ignores proposed dest-ward dirs.
function squadStep(intents, members, facts) {
    const f = fillSquadFacts(members, facts || {});
    const list = members || [];
    if (!intents || list.length !== 4) return f.cross;
    f.proposed = intents;
    const mode = squadMoveMode(list, f.cross, f);
    let derived;
    if (mode === 'file') derived = deriveFile(list, f);
    else if (mode === 'roll') derived = deriveRoll(list, f);
    else if (mode === 'catchup') derived = deriveCatchup(list, f);
    else if (mode === 'form') derived = deriveForm(list, f);
    else derived = deriveFormed(list, f);
    replaceIntents(intents, derived.intents);
    // Derived modes copy proposed steps for some bodies and rewrite others
    // to holds (dest geometry, column waits). A copied step onto a tile
    // whose occupant now holds, or onto the same tile as a mate, cannot be
    // realized; cancel it (cascading) instead of issuing it every tick.
    keepOffSquad(intents, list);
    return derived.cross;
}

function applySquadMove(intents, members, opts) {
    return squadStep(intents, members, opts);
}

// Harness entry. Formed leave-together, plus form-mode staging (unformed
// bodies do not step onto the dest exit). Catch-up and roll are squadStep.
function guardCombatExit(intents, members, combatRoom, safeRoom, exitDir) {
    formedLeaveTogether(intents, members, combatRoom, exitDir);
    const facts = {
        dest: combatRoom, goalRoom: combatRoom, safeRoom: safeRoom, exitDir: exitDir, proposed: intents,
    };
    if (squadMoveMode(members, null, facts) === 'form') {
        const derived = deriveForm(members, facts);
        replaceIntents(intents, derived.intents);
    }
}

// Quietest 2×2 that does not touch the exit ring. A tile inside tower range
// is fine when it is the lowest damage. Null only when the room has no park.
function safeAnchor(members, costAt, towers, threats) {
    const list = members || [];
    const towerList = towers || [];
    const threatList = threats || [];
    if (!towerList.length && !threatList.length) return null;
    let sx = 0;
    let sy = 0;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        sx += list[i].x;
        sy += list[i].y;
        n++;
    }
    const cx = n ? sx / n : 25;
    const cy = n ? sy / n : 25;
    const tiles = [[0, 0], [1, 0], [0, 1], [1, 1]];
    let tx = 0;
    let ty = 0;
    let tn = 0;
    const focus = towerList.length ? towerList : threatList;
    for (let i = 0; i < focus.length; i++) {
        tx += focus[i].x;
        ty += focus[i].y;
        tn++;
    }
    const fx = tn ? tx / tn : cx;
    const fy = tn ? ty / tn : cy;
    let best = null;
    let bestDmg = 1e9;
    let bestAway = -1;
    for (let y = 2; y <= 46; y++) {
        for (let x = 2; x <= 46; x++) {
            if (!slotsOpen(x, y, costAt)) continue;
            let hot = 0;
            let exitish = false;
            for (let t = 0; t < tiles.length; t++) {
                const tx = x + tiles[t][0];
                const ty = y + tiles[t][1];
                if (tx <= 1 || ty <= 1 || tx >= 48 || ty >= 48) exitish = true;
                let dmg = 0;
                for (let i = 0; i < towerList.length; i++) {
                    const tower = towerList[i];
                    const mult = tower.mult > 0 ? tower.mult : 1;
                    dmg += towerShot(chebyshev(tx, ty, tower.x, tower.y)) * mult;
                }
                for (let i = 0; i < threatList.length; i++) {
                    const reach = threatList[i].range > 0 ? threatList[i].range : 3;
                    if (chebyshev(tx, ty, threatList[i].x, threatList[i].y) <= reach) dmg += 600;
                }
                if (dmg > hot) hot = dmg;
            }
            if (exitish) continue;
            // Equal damage is the whole flat zone. The goal is the far side
            // of that zone, not the first quiet tile under the squad.
            const away = chebyshev(x, y, fx, fy);
            if (hot < bestDmg || (hot === bestDmg && away > bestAway)) {
                bestDmg = hot;
                bestAway = away;
                best = {x: x, y: y, dmg: hot};
            }
        }
    }
    return best;
}

// One formed 2×2 step: side-slip out of tower focus, else rotate the
// exposed body off the fire. A tired member holds the whole square.
function defenseIntents(members, model, towers, threats, walkable) {
    if (!members || members.length !== 4) return {why: 'squad', intents: null};
    if (!isSquare(members)) return {why: 'not-square', intents: null};
    if (anyFatigue(members)) return {why: 'fatigue', intents: null};
    let dm = null;
    try { dm = require('defenderModel'); } catch (e) { dm = null; }
    if (!dm) {
        try { dm = require('./defenderModel.js'); } catch (e2) { dm = null; }
    }
    if (!dm) return {why: 'no-module', intents: null};
    let used = model;
    let why = null;
    if (!dm.ready(used)) {
        if (towers && towers.length) {
            // Towers in the room are enough. Closest-body focus is the default
            // until the learned row has six samples.
            used = {n: 6, cl: 80, lo: 0, he: 0, la: 0, sp: 0, al: 0, ss: 100, ak: 0, hl: 0, rg: 3, md: 0, rd: 0, rp: 0, rx: -1, ry: -1};
            why = 'visible-towers';
        } else {
            return {why: 'not-ready', intents: null};
        }
    }
    model = used;
    const open = walkable || function () { return true; };
    const slip = dm.planSideSlip(model, members, towers || [], threats || [], open);
    const slipDir = slip && dirFromDelta(slip.dx, slip.dy);
    // A damage-reducing slip wins. A no-gain or retreat step waits until a
    // useful rotate has been declined, so a tough body still turns into fire.
    if (slip && slip.tier === 'gain' && slipDir) {
        const intents = Object.create(null);
        for (let i = 0; i < members.length; i++) {
            intents[members[i].name] = {dir: slipDir, source: 'slip', action: 'slip'};
        }
        return {kind: 'slip', dir: slipDir, tier: 'gain', why: why, intents: intents};
    }
    const face = dm.planFireFace(model, members, towers || [], threats || []);
    if (face && face.moves && face.moves.length) {
        const byId = Object.create(null);
        for (let i = 0; i < members.length; i++) byId[members[i].id || members[i].name] = members[i];
        const intents = Object.create(null);
        for (let i = 0; i < face.moves.length; i++) {
            const step = face.moves[i];
            const body = byId[step.id];
            if (!body) return {why: 'face-id', intents: null};
            intents[body.name] = {dir: dirFromDelta(step.dx, step.dy) || 0, source: 'rotate', action: 'rotate'};
        }
        return {kind: face.kind, tier: 'face', why: why, intents: intents};
    }
    if (slip && slipDir) {
        const intents = Object.create(null);
        for (let i = 0; i < members.length; i++) {
            intents[members[i].name] = {dir: slipDir, source: 'slip', action: 'slip', reason: slip.tier};
        }
        return {kind: 'slip', dir: slipDir, tier: slip.tier, why: why || slip.tier, intents: intents};
    }
    const spin = towers && towers.length && dm.planSpin ? dm.planSpin(members) : null;
    if (spin && spin.moves && spin.moves.length) {
        const byId = Object.create(null);
        for (let i = 0; i < members.length; i++) byId[members[i].id || members[i].name] = members[i];
        const intents = Object.create(null);
        for (let i = 0; i < spin.moves.length; i++) {
            const step = spin.moves[i];
            const body = byId[step.id];
            if (!body) return {why: 'face-id', intents: null};
            intents[body.name] = {dir: dirFromDelta(step.dx, step.dy) || 0, source: 'rotate', action: 'rotate'};
        }
        return {kind: spin.kind, tier: 'spin', why: why || 'spin', intents: intents};
    }
    if (face && face.kind === 'hold') return {kind: 'hold', why: why || 'face-hold', intents: null};
    let formation = null;
    try { formation = require('pathFormation'); } catch (e) { formation = null; }
    if (!formation) {
        try { formation = require('./pathFinder/pathFormation.js'); } catch (e2) { formation = null; }
    }
    const aim = (towers && towers.length) ? towers[0] : ((threats && threats.length) ? threats[0] : null);
    if (!formation || !formation.planPackedRotation || !aim) return {why: why || 'no-plan', intents: null};
    const spots = [];
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        spots.push({
            id: m.id || m.name,
            x: m.x, y: m.y,
            fatigue: m.fatigue || 0,
            weapon: m.weapon ? 1 : 0,
            leader: !!m.leader,
        });
    }
    const turned = formation.planPackedRotation(spots, aim);
    if (!turned || !turned.moves) return {why: why || 'no-rotate', intents: null};
    const byId = Object.create(null);
    for (let i = 0; i < members.length; i++) byId[members[i].id || members[i].name] = members[i];
    const intents = Object.create(null);
    for (let i = 0; i < turned.moves.length; i++) {
        const step = turned.moves[i];
        const body = byId[step.id];
        if (!body) return {why: 'rotate-id', intents: null};
        intents[body.name] = {dir: step.dir || 0, source: 'rotate', action: 'rotate'};
    }
    return {kind: turned.kind, why: why, intents: intents, orientation: turned.orientation};
}

// True when any body is outside dest or within the two-tile exit ring.
// Pure so the role file does not carry it.
function squadTouchedExit(squad, dest) {
    const list = squad || [];
    for (let i = 0; i < list.length; i++) {
        const body = list[i];
        if (!body || !body.pos) continue;
        if (dest && body.pos.roomName !== dest) return true;
        const x = body.pos.x;
        const y = body.pos.y;
        if (x <= 1 || y <= 1 || x >= 48 || y >= 48) return true;
    }
    return false;
}

const SQUARE_MASK = [[0, 0], [1, 0], [0, 1], [1, 1]];

function squareCanAdvance(anchor, dir, costAt) {
    return !!(dir && anchor && stepCost(anchor.x, anchor.y, dir, SQUARE_MASK, costAt));
}

function openRun(costAt, fixed, horizontal) {
    let best = 0;
    let run = 0;
    for (let i = 0; i < 50; i++) {
        const x = horizontal ? i : fixed;
        const y = horizontal ? fixed : i;
        if (tileOpen(costAt, x, y)) {
            run++;
            if (run > best) best = run;
        } else run = 0;
    }
    return best;
}

function openCell(costAt, fixed, horizontal) {
    for (let i = 0; i < 50; i++) {
        const x = horizontal ? i : fixed;
        const y = horizontal ? fixed : i;
        if (tileOpen(costAt, x, y)) return i;
    }
    return 0;
}

// A row or column narrower than 2 that still has a squad member on it
// or on the far side, and the rest of the squad already past it.
function findGap(members, costAt, goal) {
    const rooms = Object.create(null);
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (!rooms[m.room]) rooms[m.room] = [];
        rooms[m.room].push(m);
    }
    const names = Object.keys(rooms);
    for (let r = 0; r < names.length; r++) {
        const g = rooms[names[r]];
        if (g.length < 2) continue;
        let minX = 49;
        let maxX = 0;
        let minY = 49;
        let maxY = 0;
        for (let i = 0; i < g.length; i++) {
            if (g[i].x < minX) minX = g[i].x;
            if (g[i].x > maxX) maxX = g[i].x;
            if (g[i].y < minY) minY = g[i].y;
            if (g[i].y > maxY) maxY = g[i].y;
        }
        for (let y = minY; y <= maxY; y++) {
            const across = openRun(costAt, y, true);
            if (!(across > 0 && across < 2)) continue;
            if (!cutSplits(g, true, y, goal)) continue;
            return {room: names[r], horizontal: true, line: y, open: openCell(costAt, y, true)};
        }
        for (let x = minX; x <= maxX; x++) {
            const across = openRun(costAt, x, false);
            if (!(across > 0 && across < 2)) continue;
            if (!cutSplits(g, false, x, goal)) continue;
            return {room: names[r], horizontal: false, line: x, open: openCell(costAt, x, false)};
        }
    }
    return null;
}

// True when someone is already past this cut and someone is still on it
// or on the far side. The goal picks which side is past.
function cutSplits(group, horizontal, line, goal) {
    const pastLow = horizontal ? (!goal || goal.y < line) : (!goal || goal.x < line);
    let past = false;
    let pending = false;
    for (let i = 0; i < group.length; i++) {
        const coord = horizontal ? group[i].y : group[i].x;
        if (coord === line) pending = true;
        else if (coord < line) {
            if (pastLow) past = true;
            else pending = true;
        } else if (pastLow) pending = true;
        else past = true;
    }
    return past && pending;
}

// A body still on the far side of a narrow gap steps toward the opening.
// A hold there is the pack that left the trailers sitting on the choke.
function nudgeBehind(intents, members, costAt, gap, goal) {
    if (!gap) return;
    const opening = gap.horizontal ? {x: gap.open, y: gap.line} : {x: gap.line, y: gap.open};
    const low = gap.horizontal ? !goal || goal.y <= gap.line : !goal || goal.x <= gap.line;
    const behind = [];
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.room !== gap.room) continue;
        const coord = gap.horizontal ? m.y : m.x;
        if (low ? coord >= gap.line : coord <= gap.line) behind.push(m);
    }
    const occupied = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (m && m.room === gap.room) occupied[m.x + ',' + m.y] = m.name;
    }
    behind.sort(function (a, b) {
        return chebyshev(a.x, a.y, opening.x, opening.y) - chebyshev(b.x, b.y, opening.x, opening.y);
    });
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.room !== gap.room) continue;
        const intent = intents[m.name];
        if (!intent || !intent.dir) continue;
        delete occupied[m.x + ',' + m.y];
        occupied[(m.x + DX[intent.dir]) + ',' + (m.y + DY[intent.dir])] = m.name;
    }
    for (let i = 0; i < behind.length; i++) {
        const m = behind[i];
        const intent = intents[m.name];
        if (intent && intent.dir) continue;
        const onLine = gap.horizontal ? m.y === gap.line : m.x === gap.line;
        const past = onLine
            ? (gap.horizontal
                ? {x: m.x, y: gap.line + (low ? -1 : 1)}
                : {x: gap.line + (low ? -1 : 1), y: m.y})
            : opening;
        const dir = closerOpen(m, past, costAt, occupied);
        if (!dir) continue;
        intents[m.name] = {dir: dir, source: 'file', action: 'file'};
        delete occupied[m.x + ',' + m.y];
        occupied[(m.x + DX[dir]) + ',' + (m.y + DY[dir])] = m.name;
    }
}

function closerOpen(m, opening, costAt, occupied) {
    const now = chebyshev(m.x, m.y, opening.x, opening.y);
    let best = 0;
    let bestD = now;
    for (let dir = 1; dir <= 8; dir++) {
        const nx = m.x + DX[dir];
        const ny = m.y + DY[dir];
        if (nx < 1 || ny < 1 || nx > 48 || ny > 48) continue;
        if (costAt && costAt(nx, ny) >= BLOCKED) continue;
        if (!landingFree(m.x, m.y, dir, m.name, occupied, false)) continue;
        const d = chebyshev(nx, ny, opening.x, opening.y);
        if (d < bestD) {
            bestD = d;
            best = dir;
        }
    }
    return best;
}

function portalWidth(costAt, dir) {
    let run = 0;
    let best = 0;
    for (let i = 0; i < 50; i++) {
        const t = rankTile(dir, i);
        if (t && tileOpen(costAt, t.ex, t.ey)) {
            run++;
            if (run > best) best = run;
        } else run = 0;
    }
    return best;
}

// The doorway is the open exit run nearest the squad, not a gap on the far wall.
function exitSpan(costAt, dir, prefer) {
    let best = null;
    let start = -1;
    for (let i = 0; i <= 50; i++) {
        const tile = i < 50 ? rankTile(dir, i) : null;
        const open = !!(tile && tileOpen(costAt, tile.ex, tile.ey));
        if (open && start < 0) start = i;
        if (!open && start >= 0) {
            const end = i;
            if (end - start >= 2) {
                const dist = prefer < start ? start - prefer : (prefer > end - 1 ? prefer - (end - 1) : 0);
                if (!best || dist < best.dist || (dist === best.dist && start < best.start)) {
                    best = {start: start, end: end, dist: dist};
                }
            }
            start = -1;
        }
    }
    return best;
}

// Why a 2-wide pair is not the preferred crossing lane. Empty means the
// approach, exit, and landing tiles are walkable plains. Swamp is noted so
// a plains pair wins when one exists.
function laneReject(costAt, costAtFar, dir, along) {
    const a = rankTile(dir, along);
    const b = rankTile(dir, along + 1);
    if (!a || !b) return 'edge';
    const bits = [];
    const note = function (label, grid, x, y) {
        if (!grid) return;
        if (!tileOpen(grid, x, y)) bits.push(label + x + ',' + y + '=blocked');
        else if (terrainRate(grid, x, y) >= 10) bits.push(label + x + ',' + y + '=swamp');
    };
    note('exit', costAt, a.ex, a.ey);
    note('exit', costAt, b.ex, b.ey);
    note('approach', costAt, a.bx, a.by);
    note('approach', costAt, b.bx, b.by);
    if (costAtFar) {
        const left = farInland(dir, along, 1);
        const right = farInland(dir, along + 1, 1);
        if (left) note('land', costAtFar, left.x, left.y);
        if (right) note('land', costAtFar, right.x, right.y);
        const left2 = farInland(dir, along, 2);
        const right2 = farInland(dir, along + 1, 2);
        if (left2) note('land2', costAtFar, left2.x, left2.y);
        if (right2) note('land2', costAtFar, right2.x, right2.y);
    }
    return bits.join(' ');
}

function findPortal(costAt, dir, prefer, costAtFar, savedAlong, skip) {
    const span = exitSpan(costAt, dir, prefer);
    if (!span) return {width: portalWidth(costAt, dir), dir: dir};
    const scan = [];
    let bestClean = null;
    let bestCleanD = 99;
    let bestAny = null;
    let bestAnyD = 99;
    for (let i = span.start; i < span.end - 1; i++) {
        if (i === skip) continue;
        if (!pairFits(costAt, dir, i, costAtFar)) {
            scan.push(i + ':fit');
            continue;
        }
        const why = laneReject(costAt, costAtFar, dir, i);
        const d = Math.abs(i + 0.5 - prefer);
        if (!why) {
            if (d < bestCleanD) {
                bestCleanD = d;
                bestClean = i;
            }
        } else {
            scan.push(i + ':' + why);
            if (d < bestAnyD) {
                bestAnyD = d;
                bestAny = i;
            }
        }
    }
    const text = scan.join(';');
    const width = span.end - span.start;
    if (savedAlong != null && savedAlong !== skip && savedAlong >= span.start && savedAlong < span.end - 1
        && pairFits(costAt, dir, savedAlong, costAtFar)) {
        const savedWhy = laneReject(costAt, costAtFar, dir, savedAlong);
        if (!savedWhy) return {width: width, dir: dir, along: savedAlong, forced: false, scan: text};
        // Swamp is a 2x2 roll, same as any other 2-wide. pairFits already
        // dropped blocked pairs, so a saved swamp lane is not a file.
        if (bestClean == null && savedAlong === bestAny) {
            return {width: width, dir: dir, along: savedAlong, forced: false, scan: text};
        }
    }
    if (bestClean != null) return {width: width, dir: dir, along: bestClean, forced: false, scan: text};
    if (bestAny != null) return {width: width, dir: dir, along: bestAny, forced: false, scan: text};
    return {width: 0, dir: dir, scan: text};
}

// Terrain-only near grid so dest-side structure blocks can pick a 2-wide
// inland lane without needing the from-room door tiles this tick.
function openPlain() {
    return PLAIN;
}

// Which dest edge the squad is sitting on. Needs two bodies on that edge
// so a mid-room fight does not look like an arrival.
function destArrivalDir(members, room) {
    let n = 0;
    let s = 0;
    let e = 0;
    let w = 0;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || (room && m.room !== room)) continue;
        if (m.y <= 1) n++;
        if (m.y >= 48) s++;
        if (m.x <= 1) w++;
        if (m.x >= 48) e++;
    }
    const best = Math.max(n, s, e, w);
    if (best < 2) return 0;
    if (s === best) return 1;
    if (n === best) return 5;
    if (w === best) return 3;
    if (e === best) return 7;
    return 0;
}

// 2-wide dest lane whose inland depth-1/2 tiles are open. skip drops a
// spawn/rampart column the squad already latched.
function destClearAlong(dir, prefer, destCost, skip) {
    if (!dir) return null;
    const portal = findPortal(openPlain, dir, prefer != null ? prefer : 25, destCost, null, skip);
    return portal && portal.along != null ? portal.along : null;
}

// Inland depth-3 tile of a clear dest lane, so a squad on the arrival ring
// walks around a blocked spawn apron instead of reforming on it.
function destClearGoal(members, room, destCost) {
    const dir = destArrivalDir(members, room);
    if (!dir) return null;
    let prefer = 0;
    let n = 0;
    const horizontal = dir === 1 || dir === 5;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.room !== room) continue;
        prefer += horizontal ? m.x : m.y;
        n++;
    }
    prefer = n ? prefer / n : 25;
    const along = destClearAlong(dir, prefer, destCost, null);
    if (along == null) return null;
    const tile = farInland(dir, along, 3);
    if (!tile) return null;
    return {x: tile.x, y: tile.y, range: 0};
}

function memberAt(members, room, x, y) {
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (m && m.room === room && m.x === x && m.y === y) return m;
    }
    return null;
}

function countAt(members, room, coords) {
    let n = 0;
    for (let i = 0; i < coords.length; i++) {
        if (memberAt(members, room, coords[i].x, coords[i].y)) n++;
    }
    return n;
}

function pairCoords(dir, along, kind) {
    const a = rankTile(dir, along);
    const b = rankTile(dir, along + 1);
    if (kind === 'edge') return [{x: a.ex, y: a.ey}, {x: b.ex, y: b.ey}];
    if (kind === 'behind') return [{x: a.bx, y: a.by}, {x: b.bx, y: b.by}];
    if (kind === 'far') return [{x: a.fx, y: a.fy}, {x: b.fx, y: b.fy}];
    if (dir === 1) return [{x: a.fx, y: a.fy - 1}, {x: b.fx, y: b.fy - 1}];
    if (dir === 5) return [{x: a.fx, y: a.fy + 1}, {x: b.fx, y: b.fy + 1}];
    if (dir === 3) return [{x: a.fx + 1, y: a.fy}, {x: b.fx + 1, y: b.fy}];
    return [{x: a.fx - 1, y: a.fy}, {x: b.fx - 1, y: b.fy}];
}

function exitDistance(m, dir) {
    if (dir === 1) return m.y;
    if (dir === 5) return 49 - m.y;
    if (dir === 3) return 49 - m.x;
    return m.x;
}

// Form-up is always one tile off the door, lined up with two open exit tiles.
// The front rank sits on the tile behind the exit. The back rank sits one
// step further inland. Nobody stands on the exit while the square is forming.
function packSlots(dir, along) {
    const edge = pairCoords(dir, along, 'edge');
    const behind = pairCoords(dir, along, 'behind');
    const slots = [];
    for (let i = 0; i < behind.length; i++) slots.push(behind[i]);
    for (let i = 0; i < edge.length; i++) {
        const back = behind[i];
        const front = edge[i];
        const dx = front.x - back.x;
        const dy = front.y - back.y;
        slots.push({x: back.x - dx, y: back.y - dy});
    }
    return slots;
}

// Min corner of the off-door square. The 2×2 travel path ends here, lined
// up with the exit pair, not on the exit tile itself.
function packAnchor(dir, along) {
    const slots = packSlots(dir, along);
    let x = 49;
    let y = 49;
    for (let i = 0; i < slots.length; i++) {
        if (slots[i].x < x) x = slots[i].x;
        if (slots[i].y < y) y = slots[i].y;
    }
    return {x: x, y: y};
}

function squareMin(members) {
    let x = 49;
    let y = 49;
    for (let i = 0; i < members.length; i++) {
        if (members[i].x < x) x = members[i].x;
        if (members[i].y < y) y = members[i].y;
    }
    return {x: x, y: y};
}

// The slide to a lane stays in the old room. A step onto the exit transfers.
function staysOffExit(members, dir) {
    if (!dir) return true;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const nx = m.x + DX[dir];
        const ny = m.y + DY[dir];
        if (nx <= 0 || ny <= 0 || nx >= 49 || ny >= 49) return false;
    }
    return true;
}

// Depth of the 2×2 from the exit it is lining up on. Align may side-slide
// or close on that edge; a step that walks inland is the plains detour
// that left the door line and froze against the W0N1 wall pocket.
function approachDepth(min, hopDir) {
    if (!min || !hopDir) return 99;
    if (hopDir === 1) return min.y;
    if (hopDir === 5) return 48 - min.y;
    if (hopDir === 7) return min.x;
    if (hopDir === 3) return 48 - min.x;
    return 99;
}

function staysOnApproach(members, step, hopDir) {
    if (!step || !hopDir) return true;
    const min = squareMin(members);
    const next = {x: min.x + DX[step], y: min.y + DY[step]};
    return approachDepth(next, hopDir) <= approachDepth(min, hopDir);
}

// One shared step that moves a formed square toward the off-door anchor.
function groupSlide(members, anchor, costAt) {
    const min = squareMin(members);
    const dx = Math.sign(anchor.x - min.x);
    const dy = Math.sign(anchor.y - min.y);
    const order = Math.abs(anchor.x - min.x) >= Math.abs(anchor.y - min.y)
        ? [dirFromDelta(dx, 0), dirFromDelta(dx, dy), dirFromDelta(0, dy)]
        : [dirFromDelta(0, dy), dirFromDelta(dx, dy), dirFromDelta(dx, 0)];
    for (let i = 0; i < order.length; i++) {
        if (squareCanStep(members, order[i], costAt, false)) return order[i];
    }
    return 0;
}

function assignPack(members, dir, along, saved) {
    const slots = packSlots(dir, along);
    if (saved && saved.along === along && saved.dir === dir && assignmentCovers(saved.assign, members)) {
        return saved.assign;
    }
    return assignSlots(members, slots, null, {x: along, y: 0});
}

function roomCreeps(roomName) {
    if (!roomName || typeof Game === 'undefined' || !Game || !Game.rooms) return [];
    const room = Game.rooms[roomName];
    if (!room || typeof room.find !== 'function') return [];
    const kind = typeof FIND_CREEPS !== 'undefined' ? FIND_CREEPS : 101;
    try {
        return room.find(kind) || [];
    } catch (e) {
        return [];
    }
}

function isSquadBody(members, creep) {
    if (!creep) return false;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (m.creep && m.creep === creep) return true;
        if (m.id && creep.id && m.id === creep.id) return true;
        if (m.name && creep.name && m.name === creep.name) return true;
        if (creep.pos && m.x === creep.pos.x && m.y === creep.pos.y && m.room === creep.pos.roomName) return true;
    }
    return false;
}

// Our economy creeps can be asked to step off. Hostiles and parked creeps cannot.
function canShove(creep) {
    if (!creep || !creep.my || creep.spawning || (creep.fatigue || 0) > 0) return false;
    const mem = creep.memory || {};
    if (mem.other && mem.other.stationary) return false;
    if (mem.grouped) return false;
    if (typeof creep.hasActiveBodyparts === 'function') {
        const move = typeof MOVE !== 'undefined' ? MOVE : 'move';
        if (!creep.hasActiveBodyparts(move)) return false;
    }
    return typeof creep.move === 'function';
}

function landingTiles(members, dir) {
    const tiles = [];
    if (!dir) return tiles;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || edgeExitStep(m.x, m.y, dir)) continue;
        const x = m.x + DX[dir];
        const y = m.y + DY[dir];
        if (x < 0 || y < 0 || x > 49 || y > 49) continue;
        tiles.push({x: x, y: y, room: m.room});
    }
    return tiles;
}

// Anyone who could step onto a landing this tick, besides the squad itself.
function threatsOn(members, tiles) {
    const out = [];
    const seen = Object.create(null);
    if (!tiles || !tiles.length) return out;
    const room = tiles[0].room;
    const creeps = roomCreeps(room);
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.pos || c.pos.roomName !== room || isSquadBody(members, c)) continue;
        let close = false;
        for (let t = 0; t < tiles.length; t++) {
            const dx = c.pos.x > tiles[t].x ? c.pos.x - tiles[t].x : tiles[t].x - c.pos.x;
            const dy = c.pos.y > tiles[t].y ? c.pos.y - tiles[t].y : tiles[t].y - c.pos.y;
            if ((dx > dy ? dx : dy) <= 1) close = true;
        }
        if (!close || seen[c.id || c.name]) continue;
        // SB-63 qbf s3: a tired creep cannot step this tick, so beside a landing it is no threat;
        // only one standing ON a landing blocks it. (A tired drone parked next to the lane held the 2x2 for 25+ ticks.)
        if ((c.fatigue || 0) > 0) {
            let onLanding = false;
            for (let t = 0; t < tiles.length; t++) {
                if (c.pos.x === tiles[t].x && c.pos.y === tiles[t].y) onLanding = true;
            }
            if (!onLanding) continue;
        }
        seen[c.id || c.name] = 1;
        out.push(c);
    }
    return out;
}

// Creeps (not the squad) standing exactly on one of these tiles.
function creepsOnTiles(members, tiles) {
    const out = [];
    if (!tiles || !tiles.length) return out;
    const creeps = roomCreeps(tiles[0].room);
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.pos || isSquadBody(members, c)) continue;
        for (let t = 0; t < tiles.length; t++) {
            if (c.pos.x === tiles[t].x && c.pos.y === tiles[t].y && c.pos.roomName === tiles[t].room) {
                out.push(c);
                break;
            }
        }
    }
    return out;
}

function threatsNear(members, dir) {
    return threatsOn(members, landingTiles(members, dir));
}

function trafficApi() {
    if (heap.traffic !== undefined) return heap.traffic;
    try {
        heap.traffic = require('pathTraffic');
    } catch (e) {
        heap.traffic = null;
    }
    return heap.traffic;
}

// Squad priority: our creep leaves the landing set. Hostiles are not shoved.
function shoveOff(creep, tiles) {
    if (!canShove(creep) || !tiles || !tiles.length) return false;
    const forbid = Object.create(null);
    const forbidden = typeof Set === 'function' ? new Set() : null;
    for (let i = 0; i < tiles.length; i++) {
        const key = tiles[i].x + ',' + tiles[i].y + ',' + tiles[i].room;
        forbid[tiles[i].x + ',' + tiles[i].y] = 1;
        if (forbidden) forbidden.add(key);
    }
    const traffic = trafficApi();
    if (traffic && typeof traffic.yieldOccupant === 'function' && creep.pos) {
        const spot = tiles[0];
        const contested = {
            x: spot.x,
            y: spot.y,
            roomName: spot.room,
            isEqualTo: function (other) {
                return !!(other && other.x === spot.x && other.y === spot.y);
            },
        };
        try {
            if (traffic.yieldOccupant(creep, contested, {forbidden: forbidden})) return true;
        } catch (e) { /* node tests have no RoomPosition; step aside locally */ }
    }
    // Dojo SB-24: a waller parked on its rampart tile was "shoved" onto a
    // wall or another creep, move() said OK, and nobody moved; the squad
    // then sat broken for 50 ticks. Only step onto a tile it can enter.
    let passable = null;
    try {
        passable = costFor(tiles[0].room || (creep.pos && creep.pos.roomName), null);
    } catch (e) { passable = null; }
    let best = 0;
    let bestScore = -1;
    for (let d = 1; d <= 8; d++) {
        const nx = creep.pos.x + DX[d];
        const ny = creep.pos.y + DY[d];
        if (nx < 1 || ny < 1 || nx > 48 || ny > 48) continue;
        if (forbid[nx + ',' + ny]) continue;
        if (passable && passable(nx, ny) >= BLOCKED) continue;
        let score = 0;
        for (let t = 0; t < tiles.length; t++) {
            const dx = nx > tiles[t].x ? nx - tiles[t].x : tiles[t].x - nx;
            const dy = ny > tiles[t].y ? ny - tiles[t].y : tiles[t].y - ny;
            score += dx > dy ? dx : dy;
        }
        if (score > bestScore) {
            bestScore = score;
            best = d;
        }
    }
    if (!best) return false;
    const rc = creep.move(best);
    if (creep.memory && typeof Game !== 'undefined') creep.memory.moveBlocked = Game.time;
    const ok = typeof OK !== 'undefined' ? OK : 0;
    return rc === 0 || rc === ok;
}

function yieldTiles(members, tiles) {
    const threats = threatsOn(members, tiles);
    if (!threats.length) return true;
    for (let i = 0; i < threats.length; i++) {
        if (!shoveOff(threats[i], tiles)) return false;
    }
    return true;
}

function yieldThreats(members, dir) {
    return yieldTiles(members, landingTiles(members, dir));
}

// Diagnostic mirror of formedDirOk. Names the first reason a dir fails.
// Pure: reads only, never throws.
function formedDirWhy(members, dir, costAt, stayInRoom) {
    try {
        if (!dir) return 'dir0';
        const list = members || [];
        const vacated = Object.create(null);
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (m) vacated[m.x + ',' + m.y] = 1;
        }
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            const creep = m && m.creep;
            if (!m) return 'tired:?';
            if ((m.fatigue || 0) !== 0 || (creep && (creep.fatigue || 0) !== 0)) return 'tired:' + m.name;
            if (creep && typeof Game !== 'undefined' && creep._movedThisTick === Game.time) return 'already:' + m.name;
            const nx = m.x + DX[dir];
            const ny = m.y + DY[dir];
            if (!edgeExitStep(m.x, m.y, dir) && (nx < 0 || ny < 0 || nx > 49 || ny > 49)) return 'oob:' + m.name;
            if (stayInRoom && onEdge(nx, ny)) return 'edge:' + m.name;
            const blocked = !edgeExitStep(m.x, m.y, dir) && costAt && costAt(nx, ny) >= BLOCKED && !vacated[nx + ',' + ny];
            if (blocked && !yieldableOn(m.room, nx, ny, list)) return 'blocked:' + nx + ',' + ny;
            if (!blocked && !memberCanDelta(m, dir, costAt, stayInRoom)) return 'delta:' + m.name;
        }
        const threats = threatsNear(list, dir);
        for (let i = 0; i < threats.length; i++) {
            const c = threats[i];
            if (!canShove(c)) {
                const mem = c.memory || {};
                return 'threat:' + (c.name || c.id) + '@' + c.pos.x + ',' + c.pos.y
                    + ' shove=' + canShove(c)
                    + ' mine=' + c.my
                    + ' stat=' + !!(mem.other && mem.other.stationary)
                    + ' grp=' + !!mem.grouped
                    + ' fat=' + c.fatigue;
            }
        }
        return 'ok';
    } catch (e) {
        return 'err';
    }
}

function formedDirOk(members, dir, costAt, stayInRoom) {
    if (!dir) return false;
    const vacated = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (m) vacated[m.x + ',' + m.y] = 1;
    }
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const creep = m && m.creep;
        const tired = !m || (m.fatigue || 0) !== 0 || (creep && (creep.fatigue || 0) !== 0);
        const already = creep && typeof Game !== 'undefined' && creep._movedThisTick === Game.time;
        if (tired || already) return false;
        const nx = m.x + DX[dir];
        const ny = m.y + DY[dir];
        if (!edgeExitStep(m.x, m.y, dir) && (nx < 0 || ny < 0 || nx > 49 || ny > 49)) return false;
        if (stayInRoom && onEdge(nx, ny)) return false;
        const blocked = !edgeExitStep(m.x, m.y, dir) && costAt && costAt(nx, ny) >= BLOCKED && !vacated[nx + ',' + ny];
        if (blocked && !yieldableOn(m.room, nx, ny, members)) return false;
        if (!blocked && !memberCanDelta(m, dir, costAt, stayInRoom)) return false;
    }
    const threats = threatsNear(members, dir);
    for (let i = 0; i < threats.length; i++) {
        if (!canShove(threats[i])) return false;
    }
    return true;
}

function yieldableOn(room, x, y, members) {
    const creeps = roomCreeps(room);
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.pos || c.pos.x !== x || c.pos.y !== y) continue;
        if (isSquadBody(members, c)) continue;
        return canShove(c);
    }
    return false;
}

// memo: optional dir -> formedDirOk result shared by the strict and relaxed passes of one
// lockFormedSquare call. Same members, same tick, so the answer cannot differ.
function otherClearDir(members, shared, costAt, stayInRoom, goal, relaxed, memo) {
    let best = 0;
    let bestScore = -1e9;
    for (let dir = 1; dir <= 8; dir++) {
        if (dir === shared) continue;
        let clear;
        if (memo) {
            clear = memo[dir];
            if (clear === undefined) clear = memo[dir] = formedDirOk(members, dir, costAt, stayInRoom);
        } else {
            clear = formedDirOk(members, dir, costAt, stayInRoom);
        }
        if (!clear) continue;
        let score = 0;
        if (goal && goal.x != null) {
            const min = squareMin(members);
            const before = chebyshev(min.x, min.y, goal.x, goal.y);
            const after = chebyshev(min.x + DX[dir], min.y + DY[dir], goal.x, goal.y);
            score = before - after;
        }
        if (score > bestScore) {
            bestScore = score;
            best = dir;
        }
    }
    // Dojo SB-24 seeds 1/4/6/8: a sidestep that does not get closer is an A-B-A-B wobble
    // across the swamp band while a creep sits on the landing. Only a clear step that makes
    // progress is worth taking; otherwise the square holds and the shove clears the tile.
    // Relaxed levels (stall breaker only): 0 or falsy is strict. 1 (or true) allows a
    // lateral step that keeps distance. 2 also allows one tile farther from the goal, a
    // back-step that opens the lane when a creep blocks the forward landing.
    const level = relaxed === true ? 1 : (relaxed || 0);
    const floor = level >= 2 ? -1 : (level === 1 ? 0 : 1);
    if (goal && goal.x != null && bestScore < floor) return 0;
    return best;
}

// Order-independent squad id without map/sort: the smallest member name.
function squadKey(list) {
    let key = '';
    for (let i = 0; i < list.length; i++) {
        const name = list[i] && list[i].name;
        if (name == null) continue;
        const text = String(name);
        if (key === '' || text < key) key = text;
    }
    return key;
}

// Open-ground 2×2. Edge squares belong to the exit cross. A rotate/slip
// uses a different dir per body on purpose. Any other mix, or a shared
// step one body cannot take, becomes a hold for all four.
function lockFormedSquare(intents, members, costAt, stayInRoom, goal) {
    const HOLD_BREAK_TICKS = 8;
    const HOLD_BREAK_STEPS = 6;
    const list = members || [];
    if (list.length !== 4 || !isSquare(list)) return;
    let shared = null;
    let mixed = false;
    let defense = true;
    let filing = false;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const intent = m && intents[m.name];
        const dir = intent && intent.dir || 0;
        const source = intent && intent.source;
        // Rotate and slip are the only formed-square steps that differ per body.
        if (dir && source !== 'rotate' && source !== 'slip') defense = false;
        if (dir && source === 'file') filing = true;
        if (shared == null) shared = dir;
        else if (dir !== shared) mixed = true;
    }
    if (defense) return;
    // A column through a gap uses a different file step per body.
    if (filing && mixed) return;
    const ok = !mixed && !!shared && formedDirOk(list, shared, costAt, stayInRoom);
    const key = squadKey(list);
    const now = (typeof Game !== 'undefined' && Game && Game.time != null) ? Game.time : null;
    if (!heap.holdRun) heap.holdRun = Object.create(null);
    if (ok) {
        if (heap.holdRun[key]) delete heap.holdRun[key];
        return;
    }
    let alt = 0;
    // One formedDirOk per direction for the strict and the stall-breaker pass.
    const dirMemo = Object.create(null);
    if (!mixed && shared) {
        alt = otherClearDir(list, shared, costAt, stayInRoom, goal, 0, dirMemo);
        if (alt) {
            delete heap.holdRun[key];
            for (let i = 0; i < list.length; i++) {
                if (!list[i]) continue;
                intents[list[i].name] = {dir: alt, source: 'pack', action: 'square', reason: 'clear'};
            }
            return;
        }
    }
    // Stall breaker: a 2x2 held more than HOLD_BREAK_TICKS ticks in a row may take
    // one lateral zero-progress sidestep. Without Game.time nothing is counted.
    let run = null;
    if (now !== null) {
        run = heap.holdRun[key];
        if (run && run.last === now - 1) run.n++;
        else if (!(run && run.last === now)) run = {n: 1};
        run.last = now;
        heap.holdRun[key] = run;
        if (run.n > HOLD_BREAK_TICKS && !mixed && shared && (run.steps || 0) < HOLD_BREAK_STEPS) {
            const level = run.n > 2 * HOLD_BREAK_TICKS ? 2 : 1;
            const relaxedAlt = otherClearDir(list, shared, costAt, stayInRoom, goal, level, dirMemo);
            if (relaxedAlt) {
                for (let i = 0; i < list.length; i++) {
                    if (!list[i]) continue;
                    intents[list[i].name] = {dir: relaxedAlt, source: 'pack', action: 'square', reason: 'clear'};
                }
                run.steps = (run.steps || 0) + 1;
                return;
            }
        }
    }
    if (typeof Memory !== 'undefined' && Memory && Memory.dojoDebug === true) {
        const why = Object.create(null);
        for (let d = 1; d <= 8; d++) why[d] = formedDirWhy(list, d, costAt, stayInRoom);
        dbg('square', {
            shared: shared,
            mixed: mixed,
            ok: ok,
            alt: alt,
            run: run ? run.n : 0,
            steps: run ? (run.steps || 0) : 0,
            pos: list.map(function (m) { return m ? m.x + ',' + m.y : '?'; }).join(' '),
            why: why,
        });
    }
    for (let i = 0; i < list.length; i++) {
        if (!list[i]) continue;
        intents[list[i].name] = {dir: 0, source: 'hold', action: 'wait'};
    }
}

function memberCanDelta(m, dir, costAt, stayInRoom) {
    if (!m || !dir) return false;
    if (edgeExitStep(m.x, m.y, dir)) return !stayInRoom;
    const nx = m.x + DX[dir];
    const ny = m.y + DY[dir];
    if (nx < 0 || ny < 0 || nx > 49 || ny > 49) return !stayInRoom && edgeExitStep(m.x, m.y, dir);
    if (stayInRoom && onEdge(nx, ny)) return false;
    if (costAt && costAt(nx, ny) >= BLOCKED) return false;
    return true;
}

function squareCanStep(members, dir, costAt, stay) {
    if (!dir) return false;
    for (let j = 0; j < members.length; j++) {
        const nx = members[j].x + DX[dir];
        const ny = members[j].y + DY[dir];
        if (nx < 0 || ny < 0 || nx > 49 || ny > 49) return false;
        if (stay && onEdge(nx, ny)) return false;
        if (costAt && costAt(nx, ny) >= BLOCKED) return false;
    }
    return true;
}

function keepOffSquad(intents, members) {
    const list = members || [];
    // Cascade until stable: cancelling a body that was vacating a tile
    // strands the body behind it, so a single pass leaves a follower
    // issuing a move onto a holder that was cancelled later in the pass.
    // Duplicate destinations are contested in the engine (one winner per
    // tile); cancel all but the front-most claimant instead of issuing a
    // move that cannot be realized for the loser every tick.
    let changed = true;
    while (changed) {
        changed = false;
        const at = Object.create(null);
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (m) at[m.room + ':' + m.x + ',' + m.y] = m;
        }
        const destOwner = Object.create(null);
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (!m) continue;
            const intent = intents[m.name];
            const dir = intent && intent.dir;
            if (!dir) continue;
            const key = m.room + ':' + (m.x + DX[dir]) + ',' + (m.y + DY[dir]);
            const prev = destOwner[key];
            if (!prev) {
                destOwner[key] = m;
                continue;
            }
            const scorePrev = prev.x * DX[dir] + prev.y * DY[dir];
            const scoreCurr = m.x * DX[dir] + m.y * DY[dir];
            const loser = scoreCurr > scorePrev ? prev : m;
            destOwner[key] = loser === prev ? m : prev;
            const li = intents[loser.name];
            if (li && li.dir) {
                li.dir = 0;
                li.source = 'hold';
                li.action = 'hold';
                li.reason = 'contested';
                changed = true;
            }
        }
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            const intent = m && intents[m.name];
            const dir = intent && intent.dir;
            if (!dir) continue;
            let nx = m.x + DX[dir];
            let ny = m.y + DY[dir];
            let destRoom = m.room;
            if (edgeExitStep(m.x, m.y, dir)) {
                destRoom = neighborRoom(m.room, dir) || m.room;
                if (nx < 0) nx = 49;
                if (nx > 49) nx = 0;
                if (ny < 0) ny = 49;
                if (ny > 49) ny = 0;
            }
            const occ = at[destRoom + ':' + nx + ',' + ny];
            if (!occ || occ.name === m.name) continue;
            const other = intents[occ.name];
            const od = other && other.dir || 0;
            const ox = od ? occ.x + DX[od] : occ.x;
            const oy = od ? occ.y + DY[od] : occ.y;
            const leaves = ox !== nx || oy !== ny || occ.room !== destRoom;
            const swap = occ.room === m.room && ox === m.x && oy === m.y;
            if (!leaves && !swap) {
                intent.dir = 0;
                intent.source = 'hold';
                intent.action = 'hold';
                intent.reason = 'contested';
                changed = true;
            }
        }
    }
}

function uniformDir(members, dir, action) {
    const intents = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m) continue;
        intents[m.name] = {dir: dir, source: 'pack', action: action};
    }
    return intents;
}

function offRing(list) {
    for (let i = 0; i < list.length; i++) {
        if (!list[i] || edgeDepth(list[i].x, list[i].y) < 2) return false;
    }
    return true;
}

function touchesEdge(members) {
    for (let i = 0; i < members.length; i++) {
        if (members[i] && onEdge(members[i].x, members[i].y)) return true;
    }
    return false;
}

// The cross is one rolling step. Form-up finishes on the off-door square.
// After that every body steps `dir` every tick: the front pair steps onto
// the exit and the room transfer takes them, the back pair steps forward
// onto the tile the front left. The same step continues until all four are
// inland in the next room as a 2×2. A tired body holds the whole roll:
// the front stays on the arrival edge and the back stays put.
// Front row of the 2x2 within SIDE_SLIDE_DEPTH of the exit edge and its
// columns off the door pair: the straight sideways step toward the door
// columns, when that 2x2 is open. 0 otherwise.
const SIDE_SLIDE_DEPTH = 3;
function sideSlideDir(min, dir, anchor, costAt) {
    if (!min || !anchor || !dir) return 0;
    const horizontal = dir === 1 || dir === 5;
    const depth = dir === 1 ? min.y : dir === 5 ? 48 - min.y : dir === 7 ? min.x : 48 - min.x;
    if (depth > SIDE_SLIDE_DEPTH) return 0;
    const off = horizontal ? anchor.x - min.x : anchor.y - min.y;
    if (!off) return 0;
    const step = horizontal ? (off > 0 ? 3 : 7) : (off > 0 ? 5 : 1);
    if (!slotsOpen(min.x + DX[step], min.y + DY[step], costAt)) return 0;
    return step;
}

// alignWalk per (base grid, depth, dir). Same grid, same depth and dir gives
// the same function, so the align search can be memoized within the tick.
const ALIGN_WALKS = new WeakMap();

function alignWalkFor(walk, inland, depth, dir) {
    let byKey = ALIGN_WALKS.get(walk);
    if (!byKey) {
        byKey = new Map();
        ALIGN_WALKS.set(walk, byKey);
    }
    const key = depth + ':' + dir;
    const known = byKey.get(key);
    if (known) return known;
    const fn = function (x, y) {
        if (approachDepth({x: x, y: y}, dir) > depth) return BLOCKED;
        return inland(x, y);
    };
    registerDerived(fn, walk);
    byKey.set(key, fn);
    return fn;
}

function scriptedCross(members, dir, along, fromRoom, toRoom, costAt, saved, costAtFar, forced, holdTicks, alignCost, doneOnArrive) {
    let bodyNote = '';
    const arrived = [];
    const here = [];
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m) continue;
        if (m.room === toRoom) arrived.push(m);
        else if (m.room === fromRoom) here.push(m);
    }
    // Default: wait until the square is off the arrival ring so the
    // rolling inland chain can finish. Low-tower transit (doneOnArrive)
    // ends the cross as soon as every body is in dest: inland depth and
    // formation after that are reform/transitState's job, and looping a
    // uniform cross dir here packed into a blocked inland tile forever.
    if (arrived.length === members.length && (doneOnArrive || offRing(arrived))) {
        return {done: true, along: along, dir: dir, from: fromRoom, to: toRoom};
    }
    const packed = here.length === members.length
        && isSquare(here)
        && countAt(here, fromRoom, packSlots(dir, along)) === 4;
    // Align walks through shove-able own creeps the same way travel does.
    // Hard cost here was the leftover hole after forming switched to doorCost
    // (dojo SB-24 r19 s1: haulers on the north approach, healer pack-move
    // onto a mate, then oscillate). File and combat stay on hard cost.
    const walk = alignCost || costAt;
    if (here.length === members.length && !packed && !isSquare(here)) {
        const assign = assignPack(here, dir, along, saved);
        const intents = stepsToSlots(here, assign, walk, false);
        const names = Object.keys(intents);
        for (let i = 0; i < names.length; i++) {
            if (intents[names[i]] && intents[names[i]].dir) intents[names[i]].source = 'pack';
        }
        return {
            intents: intents,
            sub: 'align',
            along: along,
            from: fromRoom,
            to: toRoom,
            dir: dir,
            assign: assign,
        };
    }
    if (here.length === members.length && !packed) {
        const anchor = packAnchor(dir, along);
        const min = squareMin(here);
        // Dojo SB-24 seed 2: two scouts and a hauler on the lanes beside the door were hard
        // walls to this search, so the square at the corridor top found a complete 60-tile
        // route round through the home room and walked it, then came back 20 ticks later.
        // Own creeps that can step aside do not block the align route; run() shoves them.
        const depth = approachDepth(min, dir);
        const inland = registerDerived(inRoomCost(walk, false, null), walk);
        const alignWalk = alignWalkFor(walk, inland, depth, dir);
        const fitted = searchPath(
            min, {x: anchor.x, y: anchor.y}, alignWalk,
            [[0, 0], [1, 0], [0, 1], [1, 1]], 0, 2000
        );
        // Dojo SB-24: near the door, slide straight sideways onto the door
        // columns first. A diagonal that reaches the row next to the exit
        // off-column leaves a body facing a wall (W0N2 north, 27,0).
        // A cheaper plains path that walks inland is the r19 s2 freeze:
        // west then SW off the lined-up door into the wall pocket, then
        // catchup holds into 28,4 / 23,8 that never recover.
        let step = sideSlideDir(min, dir, anchor, walk);
        if (!step) {
            const fit = !fitted.incomplete && fitted.dir
                && staysOffExit(here, fitted.dir) && staysOnApproach(here, fitted.dir, dir);
            step = fit ? fitted.dir : 0;
        }
        if (!step) step = groupSlide(here, anchor, walk);
        if (!staysOffExit(here, step) || !staysOnApproach(here, step, dir)) step = 0;
        return {
            intents: uniformDir(here, step || 0, step ? 'square' : 'hold'),
            sub: 'align',
            along: along,
            from: fromRoom,
            to: toRoom,
            dir: dir,
        };
    }
    if (here.length === members.length) {
        const inland = pairCoords(dir, along, 'in1');
        let blocked = false;
        if (costAtFar && inland && inland[0] && inland[1]
            && (!tileOpen(costAtFar, inland[0].x, inland[0].y)
                || !tileOpen(costAtFar, inland[1].x, inland[1].y))) {
            blocked = true;
        }
        const pred = predictRoll(here, dir, costAt, costAtFar);
        if (!forced && !pred.clean && !pred.waitHelps) bodyNote = pred.text || 'body';
        return {
            intents: uniformDir(here, dir, 'cross'),
            sub: 'cross',
            along: along,
            from: fromRoom,
            to: toRoom,
            dir: dir,
            assign: saved && saved.assign,
            blocked: blocked || undefined,
            wait: (!forced && pred.waitHelps) || blocked || undefined,
            body: bodyNote ? 1 : undefined,
            predict: bodyNote || pred.text || undefined,
        };
    }
    if (here.length && arrived.length) {
        const intents = Object.create(null);
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m) continue;
            if (m.room === toRoom) {
                // Door-band roll: arrivals step inland with the cross dir.
                // Catch-up (mates already inland): they hold the square while
                // the straggler keeps `dir`. squadStep is the commit.
                const back = exitToward(m.room, fromRoom);
                const depth = edgeDepth(m.x, m.y);
                const inward = dir && (!back || dir !== back.dir) && !edgeExitStep(m.x, m.y, dir)
                    ? dir
                    : inlandDir(m.x, m.y);
                intents[m.name] = depth === 0 && inward
                    ? {dir: inward, source: 'pack', action: 'inland', reason: 'roll-in'}
                    : {dir: 0, source: 'hold', action: 'wait', reason: 'room'};
                continue;
            }
            intents[m.name] = {dir: dir, source: 'pack', action: 'cross', reason: 'follow'};
        }
        return {
            intents: intents,
            sub: 'cross',
            along: along,
            from: fromRoom,
            to: toRoom,
            dir: dir,
        };
    }
    return {
        intents: uniformDir(members, dir, 'cross'),
        sub: 'cross',
        along: along,
        from: fromRoom,
        to: toRoom,
        dir: dir,
        body: bodyNote ? 1 : undefined,
        predict: bodyNote || undefined,
    };
}

function enteredOn(m, dir) {
    if (!m || !dir) return false;
    if (dir === 1) return m.y === 49;
    if (dir === 5) return m.y === 0;
    if (dir === 3) return m.x === 0;
    if (dir === 7) return m.x === 49;
    return false;
}

function roomSteps(from, to) {
    const a = roomCoord(from);
    const b = roomCoord(to);
    if (!a || !b) return 99;
    return chebyshev(a.x, a.y, b.x, b.y);
}

// Anyone not with the leader walks into the leader's room. The ones already
// there wait one tile inland of that arrival edge until the rooms match.
// A body that is already closer to the goal than the leader is ahead, and
// is not pulled back.
// Near-side bodies were held after the rear pair crossed. The exit dir
// stays on them until the rooms match. A hold that this replaces is logged.
function commitExit(intents, members, goalRoom) {
    const list = members || [];
    const rooms = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (!rooms[m.room]) rooms[m.room] = [];
        rooms[m.room].push(m);
    }
    const names = Object.keys(rooms);
    if (names.length < 2 || !goalRoom) return;
    let near = null;
    let far = null;
    let nearDist = -1;
    let farDist = 99;
    for (let i = 0; i < names.length; i++) {
        const dist = roomSteps(names[i], goalRoom);
        if (dist > nearDist) {
            nearDist = dist;
            near = names[i];
        }
        if (dist < farDist) {
            farDist = dist;
            far = names[i];
        }
    }
    if (!near || !far || near === far) return;
    const hop = exitToward(near, far);
    if (!hop) return;
    const nearBodies = rooms[near];
    for (let i = 0; i < nearBodies.length; i++) {
        const m = nearBodies[i];
        const cur = intents[m.name];
        const had = cur && cur.dir || 0;
        if (had !== hop.dir) {
            intents[m.name] = {
                dir: hop.dir,
                source: 'cross',
                action: 'follow',
                reason: had ? ('was-' + had) : 'near-hold',
            };
        }
    }
}

// Last tick's square step landed short: some bodies moved, some did not.
// Catch-up closes the 2×2 without ever moving its front. The front row
// along `dir` is where the bodies that completed the step stand, and a body
// already on it holds. For a straight dir each lane (the line of tiles along
// `dir`) keeps its own bodies: the lane's lead closes up to the front row and
// the body behind it to the row behind that, so a whole lane that lagged
// moves up together (its lead vacates the tile its mate needs). For a
// diagonal dir every body behind the front takes the step. Nobody steps
// past the front row or onto an edge tile, so catch-up cannot carry a body
// over an exit or out ahead of the square. Dojo SB-24 #271 s8: a parked
// hauler held the west column of an align step at the W0N1 door; the old
// rule counted the east column's back body as a straggler too, so the east
// front body "vacated" off y=1 onto the exit and the quad crossed unsquared.
// A creep that is not in the squad and will not leave a landing means all
// four hold and re-form.
function catchUpSquare(intents, members, dir, costAt) {
    if (!dir) return '';
    let front = -1e9;
    const score = function (m) { return m.x * DX[dir] + m.y * DY[dir]; };
    for (let i = 0; i < members.length; i++) {
        const s = score(members[i]);
        if (s > front) front = s;
    }
    const gain = DX[dir] * DX[dir] + DY[dir] * DY[dir];
    const straight = gain === 1;
    // How far along `dir` each body should end up. A body moves this tick
    // only while it is short of that.
    const target = Object.create(null);
    if (straight) {
        const lanes = Object.create(null);
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            const lane = DX[dir] === 0 ? m.x : m.y;
            if (!lanes[lane]) lanes[lane] = [];
            lanes[lane].push(m);
        }
        const keys = Object.keys(lanes);
        for (let k = 0; k < keys.length; k++) {
            const lane = lanes[keys[k]];
            lane.sort(function (a, b) { return score(b) - score(a); });
            for (let j = 0; j < lane.length; j++) target[lane[j].name] = front - j;
        }
    } else {
        for (let i = 0; i < members.length; i++) target[members[i].name] = front;
    }
    const occupied = Object.create(null);
    for (let i = 0; i < members.length; i++) occupied[members[i].x + ',' + members[i].y] = members[i];
    const moving = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        // A fatigued body cannot vacate its tile this tick. Issuing the
        // step anyway strands every body behind it on a tile that never
        // empties (move-stuck on a plain tile occupied by a mate).
        if ((m.fatigue || 0) > 0) continue;
        if (score(m) + gain > target[m.name]) continue;
        const nx = m.x + DX[dir];
        const ny = m.y + DY[dir];
        // Never onto an edge: that is a crossing, and only a packed square crosses.
        if (onEdge(nx, ny) || edgeExitStep(m.x, m.y, dir)) continue;
        // Never onto a blocked tile (terrain wall, enemy rampart/spawn, or
        // a non-squad creep). Squadmate tiles are not BLOCKED in costFor
        // grids (squad ids excluded), so this only rejects doomed steps;
        // the pruning loop below cascades the hold to bodies behind.
        if (costAt && costAt(nx, ny) >= BLOCKED) continue;
        moving[m.name] = 1;
    }
    // Diagonal: a body whose landing holds a mate that is not moving would
    // only bump into it. It waits for the 2×2 like the rest.
    let changed = true;
    while (changed) {
        changed = false;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!moving[m.name]) continue;
            const ahead = occupied[(m.x + DX[dir]) + ',' + (m.y + DY[dir])];
            if (ahead && !moving[ahead.name]) {
                moving[m.name] = 0;
                changed = true;
            }
        }
    }
    // Nobody can take the step (a skewed diagonal: the body behind would land
    // on a mate that is already at the front). Holding 'square-broken' with
    // the same stepDir every tick never closes the 2x2: dojo 266da681
    // quad-boost-formup s9 froze at 33,4 32,2 32,3 31,3 (dir 8) until
    // stall-abort, and 57ee18bc s1 at home. Drop the step and re-form.
    let anyMoving = false;
    for (let i = 0; i < members.length; i++) {
        if (moving[members[i].name]) { anyMoving = true; break; }
    }
    if (!anyMoving) {
        for (let i = 0; i < members.length; i++) {
            intents[members[i].name] = {dir: 0, source: 'hold', action: 'wait', reason: 'reform'};
        }
        return 'reform';
    }
    const landing = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!moving[m.name]) continue;
        landing[(m.x + DX[dir]) + ',' + (m.y + DY[dir])] = 1;
    }
    const tiles = [];
    const room = members[0] && members[0].room;
    const keys = Object.keys(landing);
    for (let i = 0; i < keys.length; i++) {
        const parts = keys[i].split(',');
        tiles.push({x: Number(parts[0]), y: Number(parts[1]), room: room});
    }
    if (tiles.length && !yieldTiles(members, tiles)) {
        for (let i = 0; i < members.length; i++) {
            intents[members[i].name] = {dir: 0, source: 'hold', action: 'wait', reason: 'reform'};
        }
        return 'reform';
    }
    // A catch-up step into a terrain wall cannot close the 2×2. Holding
    // that dir forever is dojo SB-24 r19 seed 2 (squad-still into 28,4 / 23,8
    // after #268 stopped cancelOrder on a blocked hold). Own creeps on the
    // landing are not walls; yieldTiles already shoved them.
    if (costAt) {
        for (let i = 0; i < tiles.length; i++) {
            const t = tiles[i];
            if (!terrainWall(t.room, t.x, t.y, costAt, members)) continue;
            for (let j = 0; j < members.length; j++) {
                intents[members[j].name] = {dir: 0, source: 'hold', action: 'wait', reason: 'reform'};
            }
            return 'reform';
        }
    }
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (moving[m.name]) {
            // A body on a mate's landing has to leave it this tick.
            const onLanding = landing[m.x + ',' + m.y];
            intents[m.name] = {dir: dir, source: 'catchup', action: 'catchup', reason: onLanding ? 'vacate' : 'catchup'};
        } else {
            intents[m.name] = {dir: 0, source: 'hold', action: 'wait', reason: 'square-broken'};
        }
    }
    return '';
}

// Distance from the edge this dir entered through. Dir 5 landed on y=0.
function entryDepth(m, dir) {
    if (!m || !dir) return 99;
    if (dir === 1) return 49 - m.y;
    if (dir === 5) return m.y;
    if (dir === 3) return m.x;
    if (dir === 7) return 49 - m.x;
    return edgeDepth(m.x, m.y);
}

function inferCross(members, goalRoom) {
    const rooms = Object.create(null);
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (!rooms[m.room]) rooms[m.room] = [];
        rooms[m.room].push(m);
    }
    const names = Object.keys(rooms);
    if (names.length !== 2 || !goalRoom) return null;
    let to = names[0];
    let from = names[1];
    if (roomSteps(names[1], goalRoom) < roomSteps(names[0], goalRoom)) {
        to = names[1];
        from = names[0];
    }
    const hop = exitToward(from, to);
    if (!hop) return null;
    return {dir: hop.dir, from: from, to: to};
}

function oppositeDir(dir) {
    if (!(dir >= 1 && dir <= 8)) return 0;
    return ((dir + 3) % 8) + 1;
}

// The two tiles this exit step appears on: the arrival edge and the tile
// immediately inland of it. Dir 5 lands on y=0, then needs y=1 free.
function destColumn(m, dir) {
    if (!m || !dir) return null;
    const nx = m.x + DX[dir];
    const ny = m.y + DY[dir];
    const ontoSouth = ny >= 49 || (m.y === 49 && DY[dir] > 0);
    const ontoNorth = ny <= 0 || (m.y === 0 && DY[dir] < 0);
    const ontoEast = nx >= 49 || (m.x === 49 && DX[dir] > 0);
    const ontoWest = nx <= 0 || (m.x === 0 && DX[dir] < 0);
    if (ontoSouth) return {tiles: [{x: m.x, y: 0}, {x: m.x, y: 1}], inward: 5};
    if (ontoNorth) return {tiles: [{x: m.x, y: 49}, {x: m.x, y: 48}], inward: 1};
    if (ontoEast) return {tiles: [{x: 0, y: m.y}, {x: 1, y: m.y}], inward: 3};
    if (ontoWest) return {tiles: [{x: 49, y: m.y}, {x: 48, y: m.y}], inward: 7};
    return null;
}

function memberOn(members, room, x, y) {
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (m && m.room === room && m.x === x && m.y === y) return m;
    }
    return null;
}

// The rear lands on the arrival edge, directly behind a partner who is
// already one rank inland. That inland hold is the parking spot, not a block.
// A dest body already standing on the arrival exit is across: it does not
// close the near-side door (lowtower-1-def 2+2 split).
function columnReady(members, tiles, room, inward, intents) {
    if (!tiles || !tiles.length) return true;
    const edge = tiles[0];
    const occ = memberOn(members, room, edge.x, edge.y);
    if (!occ) return true;
    if ((occ.fatigue || 0) > 0) return false;
    // A dest body already on the arrival exit is across. It does not close
    // the near-side door: holding the near pair here is the 2+2 split.
    if (onEdge(occ.x, occ.y)) return true;
    const step = intents[occ.name];
    const dir = step && step.dir || 0;
    return dir === inward || (dir > 0 && step && step.reason === 'roll-slide');
}

// Terrain only. A creep standing on open ground is not a wall, so a drone
// does not turn a 2×2 step into a file.
function terrainWall(room, x, y, costAt, members) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return true;
    // A squadmate on plain ground is not a wall. plain,creep:lsqA3 is open.
    if (memberOn(members, room, x, y)) return false;
    if (!costAt || costAt(x, y) < BLOCKED) return false;
    const creeps = roomCreeps(room);
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (c && c.pos && c.pos.x === x && c.pos.y === y) return false;
    }
    return true;
}

function footprintTerrainOk(anchor, dir, costAt, room, members) {
    if (!dir || !anchor) return false;
    for (let i = 0; i < SQUARE_MASK.length; i++) {
        const x = anchor.x + SQUARE_MASK[i][0] + DX[dir];
        const y = anchor.y + SQUARE_MASK[i][1] + DY[dir];
        if (x < 1 || y < 1 || x > 48 || y > 48) return false;
        if (terrainWall(room, x, y, costAt, members)) return false;
    }
    return true;
}

// First terrain wall on the two tiles in front of the square, if any.
function forwardBlock(members, dir, costAt) {
    if (!dir || !isSquare(members)) return '';
    let front = -1e9;
    const score = function (m) { return m.x * DX[dir] + m.y * DY[dir]; };
    for (let i = 0; i < members.length; i++) {
        const s = score(members[i]);
        if (s > front) front = s;
    }
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (score(m) !== front) continue;
        const x = m.x + DX[dir];
        const y = m.y + DY[dir];
        if (terrainWall(m.room, x, y, costAt, members)) return x + ',' + y;
    }
    return '';
}

function squareAim(members, goal) {
    if (!goal || !members || !members.length) return 0;
    const min = squareMin(members);
    const dx = Math.sign((goal.x || 0) - min.x);
    const dy = Math.sign((goal.y || 0) - min.y);
    if (Math.abs((goal.y || 0) - min.y) >= Math.abs((goal.x || 0) - min.x)) {
        return dirFromDelta(0, dy) || dirFromDelta(dx, dy) || 0;
    }
    return dirFromDelta(dx, 0) || dirFromDelta(dx, dy) || 0;
}

// A closer 2×2 step, or 0 when the next footprint does not fit the terrain.
function terrainSquareDir(members, goal, costAt) {
    if (!goal || !isSquare(members)) return 0;
    const min = squareMin(members);
    const room = members[0] && members[0].room;
    const now = chebyshev(min.x, min.y, goal.x, goal.y);
    let best = 0;
    let bestD = now;
    for (let dir = 1; dir <= 8; dir++) {
        if (!footprintTerrainOk(min, dir, costAt, room, members)) continue;
        const dist = chebyshev(min.x + DX[dir], min.y + DY[dir], goal.x, goal.y);
        if (dist < bestD) {
            bestD = dist;
            best = dir;
        }
    }
    return best;
}

// Forward 2×2 is blocked. A one-tile slide to either side keeps the square
// when that footprint fits. 0 when neither neighbor is a 2-wide step.
function sideShiftDir(members, goal, costAt) {
    const aim = squareAim(members, goal);
    if (!aim || !isSquare(members)) return 0;
    const min = squareMin(members);
    const room = members[0] && members[0].room;
    if (footprintTerrainOk(min, aim, costAt, room, members)) return 0;
    const side = (aim === 1 || aim === 5) ? [7, 3] : ((aim === 3 || aim === 7) ? [1, 5] : []);
    let best = 0;
    for (let i = 0; i < side.length; i++) {
        const dir = side[i];
        if (!footprintTerrainOk(min, dir, costAt, room, members)) continue;
        const shifted = {x: min.x + DX[dir], y: min.y + DY[dir]};
        // Only slide when that column's forward 2×2 is actually open.
        // A wall that spans the row is a real choke and stays in file.
        if (!footprintTerrainOk(shifted, aim, costAt, room, members)) continue;
        best = dir;
        break;
    }
    return best;
}

function lookKey(intents, members) {
    if (!members) return undefined;
    const parts = [];
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const step = intents[m.name];
        const d = step && step.dir || 0;
        if (!d) continue;
        const tx = m.x + DX[d];
        const ty = m.y + DY[d];
        parts.push(m.name + '@' + m.room + ':' + tx + ',' + ty);
    }
    return parts.length ? parts.join('|') : undefined;
}

function relog(key) {
    const parts = String(key || '').split('|');
    const out = [];
    for (let i = 0; i < parts.length; i++) {
        const m = /^([^@]+)@([^:]+):(\d+),(\d+)$/.exec(parts[i]);
        if (!m) continue;
        out.push(m[1] + '@' + m[2] + ':' + m[3] + ',' + m[4] + '=' + lookTile(m[2], Number(m[3]), Number(m[4])));
    }
    return out.join(' ');
}

function squareStepDir(intents, members) {
    if (!members || members.length !== 4 || !isSquare(members)) return undefined;
    let dir = null;
    for (let i = 0; i < members.length; i++) {
        const step = intents[members[i].name];
        const d = step && step.dir || 0;
        if (!d) return undefined;
        if (dir == null) dir = d;
        else if (d !== dir) return undefined;
    }
    return dir;
}

function bringIn(intents, members, leader, goalRoom) {
    if (!leader) return intents;
    const behind = [];
    const enter = [];
    const list = members || [];
    const leaderDist = goalRoom ? roomSteps(leader.room, goalRoom) : 0;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.room === leader.room) continue;
        const ahead = goalRoom && roomSteps(m.room, goalRoom) < leaderDist;
        const dest = ahead ? goalRoom : leader.room;
        const hop = exitToward(m.room, dest);
        if (!hop) continue;
        intents[m.name] = {dir: hop.dir, source: 'pack', action: 'cross'};
        if (!ahead) {
            behind.push(m);
            enter.push(hop.dir);
        }
    }
    if (!behind.length) return intents;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.room !== leader.room) continue;
        let step = 0;
        for (let e = 0; e < enter.length; e++) {
            if (enteredOn(m, enter[e])) step = enter[e];
        }
        intents[m.name] = step
            ? {dir: step, source: 'pack', action: 'inland'}
            : {dir: 0, source: 'hold', action: 'wait'};
    }
    return intents;
}

function toward(x, y, gx, gy, costAt, allowEdge) {
    const dx = Math.sign(gx - x);
    const dy = Math.sign(gy - y);
    const order = [
        dirFromDelta(dx, dy),
        dirFromDelta(dx, 0),
        dirFromDelta(0, dy),
        dirFromDelta(dy, dx),
    ];
    for (let i = 0; i < order.length; i++) {
        const dir = order[i];
        if (!dir) continue;
        const nx = x + DX[dir];
        const ny = y + DY[dir];
        if (nx < 0 || ny < 0 || nx > 49 || ny > 49) {
            if (allowEdge && edgeExitStep(x, y, dir)) return dir;
            continue;
        }
        if (!allowEdge && onEdge(nx, ny) && !onEdge(x, y)) continue;
        if (costAt && costAt(nx, ny) >= BLOCKED) continue;
        return dir;
    }
    return 0;
}

// Min corner of the 2×2 sitting on the first row past a narrow gap.
function pastGapAnchor(gap, goal, costAt) {
    if (!gap || gap.open == null || gap.line == null) return null;
    const horizontal = !!gap.horizontal;
    const low = horizontal ? (!goal || goal.y < gap.line) : (!goal || goal.x < gap.line);
    const open = gap.open;
    const along = horizontal ? (low ? gap.line - 2 : gap.line + 1) : (low ? gap.line - 2 : gap.line + 1);
    function ok(x, y) {
        return x >= 1 && y >= 1 && x <= 47 && y <= 47 && !slotOnEdge(x, y) && slotsOpen(x, y, costAt);
    }
    const shifts = [0, -1, 1, -2, 2, -3, 3];
    for (let i = 0; i < shifts.length; i++) {
        const x = horizontal ? open + shifts[i] : along;
        const y = horizontal ? along : open + shifts[i];
        if (ok(x, y)) return {x: x, y: y};
    }
    return null;
}

// A filed column stays one tile apart. The front waits while the next body
// is not adjacent, and nobody walks past the 2×2 just beyond a gap.
function tightenFile(intents, members, goal, costAt) {
    if (!goal || goal.x == null || !intents) return;
    const gap = findGap(members, costAt, goal);
    const rooms = Object.create(null);
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        if (!rooms[m.room]) rooms[m.room] = [];
        rooms[m.room].push(m);
    }
    const names = Object.keys(rooms);
    for (let r = 0; r < names.length; r++) {
        const group = rooms[names[r]];
        if (group.length < 2) continue;
        group.sort(function (a, b) {
            const d = chebyshev(a.x, a.y, goal.x, goal.y) - chebyshev(b.x, b.y, goal.x, goal.y);
            if (d) return d;
            if (a.name < b.name) return -1;
            if (a.name > b.name) return 1;
            return 0;
        });
        const anchor = gap ? pastGapAnchor(gap, goal, costAt) : null;
        const low = gap ? (gap.horizontal ? goal.y < gap.line : goal.x < gap.line) : false;
        function beyond(m, dir) {
            if (!anchor || !dir) return false;
            const coord = gap.horizontal ? m.y + DY[dir] : m.x + DX[dir];
            const limit = gap.horizontal ? anchor.y : anchor.x;
            return low ? coord < limit : coord > limit + 1;
        }
        function hold(m) {
            intents[m.name] = {dir: 0, source: 'file', action: 'file'};
        }
        let gapAt = -1;
        for (let i = 0; i < group.length - 1; i++) {
            if (chebyshev(group[i].x, group[i].y, group[i + 1].x, group[i + 1].y) > 1) {
                gapAt = i;
                break;
            }
        }
        if (gapAt >= 0) {
            for (let i = 0; i <= gapAt; i++) hold(group[i]);
            for (let i = gapAt + 1; i < group.length; i++) {
                const body = group[i];
                const ahead = group[i - 1];
                const dir = toward(body.x, body.y, ahead.x, ahead.y, costAt, false);
                intents[body.name] = {dir: dir || 0, source: dir ? 'file' : 'hold', action: 'file'};
            }
        } else {
            for (let i = 0; i < group.length; i++) {
                const intent = intents[group[i].name];
                const dir = intent && intent.dir || 0;
                if (beyond(group[i], dir)) hold(group[i]);
            }
            for (let i = 1; i < group.length; i++) {
                const body = group[i];
                const ahead = group[i - 1];
                const ad = intents[ahead.name] && intents[ahead.name].dir || 0;
                let dir = 0;
                if (ad && !beyond(body, ad)) {
                    dir = dirFromDelta(ahead.x - body.x, ahead.y - body.y);
                    if (!dir || body.x + DX[dir] !== ahead.x || body.y + DY[dir] !== ahead.y) {
                        dir = toward(body.x, body.y, ahead.x, ahead.y, costAt, false);
                    }
                    if (dir && costAt && costAt(body.x + DX[dir], body.y + DY[dir]) >= BLOCKED) dir = 0;
                    if (beyond(body, dir)) dir = 0;
                }
                intents[body.name] = {dir: dir || 0, source: dir ? 'file' : 'hold', action: 'file'};
            }
        }
        if (!anchor) continue;
        const tiles = slotList(anchor);
        function landing(m) {
            const intent = intents[m.name];
            const dir = intent && intent.dir || 0;
            return {x: dir ? m.x + DX[dir] : m.x, y: dir ? m.y + DY[dir] : m.y};
        }
        function freeTile(x, y) {
            if (costAt && costAt(x, y) >= BLOCKED) return false;
            for (let j = 0; j < group.length; j++) {
                const land = landing(group[j]);
                if (land.x === x && land.y === y) return false;
            }
            return true;
        }
        // A body on the near edge of the exit square slides inward so the
        // gap tile beside it can step straight in.
        const near = low ? anchor.y + 1 : anchor.y;
        const waiting = group.some(function (m) {
            return (gap.horizontal ? m.y : m.x) === gap.line;
        });
        if (waiting) {
            for (let i = 0; i < group.length; i++) {
                const m = group[i];
                const coord = gap.horizontal ? m.y : m.x;
                if (coord !== near) continue;
                const intent = intents[m.name];
                if (intent && intent.dir) continue;
                const dest = gap.horizontal ? {x: m.x, y: low ? anchor.y : anchor.y + 1} : {x: low ? anchor.x : anchor.x + 1, y: m.y};
                if (chebyshev(m.x, m.y, dest.x, dest.y) !== 1 || !freeTile(dest.x, dest.y)) continue;
                const dir = dirFromDelta(dest.x - m.x, dest.y - m.y);
                if (dir) intents[m.name] = {dir: dir, source: 'file', action: 'file'};
            }
        }
        for (let i = 0; i < group.length; i++) {
            const m = group[i];
            const onLine = gap.horizontal ? m.y === gap.line : m.x === gap.line;
            if (!onLine) continue;
            const now = intents[m.name];
            if (now && now.dir) continue;
            for (let s = 0; s < tiles.length; s++) {
                const tile = tiles[s];
                if (chebyshev(m.x, m.y, tile.x, tile.y) !== 1 || !freeTile(tile.x, tile.y)) continue;
                const dir = dirFromDelta(tile.x - m.x, tile.y - m.y);
                if (!dir) continue;
                intents[m.name] = {dir: dir, source: 'file', action: 'file'};
                break;
            }
        }
    }
}

// Open tiles on the exit edge for this direction. A south door at x 23–26
// is y=49 on those columns, not the interior square in front of it.
function exitEdgeTiles(costAt, dir) {
    const tiles = [];
    if (dir === 1 || dir === 5) {
        const y = dir === 1 ? 0 : 49;
        for (let x = 1; x <= 48; x++) {
            if (costAt && costAt(x, y) >= BLOCKED) continue;
            tiles.push({x: x, y: y});
        }
    } else if (dir === 3 || dir === 7) {
        const x = dir === 3 ? 49 : 0;
        for (let y = 1; y <= 48; y++) {
            if (costAt && costAt(x, y) >= BLOCKED) continue;
            tiles.push({x: x, y: y});
        }
    }
    return tiles;
}

// One step closer to a door tile. A step that walks off the opening, or onto
// a wall, does not count. 0 when nothing legal gets closer.
function closerExitDir(m, edgeDir, slot, costAt, occupied) {
    if (!m || !edgeDir) return 0;
    const aim = slot || {x: m.x, y: edgeDir === 1 ? 0 : edgeDir === 5 ? 49 : m.y};
    const now = chebyshev(m.x, m.y, aim.x, aim.y);
    const along = function (x, y) {
        return (edgeDir === 1 || edgeDir === 5) ? Math.abs(x - aim.x) : Math.abs(y - aim.y);
    };
    const nowAlong = along(m.x, m.y);
    let best = 0;
    let bestD = now;
    let bestAlong = nowAlong;
    for (let d = 1; d <= 8; d++) {
        const nx = m.x + DX[d];
        const ny = m.y + DY[d];
        if (nx < 0 || ny < 0 || nx > 49 || ny > 49) {
            if (!(slot && edgeExitStep(m.x, m.y, d) && m.x === slot.x && m.y === slot.y)) continue;
            return d;
        }
        if (costAt && costAt(nx, ny) >= BLOCKED) continue;
        const who = occupied && occupied[nx + ',' + ny];
        if (who && who !== m.name) continue;
        const nextAlong = along(nx, ny);
        if (nextAlong > nowAlong) continue;
        const next = chebyshev(nx, ny, aim.x, aim.y);
        if (next < bestD || (next === bestD && nextAlong < bestAlong)) {
            bestD = next;
            bestAlong = nextAlong;
            best = d;
        }
    }
    return best;
}

// The open run on the exit edge that contains the chosen lane. A wide open
// edge keeps four tiles around that lane, not the first columns of the map.
function doorRun(costAt, dir, along) {
    const edge = exitEdgeTiles(costAt, dir);
    const horizontal = dir === 1 || dir === 5;
    edge.sort(function (a, b) {
        return horizontal ? a.x - b.x : a.y - b.y;
    });
    const runs = [];
    let run = [];
    for (let i = 0; i < edge.length; i++) {
        const prev = run.length ? run[run.length - 1] : null;
        const cur = edge[i];
        const next = !prev || (horizontal ? cur.x === prev.x + 1 : cur.y === prev.y + 1);
        if (!next) {
            runs.push(run);
            run = [];
        }
        run.push(cur);
    }
    if (run.length) runs.push(run);
    let chosen = runs[0] || [];
    if (along != null) {
        for (let i = 0; i < runs.length; i++) {
            const row = runs[i];
            const lo = horizontal ? row[0].x : row[0].y;
            const hi = horizontal ? row[row.length - 1].x : row[row.length - 1].y;
            if (along >= lo && along <= hi) chosen = row;
        }
    }
    return chosen;
}

// Prefer plains/road staging over swamp. Empty when every candidate is
// swamp and costAt is missing; callers keep the original slots then.
function dryStaging(slots, costAt) {
    if (!costAt || !slots || !slots.length) return slots || [];
    const dry = [];
    for (let i = 0; i < slots.length; i++) {
        const t = slots[i];
        const c = costAt(t.x, t.y);
        if (c < SWAMP) dry.push(t);
    }
    return dry.length ? dry : slots;
}

// A 2×2 just inside a door that is at least two tiles wide. A one-tile door
// is a file of four, the terrain exception.
function stagingSlots(run, dir, along, costAt) {
    if (!run || !run.length) return [];
    const horizontal = dir === 1 || dir === 5;
    const inward = dir === 5 ? -1 : dir === 1 ? 1 : dir === 3 ? -1 : 1;
    if (run.length === 1) {
        const edge = run[0];
        const slots = [];
        for (let i = 1; i <= 4; i++) {
            const tile = horizontal
                ? {x: edge.x, y: edge.y + inward * i}
                : {x: edge.x + inward * i, y: edge.y};
            if (tile.x < 1 || tile.y < 1 || tile.x > 48 || tile.y > 48) break;
            slots.push(tile);
        }
        return dryStaging(slots, costAt);
    }
    let i0 = 0;
    if (run.length > 2) {
        const aim = along != null ? along : (horizontal ? run[0].x : run[0].y);
        let bestD = 1e9;
        for (let i = 0; i + 1 < run.length; i++) {
            const mid = horizontal ? (run[i].x + run[i + 1].x) / 2 : (run[i].y + run[i + 1].y) / 2;
            const d = Math.abs(mid - aim);
            if (d < bestD) {
                bestD = d;
                i0 = i;
            }
        }
    }
    const cols = [run[i0], run[i0 + 1]];
    const slots = [];
    for (let row = 1; row <= 2; row++) {
        for (let c = 0; c < cols.length; c++) {
            const edge = cols[c];
            slots.push(horizontal
                ? {x: edge.x, y: edge.y + inward * row}
                : {x: edge.x + inward * row, y: edge.y});
        }
    }
    return dryStaging(slots, costAt);
}

// File across a room onto a staging row inside the door, then step onto the
// exit together. A body on its staging tile holds. It does not step onto the
// edge alone, which the exit guard would pull back inland.
function fileToExit(members, leader, hop, costAt, along, stall, savedAssign) {
    const intents = Object.create(null);
    const list = [];
    const room = leader && leader.room;
    for (let i = 0; i < (members || []).length; i++) {
        const m = members[i];
        if (m && m.room === room) list.push(m);
    }
    if (!hop || !list.length) return {intents: intents, incomplete: true, dir: 0, seated: 0};
    const run = doorRun(costAt, hop.dir, along);
    const slots = stagingSlots(run, hop.dir, along, costAt);
    list.sort(function (a, b) { return exitDistance(a, hop.dir) - exitDistance(b, hop.dir); });
    const used = Object.create(null);
    let assign = null;
    if (savedAssign) {
        let keep = true;
        for (let i = 0; i < list.length; i++) {
            const slot = savedAssign[list[i].name];
            if (!slot) keep = false;
            else if (costAt && costAt(slot.x, slot.y) >= SWAMP) keep = false;
        }
        if (keep) assign = savedAssign;
    }
    if (!assign) assign = Object.create(null);
    for (let i = 0; i < list.length && i < slots.length && assign !== savedAssign; i++) {
        const m = list[i];
        let best = null;
        let bestD = 1e9;
        for (let t = 0; t < slots.length; t++) {
            const tile = slots[t];
            const key = tile.x + ',' + tile.y;
            if (used[key]) continue;
            const d = chebyshev(m.x, m.y, tile.x, tile.y);
            if (d < bestD) {
                bestD = d;
                best = tile;
            }
        }
        if (!best) continue;
        used[best.x + ',' + best.y] = m.name;
        assign[m.name] = best;
    }
    const packed = stepsToSlots(list, assign, costAt, true);
    let seated = 0;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const slot = assign[m.name];
        const step = packed[m.name];
        if (slot && m.x === slot.x && m.y === slot.y && !(step && step.dir)) {
            seated++;
            if (step) {
                step.action = 'stage';
                step.reason = 'stage';
            }
        }
    }
    // Seated on the staging tiles is not the crossing. Once every body is
    // on its staging tile, or the seated count has stalled (a body that
    // cannot reach its tile must not hold the file at the door forever),
    // step the file forward together: the front body onto the exit, the
    // rest into the vacated staging tiles. plan() carries this as a
    // roll cross so the form-mode exit hold does not cancel the step.
    const allSeated = list.length > 0 && seated >= list.length;
    if ((allSeated || stall > 8) && hop.dir) {
        const occupied = Object.create(null);
        for (let i = 0; i < list.length; i++) {
            occupied[list[i].x + ',' + list[i].y] = list[i].name;
        }
        for (let i = 0; i < list.length; i++) {
            const m = list[i];
            let dir = hop.dir;
            const nx = m.x + DX[dir];
            const ny = m.y + DY[dir];
            const swampHop = !!(costAt && nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49
                && costAt(nx, ny) === SWAMP);
            if (swampHop) {
                const dry = function (x, y) {
                    const c = costAt(x, y);
                    return c === SWAMP ? BLOCKED : c;
                };
                const alt = closerExitDir(m, hop.dir, null, dry, occupied);
                if (alt) dir = alt;
            }
            packed[m.name] = {
                dir: dir, source: 'file', action: 'cross',
                reason: allSeated ? 'stage-cross' : 'stage-stall',
            };
        }
        return {intents: packed, incomplete: false, dir: hop.dir, assign: assign, seated: seated};
    }
    const lead = packed[leader.name];
    return {intents: packed, incomplete: false, dir: lead && lead.dir || 0, assign: assign, seated: seated};
}

function fileIntents(members, leader, goal, costAt) {
    const intents = Object.create(null);
    const list = (members || []).slice();
    if (!leader) return intents;
    const found = searchPath(
        {x: leader.x, y: leader.y},
        {x: goal.x, y: goal.y},
        costAt,
        FILE_MASK,
        goal.range || 0,
        2000
    );
    intents[leader.name] = {
        dir: found.dir,
        source: 'file',
        incomplete: found.incomplete,
        path: found.path,
    };
    const order = [leader];
    const rest = [];
    for (let i = 0; i < list.length; i++) {
        if (list[i] && list[i].name !== leader.name && list[i].room === leader.room) rest.push(list[i]);
    }
    rest.sort(function (a, b) {
        return chebyshev(a.x, a.y, leader.x, leader.y) - chebyshev(b.x, b.y, leader.x, leader.y);
    });
    for (let i = 0; i < rest.length; i++) order.push(rest[i]);
    const occupied = Object.create(null);
    for (let i = 0; i < order.length; i++) occupied[order[i].x + ',' + order[i].y] = order[i].name;
    if (found.dir) {
        delete occupied[leader.x + ',' + leader.y];
        occupied[(leader.x + DX[found.dir]) + ',' + (leader.y + DY[found.dir])] = leader.name;
    }
    for (let i = 1; i < order.length; i++) {
        const body = order[i];
        const ahead = order[i - 1];
        if (body.room !== ahead.room) {
            intents[body.name] = {dir: 0, source: 'hold'};
            continue;
        }
        if (body.x === ahead.x && body.y === ahead.y) {
            intents[body.name] = {dir: 0, source: 'hold'};
            continue;
        }
        const dist = chebyshev(body.x, body.y, ahead.x, ahead.y);
        const aheadDir = intents[ahead.name] && intents[ahead.name].dir;
        let dir = 0;
        if (dist > 1) dir = toward(body.x, body.y, ahead.x, ahead.y, costAt, false);
        else if (dist === 1 && aheadDir) dir = toward(body.x, body.y, ahead.x, ahead.y, costAt, false);
        if (dir && !landingFree(body.x, body.y, dir, body.name, occupied)) dir = 0;
        intents[body.name] = {dir: dir, source: dir ? 'file' : 'hold'};
        if (dir) {
            delete occupied[body.x + ',' + body.y];
            occupied[(body.x + DX[dir]) + ',' + (body.y + DY[dir])] = body.name;
        }
    }
    // Bodies in another room still walk their own exit. The leader's
    // search does not cover them.
    for (let i = 0; i < list.length; i++) {
        const body = list[i];
        if (!body || body.room === leader.room || intents[body.name]) continue;
        intents[body.name] = {dir: 0, source: 'hold'};
    }
    // The lead step often lands on the squadmate beside them. That body
    // steps the same way so the lead is not cancelled into a hold.
    yieldToLead(intents, list, costAt);
    return {intents: intents, incomplete: found.incomplete, dir: found.dir, path: found.path};
}


function yieldToLead(intents, members, costAt) {
    const at = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (m) at[m.x + ',' + m.y] = m;
    }
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const intent = m && intents[m.name];
        const dir = intent && intent.dir;
        if (!m || !dir) continue;
        const nx = m.x + DX[dir];
        const ny = m.y + DY[dir];
        const occ = at[nx + ',' + ny];
        if (!occ || occ.name === m.name) continue;
        const other = intents[occ.name];
        if (other && other.dir) continue;
        const fx = nx + DX[dir];
        const fy = ny + DY[dir];
        if (fx < 1 || fy < 1 || fx > 48 || fy > 48) continue;
        if (costAt && costAt(fx, fy) >= BLOCKED) continue;
        if (at[fx + ',' + fy]) continue;
        intents[occ.name] = {dir: dir, source: 'file', action: 'file'};
    }
}

function packIntents(leader, members, goal, costAt, facing) {
    const mask = maskFor('pack', facing);
    const found = searchPath(
        {x: leader.x, y: leader.y},
        {x: goal.x, y: goal.y},
        costAt,
        mask,
        goal.range || 0,
        2000
    );
    const intents = Object.create(null);
    // stepCost is the same grid searchPath used; formed travel may cross.
    const fits = found.dir && stepCost(leader.x, leader.y, found.dir, mask, costAt);
    if (!found.dir || found.incomplete || !fits) {
        return {ok: false, incomplete: true, dir: 0, path: found.path};
    }
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m || m.room !== leader.room) continue;
        const landingX = m.x + DX[found.dir];
        const landingY = m.y + DY[found.dir];
        if (landingX < 0 || landingY < 0 || landingX > 49 || landingY > 49) {
            if (!edgeExitStep(m.x, m.y, found.dir)) return {ok: false, incomplete: true, dir: 0};
            intents[m.name] = {dir: found.dir, source: 'pack'};
            continue;
        }
        if (costAt(landingX, landingY) >= BLOCKED) return {ok: false, incomplete: true, dir: 0};
        intents[m.name] = {dir: found.dir, source: 'pack'};
    }
    return {ok: true, incomplete: false, dir: found.dir, path: found.path, intents: intents};
}

function openCost(blocked) {
    return function (x, y) {
        if (x < 0 || y < 0 || x > 49 || y > 49) return BLOCKED;
        if (!blocked) return PLAIN;
        const cell = blocked(x, y);
        if (cell === 'wall' || cell === 'block' || cell === 255) return BLOCKED;
        if (cell === 'swamp' || cell === 5) return SWAMP;
        if (typeof cell === 'number') return cell;
        return PLAIN;
    };
}

// Pure plan. members are plain {name,x,y,room,leader,fatigue,weapon}.
function positionKey(members) {
    const parts = [];
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        parts.push((m.name || i) + '@' + m.room + ':' + m.x + ',' + m.y);
    }
    parts.sort();
    return parts.join('|');
}

function slotDistance(members, assign) {
    if (!assign) return null;
    let sum = 0;
    let n = 0;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        const slot = m && assign[m.name];
        if (!slot) continue;
        sum += chebyshev(m.x, m.y, slot.x, slot.y);
        n++;
    }
    return n ? sum : null;
}

function plan(input) {
    const o = input || {};
    const members = o.members || [];
    const time = o.time || 0;
    const sq = o.sq || {};
    let leader = null;
    for (let i = 0; i < members.length; i++) {
        if (members[i] && members[i].leader) leader = members[i];
    }
    if (!leader && members.length) leader = members[0];
    let goalRoom = o.goalRoom;
    const here = leader ? leader.room : '';
    const homeForm = !!(o.colony && here === o.colony);
    let anchorOpts = homeForm ? {avoidSwamp: true, avoidRoad: true, hubs: o.hubs || null} : null;
    let hop = here && goalRoom && here !== goalRoom ? exitToward(here, goalRoom) : null;
    const goal = o.goal || (hop ? {x: hop.x, y: hop.y, range: 0} : {x: leader ? leader.x : 25, y: leader ? leader.y : 25, range: 0});
    const costAt = o.costAt || openCost(null);
    if (goal && goal.x != null && !tileOpen(costAt, goal.x, goal.y) && !(goal.range > 0)) goal.range = 1;
    const giveUp = (sq.stall || 0) >= FAR_BLOCK_TICKS;
    let exitAlong = null;
    let portal = null;
    if (!o.goal && hop && members.length === 4) {
        let prefer = 0;
        let n = 0;
        const horizontal = hop.dir === 1 || hop.dir === 5;
        for (let i = 0; i < members.length; i++) {
            if (!members[i] || members[i].room !== here) continue;
            prefer += horizontal ? members[i].x : members[i].y;
            n++;
        }
        prefer = n ? prefer / n : 25;
        const skipped = giveUp && sq.cross ? sq.cross.along : null;
        portal = findPortal(o.doorCost || costAt, hop.dir, prefer, o.doorCostFar || o.costAtFar, giveUp ? null : sq.crossAlong, skipped);
        if (portal.along != null) {
            const anchor = packAnchor(hop.dir, portal.along);
            goal.x = anchor.x;
            goal.y = anchor.y;
            goal.range = 0;
            exitAlong = portal.along;
        }
    }
    // All four already in dest on the arrival ring: walk to a 2-wide inland
    // lane that is not spawn/rampart blocked. Leader-pos as the goal packed
    // them onto the blocked apron (lowtower-1-def 0 damage, W0N3/W0N4 re-form).
    const lowTowerPlan = !!(o.lowTower || o.lowTowerTransit || (o.dest && lowTowerDest(o.dest)));
    if (lowTowerPlan && !o.goal && o.dest && here === o.dest && goalRoom === here) {
        let nHere = 0;
        for (let i = 0; i < members.length; i++) {
            if (members[i] && members[i].room === here) nHere++;
        }
        if (nHere === 4) {
            const clear = destClearGoal(members, here, o.doorCost || costAt);
            if (clear) {
                goal.x = clear.x;
                goal.y = clear.y;
                goal.range = 0;
            } else if (!destArrivalDir(members, here)) {
                // Already inland with no combat target: close on the bunker
                // instead of sitting on the arrival pad (lowtower-0-def freeze
                // after ramparts die, destSpawn still at 5000).
                goal.x = 25;
                goal.y = 25;
                goal.range = 3;
            }
        }
    }
    const facing = o.facing || 0;
    const duo = members.length !== 4;
    const square = isSquare(members);
    const squareTicks = square ? (sq.squareTicks || 0) + 1 : 0;
    let minDepth = 99;
    let anyEdge = false;
    const rooms = Object.create(null);
    let inside = 0;
    let outside = 0;
    let inSafe = 0;
    let safeDepth = 99;
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m) continue;
        rooms[m.room] = (rooms[m.room] || 0) + 1;
        const depth = edgeDepth(m.x, m.y);
        if (m.room === here && depth < minDepth) minDepth = depth;
        if (onEdge(m.x, m.y)) anyEdge = true;
        if (o.dest && m.room === o.dest) inside++;
        else outside++;
        if (o.safeRoom && m.room === o.safeRoom) {
            inSafe++;
            if (depth < safeDepth) safeDepth = depth;
        }
    }
    const roomNames = Object.keys(rooms);
    const split = roomNames.length > 1;
    const nearExit = !!(hop && leader && chebyshev(leader.x, leader.y, hop.x, hop.y) <= 1);
    const crossAge = sq.crossSince != null ? time - sq.crossSince : 0;
    let majorityAcross = false;
    if (split && hop) {
        const arrival = roomCoord(goalRoom);
        let far = 0;
        for (let i = 0; i < members.length; i++) {
            const c = roomCoord(members[i].room);
            if (!c || !arrival) continue;
            const hereC = roomCoord(here);
            if (hereC && chebyshev(c.x, c.y, arrival.x, arrival.y) < chebyshev(hereC.x, hereC.y, arrival.x, arrival.y)) far++;
        }
        majorityAcross = far >= Math.ceil(members.length / 2);
    }
    const facts = {
        committed: !!o.committed,
        retreating: !!o.retreating,
        latch: !!o.latch,
        transit: !!o.lowTowerTransit,
        duo: duo,
        inDest: !!(o.dest && here === o.dest),
        anyInsideDest: inside > 0 && !!o.dest,
        anyOutsideDest: outside > 0 && inside > 0,
        edgeDepth: minDepth === 99 ? 0 : minDepth,
        onEdge: anyEdge,
        split: split,
        nearExit: nearExit && !o.retreating,
        squareTicks: squareTicks,
        fittingTicks: sq.fittingTicks || 0,
        choke: !!o.choke,
        crossAge: split || anyEdge ? crossAge : 0,
        majorityAcross: majorityAcross,
        inSafe: !!(o.safeRoom && leader && leader.room === o.safeRoom),
        intentPull: o.intent === 'pullback',
        safeDepth: leader && o.safeRoom && leader.room === o.safeRoom ? edgeDepth(leader.x, leader.y) : 0,
        reformTimeout: !!sq.reformTimeout,
        inRange: false,
    };
    if (o.dest && here === o.dest && goal && goal.range > 0 && goal.x != null) {
        let destRange = 99;
        for (let i = 0; i < members.length; i++) {
            if (!members[i] || members[i].room !== here) continue;
            const d = chebyshev(members[i].x, members[i].y, goal.x, goal.y);
            if (d < destRange) destRange = d;
        }
        facts.inRange = destRange <= (goal.range || 0);
    }
    if (inSafe && safeDepth < 99) facts.safeDepth = safeDepth;
    const hereNow = [];
    for (let i = 0; i < members.length; i++) {
        if (members[i] && members[i].room === here) hereNow.push(members[i]);
    }
    // A safe tile inside the target room is only for engage / in-room
    // pullback. A retreat whose goal is the staging room still takes the exit.
    // intent retreat never parks, even if a pullback object was also passed.
    const pulling = o.intent !== 'retreat' && (o.intent === 'pullback' || o.pullback);
    let park = null;
    if (pulling && !split && goalRoom === here) {
        const pull = o.pullback || {};
        park = (pull.heal > 0 || pull.mustStep) ? pullbackPark(members, costAt, pull.towers, pull.threats, pull) : null;
        const anchor = park && !park.noSafe ? park : (park ? null : safeAnchor(members, costAt, pull.towers, pull.threats));
        if (anchor) {
            goalRoom = here;
            hop = null;
            // Min corner stays in 2..46 so the whole 2×2 is inside 2..47.
            goal.x = anchor.x < 2 ? 2 : (anchor.x > 46 ? 46 : anchor.x);
            goal.y = anchor.y < 2 ? 2 : (anchor.y > 46 ? 46 : anchor.y);
            goal.range = 0;
            facts.nearExit = false;
        }
    }
    facts.pullback = !!(pulling && goalRoom === here);
    facts.nearGoalEdge = !!(hop && nearGoalEdge(hereNow, hop));
    facts.reformGaveUp = !!sq.reformGaveUp;
    facts.square = isSquare(hereNow);
    const phase = stepPhase(sq, facts, time);
    let shape = phase.shape;
    let intents = Object.create(null);
    let source = shape === 'file' ? 'file' : 'pack';
    let incomplete = false;
    let choke = false;

    const sameRoom = [];
    for (let i = 0; i < members.length; i++) {
        if (members[i] && leader && members[i].room === leader.room) sameRoom.push(members[i]);
    }
    // The first centroid of an uncommitted wave. Later ticks keep it, so a
    // leader who keeps stepping cannot drag the square across the room.
    // Dojo SB-24 seeds 2/10: the origin was taken when the first body walked out of the
    // spawn (30,26), so the late fourth body was sent to a quad 6 tiles from where the
    // other three stood (32,24), and the saved quad (32,30) then reversed it at the seal.
    // The origin is retaken whenever a body joins the wave; it stays put otherwise.
    let formOrigin = null;
    if (!o.committed) {
        const joined = sq.formN != null && sq.formN !== sameRoom.length;
        formOrigin = (!joined && sq.formOrigin && sq.formOrigin.x != null) ? sq.formOrigin : waveCentroid(sameRoom);
        if (formOrigin) {
            if (!anchorOpts) anchorOpts = {};
            anchorOpts.pin = formOrigin;
        }
    }
    // Dojo SB-24 seed 10: remote haulers and a waller parked in the 2-wide corridor
    // north of home were obstacles to the route, so the square held at its mouth
    // for 50 ticks (and cycled before that). Own creeps that can step aside do not
    // block the way; run() shoves them off the next footprint tiles.
    // r18: the same parked bodies made every nearby 2×2 look walled to assemble
    // (form-up / reform oscillate / squad-still at W0N1 25-31,2-3). Travel already
    // used this cost; forming must too, or the wave never finishes a square.
    const travelCost = o.doorCost || costAt;
    // Both square sites ask for the same anchor. One search per plan.
    let travelMemo = null;
    function memoTravel(ax, ay) {
        if (travelMemo && travelMemo.x === ax && travelMemo.y === ay) return travelMemo.dir;
        let dir = squareTravelDir(ax, ay, goal, travelCost, sq.stepDir);
        if (dir && pastFormStart(sameRoom, formOrigin, dir)) dir = 0;
        travelMemo = {x: ax, y: ay, dir: dir};
        return dir;
    }

    if (!leader) {
        return {phase: phase, intents: intents, sq: sq};
    }

    const nearLeave = !!(hop && nearGoalEdge(sameRoom, hop) && goalRoom !== here);
    const reformAge = sq.reformSince != null ? time - sq.reformSince : 0;
    let gaveUp = !!sq.reformGaveUp;
    let stageStall = sq.stageStall || 0;
    let stageSeated = sq.stageSeated || 0;
    let stageAssign = sq.stageAssign;
    if (sq.phase === 'reform' && reformAge >= REFORM_TICKS && !square) gaveUp = true;
    let cross = null;
    let fileCross = null;
    let narrow = false;
    const lowTowerEarly = lowTowerPlan;
    let gap = !duo ? findGap(members, costAt, goal) : null;
    // Low-tower waves do not drop to file at a narrow door lane: that
    // split the quad 2+2 at the border. Dest inland combat may still file
    // through a bunker the 2x2 cannot fit (lowtower-0-def freeze at y=45).
    if (lowTowerEarly && !(here === o.dest && minDepth >= 3)) gap = null;
    let routeX = leader ? leader.x : 0;
    let routeY = leader ? leader.y : 0;
    if (leader) {
        const grouped = [];
        for (let i = 0; i < members.length; i++) {
            if (members[i] && members[i].room === leader.room) grouped.push(members[i]);
        }
        if (isSquare(grouped)) {
            for (let i = 0; i < grouped.length; i++) {
                if (grouped[i].x < routeX) routeX = grouped[i].x;
                if (grouped[i].y < routeY) routeY = grouped[i].y;
            }
        }
    }
    const routeOpen = !leader ? false : !searchPath(
        {x: routeX, y: routeY}, goal, travelCost, SQUARE_MASK, goal.range || 0, 2000
    ).incomplete;
    // A 2×2 that cannot reach the goal stays in file until the route is open
    // again. Packing after one step walks the square off to the side of the gap.
    const stayFile = !!(sq.needFile && !routeOpen);
    let routeBlocked = false;
    // A pullback heals inside the room. It never starts an exit cross.
    // A squad whose goal is the room it is already in never finishes a cross
    // out of that room either. The latch from an earlier route does not count.
    let everyoneHere = goalRoom === here;
    if (everyoneHere) {
        for (let i = 0; i < members.length; i++) {
            if (!members[i] || members[i].room !== here) everyoneHere = false;
        }
    }
    // Only drop a cross that would leave the goal room once the whole squad
    // is already inside it. A roll that is still split has to finish.
    if (everyoneHere && sq.cross && sq.cross.to && sq.cross.to !== here) sq.cross = undefined;
    // Low-tower dest combat: once all four are in dest the cross is done.
    // Keeping it latched left them in exit-cross on the arrival ring and
    // let a reverse dir 5 fire after they had already entered (stage4).
    if (lowTowerPlan && everyoneHere && o.dest && here === o.dest && sq.cross) sq.cross = undefined;
    if (!gap && !duo && members.length === 4 && !facts.pullback && o.intent !== 'pullback') {
        const latched = !giveUp && sq.cross && sq.cross.from && sq.cross.to && sq.cross.along != null;
        // Dest vision (or the first bodies across) can show the latched
        // column is spawn/rampart. Keep using that along and the near pair
        // holds forever while dest inland stays blocked (lowtower-1-def).
        if (latched && lowTowerEarly) {
            const fromCost = (here === sq.cross.from) ? (o.doorCost || costAt) : (o.costAtFrom || costAt);
            const farCost = (here === sq.cross.to) ? costAt : (o.doorCostFar || o.costAtFar);
            if (farCost && !pairFits(fromCost, sq.cross.dir, sq.cross.along, farCost)) {
                let nextAlong = (exitAlong != null && exitAlong !== sq.cross.along) ? exitAlong : null;
                if (nextAlong == null) {
                    let prefer = sq.cross.along;
                    const horizontal = sq.cross.dir === 1 || sq.cross.dir === 5;
                    let sum = 0;
                    let n = 0;
                    for (let i = 0; i < members.length; i++) {
                        if (!members[i] || members[i].room !== sq.cross.from) continue;
                        sum += horizontal ? members[i].x : members[i].y;
                        n++;
                    }
                    if (n) prefer = sum / n;
                    const shifted = findPortal(fromCost, sq.cross.dir, prefer, farCost, null, sq.cross.along);
                    if (shifted && shifted.along != null) nextAlong = shifted.along;
                }
                if (nextAlong != null) {
                    sq.cross.along = nextAlong;
                    exitAlong = nextAlong;
                }
            }
        }
        if (latched) {
            cross = scriptedCross(members, sq.cross.dir, sq.cross.along, sq.cross.from, sq.cross.to, costAt, sq.reform, o.costAtFar, !!sq.cross.forced, sq.fatigueHold || 0, travelCost, !!lowTowerPlan);
            if (cross) {
                cross.forced = !!sq.cross.forced;
                cross.scan = sq.cross.scan || '';
            }
        } else if (hop && nearLeave && square) {
            const along = exitAlong != null ? exitAlong : null;
            if (along != null) {
                cross = scriptedCross(members, hop.dir, along, here, neighborRoom(here, hop.dir), costAt, giveUp ? null : sq.reform, o.costAtFar, !!(portal && portal.forced), sq.fatigueHold || 0, travelCost, !!lowTowerPlan);
                if (cross) {
                    cross.forced = !!(portal && portal.forced);
                    cross.scan = portal && portal.scan || '';
                }
            } else {
                narrow = true;
            }
        }
    }
    if (cross && cross.done) cross = null;

    const leaveDir = (function () {
        if (cross && cross.dir) return cross.dir;
        if (phase.phase === 'reform' || phase.phase === 'regroup' || phase.phase === 'engage') return 0;
        return hop ? hop.dir : 0;
    })();
    const shallow = minDepth < 3 || anyEdge;
    const padOpen = !!(leader && footprintCost(leader.x, leader.y, MASKS[0], costAt) < BLOCKED);
    const reformHere = !gaveUp && !nearLeave && !duo && sameRoom.length === 4 && !square
        && (phase.phase === 'regroup' || (phase.phase === 'reform' && !nearLeave)
            || (goalRoom === here && shallow) || (shallow && !nearLeave)
            || (padOpen && phase.phase === 'travel' && !nearLeave && goalRoom === here));

    let reformSave = null;
    if (cross) {
        intents = cross.intents;
        if (phase.phase !== 'exit-cross') {
            phase.from = phase.phase;
            phase.changed = true;
        }
        // Packing and the rolling cross are the same phase. Reform would
        // start a timeout and then hold the bodies that had already crossed.
        phase.phase = 'exit-cross';
        phase.why = cross.sub || 'crossing';
        source = 'pack';
        shape = 'pack';
        if (cross.assign) {
            reformSave = {along: cross.along, dir: cross.dir, ax: cross.along, ay: 0, assign: cross.assign};
        }
    } else if (narrow && nearLeave) {
        if (lowTowerEarly) {
            // No clear 2-wide lane: hold the packed square at the door
            // instead of filing into a 2+2 split. The role attacks the
            // lane blocker while the square holds; a clear lane is
            // picked again next tick.
            for (let i = 0; i < members.length; i++) {
                const m = members[i];
                if (m) intents[m.name] = {dir: 0, source: 'hold', action: 'hold', reason: 'lane-blocked'};
            }
            source = 'hold';
            shape = 'pack';
            phase.phase = 'reform';
            phase.why = 'lane-blocked';
            phase.changed = true;
        } else {
            const filed = fileIntents(members, leader, goal, costAt);
            intents = filed.intents;
            incomplete = filed.incomplete;
            source = 'file';
            shape = 'file';
            choke = true;
            phase.phase = 'travel';
            phase.why = 'choke';
            phase.changed = true;
        }
    } else if ((phase.phase === 'regroup' || ((phase.phase === 'reform' || reformHere) && !(square && o.committed && o.colony && here === o.colony))) && !gaveUp) {
        const inlandDepth = phase.phase === 'regroup' ? 2 : 3;
        const squared = squareInland(sameRoom, travelCost, inlandDepth, sq.reform, anchorOpts);
        reformSave = {ax: squared.anchor.x, ay: squared.anchor.y, assign: squared.assign};
        intents = squared.intents;
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m || m.room === here) continue;
            const away = exitToward(m.room, goalRoom || here);
            intents[m.name] = away
                ? {dir: away.dir, source: 'pack', action: 'cross'}
                : {dir: 0, source: 'hold', action: 'hold'};
        }
        source = 'reform';
        if (phase.phase !== 'regroup' && (shallow || !square)) {
            if (phase.phase !== 'reform') {
                phase.from = phase.phase;
                phase.changed = true;
                phase.why = 'inland';
            }
            phase.phase = 'reform';
        }
    } else if (phase.phase === 'assemble' && (!goalRoom || goalRoom === here)) {
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m) continue;
            if (m.name === leader.name || (m.x === leader.x && m.y === leader.y)) {
                intents[m.name] = {dir: 0, source: 'hold'};
                continue;
            }
            if (m.room !== leader.room) {
                intents[m.name] = {dir: 0, source: 'hold'};
                continue;
            }
            const dist = chebyshev(m.x, m.y, leader.x, leader.y);
            intents[m.name] = {
                dir: dist <= 1 ? 0 : toward(m.x, m.y, leader.x, leader.y, costAt, false),
                source: dist <= 1 ? 'hold' : 'file',
            };
        }
        source = 'file';
    } else if (!duo && sameRoom.length === 4 && square && phase.phase !== 'exit-cross') {
        let minX = 49;
        let minY = 49;
        for (let i = 0; i < sameRoom.length; i++) {
            if (sameRoom[i].x < minX) minX = sameRoom[i].x;
            if (sameRoom[i].y < minY) minY = sameRoom[i].y;
        }
        let nearest = 99;
        for (let i = 0; i < sameRoom.length; i++) {
            const d = chebyshev(sameRoom[i].x, sameRoom[i].y, goal.x, goal.y);
            if (d < nearest) nearest = d;
        }
        const parking = !!(o.pullback && goalRoom === here);
        const inRange = parking
            ? chebyshev(minX, minY, goal.x, goal.y) === 0
            : nearest <= (goal.range || 0);
        // One shared direction. File only when the way ahead is under 2 wide.
        const together = !inRange ? memoTravel(minX, minY) : 0;
        if (together) {
            for (let i = 0; i < sameRoom.length; i++) {
                intents[sameRoom[i].name] = {dir: together, source: 'pack', action: 'square'};
            }
            source = 'pack';
            shape = 'pack';
        } else if (inRange || !aheadNarrow(minX, minY, goal, costAt)) {
            for (let i = 0; i < sameRoom.length; i++) {
                intents[sameRoom[i].name] = {
                    dir: 0, source: 'hold', action: 'hold', reason: parking ? 'pullback' : 'hold',
                };
            }
            source = 'hold';
            shape = 'pack';
        } else {
            choke = true;
            shape = 'file';
            routeBlocked = true;
            const filed = fileIntents(sameRoom, leader, goal, costAt);
            tightenFile(filed.intents, sameRoom, goal, costAt);
            intents = filed.intents;
            incomplete = filed.incomplete;
            source = 'file';
        }
    } else if (!gaveUp && !stayFile && !duo && !square && !gap && !split && sameRoom.length === 4) {
        const packed = assembleSquad(sameRoom, goal, travelCost, packSaved(sq, gap, goal, costAt), anchorOpts);
        reformSave = {ax: packed.anchor.x, ay: packed.anchor.y, assign: packed.assign};
        intents = packed.intents;
        source = 'reform';
        shape = 'pack';
        choke = false;
        if (phase.phase === 'travel' || phase.phase === 'retreat') phase.why = 'pack';
    } else {
        if (!duo && shape === 'pack' && !square) {
            shape = 'file';
            choke = !!o.wantPack;
        }
        const crossing = gaveUp && hop && goalRoom !== here && !square;
        const filed = crossing
            ? fileToExit(members, leader, hop, costAt, exitAlong, sq.stageStall || 0, sq.stageAssign)
            : fileIntents(members, leader, goal, costAt);
        if (crossing) {
            // A gave-up file crosses in roll mode, not form mode: form
            // holds a step onto the exit, which strands the file on its
            // staging tiles. This cross is for squadStep only and is not
            // latched into sq.cross (see below), so the next tick
            // re-decides from live positions instead of a stale lane.
            fileCross = {
                dir: hop.dir, from: here, to: neighborRoom(here, hop.dir),
                along: exitAlong != null ? exitAlong : (hop.dir === 1 || hop.dir === 5 ? leader.x : leader.y),
                sub: 'cross',
            };
        }
        if (crossing && filed.assign) stageAssign = filed.assign;
        if (crossing) {
            const got = filed.seated || 0;
            stageSeated = got;
            stageStall = got > (sq.stageSeated || 0) ? 0 : (sq.stageStall || 0) + 1;
        }
        if (!crossing && stayFile) tightenFile(filed.intents, members, goal, costAt);
        intents = filed.intents;
        incomplete = filed.incomplete;
        source = 'file';
        if (!duo && square && !incomplete && (sq.fittingTicks || 0) + 1 >= LATCH_TICKS && !anyEdge && !split) {
            const packed = packIntents(leader, sameRoom, goal, costAt, facing);
            if (packed.ok) {
                intents = packed.intents;
                shape = 'pack';
                source = 'pack';
                choke = false;
            }
        }
    }

    if (gaveUp && phase.phase === 'reform') {
        phase.phase = 'travel';
        phase.why = 'reform-timeout';
        phase.changed = true;
        shape = 'file';
    }

    // A formed square never keeps a reform step, and engage/travel moves it
    // as one footprint toward the goal.
    if (square && sameRoom.length === 4 && !nearLeave
        && (phase.phase === 'engage' || phase.phase === 'travel')) {
        let minX = 49;
        let minY = 49;
        let nearest = 99;
        for (let i = 0; i < sameRoom.length; i++) {
            if (sameRoom[i].x < minX) minX = sameRoom[i].x;
            if (sameRoom[i].y < minY) minY = sameRoom[i].y;
            const d = chebyshev(sameRoom[i].x, sameRoom[i].y, goal.x, goal.y);
            if (d < nearest) nearest = d;
        }
        const inRange = nearest <= (goal.range || 0);
        // The route's first step, not the closer tile beside it. A narrow gap still files.
        const together = !inRange ? memoTravel(minX, minY) : 0;
        if (together || inRange || !aheadNarrow(minX, minY, goal, costAt)) {
            for (let i = 0; i < sameRoom.length; i++) {
                intents[sameRoom[i].name] = {
                    dir: together || 0,
                    source: together ? 'pack' : 'hold',
                    action: together ? 'square' : 'hold',
                };
            }
            source = together ? 'pack' : 'hold';
            shape = 'pack';
            choke = false;
        }
    }
    if (phase.phase === 'engage' && square) {
        const names = Object.keys(intents);
        for (let i = 0; i < names.length; i++) {
            if (intents[names[i]] && intents[names[i]].source === 'reform') {
                intents[names[i]] = {dir: 0, source: 'hold', action: 'hold'};
            }
        }
    }
    keepOffSquad(intents, members);

    forbidExitHold(intents, members, leaveDir);
    bringIn(intents, members, leader, goalRoom);
    if (gap) {
        const filed = fileIntents(members, leader, goal, costAt);
        tightenFile(filed.intents, members, goal, costAt);
        intents = filed.intents;
        incomplete = filed.incomplete;
        source = 'file';
        shape = 'file';
        choke = true;
        phase.phase = 'travel';
        phase.why = 'choke';
        phase.changed = true;
        cross = null;
        reformSave = null;
        nudgeBehind(intents, members, costAt, gap, goal);
    } else if ((sq.gapped || (sq.needFile && routeOpen)) && !square && sameRoom.length === 4 && !split && !gap) {
        const packed = assembleSquad(sameRoom, goal, travelCost, packSaved(sq, gap, goal, costAt), anchorOpts);
        reformSave = {ax: packed.anchor.x, ay: packed.anchor.y, assign: packed.assign};
        intents = packed.intents;
        source = 'reform';
        shape = 'pack';
        choke = false;
        // Keep low-tower arrival reform in 'reform' while still on the door
        // band (depth < 3) so stepPhase and plan() cannot alternate between
        // 'reform' and 'travel' every tick.
        if (!(o.lowTowerTransit && facts.inDest && facts.edgeDepth < 3)) {
            phase.phase = 'travel';
            phase.why = 'reform';
            phase.changed = true;
        }
        cross = null;
    }
    const inlandDepth = phase.phase === 'regroup' ? 2 : 3;
    // Squared at depth 2 used to stop on the staging edge. Keep walking to a
    // rally until depth 8 so a retreat-home does not sit there.
    if (phase.phase === 'regroup' && square && sameRoom.length === 4) {
        let shallowest = 99;
        let idle = true;
        for (let i = 0; i < sameRoom.length; i++) {
            const d = edgeDepth(sameRoom[i].x, sameRoom[i].y);
            if (d < shallowest) shallowest = d;
            const step = intents[sameRoom[i].name];
            if (step && step.dir) idle = false;
        }
        if (idle && shallowest < 8) {
            let rally = 0;
            const lead = sameRoom[0];
            if (lead.y <= 8) rally = 5;
            else if (lead.y >= 41) rally = 1;
            else if (lead.x <= 8) rally = 3;
            else if (lead.x >= 41) rally = 7;
            if (rally) {
                for (let i = 0; i < sameRoom.length; i++) {
                    intents[sameRoom[i].name] = {dir: rally, source: 'pack', action: 'rally'};
                }
            }
        }
    }
    let squaredOff = true;
    for (let i = 0; i < sameRoom.length; i++) {
        if (edgeDepth(sameRoom[i].x, sameRoom[i].y) < inlandDepth) squaredOff = false;
    }
    if (square && squaredOff && (phase.phase === 'reform' || phase.phase === 'regroup')) {
        phase.why = phase.phase === 'regroup' ? 'staging' : phase.why;
    }
    // Unformed and not in a choke or a doorway: every body paths to one fixed 2×2.
    // After reform times out, that quad is what froze them. March loose toward
    // the exit instead, and re-square only when the next 2×2 is actually closing.
    if (!gaveUp && !split && !gap && !stayFile && !choke && sameRoom.length === 4 && !isSquare(sameRoom) && (!cross || cross.done)) {
        const gapSaved = !gap && sq.fileGap ? packSaved(sq, gap, goal, costAt) : null;
        const packed = assembleSquad(sameRoom, goal, travelCost, gapSaved || reformSave || sq.reform, anchorOpts);
        reformSave = {ax: packed.anchor.x, ay: packed.anchor.y, assign: packed.assign};
        intents = packed.intents;
        source = 'reform';
        shape = 'pack';
        choke = false;
    } else if (gaveUp && !hop && !split && !gap && sameRoom.length === 4 && !isSquare(sameRoom) && (!cross || cross.done)) {
        const packed = assembleSquad(sameRoom, goal, travelCost, null, anchorOpts);
        let closing = true;
        let off = 0;
        for (let i = 0; i < sameRoom.length; i++) {
            const m = sameRoom[i];
            const slot = packed.assign && packed.assign[m.name];
            const step = packed.intents[m.name];
            const seated = slot && m.x === slot.x && m.y === slot.y;
            if (seated) continue;
            off++;
            const dir = step && step.dir;
            if (!dir || !goal) {
                closing = false;
                continue;
            }
            const nx = m.x + DX[dir];
            const ny = m.y + DY[dir];
            if (chebyshev(nx, ny, goal.x, goal.y) >= chebyshev(m.x, m.y, goal.x, goal.y)) closing = false;
        }
        const near = packed.anchor && chebyshev(packed.anchor.x, packed.anchor.y, squareMin(sameRoom).x, squareMin(sameRoom).y) <= 3;
        const resquare = packed.reachable && near && off > 0 && closing;
        if (resquare) {
            reformSave = {ax: packed.anchor.x, ay: packed.anchor.y, assign: packed.assign};
            intents = packed.intents;
            source = 'reform';
            shape = 'pack';
        }
        dbg('reform', {
            ax: packed.anchor && packed.anchor.x,
            ay: packed.anchor && packed.anchor.y,
            reach: packed.anchor && packed.anchor.reach ? packed.anchor.reach.join(' ') : '',
            why: resquare ? 'resquare' : 'file',
            goal: goal ? goal.x + ',' + goal.y : '',
        });
    }
    if (!cross || cross.done) {
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m || !(m.fatigue > 0) || !intents[m.name]) continue;
            intents[m.name] = {dir: 0, source: 'hold', action: 'wait'};
        }
        keepOffSquad(intents, members);
    }
    if (!gaveUp && !split && !gap && !stayFile && !choke && sameRoom.length === 4 && !isSquare(sameRoom) && (!cross || cross.done)) {
        ensureSlotSteps(intents, sameRoom, reformSave && reformSave.assign, travelCost);
    }
    // Dest inland combat: reform parks a 2x2 on the arrival pad (depth 3)
    // even after ramparts die and the 2x2 route looks open. File toward
    // destSpawn whenever we are out of range and not already a square
    // walking there (lowtower-0-def freeze at y=45, dealt~11800, spawn 5000).
    let destCombatOut = false;
    if (lowTowerPlan && here === o.dest && !split && goal && goal.range > 0
        && sameRoom.length === 4 && minDepth >= 3 && (!cross || cross.done)) {
        let nearest = 99;
        for (let i = 0; i < sameRoom.length; i++) {
            const d = chebyshev(sameRoom[i].x, sameRoom[i].y, goal.x, goal.y);
            if (d < nearest) nearest = d;
        }
        destCombatOut = nearest > (goal.range || 0);
    }
    const destCombatIn = !!(lowTowerPlan && here === o.dest && !split && goal && goal.range > 0
        && sameRoom.length === 4 && minDepth >= 3 && (!cross || cross.done) && !destCombatOut);
    if (destCombatOut) {
        let anyStep = false;
        for (let i = 0; i < sameRoom.length; i++) {
            const step = intents[sameRoom[i].name];
            if (step && step.dir) anyStep = true;
        }
        if (!anyStep || !square) {
            const filed = fileIntents(members, leader, goal, costAt);
            tightenFile(filed.intents, members, goal, costAt);
            intents = filed.intents;
            incomplete = filed.incomplete;
            source = 'file';
            shape = 'file';
            choke = true;
            phase.phase = 'travel';
            phase.why = 'dest-file';
            phase.changed = true;
            gap = {room: here, horizontal: true, line: leader.y, open: leader.x};
            let filedStep = false;
            for (let i = 0; i < sameRoom.length; i++) {
                const step = intents[sameRoom[i].name];
                if (step && step.dir) filedStep = true;
            }
            // searchPath can return dir 0 (walled 25,25, incomplete FILE).
            // A greedy step toward destSpawn still leaves the arrival pad.
            if (!filedStep && goal) {
                for (let i = 0; i < sameRoom.length; i++) {
                    const m = sameRoom[i];
                    const dir = toward(m.x, m.y, goal.x, goal.y, costAt, false);
                    intents[m.name] = dir
                        ? {dir: dir, source: 'file', action: 'dest', reason: 'toward'}
                        : {dir: 0, source: 'hold', action: 'hold', reason: 'dest'};
                }
            }
        }
    }
    if (destCombatIn) {
        // Already in ranged range of dest spawn: hold and shoot. Reform
        // parks on the spawn tile; catch-up swaps into occupied holders
        // (lowtower-0-def travel/reform-timeout, dealt=0).
        for (let i = 0; i < sameRoom.length; i++) {
            intents[sameRoom[i].name] = {dir: 0, source: 'hold', action: 'hold', reason: 'in-range'};
        }
        source = 'hold';
        phase.phase = 'engage';
        phase.why = 'in-range';
        phase.changed = true;
        choke = false;
    }
    // A formed square in open ground takes one delta, or it holds.
    // A file through a gap is allowed to use a different step per body.
    if (!cross && phase.phase !== 'exit-cross') {
        lockFormedSquare(intents, sameRoom, costAt, !!facts.pullback, goal);
    }
    // All four in dest still on the arrival ring must inland even when
    // stepPhase labels this exit-cross (anyEdge). Skipping stayInGoalRoom
    // here left dest bodies holding on y=49, which Screeps bounces out.
    if (everyoneHere && !cross && (phase.phase !== 'exit-cross' || (o.dest && here === o.dest))) {
        stayInGoalRoom(intents, members, !!(o.dest && here === o.dest));
    }
    // Once anyone is across, the bodies still on the near side keep stepping.
    // bringIn used to hold them at y=47 after the rear pair had already left.
    if (o.intent === 'retreat' || o.retreating) {
        commitExit(intents, members, goalRoom);
    }
    // Last tick's square step did not land as a 2×2. The bodies that arrived
    // wait; the one still behind takes the same dir. Same idea as a swamp hold.
    let dropStep = false;
    if (destCombatIn) {
        dropStep = true;
    } else if (!split && sameRoom.length === 4 && !isSquare(sameRoom) && sq.stepDir) {
        if (catchUpSquare(intents, sameRoom, sq.stepDir, costAt) === 'reform') dropStep = true;
    }
    // File only once the next 2×2 step does not fit. A squadmate on plain
    // ground is not the wall. Open ground keeps one shared step.
    let squareKept = false;
    if (!split && isSquare(sameRoom) && (!cross || cross.done) && phase.phase !== 'exit-cross') {
        const wide = terrainSquareDir(sameRoom, goal, costAt);
        const shift = wide ? 0 : sideShiftDir(sameRoom, goal, costAt);
        const kept = wide || shift;
        let filing = false;
        for (let i = 0; i < sameRoom.length; i++) {
            const step = intents[sameRoom[i].name];
            if (step && step.source === 'file') filing = true;
        }
        const aim = wide || squareAim(sameRoom, goal);
        const block = forwardBlock(sameRoom, aim, costAt);
        if (filing) {
            const row = aim === 1 ? (squareMin(sameRoom).y - 1)
                : aim === 5 ? (squareMin(sameRoom).y + 2)
                : aim === 3 ? (squareMin(sameRoom).x + 2)
                : aim === 7 ? (squareMin(sameRoom).x - 1) : null;
            const horizontal = aim === 1 || aim === 5;
            dbg('file', {
                fit: kept ? 'yes' : 'no',
                block: block || 'none',
                dir: kept || aim || 0,
                gap: row == null ? '' : openRun(costAt, row, horizontal),
                room: sameRoom[0] && sameRoom[0].room,
            });
        }
        if (filing && kept && pastFormStart(sameRoom, formOrigin, kept)) {
            // Forming already spent its two tiles. Leave the holds in place.
        } else if (filing && kept) {
            for (let i = 0; i < sameRoom.length; i++) {
                intents[sameRoom[i].name] = {
                    dir: kept, source: 'pack', action: 'square', reason: shift ? 'shift' : 'wide',
                };
            }
            shape = 'pack';
            source = 'pack';
            choke = false;
            routeBlocked = false;
            squareKept = true;
            if (phase.phase === 'travel') phase.why = 'route';
        }
    }
    const moveFacts = {
        cross: cross && !cross.done ? cross : fileCross,
        goalRoom: goalRoom,
        dest: o.dest,
        exitDir: leaveDir,
        retreating: !!(o.retreating || o.latch),
        safeRoom: o.safeRoom,
        gap: gap,
        costAt: costAt,
        costAtFrom: o.costAtFrom,
        costAtFar: o.costAtFar,
        leader: leader,
        sq: sq,
        sameRoom: sameRoom,
    };
    fillSquadFacts(members, moveFacts);
    const fatigueWait = moveFacts.fatigueWait;
    const rollHold = moveFacts.rollHold;
    const stepped = squadStep(intents, members, moveFacts);
    if (stepped) cross = stepped;
    // The synthetic file cross above is per-tick only: do not latch it
    // into sq.cross, where scriptedCross would try to pack a 2x2 at a
    // door the squad is filing through.
    if (fileCross && cross === fileCross) cross = null;
    // The staging row is the goal of a cross-room file. Log the door edge.
    if (gaveUp && hop && goalRoom !== here && !isSquare(sameRoom) && (!cross || cross.done)) {
        const edge = exitEdgeTiles(costAt, hop.dir);
        let door = edge.length ? edge[0] : null;
        if (exitAlong != null) {
            for (let i = 0; i < edge.length; i++) {
                const horizontal = hop.dir === 1 || hop.dir === 5;
                const at = horizontal ? edge[i].x : edge[i].y;
                if (at === exitAlong) door = edge[i];
            }
        }
        dbg('reform', {
            ax: door && door.x,
            ay: door && door.y,
            why: 'exit',
            goal: door ? door.x + ',' + door.y : '',
            dir: hop.dir,
            seated: stageSeated || 0,
        });
    }

    const fitting = !choke && shape === 'pack';
    const posKey = positionKey(members);
    // Low-tower no-progress reform: a committed non-square quad that has
    // not moved (and is not tired) for 5 ticks must not hold indefinitely
    // on square-broken / reform-timeout. Force slot steps to a reachable
    // open 2x2 and keep forcing until the square forms. Low-tower only:
    // other waves keep the baseline plan behaviour exactly.
    // Dest combat (a ranged goal) is the job — walking a 2x2 off the
    // target stalls the kill (lowtower-0-def squad-still) and A-B-A-B
    // oscillates after it (siege-stage4). A blocked dest square that
    // cannot step without reversing through the door is the same stall.
    const squareNow = sameRoom.length === 4 && isSquare(sameRoom);
    const noFatigueNow = !anyFatigue(members);
    let noProgress = 0;
    if (lowTowerPlan && o.committed && !squareNow && sameRoom.length === 4 && !split) {
        if (noFatigueNow && sq.posKey != null && posKey === sq.posKey) {
            noProgress = (sq.noProgress || 0) + 1;
        } else if (sq.forceReform) {
            noProgress = sq.noProgress || 0;
        }
    }
    let forceReform = !!(lowTowerPlan && o.committed && !squareNow && sameRoom.length === 4 && !split
        && (sq.forceReform || noProgress >= 5));
    // Dest combat uses the local goal (default 25,25 r3 when mem.target is
    // missing). Checking o.goal left forceReform parking the pad.
    if (forceReform && here === o.dest && goal && goal.range > 0) forceReform = false;
    if (forceReform && noFatigueNow) {
        const packedForce = assembleSquad(sameRoom, goal, travelCost, sq.reform, anchorOpts);
        if (packedForce && packedForce.intents) {
            let anyStep = false;
            let reverse = false;
            for (let i = 0; i < sameRoom.length; i++) {
                const m = sameRoom[i];
                const dir = m && packedForce.intents[m.name] && packedForce.intents[m.name].dir || 0;
                if (dir) anyStep = true;
                if (m && dir && edgeExitStep(m.x, m.y, dir)) reverse = true;
            }
            if (anyStep && !reverse) {
                for (let i = 0; i < sameRoom.length; i++) {
                    const m = sameRoom[i];
                    if (m && packedForce.intents[m.name]) intents[m.name] = packedForce.intents[m.name];
                }
                reformSave = {ax: packedForce.anchor.x, ay: packedForce.anchor.y, assign: packedForce.assign};
                phase.phase = 'reform';
                phase.why = 'no-progress';
                phase.changed = true;
                shape = 'pack';
                source = 'reform';
                choke = false;
                dropStep = false;
                keepOffSquad(intents, members);
            } else {
                forceReform = false;
            }
        }
    }
    keepInDest(intents, members, o.dest, !!(o.retreating || o.latch), leaveDir,
        o.intent === 'pullback' || !!o.pullback);
    const packDist = slotDistance(members, (cross && cross.assign) || (reformSave && reformSave.assign));
    const samePos = sq.posKey != null && posKey === sq.posKey;
    const packStuck = packDist != null && sq.packDist != null && packDist >= sq.packDist;
    const phaseChanged = !!(phase.changed || (sq.phase && phase.phase && sq.phase !== phase.phase));
    // A tired body, including one still walking to its slot, is not a stall.
    const waitingTired = anyFatigue(members);
    const stall = (phaseChanged || giveUp || fatigueWait || waitingTired) ? 0
        : ((samePos || packStuck) ? (sq.stall || 0) + 1 : 0);
    if (square && o.committed && o.colony && here === o.colony && phase.phase !== 'regroup') reformSave = null;
    const nextSq = {
        phase: phase.phase,
        why: choke ? 'choke' : phase.why,
        shape: shape,
        since: phase.since,
        squareTicks: squareTicks,
        fittingTicks: fitting ? (sq.fittingTicks || 0) + 1 : 0,
        crossSince: (split || anyEdge) ? (sq.crossSince != null ? sq.crossSince : time) : undefined,
        goalRoom: goalRoom || '',
        squared: !!(square && squaredOff),
        changed: phase.changed || (sq.shape && sq.shape !== shape),
        from: phase.from,
        reformGaveUp: gaveUp ? 1 : undefined,
        stageStall: stageStall || undefined,
        stageSeated: stageSeated || undefined,
        stageAssign: stageAssign || undefined,
        reformSince: phase.phase === 'reform' && !gaveUp ? (sq.reformSince != null ? sq.reformSince : time) : undefined,
        reform: reformSave || undefined,
        cross: cross && !cross.done ? {
            dir: cross.dir, along: cross.along, from: cross.from, to: cross.to,
            forced: cross.forced ? 1 : undefined,
            scan: cross.scan || undefined,
        } : undefined,
        lane: cross && cross.forced ? 'lane-forced' : undefined,
        laneScan: cross && cross.forced ? (cross.scan || '') : undefined,
        body: cross && cross.body && !cross.forced ? 'body-forced' : undefined,
        bodyPredict: cross && cross.body && !cross.forced ? (cross.predict || '') : undefined,
        fatigueHold: cross && cross.wait && !cross.blocked ? (sq.fatigueHold || 0) + 1 : undefined,
        crossAlong: cross && cross.along != null ? cross.along : (exitAlong != null ? exitAlong : undefined),
        rollSwamp: (!rollHold && cross && stepWouldTire(members, intents, leader, costAt, o.costAtFrom)) ? 1 : undefined,
        gapped: gap ? 1 : (!square && sq.gapped ? 1 : undefined),
        fileGap: gap
            ? {horizontal: gap.horizontal ? 1 : 0, line: gap.line, open: gap.open}
            : (square ? undefined : sq.fileGap),
        needFile: squareKept ? undefined : ((routeBlocked || (sq.needFile && !routeOpen)) ? 1 : undefined),
        stall: stall || undefined,
        posKey: posKey,
        noProgress: noProgress || undefined,
        forceReform: forceReform && !squareNow ? 1 : undefined,
        packDist: packDist != null ? packDist : undefined,
        stepDir: dropStep ? undefined
            : (isSquare(members) ? squareStepDir(intents, members) : (!split ? sq.stepDir : undefined)),
        formOrigin: formOrigin ? {x: formOrigin.x, y: formOrigin.y} : undefined,
        formN: formOrigin ? sameRoom.length : undefined,
        look: lookKey(intents, members),
        park: park ? {
            dps: Math.round(park.dmg),
            heal: Math.round(park.heal),
            next: Math.round(park.next),
            nextHeal: Math.round(park.nextHeal || 0),
            hold: park.hold ? 1 : 0,
            creeps: park.creeps || '',
        } : undefined,
    };
    if (choke) nextSq.why = 'choke';
    return {
        phase: nextSq.phase,
        why: nextSq.why,
        shape: shape,
        from: phase.from,
        changed: phase.changed || shape !== (sq.shape || phase.shape),
        intents: intents,
        source: source,
        incomplete: incomplete,
        choke: choke,
        sq: nextSq,
        goal: goal,
        hop: hop,
    };
}

function roomFind(room, kind) {
    if (!room) return [];
    try {
        const native = room.__nativeFind || room.find;
        if (typeof native === 'function') return native.call(room, kind) || [];
    } catch (e) { /* find is optional in harnesses */ }
    return [];
}

// Terrain walls, OBSTACLE_OBJECT_TYPES, and enemy ramparts. Roads,
// containers, own/public ramparts, and walkable types (controller,
// extractor) stay open. The cost matrix is the one source for
// pickAnchor / reform / pack so a 2x2 never sits on a blocked tile.
function structureBlocksTile(s) {
    if (!s) return false;
    const kind = s.structureType || s.type;
    if (!kind) return false;
    if (kind === 'road') return false;
    if (kind === 'container') return false;
    if (kind === 'rampart') return !(s.my || s.isPublic);
    const types = obstacleTypes();
    for (let i = 0; i < types.length; i++) {
        if (types[i] === kind) return true;
    }
    if (kind === 'wall' || kind === 'constructedWall') return true;
    return false;
}

function plainTiles(roomName) {
    const key = roomName + ':base';
    if (heap.tiles[key]) return heap.tiles[key];
    const grid = new Uint8Array(2500);
    for (let i = 0; i < 2500; i++) grid[i] = PLAIN;
    let terrain = null;
    try {
        if (typeof Game !== 'undefined' && Game.map && Game.map.getRoomTerrain) terrain = Game.map.getRoomTerrain(roomName);
    } catch (e) { terrain = null; }
    const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
    const swamp = typeof TERRAIN_MASK_SWAMP !== 'undefined' ? TERRAIN_MASK_SWAMP : 2;
    if (terrain) {
        for (let y = 0; y < 50; y++) {
            for (let x = 0; x < 50; x++) {
                const mask = terrain.get(x, y);
                let cost = PLAIN;
                if (mask & wall) cost = BLOCKED;
                else if (mask & swamp) cost = SWAMP;
                grid[y * 50 + x] = cost;
            }
        }
    }
    const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[roomName] : null;
    const findKind = typeof FIND_STRUCTURES !== 'undefined' ? FIND_STRUCTURES : 107;
    const list = roomFind(room, findKind);
    const structures = list.length;
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        if (!s || !s.pos) continue;
        const kind = s.structureType;
        if (kind === 'road') {
            grid[s.pos.y * 50 + s.pos.x] = ROAD;
            continue;
        }
        if (structureBlocksTile(s)) grid[s.pos.y * 50 + s.pos.x] = BLOCKED;
    }
    heap.tiles[roomName + ':' + structures] = grid;
    heap.tiles[key] = grid;
    return grid;
}

// Engine rule (movement.js): our own construction site for an obstacle
// structure blocks movement exactly like a wall. This is the one place
// that decides it. Every squad search and step check reads it via costAt.
function obstacleTypes() {
    if (typeof OBSTACLE_OBJECT_TYPES !== 'undefined' && OBSTACLE_OBJECT_TYPES) return OBSTACLE_OBJECT_TYPES;
    return ['spawn', 'extension', 'link', 'constructedWall', 'storage', 'tower', 'observer',
        'powerSpawn', 'powerBank', 'lab', 'terminal', 'nuker', 'factory', 'invaderCore'];
}

function isOwnObstacleSite(site) {
    if (!site || !site.pos || !site.my) return false;
    const types = obstacleTypes();
    for (let i = 0; i < types.length; i++) {
        if (types[i] === site.structureType) return true;
    }
    return false;
}

// opts.ownPass: own creeps that can be shoved aside do not block. Used for
// the door choice only (dojo SB-24: two of our scouts bouncing on the W0N2
// north exit made the only 2-wide lane look blocked, so the quad filed
// through one column and staged on x=26-27 beside the walled 27,0).
// Per-tick cache of cost grids. Reset when Game.time changes.
const COST_CACHE = {time: null, map: null};
// Grids that came from costFor. Only these may be memoized by searchPath.
const CACHED_COSTS = new WeakSet();

// A grid is cacheable when costFor built it, or when it was derived from a
// cacheable grid by inRoomCost. Derived grids are registered on first use.
function isCacheableGrid(costAt) {
    if (CACHED_COSTS.has(costAt)) return true;
    return false;
}

function registerDerived(grid, base) {
    if (base && CACHED_COSTS.has(base) && grid) CACHED_COSTS.add(grid);
    return grid;
}

// Order-independent key for a squad id set.
function squadIdKey(squadIds) {
    if (!squadIds) return '';
    const keys = Object.keys(squadIds).filter(function (k) { return !!squadIds[k]; });
    keys.sort();
    return keys.join(',');
}

// Cached per tick. A cached call returns the same costAt function, so its
// identity is stable across calls within the tick. Without Game.time the
// grid is built fresh.
function costFor(roomName, squadIds, opts) {
    const now = typeof Game !== 'undefined' && Game ? Game.time : undefined;
    if (typeof now !== 'number') return costForRaw(roomName, squadIds, opts);
    if (COST_CACHE.time !== now || !COST_CACHE.map) {
        COST_CACHE.time = now;
        COST_CACHE.map = new Map();
    }
    const key = roomName + '|' + (opts && opts.ownPass ? 1 : 0) + '|' + squadIdKey(squadIds);
    let soft = COST_CACHE.map.get(key);
    if (!soft) {
        soft = costForRaw(roomName, squadIds, opts);
        COST_CACHE.map.set(key, soft);
        CACHED_COSTS.add(soft);
    }
    return soft;
}

// Per-tick scan of a room's creeps and own construction sites. Positions and
// sites do not change inside one tick, so one find pair serves every grid built
// for that room this tick. Without Game.time the scan is never shared.
const ROOM_SCAN = {time: null, map: null};

function scanRoomRaw(room) {
    const findCreeps = typeof FIND_CREEPS !== 'undefined' ? FIND_CREEPS : 2;
    const findSites = typeof FIND_CONSTRUCTION_SITES !== 'undefined' ? FIND_CONSTRUCTION_SITES : 111;
    let powers = [];
    if (typeof FIND_POWER_CREEPS !== 'undefined') {
        powers = roomFind(room, FIND_POWER_CREEPS);
    }
    return {
        creeps: roomFind(room, findCreeps),
        sites: roomFind(room, findSites),
        powers: powers,
    };
}

function roomScan(room, roomName) {
    const now = typeof Game !== 'undefined' && Game ? Game.time : undefined;
    if (typeof now !== 'number') return scanRoomRaw(room);
    if (ROOM_SCAN.time !== now || !ROOM_SCAN.map) {
        ROOM_SCAN.time = now;
        ROOM_SCAN.map = new Map();
    }
    let hit = ROOM_SCAN.map.get(roomName);
    if (!hit) {
        hit = scanRoomRaw(room);
        ROOM_SCAN.map.set(roomName, hit);
    }
    return hit;
}

function costForRaw(roomName, squadIds, opts) {
    const ownPass = !!(opts && opts.ownPass);
    const grid = plainTiles(roomName);
    const tired = Object.create(null);
    const obstacle = Object.create(null);
    const room = typeof Game !== 'undefined' && Game.rooms ? Game.rooms[roomName] : null;
    if (room) {
        const scan = roomScan(room, roomName);
        const creeps = scan.creeps || [];
        for (let i = 0; i < creeps.length; i++) {
            const c = creeps[i];
            if (!c || !c.pos || (squadIds && squadIds[c.id])) continue;
            if (ownPass && c.my && canShove(c)) continue;
            tired[c.pos.x + ',' + c.pos.y] = 1;
        }
        const powers = scan.powers || [];
        for (let i = 0; i < powers.length; i++) {
            const p = powers[i];
            if (!p || !p.pos || (squadIds && squadIds[p.id])) continue;
            if (p.my) continue;
            tired[p.pos.x + ',' + p.pos.y] = 1;
        }
        const sites = scan.sites || [];
        for (let i = 0; i < sites.length; i++) {
            const site = sites[i];
            if (isOwnObstacleSite(site)) obstacle[site.pos.x + ',' + site.pos.y] = 1;
        }
    }
    const soft = function (x, y) {
        if (tired[x + ',' + y] || obstacle[x + ',' + y]) return BLOCKED;
        return grid[y * 50 + x] || PLAIN;
    };
    return soft;
}

function dbg(channel, entry) {
    if (typeof Memory === 'undefined' || !Memory || Memory.dojoDebug !== true) return;
    try {
        require('dojoDebug').dbg(channel, entry);
    } catch (e) { /* logging must not move anyone */ }
}

function lookTile(roomName, x, y) {
    if (x < 0 || y < 0 || x > 49 || y > 49) return 'exit';
    const parts = [];
    try {
        const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
        const swamp = typeof TERRAIN_MASK_SWAMP !== 'undefined' ? TERRAIN_MASK_SWAMP : 2;
        const mask = Game.map.getRoomTerrain(roomName).get(x, y);
        if (mask & wall) parts.push('wall');
        else if (mask & swamp) parts.push('swamp');
        else parts.push('plain');
    } catch (e) { parts.push('terrain?'); }
    try {
        const room = Game.rooms && Game.rooms[roomName];
        const seen = room && room.lookAt ? room.lookAt(x, y) : null;
        if (seen) {
            for (let i = 0; i < seen.length; i++) {
                const item = seen[i];
                if (!item) continue;
                if (item.type === 'creep' || (typeof LOOK_CREEPS !== 'undefined' && item.type === LOOK_CREEPS)) {
                    const c = item.creep;
                    parts.push('creep:' + (c && (c.name || c.id)) + (c && c.my ? '' : ':foe'));
                } else if (item.type === 'structure' || (typeof LOOK_STRUCTURES !== 'undefined' && item.type === LOOK_STRUCTURES)) {
                    parts.push('struct:' + (item.structure && item.structure.structureType));
                } else if (item.type === 'constructionSite' || (typeof LOOK_CONSTRUCTION_SITES !== 'undefined' && item.type === LOOK_CONSTRUCTION_SITES)) {
                    parts.push('site:' + (item.constructionSite && item.constructionSite.structureType));
                } else if (item.type === 'powerCreep' || (typeof LOOK_POWER_CREEPS !== 'undefined' && item.type === LOOK_POWER_CREEPS)) {
                    parts.push('power:' + (item.powerCreep && (item.powerCreep.name || item.powerCreep.id)));
                }
            }
        }
    } catch (e2) { /* lookAt is optional */ }
    return parts.join(',') || 'open';
}

function squareTileAt(creep, dir) {
    const out = {tx: undefined, ty: undefined, what: ''};
    if (!creep || !creep.pos || !dir) return out;
    out.tx = creep.pos.x + DX[dir];
    out.ty = creep.pos.y + DY[dir];
    out.what = lookTile(creep.pos.roomName, out.tx, out.ty);
    return out;
}

function isSquadMateForStep(creep, occupant) {
    if (!creep || !occupant || creep === occupant) return false;
    const cm = creep.memory || {};
    const om = occupant.memory || {};
    if (occupant.id && cm.squadMembers && cm.squadMembers.indexOf(occupant.id) >= 0) return true;
    if (occupant.id && om.groupLeader === creep.id) return true;
    if (creep.id && om.squadMembers && om.squadMembers.indexOf(creep.id) >= 0) return true;
    if (cm.groupLeader && om.groupLeader && cm.groupLeader === om.groupLeader) return true;
    return false;
}

function attackStepBlocker(creep, structure) {
    if (!creep || !structure || !structure.pos || structure.my) return false;
    try {
        const owner = structure.owner && structure.owner.username;
        if (owner && typeof FRIENDLIES !== 'undefined' && FRIENDLIES && FRIENDLIES.indexOf(owner) >= 0) return false;
        if (owner && typeof MY_USERNAME !== 'undefined' && owner === MY_USERNAME) return false;
    } catch (e) { /* owner check is optional */ }
    if (typeof Game !== 'undefined' && creep._blockerAttackTick === Game.time) return false;
    let rc = null;
    try {
        const attackPart = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
        const workPart = typeof WORK !== 'undefined' ? WORK : 'work';
        if (typeof creep.hasActiveBodyparts === 'function' && creep.hasActiveBodyparts(attackPart) && typeof creep.attack === 'function') {
            rc = creep.attack(structure);
        } else if (typeof creep.hasActiveBodyparts === 'function' && creep.hasActiveBodyparts(workPart) && typeof creep.dismantle === 'function') {
            rc = creep.dismantle(structure);
        } else {
            return false;
        }
    } catch (e) {
        return false;
    }
    if (typeof Game !== 'undefined') creep._blockerAttackTick = Game.time;
    return rc === 0 || rc === (typeof OK !== 'undefined' ? OK : 0);
}

function stepBlockedAt(creep, dir, costAt) {
    const open = {blocked: false, reason: '', by: ''};
    if (!creep || !creep.pos || !dir) return open;
    // One footprint rule for every wave: terrain walls, obstacle
    // structures and hostile ramparts block a step (siegeSquad
    // stepStructureBlocked / squadStepBlocked). Low-tower waves used
    // to be the only ones checked here, so a spawn under a rampart
    // at the entry was issued as a doomed move every tick.
    if (!_siegeSquad || typeof _siegeSquad.squadStepBlocked !== 'function') {
        const nx0 = creep.pos.x + DX[dir];
        const ny0 = creep.pos.y + DY[dir];
        if (!edgeExitStep(creep.pos.x, creep.pos.y, dir) && costAt && costAt(nx0, ny0) >= BLOCKED) {
            return {blocked: true, reason: 'wall', by: 'terrain'};
        }
        return open;
    }
    const nx = creep.pos.x + DX[dir];
    const ny = creep.pos.y + DY[dir];
    if (edgeExitStep(creep.pos.x, creep.pos.y, dir)) return open;
    if (nx < 0 || ny < 0 || nx > 49 || ny > 49) {
        return _siegeSquad.squadStepBlocked({dir: dir, outOfBounds: true});
    }
    let structure = null;
    let structureBlocked = false;
    let occupant = null;
    let occupantLeaving = false;
    try {
        if (typeof RoomPosition !== 'undefined') {
            const pos = new RoomPosition(nx, ny, creep.pos.roomName);
            if (typeof pos.lookFor === 'function') {
                const structs = pos.lookFor(typeof LOOK_STRUCTURES !== 'undefined' ? LOOK_STRUCTURES : 'structure') || [];
                for (let i = 0; i < structs.length; i++) {
                    if (_siegeSquad.stepStructureBlocked && _siegeSquad.stepStructureBlocked(structs[i])) {
                        structure = structs[i];
                        structureBlocked = true;
                        break;
                    }
                }
                const creeps = pos.lookFor(typeof LOOK_CREEPS !== 'undefined' ? LOOK_CREEPS : 'creep') || [];
                for (let i = 0; i < creeps.length; i++) {
                    if (creeps[i] && creeps[i] !== creep) { occupant = creeps[i]; break; }
                }
            }
        }
    } catch (e) { /* lookFor is optional in harnesses */ }
    if (occupant) {
        occupantLeaving = typeof Game !== 'undefined' && occupant._movedThisTick === Game.time;
        if (isSquadMateForStep(creep, occupant) && !occupantLeaving
            && !(typeof Game !== 'undefined' && occupant._stepHeldTick === Game.time)) {
            occupant = null;
        }
    }
    let terrainBlocked = false;
    if (!structureBlocked && !occupant && costAt && costAt(nx, ny) >= BLOCKED) terrainBlocked = true;
    if (!terrainBlocked && !structureBlocked && !occupant && typeof Game !== 'undefined'
        && Game.map && Game.map.getRoomTerrain) {
        try {
            const terrain = Game.map.getRoomTerrain(creep.pos.roomName);
            const wall = typeof TERRAIN_MASK_WALL !== 'undefined' ? TERRAIN_MASK_WALL : 1;
            if (terrain && (terrain.get(nx, ny) & wall)) terrainBlocked = true;
        } catch (e) { /* terrain lookup is optional */ }
    }
    return _siegeSquad.squadStepBlocked({
        dir: dir,
        terrainBlocked: terrainBlocked,
        structureBlocked: structureBlocked,
        structure: structure,
        occupant: occupant,
        occupantLeaving: occupantLeaving,
        swap: false,
    });
}

function issueOne(creep, dir, source, costAt) {
    if (!creep || !creep.pos || !dir) {
        dbg('move', {
            name: creep && creep.name,
            path: source || 'hold',
            issuer: source || 'hold',
            dir: 0,
            result: 'hold',
        });
        return false;
    }
    if (creep.fatigue > 0) return false;
    // Issuance invariant, not an intent rule: the engine accepts one move()
    // per body per tick (_movedThisTick / engineIssueBlocked). A same-tick
    // hold or reform may already have marked the body; pack/cross is the
    // squad's issued step and replaces it. Other sources do not issue twice.
    if (creep._movedThisTick === Game.time && source !== 'pack' && source !== 'cross') return false;
    let nx = creep.pos.x + DX[dir];
    let ny = creep.pos.y + DY[dir];
    let leaving = edgeExitStep(creep.pos.x, creep.pos.y, dir);
    if (!leaving && (nx < 0 || ny < 0 || nx > 49 || ny > 49)) return false;
    const blockedInfo = stepBlockedAt(creep, dir, costAt);
    if (blockedInfo && blockedInfo.blocked) {
        const destName = creep.memory && creep.memory.destination;
        const inDest = !!(destName && creep.pos.roomName === destName);
        const onDestExit = inDest && onEdge(creep.pos.x, creep.pos.y);
        const lowTowerStep = !!lowTowerDest(destName);
        let fb = 0;
        if ((lowTowerStep || onDestExit) && _siegeSquad && typeof _siegeSquad.fallbackSquadStep === 'function') {
            fb = _siegeSquad.fallbackSquadStep({
                x: creep.pos.x, y: creep.pos.y, dir: dir, target: {x: nx, y: ny},
                isBlocked: function (d) {
                    const b = stepBlockedAt(creep, d, costAt);
                    if (b && b.blocked) return true;
                    const fx = creep.pos.x + DX[d];
                    const fy = creep.pos.y + DY[d];
                    if (costAt && costAt(fx, fy) >= BLOCKED) return true;
                    return false;
                },
            });
        }
        if (fb && fb !== dir && inDest && edgeExitStep(creep.pos.x, creep.pos.y, fb)) fb = 0;
        if (fb && fb !== dir) {
            dbg('move', {
                name: creep.name,
                path: source,
                issuer: source,
                dir: fb,
                x: creep.pos.x,
                y: creep.pos.y,
                room: creep.pos.roomName,
                tx: creep.pos.x + DX[fb],
                ty: creep.pos.y + DY[fb],
                tile: 'fallback',
                result: 'fallback',
            });
            dir = fb;
            nx = creep.pos.x + DX[dir];
            ny = creep.pos.y + DY[dir];
            leaving = edgeExitStep(creep.pos.x, creep.pos.y, dir);
        } else {
            let attacked = false;
            if (lowTowerStep && blockedInfo.by === 'structure' && blockedInfo.structure) {
                attacked = attackStepBlocker(creep, blockedInfo.structure);
            }
            if (typeof Game !== 'undefined') creep._stepHeldTick = Game.time;
            dbg('move', {
                name: creep.name,
                path: source,
                issuer: source,
                dir: dir,
                x: creep.pos.x,
                y: creep.pos.y,
                room: creep.pos.roomName,
                tx: nx,
                ty: ny,
                tile: blockedInfo.by || 'blocked',
                result: attacked ? 'attack-blocker' : 'blocked-hold',
            });
            return false;
        }
    }
    creep._quadPath = source;
    creep._moveIssuer = source || 'issueOne';
    creep._moveReason = creep._moveReason || '';
    creep._engineIssue = true;
    const tile = squareTileAt(creep, dir);
    let rc = 0;
    if (typeof creep.move === 'function') rc = creep.move(dir);
    creep._engineIssue = false;
    const ok = rc === 0 || rc === (typeof OK !== 'undefined' ? OK : 0);
    if (ok && typeof Game !== 'undefined') creep._movedThisTick = Game.time;
    if (!ok && typeof Game !== 'undefined') creep._stepHeldTick = Game.time;
    dbg('move', {
        name: creep.name,
        path: source,
        issuer: creep._moveIssuer || source,
        reason: creep._moveReason || '',
        dir: dir,
        x: creep.pos.x,
        y: creep.pos.y,
        room: creep.pos.roomName,
        tx: tile.tx,
        ty: tile.ty,
        tile: tile.what,
        fat: creep.fatigue || 0,
        rc: rc,
        result: rc,
    });
    return ok;
}

// The squad body leaving a tile pulls the squad body stepping onto it. A
// pulled mover wins the tile in the engine's contest regardless of body load.
// Swaps are left to the engine's own rate. Each creep pulls once and is
// pulled once per tick.
// True when a creep outside the squad stands within range 1 of the tile
// a squad body is vacating. Only then does a pull earn its fatigue cost.
// Missing game API or room data counts as not contested.
function vacatedTileContested(roomName, x, y, squadNames) {
    if (typeof Game === 'undefined' || !Game || !Game.rooms) return false;
    const room = Game.rooms[roomName];
    if (!room || typeof room.lookForAtArea !== 'function') return false;
    const top = Math.max(0, y - 1);
    const left = Math.max(0, x - 1);
    const bottom = Math.min(49, y + 1);
    const right = Math.min(49, x + 1);
    const kinds = [];
    if (typeof LOOK_CREEPS !== 'undefined') kinds.push(LOOK_CREEPS);
    if (typeof LOOK_POWER_CREEPS !== 'undefined') kinds.push(LOOK_POWER_CREEPS);
    for (let k = 0; k < kinds.length; k++) {
        let found = null;
        try {
            found = room.lookForAtArea(kinds[k], top, left, bottom, right, true);
        } catch (e) {
            found = null;
        }
        if (!found) continue;
        for (let i = 0; i < found.length; i++) {
            const entry = found[i];
            const creep = entry && (entry.creep || entry.powerCreep || entry);
            const name = creep && (creep.name || creep.id);
            if (name && squadNames && squadNames[name]) continue;
            return true;
        }
    }
    return false;
}

function pullFollowers(steps, squadNames) {
    if (!steps || steps.length < 2) return;
    const okCode = typeof OK !== 'undefined' ? OK : 0;
    const pullers = Object.create(null);
    const pulled = Object.create(null);
    for (let i = 0; i < steps.length; i++) {
        const lead = steps[i];
        if (!lead || !lead.creep || typeof lead.creep.pull !== 'function') continue;
        if (pullers[lead.name]) continue;
        for (let j = 0; j < steps.length; j++) {
            const follow = steps[j];
            if (!follow || follow === lead || !follow.creep) continue;
            if (follow.room !== lead.room) continue;
            if (follow.tx !== lead.x || follow.ty !== lead.y) continue;
            if (lead.tx === follow.x && lead.ty === follow.y) continue;
            if (pulled[follow.name]) continue;
            // Room exits: the engine resets fatigue on edge steps and transfers
            // creeps across, so a pull there only bounces the square.
            if (lead.x === 0 || lead.x === 49 || lead.y === 0 || lead.y === 49
                || lead.tx === 0 || lead.tx === 49 || lead.ty === 0 || lead.ty === 49
                || follow.x === 0 || follow.x === 49 || follow.y === 0 || follow.y === 49) continue;
            // A pull is only needed when a non-squad creep could take the vacated tile.
            if (!vacatedTileContested(lead.room, lead.x, lead.y, squadNames)) continue;
            // Only pull onto a tile the lead is actually leaving this tick.
            // If the lead step is blocked (spawn/rampart/wall/creep), pulling
            // the follower into the lead tile is a doomed move onto a holder.
            if (typeof Game !== 'undefined' && lead.creep._stepHeldTick === Game.time) continue;
            const leadDir = dirFromDelta(lead.tx - lead.x, lead.ty - lead.y);
            if (leadDir) {
                const leadBlocked = stepBlockedAt(lead.creep, leadDir, null);
                if (leadBlocked && leadBlocked.blocked) continue;
            }
            const rc = lead.creep.pull(follow.creep);
            dbg('move', {
                name: lead.name,
                issuer: 'pull',
                pulled: follow.name,
                x: lead.x,
                y: lead.y,
                tx: follow.tx,
                ty: follow.ty,
                rc: rc,
                contested: true,
            });
            if (rc === okCode) {
                pullers[lead.name] = 1;
                pulled[follow.name] = 1;
                break;
            }
        }
    }
}

// Active MOVE power (boosted) and fatigue weight. Dead MOVE parts stop
// regenerating. Other parts still weigh, and only filled CARRY parts do.
function bodyLabor(creep) {
    const boost = {XZHO2: 4, ZHO2: 3, ZO: 2};
    const body = creep.body || [];
    let movePower = 0;
    let weight = 0;
    let carry = 0;
    for (let i = 0; i < body.length; i++) {
        const part = body[i];
        if (!part) continue;
        const type = part.type;
        const live = part.hits == null || part.hits > 0;
        if (type === 'move' || type === 'MOVE') {
            if (live) movePower += boost[part.boost] || 1;
            continue;
        }
        if (type === 'carry' || type === 'CARRY') {
            carry++;
            continue;
        }
        weight++;
    }
    let used = 0;
    const store = creep.store;
    if (store) {
        if (typeof store.getUsedCapacity === 'function') used = store.getUsedCapacity() || 0;
        else used = store.energy || 0;
    }
    if (carry && used > 0) weight += Math.min(carry, Math.ceil(used / 50));
    return {movePower: movePower, weight: weight};
}

function snapshot(role) {
    const creep = role.creep;
    const wave = role.squadForWave ? role.squadForWave(creep) : [creep];
    const members = [];
    for (let i = 0; i < wave.length; i++) {
        const c = wave[i];
        if (!c || !c.pos || c.spawning) continue;
        let weapon = false;
        if (typeof c.getActiveBodyparts === 'function') {
            const attack = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
            const work = typeof WORK !== 'undefined' ? WORK : 'work';
            const ranged = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
            weapon = !!(c.getActiveBodyparts(attack) || c.getActiveBodyparts(work) || c.getActiveBodyparts(ranged));
        }
        const labor = c.body ? bodyLabor(c) : null;
        members.push({
            name: c.name || c.id,
            id: c.id,
            x: c.pos.x,
            y: c.pos.y,
            room: c.pos.roomName,
            leader: !!(c.memory && c.memory.leader),
            fatigue: c.fatigue || 0,
            weapon: weapon,
            movePower: labor ? labor.movePower : undefined,
            weight: labor ? labor.weight : undefined,
            creep: c,
        });
    }
    return members;
}

// SB-64 low-tower transit invariant. A released four-creep low-tower squad
// that has begun crossing toward its destination keeps one authoritative
// transit state through the whole crossing AND the formation-reform window
// until the full quad is together and safely inland, or the op is gone.
// Stale phase decisions, per-creep role moves, a transient tower/cover
// reread, and a temporary split at the exit must not restart or reverse
// the crossing. Release is centralized in siegeLowTower.transitReleaseReady
// (full quad, in dest, depth>=3, formed square); sustained failure is
// confirmed only by the op-level two-strike sweep in siegeLowTower /
// hcManageMilitary, never by a mid-transit phase flip.
function transitReleaseReadyLocal(members, dest) {
    // No local fallback: siegeLowTower.transitReleaseReady is the single
    // definition. A second depth/square check here alternated with the
    // role's check and held/released the same quad on different ticks.
    try {
        const lt = require('siegeLowTower');
        if (lt && typeof lt.transitReleaseReady === 'function') {
            return lt.transitReleaseReady(members, dest);
        }
    } catch (e) { /* module optional in harnesses */ }
    return false;
}

function noteTransitReleasedLocal(dest) {
    try {
        const lt = require('siegeLowTower');
        if (lt && typeof lt.noteTransitReleased === 'function'
            && typeof Memory !== 'undefined' && Memory && Memory.targetRooms && Memory.targetRooms[dest]) {
            lt.noteTransitReleased(Memory.targetRooms[dest]);
        }
    } catch (e) { /* the op flag is advisory for the sweep guard */ }
}

// Live dest spawn/tower for the engine goal. hostileStructures and
// FIND_HOSTILE_SPAWNS drop ownerless / non-OwnedStructure spawns, which
// left dest-file without a target (dojo vision=none, destSpawn 5000).
function destCombatTarget(room) {
    if (!room) return null;
    const now = typeof Game !== 'undefined' && Game ? Game.time : null;
    if (now != null && room._destCombatTick === now) return room._destCombatTarget || null;
    const spawnType = typeof STRUCTURE_SPAWN !== 'undefined' ? STRUCTURE_SPAWN : 'spawn';
    const towerType = typeof STRUCTURE_TOWER !== 'undefined' ? STRUCTURE_TOWER : 'tower';
    let found = null;
    try {
        const native = room.__nativeFind || room.find;
        if (typeof native === 'function') {
            const kind = typeof FIND_STRUCTURES !== 'undefined' ? FIND_STRUCTURES : 107;
            const list = native.call(room, kind) || [];
            for (let i = 0; i < list.length && !found; i++) {
                const s = list[i];
                if (s && s.structureType === spawnType && !s.my && s.pos) found = s;
            }
            for (let i = 0; i < list.length && !found; i++) {
                const s = list[i];
                if (s && s.structureType === towerType && !s.my && s.pos) found = s;
            }
        }
    } catch (e) { found = null; }
    if (now != null) {
        room._destCombatTick = now;
        room._destCombatTarget = found;
    }
    return found;
}

function lowTowerDest(dest) {
    if (!dest) return '';
    try {
        const lt = require('siegeLowTower');
        if (lt && typeof lt.isLowTowerDest === 'function' && lt.isLowTowerDest(dest)) return dest;
    } catch (e) { /* module optional in harnesses */ }
    return '';
}

function lowTowerTransitState(creep, members, dest, now) {
    if (!creep || !creep.memory || !dest) return null;
    if (!lowTowerDest(dest)) return null;
    const mem = creep.memory;
    const misc = mem.misc || {};
    const committed = !!(mem.initialFormUp || misc.sealed);
    if (!committed) return null;
    if (!members || members.length !== 4) return null;
    // One authoritative decision (siegeLowTower.transitState): held until
    // the full quad is in dest, safely inland (depth>=3) and formed, then
    // released monotonically via op.transitReleased. No local depth/square
    // re-check here: a second definition alternated with the role's check
    // and held the squad at the entry ring (squad-still, pack blocked).
    // Sustained failure is the op-level two-strike sweep, not a phase flip.
    let held = false;
    try {
        const lt = require('siegeLowTower');
        const op = (typeof Memory !== 'undefined' && Memory && Memory.targetRooms) ? Memory.targetRooms[dest] : null;
        if (lt && typeof lt.transitState === 'function' && op) {
            held = lt.transitState(op, dest, members).held;
        } else if (lt && typeof lt.transitHeld === 'function' && op) {
            held = lt.transitHeld(op, dest, members);
        }
    } catch (e) { held = false; }
    if (!held) return null;
    const colony = misc.formColony || mem.colony;
    const sq = mem.sq || {};
    return {dest: dest, colony: colony || '', since: (sq.transit && sq.transit.since) || now};
}

function run(role) {
    if (!role || !role.creep || !role.creep.memory) return false;
    const creep = role.creep;
    if (!creep.memory.leader) return false;
    const now = typeof Game !== 'undefined' && Game ? Game.time : 0;
    if (heap.plans[creep.id] === now) return false;
    heap.plans[creep.id] = now;

    const members = snapshot(role);
    const mem = creep.memory;
    if (mem.sq && mem.sq.look) dbg('square', {when: 'next', tiles: relog(mem.sq.look)});
    const misc = mem.misc || {};
    const committed = role.isSquadCommitted ? !!role.isSquadCommitted(creep) : !!misc.sealed;
    // SB-64 low-tower transit invariant: a released four-creep low-tower squad
    // that has begun crossing keeps one authoritative transit state until it
    // arrives or the op is gone. Stale phase decisions, per-creep role moves,
    // and conflicting issuers must not restart or reverse the crossing.
    const ltTransit = lowTowerTransitState(creep, members, mem.destination, now);
    if (ltTransit) {
        // One authoritative policy while travelling: no retreat/pullback
        // intent survives into plan(). The role suppresses writing one
        // (shouldRetreat early-returns in transit); this clears any stale
        // flag from before commit so plan() cannot choose a retreat phase.
        if (misc.intent === 'retreat' || misc.intent === 'pullback') {
            misc.intent = undefined;
            misc.pullback = undefined;
        }
        if (misc.siegeLeave) misc.siegeLeave = undefined;
        if (misc.mustStep) misc.mustStep = undefined;
        if (misc.pullCycle) misc.pullCycle = undefined;
        if (misc.pullFrom != null) misc.pullFrom = undefined;
        if (misc.retreatWhy) misc.retreatWhy = undefined;
        if (mem.retreating) mem.retreating = undefined;
    }
    // misc.intent is the only order. Older saves still use retreating / pullback.
    let intent = misc.intent === 'retreat' || misc.intent === 'pullback' ? misc.intent : '';
    // The issue loop binds its own `intent` to the per-body step. Keep the
    // squad order under a name that binding cannot hide.
    let order = intent;
    let retreating = intent ? intent === 'retreat' : !!mem.retreating;
    const dest = mem.destination;
    const inDest = !!(dest && creep.pos && creep.pos.roomName === dest);
    const remnant = !!(misc.remnantHome);
    let latch = false;
    if (retreating || remnant) {
        try {
            const shape = require('siegeSquad');
            const outAge = misc.retreatOut ? now - misc.retreatOut : 0;
            latch = shape.retreatLatch(true, inDest, outAge, false, remnant);
        } catch (e) {
            latch = true;
        }
    }
    const colony = misc.formColony || mem.colony;
    const safe = (retreating || latch) ? (misc.stagingRoom || colony) : (remnant ? colony : null);
    let goalRoom = dest;
    if (!committed) goalRoom = colony || dest;
    if (retreating || latch || remnant) goalRoom = safe || colony || dest;

    let goal = null;
    let range = 0;
    if (committed && inDest && !retreating && !latch && !remnant) {
        let target = null;
        if (mem.target && typeof Game !== 'undefined' && Game.getObjectById) target = Game.getObjectById(mem.target);
        if (!target || !target.pos || target.pos.roomName !== creep.pos.roomName) {
            try {
                target = destCombatTarget(creep.room || (typeof Game !== 'undefined' && Game.rooms && Game.rooms[dest]));
            } catch (e) { target = null; }
            if (target && target.id) mem.target = target.id;
        }
        if (target && target.pos && target.pos.roomName === creep.pos.roomName) {
            range = 3;
            if (role.siegeCloseRange) {
                try { range = role.siegeCloseRange(creep, target); } catch (e) { range = 3; }
            }
            goal = {x: target.pos.x, y: target.pos.y, range: range};
        }
    }

    const ids = Object.create(null);
    for (let i = 0; i < members.length; i++) if (members[i].id) ids[members[i].id] = 1;
    const costAt = costFor(creep.pos.roomName, ids);
    let costAtFar = null;
    let costAtFrom = null;
    if (mem.sq && mem.sq.cross && mem.sq.cross.from && creep.pos && mem.sq.cross.from !== creep.pos.roomName) {
        costAtFrom = costFor(mem.sq.cross.from, ids);
    }
    if (creep.pos && goalRoom && creep.pos.roomName !== goalRoom) {
        const out = exitToward(creep.pos.roomName, goalRoom);
        const farName = out ? neighborRoom(creep.pos.roomName, out.dir) : '';
        if (farName) costAtFar = costFor(farName, ids);
    }
    const doorCost = costFor(creep.pos.roomName, ids, {ownPass: true});
    let doorCostFar = null;
    if (costAtFar && creep.pos && goalRoom) {
        const outD = exitToward(creep.pos.roomName, goalRoom);
        const farD = outD ? neighborRoom(creep.pos.roomName, outD.dir) : '';
        if (farD) doorCostFar = costFor(farD, ids, {ownPass: true});
    }
    const towers = [];
    const threats = [];
    let critical = false;
    if (inDest) {
        for (let i = 0; i < members.length; i++) {
            const body = members[i].creep;
            if (body && body.hitsMax && body.hits / body.hitsMax < 0.25) critical = true;
        }
        try {
            const live = role.hostileTowersIn ? role.hostileTowersIn(creep.room) : [];
            for (let i = 0; i < (live || []).length; i++) {
                if (live[i] && live[i].pos) towers.push({x: live[i].pos.x, y: live[i].pos.y, mult: 1});
            }
        } catch (e) { /* no tower list */ }
        try {
            const list = role.adjustedThreats ? role.adjustedThreats(creep.room) : [];
            for (let i = 0; i < (list || []).length; i++) {
                if (!list[i]) continue;
                threats.push({x: list[i].x, y: list[i].y, range: list[i].range || list[i].rg || 3, melee: list[i].melee || 0, ranged: list[i].ranged || 0, fatigue: 0});
            }
        } catch (e2) { /* no threat list */ }
    }
    // Pullback is a damage hold with the combat room still the goal.
    // A retreat order (retreating / siegeLeave) keeps the staging exit.
    let reengaging = !!(misc.reengageUntil && now < misc.reengageUntil) && !retreating;
    if (reengaging && towers.length) {
        let tx = 0;
        let ty = 0;
        for (let i = 0; i < towers.length; i++) {
            tx += towers[i].x;
            ty += towers[i].y;
        }
        goal = {x: Math.round(tx / towers.length), y: Math.round(ty / towers.length), range: 3};
    }
    const explicitPull = intent === 'pullback' && inDest;
    const legacyPull = !intent && !!(misc.pullback) && inDest && !misc.siegeLeave && !mem.retreating;
    let healOut = 0;
    if (explicitPull || legacyPull) {
        for (let i = 0; i < members.length; i++) {
            const body = members[i].creep && members[i].creep.body;
            let part = 0;
            if (body && typeof abilityPower === 'function') part = abilityPower(body).heal || 0;
            members[i].heal = part;
            healOut += part;
        }
    }
    const pullback = (explicitPull || legacyPull)
        ? {towers: towers, threats: threats, critical: critical, heal: healOut, mustStep: !!misc.mustStep}
        : null;
    const plain = members.map(function (m) {
        return {
            name: m.name, id: m.id, x: m.x, y: m.y, room: m.room, leader: m.leader,
            fatigue: m.fatigue, weapon: m.weapon, movePower: m.movePower, weight: m.weight,
            heal: m.heal || 0,
        };
    });
    let decided = plan({
        members: plain,
        time: now,
        sq: mem.sq || {},
        committed: committed,
        retreating: retreating || remnant,
        latch: latch,
        dest: dest,
        goalRoom: goalRoom,
        safeRoom: (retreating || latch || remnant) ? goalRoom : '',
        goal: goal,
        costAt: costAt,
        colony: colony,
        hubs: (function () {
            const spots = [];
            if (!creep.room || !creep.room.find || creep.pos.roomName !== colony) return spots;
            let found = [];
            try {
                const spawnFind = typeof FIND_MY_SPAWNS !== 'undefined' ? FIND_MY_SPAWNS : null;
                if (spawnFind != null) found = creep.room.find(spawnFind) || [];
            } catch (e) { found = []; }
            for (let i = 0; i < found.length; i++) {
                if (found[i] && found[i].pos) spots.push({x: found[i].pos.x, y: found[i].pos.y});
            }
            const labs = creep.room.labs || [];
            for (let i = 0; i < labs.length; i++) {
                if (labs[i] && labs[i].pos) spots.push({x: labs[i].pos.x, y: labs[i].pos.y});
            }
            return spots;
        })(),
        costAtFar: costAtFar,
        costAtFrom: costAtFrom,
        doorCost: doorCost,
        doorCostFar: doorCostFar,
        facing: mem.squadOrientation || 0,
        choke: mem.sq && mem.sq.shape === 'file',
        intent: intent,
        pullback: pullback,
        lowTowerTransit: !!ltTransit,
        lowTower: !!lowTowerDest(dest),
    });
    // SB-64 low-tower transit invariant: keep the crossing phase. A stale
    // retreat/pullback/engage must not restart or reverse a transit that is
    // already under way.
    if (ltTransit && decided.phase !== 'exit-cross' && decided.phase !== 'travel' && decided.phase !== 'reform') {
        // Same held decision as the role (siegeLowTower.transitState via
        // lowTowerTransitState): while held, the phase is the crossing or
        // the inland reform, never a retreat/regroup/engage label. Split
        // or on-edge bodies are still crossing; a formed square in dest
        // travels; anything else in dest is still reforming. No separate
        // depth re-check here to alternate with the release definition.
        let splitRoom = false;
        let anyEdgeTile = false;
        const seenRooms = Object.create(null);
        for (let i = 0; i < plain.length; i++) {
            if (!plain[i]) continue;
            seenRooms[plain[i].room] = 1;
            if (onEdge(plain[i].x, plain[i].y)) anyEdgeTile = true;
        }
        splitRoom = Object.keys(seenRooms).length > 1;
        const formedSquare = isSquare(plain);
        const forcedPhase = (splitRoom || anyEdgeTile) ? 'exit-cross'
            : (inDest && !formedSquare ? 'reform' : 'travel');
        decided.phase = forcedPhase;
        decided.why = 'lowtower-transit';
        decided.changed = true;
        if (decided.sq) {
            decided.sq.phase = forcedPhase;
            decided.sq.why = 'lowtower-transit';
        }
    }
    // An exit-cross is a retreat move. It cannot start on a pullback tick.
    if (order === 'pullback' && decided.phase === 'exit-cross') {
        decided.phase = 'retreat';
        decided.why = 'pullback';
        if (decided.sq) {
            decided.sq.phase = 'retreat';
            decided.sq.why = 'pullback';
            decided.sq.cross = undefined;
        }
    }
    // A wall slip beside the home door steps inland. choosePhase is the only
    // place that sends the squad home, and only after a real hit.
    const homeName = misc.stagingRoom || colony;
    const homeExit = creep.pos && homeName && homeName !== creep.pos.roomName
        ? exitToward(creep.pos.roomName, homeName) : null;
    const leaderStep = decided.intents && creep.name && decided.intents[creep.name];
    const leaderDir = leaderStep && leaderStep.dir || 0;
    const slidingEdge = homeExit && homeEdge(plain, homeExit) && !movesInward(leaderDir, homeExit);
    if (!misc.pullCycle && inDest && order !== 'pullback' && !reengaging && !retreating && homeExit
        && decided.phase === 'engage' && slidingEdge) {
        const inward = oppositeDir(homeExit.dir);
        if (inward && decided.intents) {
            const keys = Object.keys(decided.intents);
            for (let i = 0; i < keys.length; i++) {
                const step = decided.intents[keys[i]];
                if (!step || movesInward(step.dir || 0, homeExit)) continue;
                step.dir = inward;
                step.source = 'pack';
                step.action = 'inland';
                step.reason = 'edge';
            }
        }
    }
    // The role owns the return. A hold whose hits are flat stays in pullback
    // until 95% and two quiet ticks, or until the heal stall says retreat.

    if (decided.changed) {
        dbg('squad', {
            phase: decided.phase,
            from: decided.from,
            why: decided.why,
            reason: decided.why,
            shape: decided.shape,
            goal: goalRoom,
            squad: creep.id,
        });
    }
    if (decided.sq) decided.sq.pullHold = (explicitPull || legacyPull) ? 1 : undefined;
    const prevHub = mem.sq && mem.sq.hubBlock || 0;
    mem.sq = decided.sq;
    if (ltTransit && mem.sq) {
        mem.sq.transit = {since: ltTransit.since, dest: ltTransit.dest, colony: ltTransit.colony};
    }
    if (decided.phase === 'regroup' && decided.sq && decided.sq.squared && mem.retreating) {
        mem.retreating = undefined;
        if (!mem.misc) mem.misc = {};
        mem.misc.retreatOut = now - 40;
    }
    creep.memory.squadMoveTick = now;

    if (decided.phase === 'engage' && inDest) {
        let model = null;
        try {
            const dm = require('defenderModel');
            model = dm.forRoom(dest);
        } catch (e) {
            try { model = require('./defenderModel.js').forRoom(dest); } catch (e2) { model = null; }
        }
        // Tiles each body left on last tick's rotate. A rotate never steps back onto one.
        const left = misc.rotLeft && misc.rotLeft.tick === now - 1 ? misc.rotLeft : null;
        const rich = [];
        for (let i = 0; i < members.length; i++) {
            const body = members[i].creep;
            let heal = 0;
            let tough = 0;
            const parts = body && body.body || [];
            for (let p = 0; p < parts.length; p++) {
                if (!parts[p] || (parts[p].hits != null && !(parts[p].hits > 0))) continue;
                if (parts[p].type === 'heal' || parts[p].type === 'HEAL') heal++;
                else if (parts[p].type === 'tough' || parts[p].type === 'TOUGH') tough += parts[p].hits || 100;
            }
            rich.push({
                name: members[i].name,
                id: members[i].id,
                x: members[i].x,
                y: members[i].y,
                fatigue: members[i].fatigue,
                weapon: members[i].weapon,
                leader: members[i].leader,
                hits: body ? body.hits : 1,
                hitsMax: body ? body.hitsMax : 1,
                heal: heal,
                tough: tough,
                back: (left && left[members[i].id]) || undefined,
            });
        }
        const defense = defenseIntents(rich, model, towers, threats, function (x, y) {
            return x > 0 && y > 0 && x < 49 && y < 49 && costAt(x, y) < BLOCKED;
        });
        if (mem.sq) mem.sq.defenseWhy = defense && defense.why || (defense && defense.kind) || 'none';
        dbg('squad', {defense: mem.sq && mem.sq.defenseWhy, phase: decided.phase, squad: creep.id});
        if (inDest && towers.length && !(defense && defense.kind === 'slip')) {
            dbg('slip', {why: 'no-slip', phase: decided.phase, defense: defense && (defense.why || defense.kind) || 'none'});
        }
        if (defense && defense.intents && !anyFatigue(plain)) {
            const moved = Object.keys(defense.intents);
            let any = false;
            for (let i = 0; i < moved.length; i++) {
                if (defense.intents[moved[i]] && defense.intents[moved[i]].dir) any = true;
            }
            // A no-gain slip fills tower focus, including a square that is
            // walking into range and would then park. Retreat and pullback
            // keep the step they already have.
            const fallback = defense.tier && defense.tier !== 'gain' && defense.tier !== 'face';
            // Low residual fire still produces a lateral slip. That must not
            // replace a retreat or a pullback that already has a goal.
            const leaving = order === 'retreat' || order === 'pullback' || retreating
                || decided.phase === 'retreat' || decided.phase === 'exit-cross'
                || !!(decided.hop);
            // Slip is a damage response. A healthy engage closes on the
            // target, and a slip never walks further from it.
            let hitsNow = 0;
            for (let h = 0; h < members.length; h++) {
                const body = members[h].creep;
                hitsNow += body && body.hits || 0;
            }
            const took = (misc.slipHits != null && hitsNow < misc.slipHits)
                || (misc.slipHits2 != null && hitsNow < misc.slipHits2);
            misc.slipHits2 = misc.slipHits;
            misc.slipHits = hitsNow;
            let inFight = false;
            for (let t = 0; t < towers.length && !inFight; t++) {
                for (let p = 0; p < plain.length; p++) {
                    if (chebyshev(plain[p].x, plain[p].y, towers[t].x, towers[t].y) < 20) inFight = true;
                }
            }
            let aim = goal && goal.x != null ? {x: goal.x, y: goal.y} : null;
            if (!aim && towers.length) {
                let sx = 0;
                let sy = 0;
                for (let t = 0; t < towers.length; t++) { sx += towers[t].x; sy += towers[t].y; }
                aim = {x: sx / towers.length, y: sy / towers.length};
            }
            let further = false;
            if (aim && defense.dir) {
                let before = 0;
                let after = 0;
                let n = 0;
                for (let p = 0; p < plain.length; p++) {
                    before += chebyshev(plain[p].x, plain[p].y, aim.x, aim.y);
                    after += chebyshev(plain[p].x + DX[defense.dir], plain[p].y + DY[defense.dir], aim.x, aim.y);
                    n++;
                }
                further = n && after > before;
            }
            const damageSlip = took || inFight;
            if (any && !(fallback && (leaving || reengaging || !damageSlip || further)) && !further) {
                for (let i = 0; i < moved.length; i++) decided.intents[moved[i]] = defense.intents[moved[i]];
                if (defense.orientation != null) mem.squadOrientation = defense.orientation;
                const spun = {tick: now};
                let turned = false;
                for (let i = 0; i < rich.length; i++) {
                    const step = decided.intents[rich[i].name];
                    if (step && (step.source === 'rotate' || step.source === 'slip') && step.dir) {
                        spun[rich[i].id] = {x: rich[i].x, y: rich[i].y};
                        turned = true;
                    }
                }
                if (turned) {
                    if (!mem.misc) mem.misc = {};
                    mem.misc.rotLeft = spun;
                }
            }
        }
    }

    let kite = 0;
    if (decided.phase === 'engage' && role.engageKiteDir) {
        try { kite = role.engageKiteDir(creep) || 0; } catch (e) { kite = 0; }
    }
    if (kite && decided.phase === 'engage') {
        const kited = Object.keys(decided.intents);
        for (let i = 0; i < kited.length; i++) {
            const intent = decided.intents[kited[i]];
            if (!intent) continue;
            intent.baseDir = intent.dir || 0;
            intent.dir = kite;
            intent.source = 'kite';
        }
    }
    if (decided.phase !== 'exit-cross') {
        lockFormedSquare(decided.intents, members, costAt, intent === 'pullback', decided.goal);
    }

    const byName = Object.create(null);
    for (let i = 0; i < members.length; i++) byName[members[i].name] = members[i];
    if (order === 'pullback') {
        const ids = Object.keys(decided.intents);
        let leaving = false;
        for (let i = 0; i < ids.length && !leaving; i++) {
            const body = byName[ids[i]];
            const step = decided.intents[ids[i]];
            const dir = step && step.dir;
            if (!body || !dir) continue;
            const lx = body.x + DX[dir];
            const ly = body.y + DY[dir];
            if (edgeExitStep(body.x, body.y, dir) || lx <= 1 || ly <= 1 || lx >= 48 || ly >= 48) leaving = true;
        }
        if (leaving) {
            for (let i = 0; i < ids.length; i++) {
                decided.intents[ids[i]] = {dir: 0, source: 'hold', action: 'wait'};
            }
        }
    }
    // Dojo SB-24: the door lane may now run through our own creeps (scouts
    // bouncing on a narrow exit). During the cross, ask any own non-squad
    // creep on or beside the tile each body steps to next to move aside.
    if (decided.phase === 'exit-cross') {
        const crossDir = (decided.sq && decided.sq.cross && decided.sq.cross.dir) || (decided.hop && decided.hop.dir) || 0;
        const byRoom = Object.create(null);
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m) continue;
            const step = decided.intents[m.name];
            const d = (step && step.dir) || crossDir;
            if (!d || edgeExitStep(m.x, m.y, d)) continue;
            const nx = m.x + DX[d];
            const ny = m.y + DY[d];
            if (nx < 0 || ny < 0 || nx > 49 || ny > 49) continue;
            (byRoom[m.room] = byRoom[m.room] || []).push({x: nx, y: ny, room: m.room});
        }
        for (const rn in byRoom) yieldTiles(members, byRoom[rn]);
        // Dojo SB-24 seed 5: a scout parked on the landing in the next room held the
        // whole square one tick at the door (cross-hold, fatigue 0). Ask own creeps
        // on the two tiles beyond the border to step aside while the square is still
        // on its last rows, so the landing is already free when the roll starts.
        if (crossDir && crossDir % 2 === 1) {
            const ahead = [];
            const into = neighborRoom(members[0] && members[0].room, crossDir);
            for (let i = 0; i < members.length && into; i++) {
                const m = members[i];
                if (!m || edgeDepth(m.x, m.y) > 3) continue;
                for (let k = 1; k <= 3; k++) {
                    let nx = m.x + DX[crossDir] * k;
                    let ny = m.y + DY[crossDir] * k;
                    if (nx >= 0 && ny >= 0 && nx <= 49 && ny <= 49) continue;
                    if (nx < 0) nx += 50;
                    if (nx > 49) nx -= 50;
                    if (ny < 0) ny += 50;
                    if (ny > 49) ny -= 50;
                    ahead.push({x: nx, y: ny, room: into});
                }
            }
            if (ahead.length) yieldTiles(members, ahead);
        }
    }
    // A drone within one tile of a landing can step onto it the same tick
    // the squad vacates it. Shove our own creeps aside; otherwise hold.
    if (isSquare(members) && decided.phase !== 'exit-cross') {
        const step = squareStepDir(decided.intents, members);
        // Dojo SB-24 seed 6: the route now runs through own creeps that can step
        // aside. A body whose landing tile still holds one cannot move this tick
        // while its three mates do, and the square breaks. Shove them off the
        // landing and hold one tick; the next step is clean for all four.
        let occupied = false;
        if (step) {
            const land = landingTiles(members, step);
            if (land.length) {
                const on = creepsOnTiles(members, land);
                if (on.length) {
                    occupied = true;
                    yieldTiles(members, land);
                }
            }
        }
        if (step && (occupied || !yieldThreats(members, step))) {
            for (let i = 0; i < members.length; i++) {
                decided.intents[members[i].name] = {dir: 0, source: 'hold', action: 'wait', reason: 'contended'};
            }
        }
        if (mem.sq) mem.sq.stepDir = squareStepDir(decided.intents, members);
    }
    let onRing = false;
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        if (!m) continue;
        if (m.y <= 1 || m.y >= 48 || m.x <= 1 || m.x >= 48) onRing = true;
    }
    if (onRing) {
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            if (!m) continue;
            const step = decided.intents[m.name] || {};
            const line = {
                name: m.name,
                room: m.room,
                x: m.x,
                y: m.y,
                issuer: step.source || 'hold',
                reason: step.reason || step.action || '',
                dir: step.dir || 0,
                fat: m.fatigue || 0,
            };
            if (step.scan) line.scan = step.scan;
            if (step.predict) line.predict = step.predict;
            dbg('leader', line);
        }
    }
    // Intents are final from plan()/squadStep. Occupied-landing hold above
    // is the passability check at issue time, not a second rewrite pass.
    if (order === 'pullback' && decided.sq && decided.sq.park) {
        const step = decided.intents[creep.name];
        dbg('pullback', {
            dps: decided.sq.park.dps,
            heal: decided.sq.park.heal,
            next: decided.sq.park.next,
            nextHeal: decided.sq.park.nextHeal,
            dir: step && step.dir || 0,
            hold: decided.sq.park.hold || 0,
            creeps: decided.sq.park.creeps || '',
        });
    }
    const names = Object.keys(decided.intents);
    names.sort(function (a, b) {
        const ba = byName[a];
        const bb = byName[b];
        const da = decided.intents[a] && decided.intents[a].dir || 0;
        const db = decided.intents[b] && decided.intents[b].dir || 0;
        if (!da || da !== db || !ba || !bb) return 0;
        const front = function (m) { return m.x * DX[da] + m.y * DY[da]; };
        return front(bb) - front(ba);
    });
    if (isSquare(members)) {
        const seen = [];
        for (let i = 0; i < members.length; i++) {
            const m = members[i];
            const step = decided.intents[m.name];
            const d = step && step.dir || 0;
            const tx = d ? m.x + DX[d] : m.x;
            const ty = d ? m.y + DY[d] : m.y;
            seen.push(m.name + '@' + m.x + ',' + m.y + '->' + tx + ',' + ty + ' d' + d + ' f' + (m.fatigue || 0));
        }
        dbg('square', {targets: seen.join(' '), issuer: 'pack'});
    }
    // Colony traffic stands on the forming slots. Ask it to move. Two ticks
    // of the same block drops the anchor so the next tick picks a clear quad.
    if (colony && creep.pos && creep.pos.roomName === colony && mem.sq && creep.room && creep.room.lookForAt) {
        const spots = [];
        const assign = mem.sq.reform && mem.sq.reform.assign;
        if (assign) {
            const slots = Object.keys(assign);
            for (let s = 0; s < slots.length; s++) if (assign[slots[s]]) spots.push(assign[slots[s]]);
        }
        for (let n = 0; n < names.length; n++) {
            const body = byName[names[n]];
            const intent = decided.intents[names[n]];
            const step = intent && intent.dir || 0;
            if (!body || !step) continue;
            spots.push({x: body.x + DX[step], y: body.y + DY[step]});
        }
        let blocked = false;
        const look = typeof LOOK_CREEPS !== 'undefined' ? LOOK_CREEPS : 'creep';
        const seen = Object.create(null);
        for (let s = 0; s < spots.length; s++) {
            const slot = spots[s];
            if (!slot || seen[slot.x + ',' + slot.y]) continue;
            seen[slot.x + ',' + slot.y] = 1;
            let bodies = [];
            try { bodies = creep.room.lookForAt(look, slot.x, slot.y) || []; } catch (e) { bodies = []; }
            for (let b = 0; b < bodies.length; b++) {
                const occ = bodies[b];
                if (!occ || ids[occ.id]) continue;
                blocked = true;
                shoveOff(occ, [{x: slot.x, y: slot.y, room: creep.pos.roomName}]);
            }
        }
        if (blocked) {
            mem.sq.hubBlock = prevHub + 1;
            if (mem.sq.hubBlock >= 2) {
                mem.sq.reform = undefined;
                mem.sq.hubBlock = 0;
            }
        } else if (mem.sq.hubBlock) mem.sq.hubBlock = 0;
    }
    const issuedSteps = [];
    let waveOpen = false;
    try {
        const mems = [];
        for (let i = 0; i < members.length; i++) {
            if (members[i] && members[i].creep && members[i].creep.memory) mems.push(members[i].creep.memory);
        }
        waveOpen = _siegeSquad.waveBoostOpen(mems);
    } catch (e) { waveOpen = false; }
    const waitFor = (mem.misc && mem.misc.waitFor) || 0;
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const intent = decided.intents[name];
        const body = byName[name];
        if (!body || !body.creep) continue;
        // Open claim, incomplete waitFor, or a vacate/boost walk already
        // issued this tick: the engine must not add file:move or cancel that
        // walk (dojo SB-24 r18 multi-move / cancelOrder move-stuck).
        if (_siegeSquad.engineIssueBlocked({
            waveOpen: waveOpen,
            committed: committed,
            waitFor: waitFor,
            live: members.length,
            movedTick: body.creep._movedThisTick,
            now: now,
        })) continue;
        let dir = intent.dir || 0;
        let source = intent.source || decided.source;
        // A shove-able own creep on the landing was asked to step aside above;
        // it is still on the tile until the tick resolves, so it must not veto
        // this body's step (a partial step breaks the square).
        const roomCost = body.creep.pos.roomName === creep.pos.roomName ? (doorCost || costAt) : costFor(body.creep.pos.roomName, ids);
        if (dir && source === 'kite') {
            const nx = body.creep.pos.x + DX[dir];
            const ny = body.creep.pos.y + DY[dir];
            if (!edgeExitStep(body.creep.pos.x, body.creep.pos.y, dir) && (nx < 0 || ny < 0 || nx > 49 || ny > 49 || roomCost(nx, ny) >= BLOCKED)) {
                dir = intent.baseDir || 0;
                source = dir ? (decided.source || 'pack') : 'hold';
            }
        }
        if (!dir && (body.x === 0 || body.y === 0 || body.x === 49 || body.y === 49)) {
            // Do not step inland off an exit tile during a cross/transit:
            // that walks a waiting body back out of the door it is about
            // to cross (oscillation on the door band), and plan() already
            // handles exit holds with leaveDir awareness. Outside a cross,
            // only step inland onto an open tile.
            const inCross = decided.phase === 'exit-cross' || !!ltTransit
                || !!(decided.sq && decided.sq.cross);
            if (!inCross) {
                const inland = inlandDir(body.x, body.y);
                if (inland) {
                    const ix = body.x + DX[inland];
                    const iy = body.y + DY[inland];
                    if (ix >= 0 && iy >= 0 && ix <= 49 && iy <= 49 && roomCost(ix, iy) < BLOCKED) {
                        dir = inland;
                        source = 'pack';
                    }
                }
            }
        }
        if (!dir) {
            // A hold is not an intent. cancelOrder here undid a same-tick
            // vacate/boost shibMove (dojo SB-24 r18 move-stuck 'creep cancelOrder'
            // for 90-200 ticks while waitFor was still filling). Rank 1 still
            // blocks a later non-squad path; it must not erase this tick's walk.
            const owned = body.creep._moveRank || 0;
            if (owned <= 1) body.creep._moveRank = 1;
            dbg('move', {
                name: name, path: 'hold', issuer: 'hold',
                reason: (intent && intent.reason) || (intent && intent.action) || 'hold',
                dir: 0, result: 'hold', room: body.room, x: body.x, y: body.y,
                fat: body.fatigue || (intent && intent.fat) || 0,
            });
            continue;
        }
        // Squad order, not the per-body intent object. The old check compared
        // that object to the string 'pullback' and never matched, so only the
        // traced leader was held and the rear pair crossed.
        if (order === 'pullback' && body.creep.pos && (!dest || body.creep.pos.roomName === dest)) {
            const lx = body.creep.pos.x + DX[dir];
            const ly = body.creep.pos.y + DY[dir];
            if (edgeExitStep(body.creep.pos.x, body.creep.pos.y, dir) || lx <= 1 || ly <= 1 || lx >= 48 || ly >= 48 || lx < 0 || ly < 0 || lx > 49 || ly > 49) {
                dbg('move', {
                    name: name, path: source, issuer: 'pullback-exit', dir: 0, result: 'hold',
                    room: body.room, x: body.x, y: body.y,
                });
                continue;
            }
        }
        body.creep._moveReason = (intent && (intent.reason || intent.action)) || '';
        const moved = issueOne(body.creep, dir, source, roomCost);
        if (moved) {
            issuedSteps.push({
                creep: body.creep,
                name: body.creep.name,
                room: body.creep.pos.roomName,
                x: body.creep.pos.x,
                y: body.creep.pos.y,
                tx: body.creep.pos.x + DX[dir],
                ty: body.creep.pos.y + DY[dir],
            });
        }
        if (!moved && source === 'pack' && !isSquare(plain)) {
            mem.sq.shape = 'file';
            mem.sq.why = 'choke';
            mem.sq.fittingTicks = 0;
            if (heap.paths[creep.id]) delete heap.paths[creep.id];
        }
    }
    const squadSet = Object.create(null);
    for (let i = 0; i < names.length; i++) squadSet[names[i]] = 1;
    pullFollowers(issuedSteps, squadSet);
    return true;
}

// One order per tick. retreat-home, then in-room pullback, then engage.
// Enter exists only outside the target room. A phase just chosen stays for
// PHASE_DWELL ticks. Predicted death (lethal) is the exception.
const PHASE_DWELL = 5;

// How an in-room pullback ends. The DPS check is the tile they would
// engage from, not the quiet tile (tower DPS there is ~0). Re-engage only
// when HP is at 80% or heal covers that fight DPS, and nobody was hit in
// the last two ticks. Retreat-home is predicted death, or HP still falling
// out of range.
// Who a healer should touch. Range 1 is a close heal. Range 2–3 is rangedHeal.
// Null when nobody in range is damaged.
function pullbackEnd(state) {
    const s = state || {};
    if (s.intent !== 'pullback' && !s.pullCycle && s.prev !== 'pullback') return '';
    // A quiet hold at 95% goes back in. Flat hits there are a full creep,
    // not a stalled heal. Home is only when no tile covers the focus.
    if (s.healed95 && !s.recentDamage && s.underHeal) return 'engage';
    if (s.noSafe) return 'retreat';
    // Hits still landing in the door band is a home retreat, not a park.
    const hit = !!(s.recentDamage || s.sustained || s.critical || s.hurt);
    if (s.doorRetreat && hit) return 'retreat';
    return 'pullback';
}

function choosePhase(state) {
    const s = state || {};
    const end = pullbackEnd(s);
    const pulling = !!(s.inDest && (
        s.damageOverHeal || s.sustained || (s.kite && s.hurt) || (s.underFire && s.hurt)
    ));
    let want = s.inDest ? 'engage' : 'enter';
    if (s.intent === 'pullback') want = end === 'retreat' || end === 'engage' ? end : 'pullback';
    else if (s.pullCycle && !s.lethal) {
        // The edge is not a home retreat after a pullback. Death is.
        if (pulling && !(s.holdEngage && !s.critical)) want = 'pullback';
        else want = 'engage';
    } else if (pulling && !(s.holdEngage && !s.critical)) want = 'pullback';
    if (s.intent !== 'pullback' && !s.pullCycle && s.inDest && s.hurt && !s.kite && !s.underFire && !s.damageOverHeal) want = 'retreat';
    // Standing in the door band is not a reason to leave. A forecast with no
    // hits steps inland and stays in the room.
    const hit = !!(s.recentDamage || s.sustained || s.critical || s.hurt);
    const noHits = !hit;
    // The door band alone is not a retreat. A real hit there is.
    const home = !!((s.doorRetreat && hit) || s.siegeLeave
        || ((s.intent === 'retreat' || (s.retreating && s.intent !== 'pullback')) && s.latch !== false && !s.pullCycle));
    if (s.intent !== 'pullback' && home) want = 'retreat';
    if (s.inDest && noHits && !s.noSafe && want === 'retreat' && s.intent !== 'retreat' && s.intent !== 'pullback' && !s.retreating && !s.siegeLeave) {
        want = s.forecast ? 'pullback' : 'engage';
    }
    if (s.lethal && s.intent !== 'pullback') want = 'retreat';
    if (s.intent === 'pullback' && s.lethal) want = 'retreat';
    if (s.siegeLeave && !s.inDest) want = 'retreat';
    if (s.inDest && want === 'enter') want = 'engage';
    // A remnant (<4) goes home. Re-entering dest from the exit tile flipped
    // retreat/enter every tick (lowtower-1-def s2 lone survivor at W0N3/W0N4).
    if (s.remnant) want = 'retreat';
    // Enter does not linger after the cross. Death and a failed heal skip the dwell.
    const age = s.age == null ? PHASE_DWELL : s.age;
    const lingered = s.prev === 'enter' && s.inDest ? '' : s.prev;
    const emergency = s.lethal || s.noSafe || (s.doorRetreat && hit) || s.remnant;
    if (!emergency && lingered && lingered !== want && age < PHASE_DWELL) return lingered;
    // Retreat holds until HP has recovered, not just the 8-tick dwell.
    // 1-def re-entered dest at 25% HP and flipped retreat/enter every tick.
    if (!emergency && s.prev === 'retreat' && want === 'enter' && (age < 8 || !s.healed)) return 'retreat';
    return want;
}

function chooseIntent(state) {
    const phase = choosePhase(state);
    if (phase === 'retreat') return 'retreat';
    if (phase === 'pullback') return 'pullback';
    return '';
}

// Pullback must not be an exit cross. Retreat must not be a pullback park.
function intentDisagrees(intent, phase, why, pullFlag) {
    if (intent === 'pullback' && (phase === 'exit-cross' || why === 'retreat-exit')) return true;
    if (intent === 'retreat' && (why === 'pullback' || pullFlag)) return true;
    return false;
}

module.exports = {
    sideSlideDir: sideSlideDir,
    squadTouchedExit: squadTouchedExit,
    shoveOff: shoveOff,
    squareTravelDir: squareTravelDir,
    lockFormedSquare: lockFormedSquare,
    scriptedCross: scriptedCross,
    costFor: costFor,
    packAnchor: packAnchor,
    findPortal: findPortal,
    stagingSlots: stagingSlots,
    doorRun: doorRun,
    onFacingEdge: onFacingEdge,
    applySquadMove: applySquadMove,
    squadStep: squadStep,
    squadMoveMode: squadMoveMode,
    MASKS: MASKS,
    FILE_MASK: FILE_MASK,
    PLAIN: PLAIN,
    SWAMP: SWAMP,
    BLOCKED: BLOCKED,
    resetHeap: resetHeap,
    dirFromDelta: dirFromDelta,
    edgeDepth: edgeDepth,
    doorBand: doorBand,
    homeEdge: homeEdge,
    choosePhase: choosePhase,
    squadHealAction: squadHealAction,
    squadHealOutput: squadHealOutput,
    PHASE_DWELL: PHASE_DWELL,
    edgeExitStep: edgeExitStep,
    exitToward: exitToward,
    footprintCost: footprintCost,
    stepCost: stepCost,
    searchPath: searchPath,
    isSquare: isSquare,
    catchUpSquare: catchUpSquare,
    stepPhase: stepPhase,
    plan: plan,
    keepInDest: keepInDest,
    fatigueAfterStep: fatigueAfterStep,
    chooseIntent: chooseIntent,
    pullbackPark: pullbackPark,
    guardCombatExit: guardCombatExit,
    intentDisagrees: intentDisagrees,
    lowTowerTransitState: lowTowerTransitState,
    transitReleaseReadyLocal: transitReleaseReadyLocal,
    openCost: openCost,
    defenseIntents: defenseIntents,
    run: run,
    destCombatTarget: destCombatTarget,
    pickAnchor: pickAnchor,
    assemblyAnchor: assemblyAnchor,
    slotsOpen: slotsOpen,
    structureBlocksTile: structureBlocksTile,
};
