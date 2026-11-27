/*
 * Cheap idleOffExitFirst: interior pre-filter, per-tick memo, on-exit behaviour.
 * Run: node test/idle-off-exit-cheap-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const HOME = 'E37S18';
const TOP = 1;
const RIGHT = 3;
const BOTTOM = 5;
const LEFT = 7;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const C = {squad: 0, path: 0, describe: 0, inland: 0};
function resetCounts() {
    C.squad = 0;
    C.path = 0;
    C.describe = 0;
    C.inland = 0;
}

const Game = {
    time: 1000,
    map: {
        describeExits() {
            C.describe++;
            return {1: 'E37S19', 3: 'E38S18', 5: 'E37S17', 7: 'E36S18'};
        },
    },
};

function mk(name, x, y, memory) {
    return {
        name: name,
        pos: {x: x, y: y, roomName: HOME},
        room: {name: HOME},
        memory: memory || {},
        moves: [],
        move(dir) {
            this.moves.push(dir);
            return 0;
        },
    };
}

function stepInlandOffExit(creep) {
    C.inland++;
    const p = creep.pos;
    let dir = 0;
    if (p.x === 0) dir = RIGHT;
    else if (p.x === 49) dir = LEFT;
    else if (p.y === 0) dir = BOTTOM;
    else if (p.y === 49) dir = TOP;
    if (!dir) return false;
    creep.move(dir);
    return true;
}

const src = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
const start = src.indexOf('const IDLE_EXIT');
const fnAt = src.indexOf('function idleOffExitFirst(');
const end = src.indexOf('\n}\n', fnAt) + 3;
if (start < 0 || fnAt < 0 || end < 3) {
    throw new Error('idleOffExitFirst source not found');
}

const sandbox = {
    Game: Game,
    RIGHT: RIGHT,
    LEFT: LEFT,
    TOP: TOP,
    BOTTOM: BOTTOM,
    isSquadCreep(c) {
        C.squad++;
        return !!(c && c.memory && c.memory.grouped);
    },
    isQuadCreep() {
        C.squad++;
        return false;
    },
    pathLeavesForSameRoomTarget() {
        C.path++;
        return false;
    },
    exitBounceActive() {
        return false;
    },
    pathIsSameRoomDetour(c) {
        C.path++;
        return !!(c && c.memory && c.memory.detour);
    },
    creepTravelRoom(c) {
        return c.memory.destination;
    },
    stepInlandOffExit: stepInlandOffExit,
};
vm.createContext(sandbox);
vm.runInContext(src.slice(start, end), sandbox);
const idleOffExitFirst = vm.runInContext('idleOffExitFirst', sandbox);

// Interior creep: no squad, path, map, or step work at all, even when repeated.
{
    Game.time = 2000;
    resetCounts();
    const a = mk('int1', 10, 10, {role: 'hauler'});
    assert(idleOffExitFirst(a) === false, 'interior creep is not acted on');
    idleOffExitFirst(a);
    idleOffExitFirst(a);
    assert(a.moves.length === 0, 'interior creep is not moved');
    assert(C.squad === 0 && C.path === 0 && C.describe === 0 && C.inland === 0,
        'interior creep runs no squad/path/map/inland work');
}

// Civilian on an exit with no dest: steps inland once; same-tick repeat reuses the memo.
{
    Game.time = 2100;
    resetCounts();
    const b = mk('ex1', 0, 20, {role: 'hauler'});
    const first = idleOffExitFirst(b);
    const second = idleOffExitFirst(b);
    assert(first === true, 'civilian on exit is stepped inland');
    assert(second === true, 'same-tick repeat returns memoized result');
    assert(b.moves.length === 1 && b.moves[0] === RIGHT, 'exactly one inland step per tick');
    assert(C.inland === 1, 'stepInlandOffExit runs once per tick, got ' + C.inland);
}

// Next tick rebuilds the memo and acts again.
{
    Game.time = 2101;
    const b = mk('ex1', 0, 20, {role: 'hauler'});
    idleOffExitFirst(b);
    assert(b.moves.length === 1 && b.moves[0] === RIGHT, 'new tick acts again');
}

// Only adjacent to an exit: not stepped (behaviour unchanged).
{
    Game.time = 2200;
    resetCounts();
    const adj = mk('adj1', 1, 20, {role: 'hauler'});
    assert(idleOffExitFirst(adj) === false, 'adjacent creep is not acted on');
    assert(adj.moves.length === 0, 'adjacent creep is not moved');
    assert(C.inland === 0, 'adjacent creep never reaches stepInlandOffExit');
}

// Military on an exit: exempt.
{
    Game.time = 2300;
    resetCounts();
    const mil = mk('mil1', 0, 20, {role: 'attacker', military: true});
    assert(idleOffExitFirst(mil) === false, 'military creep is exempt');
    assert(mil.moves.length === 0, 'military creep is not moved');
    assert(C.inland === 0, 'military creep never reaches stepInlandOffExit');
}

// Grouped squad on an exit: exempt.
{
    Game.time = 2400;
    const sq = mk('sq1', 0, 20, {role: 'longbow', grouped: true});
    assert(idleOffExitFirst(sq) === false, 'grouped squad creep is exempt');
    assert(sq.moves.length === 0, 'grouped squad creep is not moved');
}

// holdPortal on an exit: exempt.
{
    Game.time = 2500;
    const hp = mk('hp1', 0, 20, {role: 'hauler', holdPortal: true});
    assert(idleOffExitFirst(hp) === false, 'holdPortal creep is exempt');
    assert(hp.moves.length === 0, 'holdPortal creep is not moved');
}

// Same-room detour on an exit: exempt.
{
    Game.time = 2600;
    const det = mk('det1', 0, 20, {role: 'hauler', detour: true});
    assert(idleOffExitFirst(det) === false, 'same-room detour creep is exempt');
    assert(det.moves.length === 0, 'same-room detour creep is not moved');
}

// Dest-facing exit: borderCheck declines to yank, so idle keeps that.
{
    Game.time = 2700;
    resetCounts();
    const dst = mk('dst1', 49, 20, {role: 'hauler', destination: 'E38S18'});
    assert(idleOffExitFirst(dst) === false, 'dest-facing exit is exempt');
    assert(dst.moves.length === 0, 'dest-facing exit creep is not moved');
    assert(C.describe >= 1, 'dest-facing check consults describeExits');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('idle off-exit cheap harness ok');
