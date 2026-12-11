/*
 * One rule for every border step-off: never issue a move into a tile that holds a creep,
 * prefer a free inland tile, shove a friendly occupant when all are held, and issue nothing
 * (rather than a silent failed move the engine bounces back across the border) otherwise.
 * Run: node test/exit-step-occupied-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'default/modules/pathFinder/pathFormation.js');
const ROOM = 'W0N3';
const DIRS = {TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8};
const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// ---- world mocks -------------------------------------------------------------------------
const world = {creeps: {}, walls: {}, structures: {}};
function key(x, y) { return x + ',' + y; }

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    lookFor(type) {
        if (type === 'creep') return world.creeps[key(this.x, this.y)] ? [world.creeps[key(this.x, this.y)]] : [];
        return [];
    }
    checkForCreep() { return world.creeps[key(this.x, this.y)]; }
    checkForImpassible(ignoreWall, ignoreCreep) {
        if (!ignoreWall && world.walls[key(this.x, this.y)]) return true;
        if (world.structures[key(this.x, this.y)]) return true;
        if (!ignoreCreep && world.creeps[key(this.x, this.y)]) return true;
        return false;
    }
}

const sandbox = {
    console, Game: {time: 100, rooms: {[ROOM]: {name: ROOM}}, map: {getRoomTerrain: () => ({get: () => 0}), describeExits: () => ({1: 'W0N4', 3: 'W1N3', 5: 'W0N2', 7: 'W1N3'})}},
    RoomPosition, OK: 0, MOVE: 'move', LOOK_CREEPS: 'creep', TERRAIN_MASK_WALL: 1,
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    STRUCTURE_ROAD: 'road',
    global: {},
};
sandbox.global = sandbox;
let trafficCalls = [];
const traffic = {
    isBumperCandidate(c) { return !!(c && c.my && !c.fatigue && !(c.memory && c.memory.other && c.memory.other.stationary) && !(c.memory && c.memory.grouped)); },
    findYieldDirection(c) {
        for (let d = 1; d <= 8; d++) {
            const x = c.pos.x + DX[d], y = c.pos.y + DY[d];
            if (x < 1 || y < 1 || x > 48 || y > 48) continue;
            if (world.creeps[key(x, y)] || world.walls[key(x, y)]) continue;
            return d;
        }
        return null;
    },
    markMoveBlocked(c) { c.memory.moveBlocked = sandbox.Game.time; trafficCalls.push(c.name); },
};
const requireShim = (name) => (name === 'pathTraffic' ? traffic : {});
const src = fs.readFileSync(FILE, 'utf8');
const mod = {exports: {}};
vm.createContext(sandbox);
vm.runInContext('(function (module, exports, require) {\n' + src + '\n})', sandbox, {filename: FILE})(mod, mod.exports, requireShim);
const F = mod.exports;
assert(typeof F.stepInlandOffExit === 'function' && typeof F.stepInland === 'function', 'pathFormation exports stepInlandOffExit and stepInland');

// ---- helpers -----------------------------------------------------------------------------
function reset() {
    world.creeps = {};
    world.walls = {};
    world.structures = {};
    sandbox.Game.time += 1;
    trafficCalls = [];
}
function other(name, x, y, mem, extra) {
    const c = Object.assign({
        name, my: true, pos: new RoomPosition(x, y, ROOM), memory: mem || {}, fatigue: 0, spawning: false,
        moves: [], hasActiveBodyparts: () => true,
        move(dir) { this.moves.push(dir); return 0; },
    }, extra || {});
    world.creeps[key(x, y)] = c;
    return c;
}
function mover(x, y) {
    return {name: 'mover', my: true, pos: new RoomPosition(x, y, ROOM), memory: {}, fatigue: 0, moves: [], move(dir) { this.moves.push(dir); return 0; }};
}
function none(msg, c) { assert(c.moves.length === 0, msg + ' (moves=' + JSON.stringify(c.moves) + ')'); }

// 1. free tile: straight inland, no traffic call
reset();
let c = mover(26, 49);
assert(F.stepInlandOffExit(c) === true && c.moves[0] === DIRS.TOP, 'free inland tile: step TOP');

// 2. straight tile held by a parked creep: step to a free diagonal, do not shove anyone
reset();
c = mover(26, 49);
const parked = other('park', 26, 48, {other: {stationary: true}});
assert(F.stepInlandOffExit(c) === true, 'parked on TOP: still steps');
assert(c.moves.length === 1 && c.moves[0] !== DIRS.TOP && (c.moves[0] === DIRS.TOP_LEFT || c.moves[0] === DIRS.TOP_RIGHT), 'parked on TOP: takes a free diagonal, got ' + c.moves[0]);
assert(parked.moves.length === 0, 'parked creep is not shoved while a free tile exists');

// 3. all three held, polite occupant yields
reset();
c = mover(26, 49);
const a = other('a', 25, 48), b = other('b', 26, 48), d = other('d', 27, 48);
assert(F.stepInlandOffExit(c) === true, 'all held by movers: steps');
assert(c.moves.length === 1, 'all held by movers: exactly one own move');
const shoved = [a, b, d].filter((x) => x.moves.length === 1);
assert(shoved.length === 1 && trafficCalls.length === 1, 'all held by movers: exactly one occupant asked to step');
assert(shoved.length === 1 && c.moves[0] === {a: DIRS.TOP_LEFT, b: DIRS.TOP, d: DIRS.TOP_RIGHT}[shoved[0].name], 'own move goes into the tile the occupant vacated');

// 4. all three held by parked/stationary creeps: forced shove frees one
reset();
c = mover(26, 49);
const p1 = other('p1', 25, 48, {other: {stationary: true}}), p2 = other('p2', 26, 48, {other: {stationary: true}}), p3 = other('p3', 27, 48, {other: {stationary: true}});
assert(F.stepInlandOffExit(c) === true, 'all held by parked creeps: steps');
assert([p1, p2, p3].filter((x) => x.moves.length === 1).length === 1 && c.moves.length === 1, 'all parked: one parked creep shoved, one own move');
assert(p1.memory.moveBlocked === sandbox.Game.time || p2.memory.moveBlocked === sandbox.Game.time || p3.memory.moveBlocked === sandbox.Game.time, 'shoved creep is stamped moveBlocked');

// 5. squad member / tow / fatigued / no-MOVE occupants are never shoved: no move at all
reset();
c = mover(26, 49);
const g1 = other('g1', 25, 48, {grouped: true, other: {stationary: true}});
const g2 = other('g2', 26, 48, {trailer: true});
const g3 = other('g3', 27, 48, {}, {fatigue: 3});
assert(F.stepInlandOffExit(c) === false, 'unshoveable occupants: returns false');
none('unshoveable occupants: no silent failing move', c);
assert([g1, g2, g3].every((x) => x.moves.length === 0), 'unshoveable occupants are left alone');
assert(c._inlandStepBlocked === sandbox.Game.time, 'blocked step is recorded');

// 6. hostile creep on a tile: skipped, other tile used; never shoved
reset();
c = mover(26, 49);
const hostile = other('h', 26, 48, {}, {my: false});
F.stepInlandOffExit(c);
assert(c.moves.length === 1 && c.moves[0] !== DIRS.TOP, 'hostile on TOP: other tile');
assert(hostile.moves.length === 0, 'hostile never asked to move');

// 7. corner: only the diagonal is a legal inland tile; hostile there = nothing issued, friendly mover = shoved
reset();
c = mover(0, 0);
other('x', 1, 1, {}, {my: false});
assert(F.stepInlandOffExit(c) === false, 'corner held by a hostile: returns false');
none('corner held by a hostile: no silent failing move', c);
reset();
c = mover(0, 0);
const cx = other('x2', 1, 1);
assert(F.stepInlandOffExit(c) === true && c.moves[0] === DIRS.BOTTOM_RIGHT && cx.moves.length === 1, 'corner held by a mover: it is shoved, then the step goes in');
reset();
c = mover(49, 20);
other('y', 48, 20, {other: {stationary: true}});
F.stepInlandOffExit(c);
assert(c.moves.length === 1 && c.moves[0] !== DIRS.LEFT, 'east edge: LEFT held, diagonal used');

// 8. wall / structure: not a candidate even when free of creeps
reset();
c = mover(26, 49);
world.walls[key(26, 48)] = true;
world.structures[key(25, 48)] = true;
F.stepInlandOffExit(c);
assert(c.moves.length === 1 && c.moves[0] === DIRS.TOP_RIGHT, 'wall and structure skipped');

// 9. fatigue: nothing issued
reset();
c = mover(26, 49);
c.fatigue = 2;
assert(F.stepInlandOffExit(c) === false, 'fatigued creep returns false');
none('fatigued creep issues no move', c);

// 10. stepInland(depth 1-2 helper): preferred, then lean either side, never into a creep
reset();
c = mover(26, 47);
other('q1', 26, 46);
assert(F.stepInland(c, DIRS.TOP) === true && c.moves[0] !== DIRS.TOP, 'stepInland leans around a held tile');
reset();
c = mover(26, 47);
other('q2', 26, 46, {grouped: true}); other('q3', 25, 46, {grouped: true}); other('q4', 27, 46, {grouped: true});
assert(F.stepInland(c, DIRS.TOP) === false, 'stepInland returns false when nothing can be freed');
none('stepInland issues no move when nothing can be freed', c);

// 10b. CPU work units: one creep lookup per tile per tick, no power-creep lookups in a room
// known to have none, and a repeat call for a creep already known blocked does no work.
(function () {
    const looks = {};
    const origLook = RoomPosition.prototype.lookFor;
    RoomPosition.prototype.lookFor = function (type) {
        looks[type] = (looks[type] || 0) + 1;
        return origLook.call(this, type);
    };
    function clearLooks() { for (const k in looks) delete looks[k]; }
    sandbox.LOOK_POWER_CREEPS = 'powerCreep';
    const room = sandbox.Game.rooms[ROOM];
    try {
        room.powerCreeps = [];
        reset();
        clearLooks();
        const c1 = mover(26, 49);
        other('g1', 25, 48, {grouped: true});
        other('g2', 26, 48, {trailer: true});
        other('g3', 27, 48, {}, {fatigue: 3});
        assert(F.stepInlandOffExit(c1) === false, 'cpu: all held by unshoveable creeps returns false');
        assert(looks.creep === 3, 'cpu: one creep lookup per candidate tile, got ' + looks.creep);
        assert(!looks.powerCreep, 'cpu: no power-creep lookups in a room with none, got ' + looks.powerCreep);
        const after = looks.creep;
        assert(F.stepInlandOffExit(c1) === false && c1.moves.length === 0, 'cpu: repeat call for a blocked creep issues nothing');
        assert(looks.creep === after, 'cpu: repeat call for a blocked creep does no lookups, got ' + looks.creep);
        const c2 = mover(25, 49);
        assert(F.stepInlandOffExit(c2) === true, 'cpu: a neighbor still finds the free diagonal');
        assert(looks.creep === after + 1, 'cpu: tiles already looked up this tick are not looked up again, got ' + looks.creep);

        delete room.powerCreeps;
        reset();
        clearLooks();
        const c3 = mover(26, 49);
        F.stepInlandOffExit(c3);
        assert(looks.powerCreep === 1, 'cpu: without a powerCreeps list the power lookup still runs, got ' + looks.powerCreep);

        room.powerCreeps = [];
        reset();
        clearLooks();
        const c4 = mover(26, 49);
        assert(F.stepInlandOffExit(c4) === true && c4.moves[0] === DIRS.TOP, 'cpu: free tile still steps TOP');
        assert(looks.creep === 1 && !looks.powerCreep, 'cpu: free tile costs one creep lookup and no power lookup');
    } finally {
        RoomPosition.prototype.lookFor = origLook;
        delete sandbox.LOOK_POWER_CREEPS;
        delete room.powerCreeps;
    }
})();

// 11. source guard: the sibling helpers all go through the shared rule
const proto = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
assert(/function forceOffExit\(creep\) \{\n\s+if \(stepInlandOffExit\(creep\)\) return;\n[\s\S]{0,400}_inlandStepBlocked/.test(proto), 'forceOffExit does not raw-move after a blocked step');
const longbow = fs.readFileSync(path.join(ROOT, 'default/roles/role.longbow.js'), 'utf8');
assert(/stepOffExit\(\) \{[\s\S]*?stepInland\(creep, dir\)/.test(longbow), 'longbow.stepOffExit uses stepInland');
assert(!/stepOffExit\(\) \{[\s\S]*?\n\s+creep\.move\(dir\);/.test(longbow), 'longbow.stepOffExit has no raw move');

if (failed) {
    console.error(failed + ' failure(s)');
    process.exit(1);
}
console.log('exit-step-occupied-harness: all checks passed');
