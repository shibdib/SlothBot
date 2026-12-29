/*
 * Squad shape for a siege wave. Ramparts get dismantle unless attack's
 * boost tier is two above dismantle. Creep-heavy rooms stay ranged.
 * T3 move is 10 MOVE on a 50-part body. Each pair is one weapon and one
 * healer. A weapon does not count as released until a healer is adjacent.
 */

'use strict';

const ATTACK_CHAIN = ['XUH2O', 'UH2O', 'UH'];
const DISMANTLE_CHAIN = ['XZH2O', 'ZH2O', 'ZH'];

function empireTier(chain) {
    const stocks = {};
    const list = chain || [];
    if (typeof getResourceTotal !== 'function') return 0;
    for (let i = 0; i < list.length; i++) {
        try {
            stocks[list[i]] = getResourceTotal(list[i]) || 0;
        } catch (e) {
            stocks[list[i]] = 0;
        }
    }
    return stockedTier(stocks, list);
}

function stockedTier(stocks, chain) {
    const bag = stocks || {};
    const list = chain || [];
    for (let i = 0; i < list.length; i++) {
        if ((bag[list[i]] || 0) >= 30) return list.length - i;
    }
    return 0;
}

function weaponLoadout(attackTier, dismantleTier, creepHeavy) {
    if (creepHeavy) return 'ranged';
    if ((attackTier || 0) >= (dismantleTier || 0) + 2) return 'melee';
    return 'dismantle';
}

function movePartsFor(fatigue) {
    const factor = fatigue > 1 ? fatigue : 1;
    const budget = Math.floor(50 * factor / (factor + 1));
    return Math.ceil(budget / factor);
}

function combatFill(budget, tough, minimum) {
    const room = Math.max(0, (budget || 0) - (tough || 0));
    const floor = minimum > 0 ? minimum : 0;
    return Math.max(floor, room);
}

function wantHealerBody(attackers, healers, waitFor) {
    return squadSlot(waitFor, attackers, healers) === 'heal';
}

// attackSlots = floor(waitFor / 2), the rest heal. A tie spawns the healer
// (the duo opens on the healer). The caller adds same-tick spawns to the
// counts; without that, both slots of one tick copy the healer.
function squadSlot(waitFor, weapon, heal) {
    const size = waitFor > 1 ? waitFor : 2;
    const attackSlots = Math.max(1, Math.floor(size / 2));
    const healSlots = Math.max(1, size - attackSlots);
    const w = weapon || 0;
    const h = heal || 0;
    if (h < healSlots && h <= w) return 'heal';
    if (w < attackSlots) return 'weapon';
    if (h < healSlots) return 'heal';
    return 'weapon';
}

// One tick may fill several spawns. Each decision sees the earlier ones
// from this tick, or both spawns copy the first body.
function waveBodyPlan(waitFor, perTick) {
    const size = waitFor > 1 ? waitFor : 2;
    const batch = perTick > 0 ? perTick : 1;
    let weapon = 0;
    let heal = 0;
    const kinds = [];
    while (kinds.length < size) {
        let addW = 0;
        let addH = 0;
        const room = Math.min(batch, size - kinds.length);
        for (let i = 0; i < room; i++) {
            const kind = squadSlot(size, weapon + addW, heal + addH);
            kinds.push(kind);
            if (kind === 'weapon') addW++;
            else addH++;
        }
        weapon += addW;
        heal += addH;
    }
    return kinds;
}

// Bodies spawned earlier this tick are not in the unpaired cache yet.
// Counting them there as well made the next slot a healer twice.
let pendingTick = -1;
const pendingSlots = {};

function pendingAdds(dest) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (pendingTick !== now) {
        pendingTick = now;
        for (const key in pendingSlots) delete pendingSlots[key];
    }
    if (!dest) return {weapon: 0, heal: 0};
    return pendingSlots[dest] || {weapon: 0, heal: 0};
}

function noteSpawnedSlot(dest, kind) {
    const now = (typeof Game !== 'undefined' && Game.time) || 0;
    if (pendingTick !== now) {
        pendingTick = now;
        for (const key in pendingSlots) delete pendingSlots[key];
    }
    if (!dest) return;
    if (!pendingSlots[dest]) pendingSlots[dest] = {weapon: 0, heal: 0};
    if (kind === 'weapon') pendingSlots[dest].weapon++;
    else pendingSlots[dest].heal++;
}

function chebyshev(a, b) {
    if (!a || !b) return 99;
    return Math.max(Math.abs((a.x || 0) - (b.x || 0)), Math.abs((a.y || 0) - (b.y || 0)));
}

// Tile-note strings come from the role's debug trace (terrain, structures,
// creep names joined by commas). Pure so the role file stays small.
const TILE_NOTE_PLAIN = {
    plain: 1, swamp: 1, wall: 1, road: 1, container: 1, rampart: 1,
    spawn: 1, extension: 1, lab: 1, tower: 1, storage: 1, terminal: 1,
    link: 1, constructedWall: 1, observer: 1, nuker: 1, factory: 1, powerSpawn: 1,
};
const TILE_NOTE_BLOCK = {
    wall: 1, spawn: 1, extension: 1, lab: 1, tower: 1, storage: 1, terminal: 1,
    link: 1, constructedWall: 1, observer: 1, nuker: 1, factory: 1, powerSpawn: 1,
};

// A token that is not terrain or a structure type is a creep name.
function tileNoteHasCreep(tile) {
    if (!tile) return false;
    const parts = String(tile).split(',');
    for (let i = 0; i < parts.length; i++) {
        if (parts[i] && !TILE_NOTE_PLAIN[parts[i]]) return true;
    }
    return false;
}

function tileNoteBlocked(tile) {
    if (!tile) return false;
    const parts = String(tile).split(',');
    for (let i = 0; i < parts.length; i++) {
        if (TILE_NOTE_BLOCK[parts[i]]) return true;
    }
    return false;
}

const BOOST_TIER = {
    XZHO2: 3, ZHO2: 2, ZO: 1,
    XLHO2: 3, LHO2: 2, LO: 1,
    XUH2O: 3, UH2O: 2, UH: 1,
    XKHO2: 3, KHO2: 2, KO: 1,
    XZH2O: 3, ZH2O: 2, ZH: 1,
};

function partKind(type) {
    if (type === 'move' || (typeof MOVE !== 'undefined' && type === MOVE)) return 'move';
    if (type === 'heal' || (typeof HEAL !== 'undefined' && type === HEAL)) return 'heal';
    if (type === 'attack' || (typeof ATTACK !== 'undefined' && type === ATTACK)) return 'weapon';
    if (type === 'ranged_attack' || (typeof RANGED_ATTACK !== 'undefined' && type === RANGED_ATTACK)) return 'weapon';
    if (type === 'work' || (typeof WORK !== 'undefined' && type === WORK)) return 'weapon';
    return '';
}

// Weakest boost on each of move, heal, and the weapon parts that are present.
// A missing or unboosted part is tier 0.
function bodyTiers(bodies) {
    let move = null;
    let heal = null;
    let weapon = null;
    const list = bodies || [];
    for (let i = 0; i < list.length; i++) {
        const body = list[i] || [];
        for (let p = 0; p < body.length; p++) {
            const part = body[p];
            if (!part) continue;
            const kind = partKind(part.type);
            if (!kind) continue;
            const tier = part.boost ? (BOOST_TIER[part.boost] || 0) : 0;
            if (kind === 'move') move = move == null ? tier : Math.min(move, tier);
            else if (kind === 'heal') heal = heal == null ? tier : Math.min(heal, tier);
            else weapon = weapon == null ? tier : Math.min(weapon, tier);
        }
    }
    return {
        move: move == null ? 0 : move,
        heal: heal == null ? 0 : heal,
        weapon: weapon == null ? 0 : weapon,
    };
}

function fullT3Breach(tiers) {
    if (!tiers) return false;
    return tiers.move === 3 && tiers.heal === 3 && tiers.weapon === 3;
}

// Towers, an operated tower, or a close-sized dump. A cold edge tile does
// not make a 3-tower room easy.
function toughRoom(input) {
    const o = input || {};
    if (o.boosted || o.operated) return true;
    if ((o.dump || 0) >= 1800) return true;
    if ((o.towers || 0) >= 3) return true;
    return false;
}

// First wave into a tough room leaves only when move, heal, and the weapon
// are all T3. A later wave (waves > 0) is not held for that match.
function firstLaunchOk(input) {
    const o = input || {};
    if ((o.waves || 0) > 0) return true;
    if (!toughRoom(o)) return true;
    return fullT3Breach(o.tiers);
}

function spawnOnTile(structures) {
    const list = structures || [];
    const spawn = typeof STRUCTURE_SPAWN !== 'undefined' ? STRUCTURE_SPAWN : 'spawn';
    for (let i = 0; i < list.length; i++) {
        const structure = list[i];
        if (!structure || structure.my) continue;
        if (structure.structureType === spawn || structure.structureType === 'spawn') return true;
    }
    return false;
}

// A poke, or any wave that is not a matched T3 breach, does not open a
// rampart that is covering a spawn.
function mayBreachTile(structures, tiers, poke) {
    if (!spawnOnTile(structures)) return true;
    if (poke) return false;
    return fullT3Breach(tiers);
}

// Duo: healer on the anchor, weapon on the east tile. Quad: the transit
// 2×2 (orientation 0), weapons on the anchor row, healers beside them.
function assignFormSlots(anchor, members) {
    const list = (members || []).slice().sort((a, b) => {
        const an = a && a.name || '';
        const bn = b && b.name || '';
        return an < bn ? -1 : an > bn ? 1 : 0;
    });
    const weapons = [];
    const healers = [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || !m.name) continue;
        if (m.weapon && !m.healer) weapons.push(m);
        else healers.push(m);
    }
    const quad = list.length >= 4;
    const plan = quad
        ? [{dx: 0, dy: 0, kind: 'weapon'}, {dx: 1, dy: 0, kind: 'weapon'}, {dx: 0, dy: 1, kind: 'heal'}, {dx: 1, dy: 1, kind: 'heal'}]
        : [{dx: 0, dy: 0, kind: 'heal'}, {dx: 1, dy: 0, kind: 'weapon'}];
    const ax = anchor && anchor.x || 0;
    const ay = anchor && anchor.y || 0;
    let wi = 0;
    let hi = 0;
    const slots = [];
    for (let i = 0; i < plan.length; i++) {
        const off = plan[i];
        const pool = off.kind === 'weapon' ? weapons : healers;
        const idx = off.kind === 'weapon' ? wi++ : hi++;
        const who = pool[idx];
        if (!who) continue;
        slots.push({name: who.name, x: ax + off.dx, y: ay + off.dy});
    }
    return slots;
}

// Same square the travel code accepts: four distinct inland tiles,
// bounding box exactly 2 by 2. Any position of that square counts.
function shapeReady(members) {
    const list = [];
    for (let i = 0; i < (members || []).length; i++) {
        const m = members[i];
        if (!m || m.spawning || m.x == null || m.y == null) continue;
        list.push(m);
    }
    if (list.length >= 4) {
        if (list.length !== 4) return false;
        let minX = 49;
        let minY = 49;
        let maxX = 0;
        let maxY = 0;
        const seen = Object.create(null);
        for (let i = 0; i < 4; i++) {
            const m = list[i];
            if (m.x <= 0 || m.x >= 49 || m.y <= 0 || m.y >= 49) return false;
            const key = m.x + ',' + m.y;
            if (seen[key]) return false;
            seen[key] = 1;
            if (m.x < minX) minX = m.x;
            if (m.y < minY) minY = m.y;
            if (m.x > maxX) maxX = m.x;
            if (m.y > maxY) maxY = m.y;
        }
        if (maxX === minX + 1 && maxY === minY + 1) return true;
        // One tile off a square is still a quad: every pair within 2, and
        // the four tiles touch. A split pair across the labs is not.
        let span = 0;
        for (let i = 0; i < 4; i++) {
            for (let j = i + 1; j < 4; j++) {
                const d = chebyshev(list[i], list[j]);
                if (d > span) span = d;
            }
        }
        if (span > 2) return false;
        const touch = {0: 1};
        const stack = [0];
        let n = 1;
        while (stack.length) {
            const i = stack.pop();
            for (let j = 0; j < 4; j++) {
                if (touch[j]) continue;
                if (chebyshev(list[i], list[j]) > 1) continue;
                touch[j] = 1;
                n++;
                stack.push(j);
            }
        }
        return n === 4;
    }
    return weaponsBesideHealer(list);
}

// 2×2 footprint plus a one-tile margin. Roads are allowed but cost more
// than open ground. A blocked margin tile rejects the anchor.
function footprintCost(x, y, w, h, blocked, roads) {
    let cost = 0;
    for (let dy = -1; dy <= h; dy++) {
        for (let dx = -1; dx <= w; dx++) {
            const px = x + dx;
            const py = y + dy;
            if (px < 1 || py < 1 || px > 48 || py > 48) return null;
            if (blocked && blocked(px, py)) return null;
            if (roads && roads[px + ',' + py]) cost += 5;
        }
    }
    return cost;
}

function pickFootprint(origin, width, height, blocked, roads) {
    const ox = origin && origin.x || 0;
    const oy = origin && origin.y || 0;
    let best = null;
    let bestScore = Infinity;
    for (let r = 0; r <= 8; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (r && Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                const x = ox + dx;
                const y = oy + dy;
                const cost = footprintCost(x, y, width, height, blocked, roads);
                if (cost == null) continue;
                const score = cost * 20 + r;
                if (score < bestScore) {
                    bestScore = score;
                    best = {x: x, y: y};
                }
            }
        }
        if (best && bestScore < 8) break;
    }
    return best;
}

// One step toward the shape. Duos close on their partner. Quads step
// toward the nearest clear 2×2. A foreign tile is stepped around.
function approachStep(positions, members, blocked, hold) {
    const list = [];
    for (let i = 0; i < (members || []).length; i++) {
        const m = members[i];
        if (!m || !m.name || !positions[m.name]) continue;
        const p = positions[m.name];
        list.push({name: m.name, weapon: !!m.weapon, healer: !!m.healer, x: p.x, y: p.y});
    }
    if (shapeReady(list)) return {positions: positions, ready: true, shoved: null};
    const goals = Object.create(null);
    const state = hold || {};
    if (list.length >= 4) {
        if (!state.anchor || state.stuck >= 15) {
            let sx = 0;
            let sy = 0;
            for (let i = 0; i < list.length; i++) {
                sx += list[i].x;
                sy += list[i].y;
            }
            state.anchor = pickFootprint(
                {x: Math.round(sx / list.length), y: Math.round(sy / list.length)},
                1, 1, blocked, null
            ) || {x: list[0].x, y: list[0].y};
            state.stuck = 0;
            state.best = Infinity;
            const corners = [
                {x: state.anchor.x, y: state.anchor.y},
                {x: state.anchor.x + 1, y: state.anchor.y},
                {x: state.anchor.x, y: state.anchor.y + 1},
                {x: state.anchor.x + 1, y: state.anchor.y + 1}
            ];
            const names = [];
            for (let i = 0; i < list.length; i++) names.push(list[i].name);
            names.sort();
            state.goals = Object.create(null);
            for (let i = 0; i < names.length && i < corners.length; i++) {
                state.goals[names[i]] = {x: corners[i].x, y: corners[i].y, range: 0};
            }
        }
        let sum = 0;
        for (let i = 0; i < list.length; i++) {
            const g = state.goals[list[i].name];
            if (!g) continue;
            sum += Math.max(Math.abs(list[i].x - g.x), Math.abs(list[i].y - g.y));
            goals[list[i].name] = g;
        }
        if (sum < state.best) {
            state.best = sum;
            state.stuck = 0;
        } else state.stuck++;
    } else {
        for (let i = 0; i < list.length; i++) {
            const me = list[i];
            let partner = null;
            let best = Infinity;
            for (let j = 0; j < list.length; j++) {
                if (i === j) continue;
                const other = list[j];
                if (me.weapon && other.weapon) continue;
                if (!me.weapon && !other.weapon) continue;
                const d = Math.max(Math.abs(me.x - other.x), Math.abs(me.y - other.y));
                if (d < best) {
                    best = d;
                    partner = other;
                }
            }
            if (!partner) continue;
            goals[me.name] = {x: partner.x, y: partner.y, range: 1};
        }
    }
    const names = Object.keys(goals);
    const occ = Object.create(null);
    for (let i = 0; i < names.length; i++) {
        const p = positions[names[i]];
        occ[p.x + ',' + p.y] = names[i];
    }
    const next = Object.create(null);
    let shoved = null;
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        const p = positions[name];
        const goal = goals[name];
        const dist = Math.max(Math.abs(goal.x - p.x), Math.abs(goal.y - p.y));
        if (dist <= goal.range) {
            next[name] = {x: p.x, y: p.y};
            continue;
        }
        const dx = Math.sign(goal.x - p.x);
        const dy = Math.sign(goal.y - p.y);
        const tries = [{dx: dx, dy: dy}, {dx: dx, dy: 0}, {dx: 0, dy: dy}, {dx: dy, dy: dx}];
        let moved = null;
        for (let t = 0; t < tries.length; t++) {
            const step = tries[t];
            if (!step.dx && !step.dy) continue;
            const nx = p.x + step.dx;
            const ny = p.y + step.dy;
            if (blocked && blocked(nx, ny, name)) {
                shoved = shoved || name;
                continue;
            }
            const k = nx + ',' + ny;
            if (occ[k] && occ[k] !== name) continue;
            moved = {x: nx, y: ny};
            delete occ[p.x + ',' + p.y];
            occ[k] = name;
            break;
        }
        next[name] = moved || {x: p.x, y: p.y};
    }
    for (let i = 0; i < names.length; i++) {
        if (!next[names[i]]) next[names[i]] = positions[names[i]];
    }
    return {positions: next, ready: false, shoved: shoved};
}

function inFormation(slots, positions) {
    const list = slots || [];
    if (!list.length) return false;
    const pos = positions || {};
    for (let i = 0; i < list.length; i++) {
        const slot = list[i];
        const at = pos[slot.name];
        if (!at || at.x !== slot.x || at.y !== slot.y) return false;
    }
    return true;
}

// One chebyshev step toward the slot. A squadmate standing on it swaps.
// A foreign block is reported so the caller can shove them off.
function formStep(positions, slots, blocked) {
    const slotOf = Object.create(null);
    const list = slots || [];
    for (let i = 0; i < list.length; i++) slotOf[list[i].name] = list[i];
    const names = Object.keys(slotOf);
    const occ = Object.create(null);
    for (let i = 0; i < names.length; i++) {
        const p = positions[names[i]];
        if (p) occ[p.x + ',' + p.y] = names[i];
    }
    const next = Object.create(null);
    let shoved = null;
    for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (next[name]) continue;
        const p = positions[name];
        const goal = slotOf[name];
        if (!p || !goal) continue;
        if (p.x === goal.x && p.y === goal.y) {
            next[name] = {x: p.x, y: p.y};
            continue;
        }
        const key = goal.x + ',' + goal.y;
        const blocker = occ[key];
        if (blocker && blocker !== name && !next[blocker]) {
            const bGoal = slotOf[blocker];
            const onOwn = bGoal && positions[blocker] && positions[blocker].x === bGoal.x && positions[blocker].y === bGoal.y;
            const adjacent = Math.max(Math.abs(goal.x - p.x), Math.abs(goal.y - p.y)) === 1;
            const goalOpen = !(blocked && blocked(goal.x, goal.y));
            const homeOpen = !(blocked && blocked(p.x, p.y));
            if (!onOwn && adjacent && goalOpen && homeOpen) {
                next[name] = {x: goal.x, y: goal.y};
                next[blocker] = {x: p.x, y: p.y};
                shoved = blocker;
                continue;
            }
        }
        const dx = Math.sign(goal.x - p.x);
        const dy = Math.sign(goal.y - p.y);
        const tries = [{dx: dx, dy: dy}, {dx: dx, dy: 0}, {dx: 0, dy: dy}, {dx: dy, dy: dx}];
        let moved = null;
        for (let t = 0; t < tries.length; t++) {
            const step = tries[t];
            if (!step.dx && !step.dy) continue;
            const nx = p.x + step.dx;
            const ny = p.y + step.dy;
            if (blocked && blocked(nx, ny)) continue;
            const k = nx + ',' + ny;
            if (occ[k] && occ[k] !== name) continue;
            moved = {x: nx, y: ny};
            delete occ[p.x + ',' + p.y];
            occ[k] = name;
            break;
        }
        if (!moved && blocked && blocked(goal.x, goal.y)) shoved = shoved || name;
        next[name] = moved || {x: p.x, y: p.y};
    }
    return {positions: next, shoved: shoved};
}

// Game.map.findRoute steps, indexed by the room they leave. Every member
// reads the same table, so the leader and the followers share one exit.
function quadExitTile(dir) {
    if (dir === 1) return {x: 25, y: 0};
    if (dir === 5) return {x: 25, y: 49};
    if (dir === 3) return {x: 49, y: 25};
    if (dir === 7) return {x: 0, y: 25};
    return null;
}

function indexQuadRoute(origin, route) {
    const steps = {};
    if (!origin || !route || !route.length || typeof route === 'number') return steps;
    let from = origin;
    for (let i = 0; i < route.length; i++) {
        const step = route[i];
        if (!step || step.exit == null || !step.room) break;
        const tile = quadExitTile(step.exit);
        if (!tile) break;
        steps[from] = {dir: step.exit, next: step.room, x: tile.x, y: tile.y};
        from = step.room;
    }
    return steps;
}

// After the hop: leave the exit tile, then get off its column and at least
// 3 inland. 0 means the tile is clear to re-form.
function inlandOffDoor(x, y, entryDir, column) {
    let depth = 0;
    let inland = entryDir;
    let along = x;
    if (entryDir === 1) { depth = 49 - y; along = x; }
    else if (entryDir === 5) { depth = y; along = x; }
    else if (entryDir === 3) { depth = x; along = y; }
    else if (entryDir === 7) { depth = 49 - x; along = y; }
    else return 0;
    const off = column == null ? 2 : Math.abs(along - column);
    if (depth <= 0) return inland;
    if (off < 2) {
        const vertical = entryDir === 1 || entryDir === 5;
        if (vertical) return along < 40 ? 3 : 7;
        return along < 40 ? 5 : 1;
    }
    if (depth < 3) return inland;
    return 0;
}

// A 2×2 that is still open after N ticks travels in file instead.
function quadTravelMode(age, inShape) {
    if (inShape) return 'pack';
    if (age >= 15) return 'file';
    return 'pack';
}

// Inside the target, only a retreat steps back through the exit.
function mayLeaveTarget(inTarget, retreating) {
    if (!inTarget) return true;
    return !!retreating;
}

// Every living body is in this room. A split squad has not finished landing.
function allInRoom(members, roomName) {
    const list = members || [];
    if (!list.length || !roomName) return false;
    for (let i = 0; i < list.length; i++) {
        const body = list[i];
        const pos = body && (body.pos || body);
        const name = pos && (pos.roomName || pos.room);
        if (name !== roomName) return false;
    }
    return true;
}

// One step that reduces distance to the shared exit. 0 means already there.
function stepTowardExit(from, exit) {
    if (!from || !exit) return 0;
    const dx = exit.x - from.x;
    const dy = exit.y - from.y;
    if (!dx && !dy) return 0;
    if (Math.abs(dy) >= Math.abs(dx)) return dy < 0 ? 1 : 5;
    return dx > 0 ? 3 : 7;
}

function dirFromDelta(dx, dy) {
    if (!dx && dy < 0) return 1;
    if (dx > 0 && dy < 0) return 2;
    if (dx > 0 && !dy) return 3;
    if (dx > 0 && dy > 0) return 4;
    if (!dx && dy > 0) return 5;
    if (dx < 0 && dy > 0) return 6;
    if (dx < 0 && !dy) return 7;
    if (dx < 0 && dy < 0) return 8;
    return 0;
}

// Next tile of a real path. A structure, wall, or stationary creep is not a step.
// No path means no direction: straight toward the exit walks into labs.
function homeExitStep(pos, exit, path, blocks) {
    if (!pos || !path || !path.length) return null;
    const next = path[0];
    if (!next) return null;
    const dx = next.x - pos.x;
    const dy = next.y - pos.y;
    if (!dx && !dy) return null;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return null;
    const list = blocks || [];
    for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (!b || b.x !== next.x || b.y !== next.y) continue;
        if (b.kind === 'creep' && b.moving) continue;
        return null;
    }
    const dir = dirFromDelta(dx, dy);
    if (!dir) return null;
    return {dir: dir, x: next.x, y: next.y, exitX: exit && exit.x, exitY: exit && exit.y};
}

// File at home: every body is going to the shared exit, not the gather tile.
function fileHomeTargets(members, exit, filing) {
    const out = {};
    const list = members || [];
    if (!filing || !exit) return out;
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || !m.name) continue;
        out[m.name] = {x: exit.x, y: exit.y};
    }
    return out;
}

// Gather and formation may move first. The last step is the path's next open
// tile, never a fixed direction into whatever sits north of the body.
function sealHomeMoves(prior, state) {
    const moves = (prior || []).slice();
    const s = state || {};
    if (!s.committed || !s.allHome) return moves;
    const step = homeExitStep(s.pos, s.exit, s.path, s.blocks);
    if (!step) return moves;
    moves.push({
        path: 'homeExit',
        dir: step.dir,
        x: step.x,
        y: step.y,
        rc: s.fatigue ? -11 : 0,
        fat: s.fatigue || 0,
    });
    return moves;
}

// A raw direction is allowed only onto an open tile. A wall, a blocking
// structure, or a creep that still has fatigue is not open.
function rawDirOpen(blocks) {
    const list = blocks || [];
    for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (!b) continue;
        if (b.kind === 'creep' && b.moving) continue;
        if (b.kind === 'road' || b.kind === 'container') continue;
        if (b.kind === 'rampart' && b.open) continue;
        if (b.kind === 'plain' || b.kind === 'swamp') continue;
        return false;
    }
    return true;
}

const STEP_OBSTACLE_TYPES = {
    spawn: 1, extension: 1, link: 1, constructedWall: 1, storage: 1, tower: 1,
    observer: 1, powerSpawn: 1, powerBank: 1, lab: 1, terminal: 1, nuker: 1,
    factory: 1, invaderCore: 1, extractor: 1,
};

function stepStructureBlocked(structure) {
    if (!structure) return false;
    const type = structure.structureType || structure.type;
    if (!type) return false;
    if (type === 'wall' || type === 'constructedWall') return true;
    if (type === 'rampart') {
        if (structure.my || structure.isPublic) return false;
        if (structure.hostile === false) return false;
        return true;
    }
    return !!STEP_OBSTACLE_TYPES[type];
}

// One "can this step happen?" check for every squad move. Blocked by a
// terrain wall, an obstacle structure / hostile rampart, or a creep that
// is not leaving this tick. Swaps and leaving occupants are open.
function squadStepBlocked(view) {
    const v = view || {};
    if (!v.dir) return {blocked: false, reason: 'hold', by: ''};
    if (v.outOfBounds) return {blocked: true, reason: 'edge', by: 'terrain'};
    if (v.terrainBlocked) return {blocked: true, reason: 'wall', by: 'terrain'};
    if (v.structureBlocked) {
        return {blocked: true, reason: 'structure', by: 'structure', structure: v.structure || null};
    }
    if (v.occupant && !v.occupantLeaving && !v.swap) {
        return {blocked: true, reason: 'creep', by: 'creep', occupant: v.occupant};
    }
    return {blocked: false, reason: '', by: ''};
}

// Another walkable step toward the same target when the intended step is
// blocked. Strictly closer in Chebyshev, or equal Chebyshev with no worse
// Euclidean (a side step around a corner). 0 means explicit hold.
function fallbackSquadStep(view) {
    const v = view || {};
    if (!v.dir || !v.target || v.target.x == null || v.target.y == null) return 0;
    const x = v.x || 0;
    const y = v.y || 0;
    const nowD = Math.max(Math.abs(v.target.x - x), Math.abs(v.target.y - y));
    if (!nowD) return 0;
    const nowSq = (v.target.x - x) * (v.target.x - x) + (v.target.y - y) * (v.target.y - y);
    const dxs = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const dys = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    let best = 0;
    let bestD = 0;
    let bestSq = 0;
    let bestTurn = 0;
    for (let dir = 1; dir <= 8; dir++) {
        const nx = x + dxs[dir];
        const ny = y + dys[dir];
        if (v.isBlocked && v.isBlocked(dir, nx, ny)) continue;
        const d = Math.max(Math.abs(v.target.x - nx), Math.abs(v.target.y - ny));
        const sq = (v.target.x - nx) * (v.target.x - nx) + (v.target.y - ny) * (v.target.y - ny);
        if (d > nowD) continue;
        if (d === nowD && sq > nowSq) continue;
        const turn = Math.abs(dxs[dir] - dxs[v.dir]) + Math.abs(dys[dir] - dys[v.dir]);
        if (!best || d < bestD || (d === bestD && (sq < bestSq || (sq === bestSq && turn < bestTurn)))) {
            best = dir;
            bestD = d;
            bestSq = sq;
            bestTurn = turn;
        }
    }
    return best;
}

// Bodies already across stop waiting on a straggler after this many ticks.
function splitWaitDone(age, bound) {
    const n = bound > 0 ? bound : 40;
    return age >= n;
}

// A 2×2 cannot use a one-tile exit. Width under 2 travels in file.
function chokeNeedsFile(width) {
    return width > 0 && width < 2;
}

function posChanged(prev, now) {
    if (!prev || !now) return false;
    return prev.x !== now.x || prev.y !== now.y || prev.room !== now.room;
}

// Boosts are still owed. The squad must not claim this body's move yet.
// A finished required set (or an optional that was given up) does not
// keep waveOpen — leftover requested XZH2O on a body that already
// boosted it, or on a healer with no WORK, froze r11 at the labs.
function boostsPending(mem) {
    if (!mem || mem.boostAttempt) return false;
    if (require('module.boostClaim').boostStillOpen(mem)) return true;
    if (mem.neededBoosts && !(mem.hasBoosted && mem.hasBoosted.length)) return true;
    return false;
}

// Sealed into the wave. The post-boost pad step stops here, not at grouping.
// Dojo SB-24 (dirty labs): four boosting bodies filled every tile beside
// the labs while the labTech carrying the fill stood one step away, and
// nobody moved for 385+ ticks. A loaded labTech within 2 tiles of this body
// that is not yet beside the lab (but is close to it) needs the stand.
// me, lab: {x, y}; techs: [{x, y, loaded}]. Pure so a harness can test it.
function labTechNeedsStand(me, lab, techs) {
    if (!me || !lab || !techs) return false;
    const cheb = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    for (let i = 0; i < techs.length; i++) {
        const t = techs[i];
        if (!t || !t.loaded) continue;
        const dLab = cheb(t, lab);
        if (dLab <= 1 || dLab > 4) continue;
        if (cheb(t, me) <= 2) return true;
    }
    return false;
}

function squadCommitted(mem) {
    if (!mem) return false;
    return !!(mem.initialFormUp || (mem.misc && mem.misc.sealed));
}

// A squad body whose boosts are done. Until then the lab walk is the move.
function waveBoostOpen(mems) {
    const list = mems || [];
    for (let i = 0; i < list.length; i++) if (boostsPending(list[i])) return true;
    return false;
}

// The engine does not write a move (or cancel one) while a body already has
// this tick's intent, a mate is still boosting, or waitFor is still filling.
// r18: vacate/boost shibMove plus assemble file:move was
// "creep:move (inside) | creep:shibMove | file:move"; a hold cancelOrder
// then stuck those bodies 90-200 ticks (s1/s2/s7/s9/default). A committed
// remnant below waitFor still needs the engine.
function engineIssueBlocked(view) {
    const v = view || {};
    if (v.waveOpen) return true;
    if (!v.committed && (v.waitFor || 0) > 1 && (v.live || 0) < v.waitFor) return true;
    if (v.movedTick && v.now && v.movedTick === v.now) return true;
    return false;
}

// A creep that has not left the tile yet blocks a lab stand. One that
// already issued a move this tick is stepping off and does not.
// Engine rule (movement.checkObstacleAtXY): a creep cannot step onto its own
// player's construction site for an obstacle structure (extension, lab, ...).
// A lab stand on such a site is unreachable; the body re-picks it forever.
// A big squad body spawns onto an apron crowded by economy creeps. When its
// position has not changed for SPAWN_JAM_TICKS ticks next to its own spawn it
// asks the neighbours to step off (pathTraffic.vacatePos). Pure counter so the
// rule is testable: returns the number of consecutive ticks on one tile.
const SPAWN_JAM_TICKS = 3;
function trackJam(mem, x, y, roomName, tick) {
    if (!mem) return 0;
    const j = mem._jam;
    if (j && j.x === x && j.y === y && j.r === roomName && j.t === tick - 1) {
        j.n += 1;
        j.t = tick;
    } else if (j && j.x === x && j.y === y && j.r === roomName && j.t === tick) {
        // same tick twice (role run twice): keep the count
    } else {
        mem._jam = {x: x, y: y, r: roomName, t: tick, n: 0};
    }
    return mem._jam.n;
}
function jamDue(count) {
    return count >= SPAWN_JAM_TICKS;
}

const STAND_OBSTACLE_SITES = ['spawn', 'extension', 'link', 'storage', 'tower', 'observer',
    'powerSpawn', 'extractor', 'lab', 'terminal', 'nuker', 'factory', 'constructedWall'];
function siteBlocksStand(site) {
    if (!site || !site.my) return false;
    const types = typeof OBSTACLE_OBJECT_TYPES !== 'undefined' && OBSTACLE_OBJECT_TYPES
        ? OBSTACLE_OBJECT_TYPES : STAND_OBSTACLE_SITES;
    return types.indexOf(site.structureType) >= 0;
}

function creepBlocksStand(body, selfId) {
    if (!body || body.id === selfId) return false;
    if ((body.fatigue || 0) > 0) return true;
    if (body._movedThisTick) return false;
    return true;
}

// Keep a leader that is done boosting. Re-picking the alphabetical name
// every bind put a still-boosting body in charge, and that body returns
// before the engine runs.
function pickWaveLeader(rows) {
    const list = rows || [];
    if (!list.length) return '';
    let current = null;
    let free = null;
    let freeAttack = null;
    let melee = false;
    for (let i = 0; i < list.length; i++) {
        const row = list[i];
        if (!row) continue;
        if (row.melee) melee = true;
        if (row.leader && !current) current = row;
        if (!row.pending && !free) free = row;
        if (!row.pending && row.attack && !freeAttack) freeAttack = row;
    }
    if (current && !current.pending) return current.name;
    if (melee && freeAttack) return freeAttack.name;
    if (free) return free.name;
    if (current) return current.name;
    return list[0].name || '';
}

function squadOwnsBody(mem, mates) {
    if (!mem || boostsPending(mem)) return false;
    if (waveBoostOpen(mates)) return false;
    if (squadCommitted(mem)) return true;
    if (mem.grouped || mem.leader) return true;
    if (mem.sq && mem.sq.phase) return true;
    return false;
}

function sameTile(p, q) {
    return !!(p && q && p.x === q.x && p.y === q.y && p.room === q.room);
}

// Two full A-B-A-B cycles with the body stuck on those two tiles.
// One rotate inside a 2×2 whose centroid is still moving is not this.
function oscillateFault(ends, view) {
    if (!ends || ends.length < 4) return '';
    const w = ends.slice(ends.length - 4);
    if (!sameTile(w[0], w[2]) || !sameTile(w[1], w[3]) || sameTile(w[0], w[1])) return '';
    if (view && view.formed && view.centroidMoved) return '';
    const cx = (w[0].x + w[1].x + w[2].x + w[3].x) / 4;
    const cy = (w[0].y + w[1].y + w[2].y + w[3].y) / 4;
    const start = (w[0].x + w[1].x) / 2;
    const startY = (w[0].y + w[1].y) / 2;
    if (Math.abs(cx - start) > 0.5 || Math.abs(cy - startY) > 0.5) return '';
    return 'oscillate';
}

// A tile the creep can stand on next to the lab. The lab tile itself is not one.
function labStand(lab, from, blocked, range) {
    if (!lab) return null;
    const max = range > 0 ? range : 1;
    const origin = from || lab;
    let best = null;
    let bestD = 99;
    for (let dx = -max; dx <= max; dx++) {
        for (let dy = -max; dy <= max; dy++) {
            const dist = Math.max(Math.abs(dx), Math.abs(dy));
            if (dist < 1 || dist > max) continue;
            const x = lab.x + dx;
            const y = lab.y + dy;
            if (x < 1 || y < 1 || x > 48 || y > 48) continue;
            const d = Math.max(Math.abs(x - origin.x), Math.abs(y - origin.y));
            // A tile no closer than the best so far cannot win, so skip its
            // (look-heavy) blocked test. Same pick, far fewer room looks.
            if (d >= bestD) continue;
            if (blocked && blocked(x, y)) continue;
            bestD = d;
            best = {x: x, y: y};
        }
    }
    return best;
}

// Stand is range 1. Wait at range 2 (off the stand and its approach) until
// the lab is ready, then step on. Pure so a harness can check the park.
function boostParkRange(ready) {
    return ready ? 1 : 2;
}

// Finished bodies wait this far from every lab. The wait pad is
// boostParkRange(false); one step beyond that is off the ring.
function boostClearRange() {
    return boostParkRange(false) + 1;
}

// On a lab stand (range 1) or the Chebyshev-2 wait ring. Finished
// bodies camping here pin later boosts (dojo SB-24 r15/r16).
function onBoostPad(range) {
    return range > 0 && range <= boostParkRange(false);
}

// Nearest walkable tile at least boostClearRange from every lab.
function labClearTile(from, labs, blocked) {
    if (!from || !labs || !labs.length) return null;
    const min = boostClearRange();
    for (let r = 1; r <= 6; r++) {
        let best = null;
        let bestD = 99;
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                const dist = Math.max(Math.abs(dx), Math.abs(dy));
                if (dist !== r) continue;
                const x = from.x + dx;
                const y = from.y + dy;
                if (x < 1 || y < 1 || x > 48 || y > 48) continue;
                let close = false;
                for (let i = 0; i < labs.length; i++) {
                    const p = labs[i];
                    if (!p) continue;
                    if (Math.max(Math.abs(p.x - x), Math.abs(p.y - y)) < min) {
                        close = true;
                        break;
                    }
                }
                if (close) continue;
                if (blocked && blocked(x, y)) continue;
                if (dist < bestD) {
                    bestD = dist;
                    best = {x: x, y: y};
                }
            }
        }
        if (best) return best;
    }
    return null;
}

// Chebyshev-2 pad around a lab, nearest to the creep so one step clears the pad.
function labPad(lab, from, blocked) {
    if (!lab || !from) return null;
    let best = null;
    let bestD = 99;
    for (let dx = -2; dx <= 2; dx++) {
        for (let dy = -2; dy <= 2; dy++) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== 2) continue;
            const x = lab.x + dx;
            const y = lab.y + dy;
            if (x < 1 || y < 1 || x > 48 || y > 48) continue;
            if (blocked && blocked(x, y)) continue;
            const d = Math.max(Math.abs(x - from.x), Math.abs(y - from.y));
            if (d < bestD) {
                bestD = d;
                best = {x: x, y: y};
            }
        }
    }
    return best;
}

// Low-tower release: the wave is released only when at least waitFor bodies
// are alive and every one is within maxRange of the muster pad. A null range
// (spawning, or no pad) is not ready.
function musterReleaseReady(waitFor, ranges, maxRange) {
    const need = waitFor > 1 ? waitFor : 1;
    const list = ranges || [];
    if (list.length < need) return false;
    const max = maxRange >= 0 ? maxRange : 2;
    for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (r == null || r > max) return false;
    }
    return true;
}

// Range at which low-tower bodies hold on the muster pad. Range 2 around
// an open pad holds four bodies without squeezing onto the pad tile.
function musterHoldRange() {
    return 2;
}

// Split live wave bodies into the waitFor that stay and the extras. Lowest
// name first so every body picks the same set this tick. No waitFor keeps all.
function splitWave(mates, waitFor) {
    const list = (mates || []).filter(Boolean).slice().sort((a, b) => {
        const an = a.name || '';
        const bn = b.name || '';
        return an < bn ? -1 : an > bn ? 1 : 0;
    });
    const cap = waitFor > 1 ? waitFor : list.length;
    return {keep: list.slice(0, cap), extras: list.slice(cap)};
}

// Mark every mate released/committed in the same tick. The top-level
// lowTowerReleased latch survives misc clearing, so a dead mate or a
// cleared sealed flag never reopens the muster for a survivor.
function markWaveReleased(mates) {
    const list = mates || [];
    let marked = 0;
    for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c) continue;
        const mem = c.memory && typeof c.memory === 'object' ? c.memory : c;
        if (!mem || typeof mem !== 'object') continue;
        if (!mem.misc) mem.misc = {};
        mem.misc.sealed = true;
        mem.misc.lowTowerReleased = true;
        mem.initialFormUp = true;
        mem.lowTowerReleased = true;
        marked++;
    }
    return marked;
}

function tileStructuresBlocked(structures) {
    const list = structures || [];
    for (let i = 0; i < list.length; i++) {
        if (stepStructureBlocked(list[i])) return true;
    }
    return false;
}

// The one footprint rule: a 2x2 is clear only when every tile passes
// the same blocked test (terrain wall, obstacle structure, hostile
// rampart, or a creep that is not leaving, via the caller's callback).
function quadFootprintClear(ax, ay, blocked) {
    if (typeof blocked !== 'function') return true;
    for (let dy = 0; dy <= 1; dy++) {
        for (let dx = 0; dx <= 1; dx++) {
            if (blocked(ax + dx, ay + dy)) return false;
        }
    }
    return true;
}

function entryLaneTiles(dir, along, depth) {
    const d = depth > 0 ? depth : 3;
    const near = [];
    const far = [];
    if (dir === 1 || dir === 5) {
        const cols = [along, along + 1];
        for (let i = 0; i < cols.length; i++) {
            if (dir === 1) {
                near.push({x: cols[i], y: 0});
                near.push({x: cols[i], y: 1});
                far.push({x: cols[i], y: 49});
                for (let k = 1; k < d; k++) far.push({x: cols[i], y: 49 - k});
            } else {
                near.push({x: cols[i], y: 49});
                near.push({x: cols[i], y: 48});
                far.push({x: cols[i], y: 0});
                for (let k = 1; k < d; k++) far.push({x: cols[i], y: k});
            }
        }
    } else if (dir === 3 || dir === 7) {
        const rows = [along, along + 1];
        for (let i = 0; i < rows.length; i++) {
            if (dir === 3) {
                near.push({x: 49, y: rows[i]});
                near.push({x: 48, y: rows[i]});
                far.push({x: 0, y: rows[i]});
                for (let k = 1; k < d; k++) far.push({x: k, y: rows[i]});
            } else {
                near.push({x: 0, y: rows[i]});
                near.push({x: 1, y: rows[i]});
                far.push({x: 49, y: rows[i]});
                for (let k = 1; k < d; k++) far.push({x: 49 - k, y: rows[i]});
            }
        }
    }
    return {near: near, far: far};
}

function entryLaneClear(dir, along, blockedNear, blockedFar, depth) {
    if (!dir || along == null) return false;
    const lane = entryLaneTiles(dir, along, depth);
    if (blockedNear) {
        for (let i = 0; i < lane.near.length; i++) {
            if (blockedNear(lane.near[i].x, lane.near[i].y)) return false;
        }
    }
    if (blockedFar) {
        for (let i = 0; i < lane.far.length; i++) {
            if (blockedFar(lane.far[i].x, lane.far[i].y)) return false;
        }
    }
    return true;
}

function laneBlockedTiles(dir, along, blockedNear, blockedFar, depth) {
    const out = [];
    if (!dir || along == null) return out;
    const lane = entryLaneTiles(dir, along, depth);
    if (blockedNear) {
        for (let i = 0; i < lane.near.length; i++) {
            const t = lane.near[i];
            if (blockedNear(t.x, t.y)) out.push({x: t.x, y: t.y, side: 'near'});
        }
    }
    if (blockedFar) {
        for (let i = 0; i < lane.far.length; i++) {
            const t = lane.far[i];
            if (blockedFar(t.x, t.y)) out.push({x: t.x, y: t.y, side: 'far'});
        }
    }
    return out;
}

function pickEntryLane(dir, prefer, blockedNear, blockedFar, depth) {
    if (!dir) return null;
    const aim = prefer != null ? prefer : 25;
    let best = null;
    let bestD = 1e9;
    for (let along = 0; along <= 48; along++) {
        if (!entryLaneClear(dir, along, blockedNear, blockedFar, depth)) continue;
        const d = Math.abs(along + 0.5 - aim);
        if (d < bestD) {
            bestD = d;
            best = along;
        }
    }
    return best;
}

// Pure pad picker for low-tower muster. Spiral from origin; strictest
// level first: full 3x3 open, far from spawns and labs. Relaxes only
// when no strict pad exists in range. blocked/spawnDist/labDist are
// supplied by the caller (creeps ignored by the caller).
function pickLowTowerPad(origin, blocked, spawnDist, labDist) {
    if (!origin || typeof blocked !== 'function') return null;
    const ox = origin.x || 0;
    const oy = origin.y || 0;
    const sd = typeof spawnDist === 'function' ? spawnDist : function () { return 99; };
    const ld = typeof labDist === 'function' ? labDist : function () { return 99; };
    const open3x3 = function (x, y) {
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (blocked(x + dx, y + dy)) return false;
            }
        }
        return true;
    };
    const ringWalkable = function (x, y) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
                if (!blocked(x + dx, y + dy)) n++;
            }
        }
        return n;
    };
    const levels = [
        {spawn: 5, lab: 4, open: true, minRing: 9, maxR: 14},
        {spawn: 4, lab: 3, open: true, minRing: 9, maxR: 14},
        {spawn: 3, lab: 2, open: true, minRing: 9, maxR: 16},
        {spawn: 3, lab: 0, open: false, minRing: 4, maxR: 16},
    ];
    for (let li = 0; li < levels.length; li++) {
        const level = levels[li];
        for (let r = 0; r <= level.maxR; r++) {
            for (let dx = -r; dx <= r; dx++) {
                for (let dy = -r; dy <= r; dy++) {
                    if (r && Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                    const x = ox + dx;
                    const y = oy + dy;
                    if (sd(x, y) < level.spawn) continue;
                    if (ld(x, y) < level.lab) continue;
                    if (!quadFootprintClear(x, y, blocked)) continue;
                    if (level.open) {
                        if (!open3x3(x, y)) continue;
                    } else if (ringWalkable(x, y) < level.minRing) {
                        continue;
                    }
                    return {x: x, y: y};
                }
            }
        }
    }
    return null;
}

// A dropped later=1 call is not the move that stuck.
function winningMove(later) {
    return !later;
}

// Stay in retreat while still in the target, and for a short latch after leaving.
// remnantHome means the remnant was overmatched and sent home: keep the latch
// so they cannot bounce retreat/enter on the dest exit tile.
function retreatLatch(retreating, inDest, outAge, recovered, remnantHome) {
    if (remnantHome) return true;
    if (!retreating) return false;
    if (inDest) return true;
    if (outAge < 30) return true;
    return !recovered;
}

// Incoming (live towers with energy + hostile creeps) beats remnant heal.
function remnantOvermatched(incoming, heal) {
    return (incoming || 0) > (heal || 0);
}

// A remnant goes home only when overmatched. In dest with towers down /
// empty and no defender dump above heal, they stay and chip.
function survivorRecycle(live, inHome, inDest, overmatched) {
    if (!(live > 0 && live < 4 && !inHome)) return false;
    return !!overmatched;
}

// Depleted quad: overmatched remnants go home. A waitFor:2 leftover whose
// partner already left the wave must not idle in a transit room waiting
// for a body that will never arrive (lowtower-1-def split remnant).
function remnantGoesHome(wait, committedSize, live, inHome, inDest, overmatched) {
    if (inHome) return false;
    const size = committedSize > 0 ? committedSize : wait;
    if (!(wait > 2) && !(size > 2 && wait > 1)) return false;
    if (survivorRecycle(live, false, inDest, overmatched)) return true;
    return size > 2 && wait > 1 && live < wait && live <= 2 && !inDest;
}

// Bounded low-tower transit recovery. Pure so siegeLowTower (the single
// authoritative decision shared by squadEngine and role.longbowSquad) and
// harnesses can use the same thresholds. A fatigue wait is progress, not
// a stall: a heavy quad legitimately sits still while fatigue drains.
const TRANSIT_STILL_BOUND = 25;
const TRANSIT_SPLIT_BOUND = 60;
const TRANSIT_MAX_BOUND = 300;
// A held quad whose next step stays blocked (and is not being chipped) this
// long is released into recovery. Shorter than the still bound on purpose:
// bodies that wobble in place do not trip the still clock.
const TRANSIT_BLOCKED_BOUND = 15;

function transitRoomOf(m) {
    if (!m) return '';
    if (m.pos && m.pos.roomName) return m.pos.roomName;
    return m.room || '';
}

function transitProgressKey(members) {
    const parts = [];
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m) continue;
        const x = m.pos ? m.pos.x : m.x;
        const y = m.pos ? m.pos.y : m.y;
        parts.push(transitRoomOf(m) + ':' + x + ',' + y);
    }
    parts.sort();
    return parts.join('|');
}

function transitSplit(members) {
    const rooms = Object.create(null);
    let n = 0;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const room = transitRoomOf(list[i]);
        if (!room || rooms[room]) continue;
        rooms[room] = 1;
        n++;
    }
    return n > 1;
}

function transitAllFatigued(members) {
    let seen = false;
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || typeof m.fatigue !== 'number') continue;
        seen = true;
        if (!(m.fatigue > 0)) return false;
    }
    return seen;
}

function movementRecovery(view) {
    const v = view || {};
    if (!v.held) return {mode: 'normal', reason: 'not-held'};
    if (v.allFatigued) return {mode: 'transit', reason: 'fatigue-wait'};
    if ((v.blockedTicks || 0) >= TRANSIT_BLOCKED_BOUND) return {mode: 'recover', reason: 'blocked'};
    if ((v.stillTicks || 0) >= TRANSIT_STILL_BOUND) return {mode: 'recover', reason: 'still'};
    if ((v.splitTicks || 0) >= TRANSIT_SPLIT_BOUND) return {mode: 'recover', reason: 'split'};
    if ((v.transitTicks || 0) >= TRANSIT_MAX_BOUND) return {mode: 'recover', reason: 'max-transit'};
    return {mode: 'transit', reason: 'held'};
}

// A shibMove and the creep.move inside it are one engine intent.
// A second bare move or a second shibMove in the same tick is another.
// A move() that returned an error (ERR_TIRED and the rest) is not an
// intent. Only rc OK is a move the engine will keep.
// Forming, the moment the quad exists, and travel are different clocks.
// Fatigue is a chosen wait, not a stall.
function watchBaseline(rec, phase, committed, moved, fatigue, time) {
    const state = rec || {};
    const key = (committed ? 'go' : 'form') + ':' + (phase || '');
    if (state.baseKey !== key) {
        state.baseKey = key;
        state.progressTick = time;
        state.stillTick = time;
        state.destDist = undefined;
    }
    if (moved || fatigue > 0) {
        state.stillTick = time;
        // A heavy body on swamp is tired on purpose. That wait is not a stall.
        if (fatigue > 0) state.progressTick = time;
    }
    if (!state.progressTick) state.progressTick = time;
    if (!state.stillTick) state.stillTick = time;
    return state;
}

// exit-roll and pack outrank reform. A hold is the absence of a move: it
// must not be the call that sticks, and it must not block a later pack.
// A non-squad path is below all of those.
function movePriority(engineIssue, issuer, dir) {
    if (!engineIssue) return 0;
    const src = String(issuer || '');
    if (!dir || src === 'hold') return 1;
    if (src === 'pack' || src === 'cross' || src === 'exit' || src === 'kite' || src === 'pad') return 3;
    return 2;
}

// currentRank is what already owns the creep. nextRank is this call.
// apply means the move is issued. later means this call lost and must be logged as such.
function squadMoveDecision(currentRank, nextRank) {
    const cur = currentRank || 0;
    const next = nextRank || 0;
    if (!next) {
        if (cur > 0) return {apply: false, later: true, rank: cur};
        return {apply: true, later: false, rank: 0};
    }
    if (next === 1) {
        if (cur > 1) return {apply: false, later: true, rank: cur};
        return {apply: false, later: false, rank: 1};
    }
    if (next > cur) return {apply: true, later: false, rank: next};
    return {apply: false, later: true, rank: cur};
}

function engineIntent(via, nested, rc, later) {
    // A dropped later=1 call never reached the engine. Counting it was
    // r17's multi-move on a yield or follower step the wrapper already threw away.
    if (later) return false;
    if (rc != null && rc !== 0) return false;
    const direct = via === 'move' || via === 'moveTo' || via === 'moveByPath';
    if (direct) return !nested;
    return via === 'shibMove' || via === 'shibSquadMovement';
}

function engineIntentCount(calls) {
    let n = 0;
    const list = calls || [];
    for (let i = 0; i < list.length; i++) {
        const call = list[i];
        if (call && engineIntent(call.via, call.nested, call.rc, call.later)) n++;
    }
    return n;
}

// Dojo fault codes. Empty string means the sample is fine.
function dojoFault(view) {
    const v = view || {};
    if (v.kind === 'oscillate') return 'oscillate';
    if (v.kind === 'blocked-pad') return 'blocked-pad';
    if (v.kind === 'move-stuck') {
        if (v.rc !== 0 || v.fatigue || v.swap || !v.issued || v.moved) return '';
        // Parked for a lab fill is a chosen hold. The body is off the stand
        // until the dose is in; sitting still there is not a stall. A
        // finished body camping the ring is not still boosting: boostOpen
        // false (dojo SB-24 r15/r16) must not hide the stall.
        if ((v.labWait || v.hold) && v.boostOpen !== false) return '';
        if (v.blocked && !v.creepBlock) return 'move-stuck';
        if ((v.streak || 0) >= 3) return 'move-stuck';
        return '';
    } else if (v.kind === 'dir-wall') {
        // Crossing y/x 0 or 49 samples the other room's cell as this room's wall.
        if (v.edgeExit) return '';
        if (!rawDirOpen(v.blocks)) return 'dir-wall';
    } else if (v.kind === 'gap') {
        if (v.rooms > 2) return 'squad-far';
        if (v.rooms > 1 && v.ticks > 50) return 'squad-lag';
    } else if (v.kind === 'still') {
        // Standing in dest to shoot is the job. 25 ticks of that is not a stall.
        if (v.combat) return '';
        if (v.committed && v.ticks >= 25) return 'squad-still';
    } else if (v.kind === 'flip') {
        if (v.transitions > 4) return 'phase-flip';
    } else if (v.kind === 'multi') {
        if (v.count > 1) return 'multi-move';
    } else if (v.kind === 'path') {
        if (v.incomplete && v.squadDest) return 'path-incomplete';
    } else if (v.kind === 'recycle') {
        if (v.boosted && v.opLive && v.recycled) return 'boost-recycle';
    } else if (v.kind === 'transit') {
        if (v.ticks >= 100) return 'transit-stall';
    } else if (v.kind === 'intent') {
        if (v.disagree) return 'intent-phase';
    }
    return '';
}

// Off the exit tile, a tight cluster is close enough to travel. A T that
// never becomes a square should not hold the door.
function clusterLoose(spots) {
    const list = spots || [];
    if (list.length < 4) return false;
    let minX = 49;
    let minY = 49;
    let maxX = 0;
    let maxY = 0;
    const seen = Object.create(null);
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.x == null || m.y == null) return false;
        if (m.x <= 0 || m.x >= 49 || m.y <= 0 || m.y >= 49) return false;
        const key = m.x + ',' + m.y;
        if (seen[key]) return false;
        seen[key] = 1;
        if (m.x < minX) minX = m.x;
        if (m.y < minY) minY = m.y;
        if (m.x > maxX) maxX = m.x;
        if (m.y > maxY) maxY = m.y;
    }
    return (maxX - minX) <= 2 && (maxY - minY) <= 2;
}

function pushQuadTrace(bag, entry, cap) {
    const out = bag || [];
    out.push(entry);
    const limit = cap > 0 ? cap : 400;
    if (out.length > limit) out.splice(0, out.length - limit);
    return out;
}

// Near-side bodies walk toward the exit. A body on the exit tile crosses.
// A body already in the next room steps inland, then holds.
function quadCrossMoves(members, dir) {
    const moves = {};
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || !m.name) continue;
        if (m.room === 'far') {
            moves[m.name] = edgeDepth(m.x, m.y) < 3 ? 'inland' : 'hold';
            continue;
        }
        const onEdge = (dir === 1 && m.y === 0) || (dir === 5 && m.y === 49)
            || (dir === 3 && m.x === 49) || (dir === 7 && m.x === 0);
        moves[m.name] = onEdge ? 'cross' : 'toExit';
    }
    return moves;
}

function edgeDepth(x, y) {
    if (x == null || y == null) return 99;
    const dx = x < 49 - x ? x : 49 - x;
    const dy = y < 49 - y ? y : 49 - y;
    return dx < dy ? dx : dy;
}

function inlandDelta(x, y) {
    const dx = x < 49 - x ? x : 49 - x;
    const dy = y < 49 - y ? y : 49 - y;
    if (dx > 2 && dy > 2) return null;
    if (dy <= dx && dy <= 2) return {dx: 0, dy: y < 25 ? 1 : -1};
    if (dx <= 2) return {dx: x < 25 ? 1 : -1, dy: 0};
    return null;
}

// One tick of a pair crossing. The leader crosses first. The follower
// crosses on the next tick. Both then walk at least 2 tiles inland before
// any re-form. A friendly on the exit tile is shoved inland, not waited on.
function exitPlan(state) {
    const leader = state && state.leader || {};
    const follower = state && state.follower || {};
    const blocker = state && state.blocker;
    const shove = [];
    if (blocker && edgeDepth(blocker.x, blocker.y) <= 2) {
        const delta = inlandDelta(blocker.x, blocker.y);
        if (delta) shove.push({x: blocker.x + delta.dx, y: blocker.y + delta.dy});
    }
    const leaderIn = leader.room === 'in';
    const followerIn = follower.room === 'in';
    const leaderEdge = edgeDepth(leader.x, leader.y) < 2;
    const followerEdge = edgeDepth(follower.x, follower.y) < 2;
    const moves = {leader: 'hold', follower: 'hold'};
    if (!leaderIn) {
        moves.leader = edgeDepth(leader.x, leader.y) === 0 ? 'cross' : 'toExit';
        moves.follower = 'follow';
    } else if (!followerIn) {
        moves.leader = leaderEdge ? 'inland' : 'hold';
        moves.follower = 'cross';
    } else if (leaderEdge || followerEdge) {
        if (leaderEdge) moves.leader = 'inland';
        if (followerEdge) moves.follower = 'inland';
    }
    const done = leaderIn && followerIn && !leaderEdge && !followerEdge;
    return {moves: moves, shove: shove, done: done, reform: false};
}

function stepExit(state) {
    const plan = exitPlan(state);
    const next = {
        leader: {room: state.leader.room, x: state.leader.x, y: state.leader.y},
        follower: {room: state.follower.room, x: state.follower.x, y: state.follower.y},
        blocker: state.blocker ? {room: state.blocker.room, x: state.blocker.x, y: state.blocker.y} : null,
    };
    const apply = (who, move) => {
        const body = next[who];
        if (move === 'cross') {
            body.room = 'in';
            if (body.y === 0) body.y = 49;
            else if (body.y === 49) body.y = 0;
            else if (body.x === 0) body.x = 49;
            else if (body.x === 49) body.x = 0;
        } else if (move === 'inland') {
            const delta = inlandDelta(body.x, body.y);
            if (delta) {
                body.x += delta.dx;
                body.y += delta.dy;
            }
        } else if (move === 'toExit' && body.y > 0) {
            body.y -= 1;
        }
    };
    apply('leader', plan.moves.leader);
    apply('follower', plan.moves.follower);
    if (plan.shove.length && next.blocker) {
        next.blocker.x = plan.shove[0].x;
        next.blocker.y = plan.shove[0].y;
        if (edgeDepth(next.blocker.x, next.blocker.y) > 2) next.blocker = null;
    }
    return {state: next, plan: plan};
}

// Claim size for every body that still needs the compound. One lab holds
// at most `cap`; the rest is a refill after each claimant boosts.
function claimBudget(perBody, bodies, cap) {
    const dose = perBody > 0 ? perBody : 0;
    const count = bodies > 0 ? bodies : 0;
    const total = dose * count;
    const limit = cap > 0 ? cap : 3000;
    const amount = total > limit ? limit : total;
    return {amount: amount, total: total, refill: total > limit};
}

function weaponsBesideHealer(members) {
    const list = members || [];
    const weapons = [];
    const healers = [];
    for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.spawning) return false;
        if (m.healer) healers.push(m);
        else if (m.weapon) weapons.push(m);
    }
    if (!weapons.length || !healers.length) return false;
    for (let w = 0; w < weapons.length; w++) {
        let near = false;
        for (let h = 0; h < healers.length; h++) {
            if (chebyshev(weapons[w], healers[h]) <= 1) {
                near = true;
                break;
            }
        }
        if (!near) return false;
    }
    return true;
}

// Wave-mate index. Only the role match is cached per tick. The per-call
// checks in isSameWaveMate still read live memory.
const WAVE_ROLES = ['longbowSquad', 'longbow'];
const sharedWaveCache = {time: null, list: null};

function isWaveRole(c) {
    const mem = c && c.memory;
    if (!mem) return false;
    return WAVE_ROLES.indexOf(mem.role || '') >= 0 || WAVE_ROLES.indexOf(mem.oldRole || '') >= 0;
}

// The creep-only part of the wave-mate rule.
function isWaveCandidate(c) {
    if (!c || !c.my || !c.memory || c.spawning || c.memory.recycling) return false;
    return isWaveRole(c);
}

function waveKey(mem) {
    const m = mem || {};
    const misc = m.misc || {};
    return [m.destination || '', m.operation || '', misc.waitFor || 0, misc.loadout || ''].join('|');
}

// One pass over a creeps object ({name: creep}), keeping only longbow roles
// and preserving iteration order. Memoised per time on the cache object.
function waveCandidates(creepsObj, time, cache, opts) {
    const store = cache || sharedWaveCache;
    const force = !!(opts && opts.force);
    if (!force && store.list && store.time === time) return store.list;
    const list = [];
    const src = creepsObj || {};
    for (const name in src) {
        const c = src[name];
        if (isWaveRole(c)) list.push(c);
    }
    store.time = time;
    store.list = list;
    return list;
}

module.exports = {
    ATTACK_CHAIN: ATTACK_CHAIN,
    tileNoteHasCreep: tileNoteHasCreep,
    tileNoteBlocked: tileNoteBlocked,
    isWaveRole: isWaveRole,
    isWaveCandidate: isWaveCandidate,
    waveKey: waveKey,
    waveCandidates: waveCandidates,
    sharedWaveCache: sharedWaveCache,
    DISMANTLE_CHAIN: DISMANTLE_CHAIN,
    stockedTier: stockedTier,
    empireTier: empireTier,
    weaponLoadout: weaponLoadout,
    movePartsFor: movePartsFor,
    combatFill: combatFill,
    wantHealerBody: wantHealerBody,
    squadSlot: squadSlot,
    waveBodyPlan: waveBodyPlan,
    pendingAdds: pendingAdds,
    noteSpawnedSlot: noteSpawnedSlot,
    weaponsBesideHealer: weaponsBesideHealer,
    assignFormSlots: assignFormSlots,
    inFormation: inFormation,
    shapeReady: shapeReady,
    footprintCost: footprintCost,
    pickFootprint: pickFootprint,
    approachStep: approachStep,
    formStep: formStep,
    edgeDepth: edgeDepth,
    quadCrossMoves: quadCrossMoves,
    indexQuadRoute: indexQuadRoute,
    quadExitTile: quadExitTile,
    inlandOffDoor: inlandOffDoor,
    quadTravelMode: quadTravelMode,
    mayLeaveTarget: mayLeaveTarget,
    allInRoom: allInRoom,
    stepTowardExit: stepTowardExit,
    homeExitStep: homeExitStep,
    fileHomeTargets: fileHomeTargets,
    sealHomeMoves: sealHomeMoves,
    pushQuadTrace: pushQuadTrace,
    rawDirOpen: rawDirOpen,
    squadStepBlocked: squadStepBlocked,
    fallbackSquadStep: fallbackSquadStep,
    stepStructureBlocked: stepStructureBlocked,
    splitWaitDone: splitWaitDone,
    chokeNeedsFile: chokeNeedsFile,
    posChanged: posChanged,
    boostsPending: boostsPending,
    squadCommitted: squadCommitted,
    squadOwnsBody: squadOwnsBody,
    waveBoostOpen: waveBoostOpen,
    engineIssueBlocked: engineIssueBlocked,
    creepBlocksStand: creepBlocksStand,
    siteBlocksStand: siteBlocksStand,
    trackJam: trackJam,
    jamDue: jamDue,
    SPAWN_JAM_TICKS: SPAWN_JAM_TICKS,
    pickWaveLeader: pickWaveLeader,
    oscillateFault: oscillateFault,
    labStand: labStand,
    labTechNeedsStand: labTechNeedsStand,
    labPad: labPad,
    boostParkRange: boostParkRange,
    boostClearRange: boostClearRange,
    onBoostPad: onBoostPad,
    labClearTile: labClearTile,
    winningMove: winningMove,
    musterReleaseReady: musterReleaseReady,
    musterHoldRange: musterHoldRange,
    splitWave: splitWave,
    markWaveReleased: markWaveReleased,
    pickLowTowerPad: pickLowTowerPad,
    tileStructuresBlocked: tileStructuresBlocked,
    quadFootprintClear: quadFootprintClear,
    entryLaneTiles: entryLaneTiles,
    entryLaneClear: entryLaneClear,
    laneBlockedTiles: laneBlockedTiles,
    pickEntryLane: pickEntryLane,
    retreatLatch: retreatLatch,
    remnantOvermatched: remnantOvermatched,
    survivorRecycle: survivorRecycle,
    remnantGoesHome: remnantGoesHome,
    TRANSIT_STILL_BOUND: TRANSIT_STILL_BOUND,
    TRANSIT_SPLIT_BOUND: TRANSIT_SPLIT_BOUND,
    TRANSIT_MAX_BOUND: TRANSIT_MAX_BOUND,
    TRANSIT_BLOCKED_BOUND: TRANSIT_BLOCKED_BOUND,
    transitProgressKey: transitProgressKey,
    transitSplit: transitSplit,
    transitAllFatigued: transitAllFatigued,
    movementRecovery: movementRecovery,
    dojoFault: dojoFault,
    engineIntent: engineIntent,
    watchBaseline: watchBaseline,
    movePriority: movePriority,
    squadMoveDecision: squadMoveDecision,
    engineIntentCount: engineIntentCount,
    clusterLoose: clusterLoose,
    exitPlan: exitPlan,
    stepExit: stepExit,
    claimBudget: claimBudget,
    bodyTiers: bodyTiers,
    fullT3Breach: fullT3Breach,
    toughRoom: toughRoom,
    firstLaunchOk: firstLaunchOk,
    spawnOnTile: spawnOnTile,
    mayBreachTile: mayBreachTile,
};
