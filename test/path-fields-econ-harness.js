/*
 * C3 owned-room field scenarios. No Screeps VM.
 * Run: node test/path-fields-econ-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mock = require('./path-fields-mock');

const {localRequire, makeRoom, makeCreep, struct, wallBox, DIR_DELTA} = mock;
const pathState = localRequire('pathState');
const pathField = localRequire('pathField');
const {PATH_TICKS} = pathState;
const {
    buildField, fieldStep, tryFieldEcon, getRoomTargets, matchRoomTarget,
    resetPathFields, idx, UNREACHABLE,
} = pathField;

let failed = 0;
function check(cond, msg) {
    if (cond) console.log('PASS ' + msg);
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function spawnExt(room, x, y) {
    const s = struct('spawn', x, y, room.name);
    room.spawns.push(s);
    room.structures.push(s);
    return s;
}
function ext(room, x, y) {
    const s = struct('extension', x, y, room.name);
    room.extensions.push(s);
    room.structures.push(s);
    return s;
}

// --- bunker fill with packed haulers ---
resetPathFields();
Game.time = 10000;
const BUNK = 'E8N8';
wallBox(BUNK);
const bunker = makeRoom(BUNK);
bunker.controller = {my: true, pos: {x: 40, y: 40, roomName: BUNK}};
const spawn = spawnExt(bunker, 25, 25);
ext(bunker, 25, 26);
ext(bunker, 26, 25);
ext(bunker, 26, 26);
const rec = getRoomTargets(bunker);
const fill = rec.list.find((e) => e.key.startsWith('fill|'));
check(!!fill, 'bunker spawn/extensions form a fill cluster');
const fillField = buildField(BUNK, fill.goal, 'econ');
check(!!fillField, 'fill cluster field builds');

const haulerA = makeCreep('haulerA', 20, 25, bunker, {memory: {role: 'hauler'}});
const haulerB = makeCreep('haulerB', 21, 25, bunker, {memory: {role: 'hauler'}});
check(fieldStep(haulerA, fillField) === true, 'packed hauler A issues a field step');
check(haulerA._moves.length === 1, 'packed hauler A issues one intent');
check(fieldStep(haulerA, fillField) === true, 'second call this tick returns true');
check(haulerA._moves.length === 1, '_movedTick blocks a second intent');
const aDir = haulerA._moves[0];
const aNx = 20 + DIR_DELTA[aDir][0];
const aNy = 25 + DIR_DELTA[aDir][1];
check(!(aNx === 21 && aNy === 25), 'hauler A does not step onto packed hauler B');

Game.time = 10001;
haulerA._movedTick = undefined;
const stepped = tryFieldEcon(haulerB, haulerB.pos, spawn.pos, {range: 1});
check(stepped === true, 'hauler B field-steps toward the fill cluster');
check(PATH_TICKS.fieldEconSteps >= 1, 'fieldEconSteps counts the econ step');
check(haulerB._moves.length === 1, 'hauler B issues one intent');

// --- fastfill seats ---
resetPathFields();
Game.time = 10100;
const FAST = 'E9N9';
wallBox(FAST);
const fast = makeRoom(FAST);
fast.controller = {my: true, pos: {x: 40, y: 40, roomName: FAST}};
fast.memory.plan = {mode: 'fastfill', anchors: {seats: [{x: 21, y: 25}, {x: 21, y: 24}, {x: 21, y: 26}]}};
fast.storage = struct('storage', 30, 25, FAST);
fast.structures.push(fast.storage);
const walker = makeCreep('walkSeat', 20, 25, fast, {memory: {role: 'hauler'}});
const storageHit = tryFieldEcon(walker, walker.pos, fast.storage.pos, {range: 1});
check(storageHit === true, 'hauler field-steps toward storage around fastfill seats');
const sDir = walker._moves[0];
const sNx = 20 + DIR_DELTA[sDir][0];
const sNy = 25 + DIR_DELTA[sDir][1];
const onSeat = fast.memory.plan.anchors.seats.some((s) => s.x === sNx && s.y === sNy);
check(!onSeat, 'other creeps do not step onto a fastfill seat, landed ' + sNx + ',' + sNy);

const filler = makeCreep('ff1', 22, 25, fast, {
    memory: {role: 'fastFiller', seat: {x: 21, y: 25}},
});
// Own seat is not a registry target; fallback is today's path.
const own = tryFieldEcon(filler, filler.pos, {x: 21, y: 25, roomName: FAST}, {range: 0});
check(own === false, 'fastFiller walking to its seat falls back (no registry target)');

// --- upgraders holding in range ---
resetPathFields();
Game.time = 10200;
const UP = 'E10N10';
wallBox(UP);
const upRoom = makeRoom(UP);
upRoom.controller = {my: true, pos: {x: 25, y: 25, roomName: UP}};
const held = makeCreep('upHold', 25, 28, upRoom, {memory: {role: 'upgrader'}});
const heldMove = tryFieldEcon(held, held.pos, upRoom.controller.pos, {range: 3});
check(heldMove === false, 'upgrader already in range 3 does not field-step');
check(held._moves.length === 0, 'upgrader in range holds (no move intent)');

const far = makeCreep('upFar', 25, 29, upRoom, {memory: {role: 'upgrader'}});
const farMove = tryFieldEcon(far, far.pos, upRoom.controller.pos, {range: 3});
check(farMove === true, 'upgrader at range 4 field-steps toward the controller');
const uDir = far._moves[0];
const uNx = 25 + DIR_DELTA[uDir][0];
const uNy = 29 + DIR_DELTA[uDir][1];
const before = Math.max(Math.abs(25 - 25), Math.abs(29 - 25));
const after = Math.max(Math.abs(uNx - 25), Math.abs(uNy - 25));
check(after < before, 'upgrader step reduces range to the controller, ' + before + ' -> ' + after);

const match = matchRoomTarget(upRoom, upRoom.controller.pos, 3);
check(match && match.key === 'upgrade', 'controller heading matches the upgrade anchor');

// --- structure on a field tile rebuilds exactly once ---
resetPathFields();
Game.time = 10300;
const RB = 'E11N11';
wallBox(RB);
const rb = makeRoom(RB);
rb.controller = {my: true, pos: {x: 25, y: 25, roomName: RB}};
rb.storage = struct('storage', 25, 25, RB);
rb.structures.push(rb.storage);
const goal = {kind: 'pos', x: 25, y: 25, range: 1, key: 'storage'};
const first = buildField(RB, goal, 'econ');
check(!!first, 'initial econ field builds');
check(PATH_TICKS.fieldBuilds === 1, 'first build counts once, got ' + PATH_TICKS.fieldBuilds);
const firstAgain = buildField(RB, goal, 'econ');
check(!!firstAgain, 'cache hit returns the field');
check(PATH_TICKS.fieldBuilds === 1, 'cache hit does not rebuild, got ' + PATH_TICKS.fieldBuilds);

Game.time = 10301;
rb.structures.push(struct('constructedWall', 12, 12, RB));
const rebuilt = buildField(RB, goal, 'econ');
check(!!rebuilt, 'obstacle change rebuilds the field');
check(PATH_TICKS.fieldBuilds === 1, 'rebuild tick counts exactly one build, got ' + PATH_TICKS.fieldBuilds);
const rebuiltAgain = buildField(RB, goal, 'econ');
check(!!rebuiltAgain, 'second call after rebuild is a cache hit');
check(PATH_TICKS.fieldBuilds === 1, 'exactly one rebuild this tick, got ' + PATH_TICKS.fieldBuilds);
check(rebuilt.values !== first.values, 'rebuild allocated a new field buffer');

const fieldSrc = fs.readFileSync(path.join(mock.ROOT, 'default/modules/pathFinder/pathField.js'), 'utf8');
check(fieldSrc.includes("notePath('fieldEconSteps')"), 'fieldEconSteps counter exists');
check(fieldSrc.includes("notePath('fieldEconFallback_'"), 'fieldEconFallback_<reason> counters exist');
check(fieldSrc.includes('fieldRegistrySize'), 'registry size counter exists');
check(!/PathFinder\.search/.test(fieldSrc), 'pathField.js still does not call PathFinder.search');
check(mock.pathFinderSearchCalls() === 0, 'econ harness never called PathFinder.search');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-fields-econ-harness ok');
