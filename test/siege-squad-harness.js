/*
 * Dismantle vs attack, T3 move sizing, healer-first spawn, adjacent launch.
 * Run: node test/siege-squad-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const shape = require(path.join(__dirname, '../default/modules/siegeSquad.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testLoadout() {
    const stocks = {XZH2O: 67532, XUH2O: 788, ZH2O: 0, UH2O: 0, ZH: 0, UH: 0};
    const attack = shape.stockedTier(stocks, shape.ATTACK_CHAIN);
    const dismantle = shape.stockedTier(stocks, shape.DISMANTLE_CHAIN);
    assert(attack === 3 && dismantle === 3, 'both T3 minerals count as tier 3, got ' + attack + '/' + dismantle);
    assert(shape.weaponLoadout(attack, dismantle, false) === 'dismantle', 'equal tiers stay on dismantle');
    assert(shape.weaponLoadout(3, 1, false) === 'melee', 'attack two tiers ahead uses melee');
    assert(shape.weaponLoadout(2, 1, false) === 'dismantle', 'one tier ahead is not enough');
    assert(shape.weaponLoadout(3, 0, true) === 'ranged', 'creep-heavy rooms stay ranged');
    assert(shape.stockedTier({UH: 100}, shape.ATTACK_CHAIN) === 1, 'T1 is the bottom of a three-long chain');
}

function testMoveSizing() {
    assert(shape.movePartsFor(4) === 10, 'T3 move is 10 parts on a 50-part body, got ' + shape.movePartsFor(4));
    assert(shape.movePartsFor(1) === 25, 'unboosted move stays 25, got ' + shape.movePartsFor(1));
    const heal = shape.combatFill(40, 8, 10);
    assert(heal >= 20 && heal === 32, 'freed parts become heal, got ' + heal);
    const work = shape.combatFill(40, 8, 30);
    assert(work === 32, 'work fills the same budget, got ' + work);
}

function testPairing() {
    assert(shape.wantHealerBody(0, 0, 4) === true, 'the first body of an empty wave is a healer');
    assert(shape.wantHealerBody(0, 1, 2) === false, 'the second body of a duo is the weapon');
    assert(shape.wantHealerBody(1, 1, 4) === true, 'the second pair also starts with a healer');
    assert(shape.wantHealerBody(1, 2, 4) === false, 'the last slot is the second weapon');

    const apart = [
        {weapon: true, x: 10, y: 10},
        {healer: true, x: 12, y: 10},
    ];
    assert(shape.weaponsBesideHealer(apart) === false, 'a healer two tiles away does not release the weapon');
    apart[1].x = 11;
    assert(shape.weaponsBesideHealer(apart) === true, 'an adjacent healer releases the weapon');
    assert(shape.weaponsBesideHealer([{weapon: true, x: 10, y: 10}]) === false, 'a weapon alone does not release');
    assert(shape.weaponsBesideHealer([{weapon: true, x: 10, y: 10, spawning: true}, {healer: true, x: 10, y: 11}]) === false, 'a spawning body holds the wave');
}

function testWiring() {
    const root = path.join(__dirname, '..');
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const spawn = read('default/modules/spawning/spawnGlobal.js');
    assert(spawn.indexOf('closeLoadout') !== -1 && spawn.indexOf("loadout === 'dismantle'") !== -1, 'rampart waves queue dismantle');
    const body = read('default/modules/bodies/bodyMilitary.js');
    assert(body.indexOf('wantHealerBody') !== -1 && body.indexOf('work = weapon') !== -1, 'the duo builder spawns a healer first and can build work');
    const move = read('default/modules/bodies/bodySiegeBoosts.js');
    assert(move.indexOf('t3Factor >= 4') !== -1, 'stocked T3 move is required');
    const role = read('default/roles/role.longbowSquad.js');
    assert(role.indexOf('weaponsBesideHealer') !== -1, 'launch waits for an adjacent healer');
    const reserve = read('default/modules/siegeReserve.js');
    assert(reserve.indexOf('dismantle') !== -1 && reserve.indexOf('XZH2O') !== -1, 'the reservation includes dismantle and move');
}

function testSoloRangedQueues() {
    const Module = require('module');
    const root = path.join(__dirname, '..');
    const dirs = [
        'default', 'default/modules', 'default/modules/spawning', 'default/modules/bodies',
        'default/prototypes', 'default/misc',
    ];
    const resolveFilename = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, isMain, options) {
        if (!request.startsWith('.') && !path.isAbsolute(request)) {
            for (let i = 0; i < dirs.length; i++) {
                const file = path.join(root, dirs[i], request + '.js');
                if (fs.existsSync(file)) return file;
            }
        }
        return resolveFilename.call(this, request, parent, isMain, options);
    };
    const stub = (rel, exports) => {
        const filename = path.join(root, rel);
        const mod = new Module(filename);
        mod.filename = filename;
        mod.loaded = true;
        mod.exports = exports;
        require.cache[filename] = mod;
    };
    let live = 0;
    stub('default/modules/module.bodyGenerator.js', {});
    stub('default/modules/spawning/spawnCounts.js', {
        getCreepCount: () => live,
        creepExpiringSoon: () => false,
        invalidateCreepCountCache: () => {},
    });
    stub('default/modules/spawning/spawnOperations.js', {
        collectGlobalOperations: () => ({}),
        releaseAssignmentIfStuck: () => {},
        generatedBodyMissingBoosts: () => false,
    });
    stub('default/modules/spawning/spawnFlow.js', {usableEnergyState: () => 2});
    stub('default/modules/bodies/bodyHelpers.js', {
        roomInSpawnRecovery: () => false,
        isRecoverySpawnRole: () => false,
    });
    stub('default/prototypes/prototype.creep.js', {roleNamePrefix: (role) => (role || 'c').slice(0, 3)});
    global._ = {defaults: (obj, defs) => {
        obj = obj || {};
        for (const key in defs) if (obj[key] == null) obj[key] = defs[key];
        return obj;
    }};
    global.COMBAT_ROLES = ['longbow', 'longbowSquad'];
    global.PRIORITIES = {secondary: 5};
    global.Game = {time: 200, creeps: {}};
    global.Memory = {_spawnWhy: {}};
    global.CREEP_QUEUES = {};
    const queue = require(path.join(root, 'default/modules/spawning/spawnQueue.js'));
    const request = {
        role: 'longbow',
        priority: 4,
        numberNeeded: 1,
        destination: 'W0N4',
        closestRoom: true,
        operation: 'roomDenial',
        misc: {boosts: ['heal', 'tough', 'ranged_attack', 'move']},
    };
    const queued = queue.queueCreepIfNeeded(request);
    const bucket = global.CREEP_QUEUES.global || {};
    const keys = Object.keys(bucket);
    assert(queued === true && keys.length === 1, 'a solo ranged wait=1 op queues a body, got ' + queued + ' ' + keys.length);
    const entry = bucket[keys[0]];
    assert(entry && entry.role === 'longbow' && entry.numberNeeded === 1, 'the queued body is one longbow');
    assert(!(entry.misc && entry.misc.waitFor > 1), 'wait=1 does not become a squad wave');
    assert(global.Memory._spawnWhy.W0N4 === 'queued longbow', 'the spawn path records the queue, got ' + global.Memory._spawnWhy.W0N4);
    live = 1;
    const again = queue.queueCreepIfNeeded(Object.assign({}, request, {misc: {boosts: request.misc}}));
    assert(again === false && global.Memory._spawnWhy.W0N4.indexOf('queue skip') === 0,
        'a live solo is not queued twice, got ' + again + ' ' + global.Memory._spawnWhy.W0N4);
    const role = fs.readFileSync(path.join(root, 'default/roles/role.longbowSquad.js'), 'utf8');
    assert(role.indexOf('routeExitTile') !== -1, 'committed travel uses the route exit');
    assert(role.indexOf('home-camp') === -1, 'the home-camp file is gone');
}

function testQuadCross() {
    const TOP = 1;
    const moves = shape.quadCrossMoves([
        {name: 'lead', x: 21, y: 46, room: 'far'},
        {name: 'a', x: 24, y: 5, room: 'near'},
        {name: 'b', x: 23, y: 6, room: 'near'},
        {name: 'c', x: 25, y: 7, room: 'near'},
    ], TOP);
    assert(moves.lead === 'hold', 'a leader already inland in the next room holds, got ' + moves.lead);
    assert(moves.a === 'toExit' && moves.b === 'toExit' && moves.c === 'toExit',
        'followers still in the previous room move toward the exit, got ' + JSON.stringify(moves));
    const door = shape.quadCrossMoves([
        {name: 'lead', x: 24, y: 49, room: 'far'},
        {name: 'a', x: 24, y: 1, room: 'near'},
        {name: 'b', x: 24, y: 0, room: 'near'},
        {name: 'c', x: 25, y: 4, room: 'near'},
    ], TOP);
    assert(door.lead === 'inland', 'a leader on the far exit steps inland');
    assert(door.a === 'toExit', 'y=1 steps toward the exit');
    assert(door.b === 'cross', 'a body on the exit tile crosses');
    assert(door.c === 'toExit', 'a follower off the door walks toward it');
}

testLoadout();
testMoveSizing();
testPairing();
testWiring();
function testSiegeSort() {
    global.Memory = {_boostHold: {dest: 'W0N4', room: 'W0N1', tick: 1, need: {XKHO2: 250}}};
    global.PRIORITIES = {hauler: 2, priority: 4, drone: 3};
    const room = {};
    const siege = {role: 'longbow', operation: 'roomDenial', destination: 'W0N4', priority: 4, military: true};
    const waller = {role: 'waller', priority: 4};
    const shuttle = {role: 'shuttle', priority: 2};
    const remote = {role: 'remoteHarvester', priority: 4};
    const q = queueModule();
    const siegeRank = q.computeSortPriority(siege, room);
    assert(siegeRank < q.computeSortPriority(waller, room), 'a held siege outranks a waller, got ' + siegeRank);
    assert(siegeRank < q.computeSortPriority(shuttle, room), 'a held siege outranks a shuttle, got ' + siegeRank);
    assert(siegeRank < q.computeSortPriority(remote, room), 'a held siege outranks a remote, got ' + siegeRank);
}

let queueExports = null;
function queueModule() {
    if (!queueExports) {
        const Module = require('module');
        const root = path.join(__dirname, '..');
        queueExports = require(path.join(root, 'default/modules/spawning/spawnQueue.js'));
    }
    return queueExports;
}

function testSharedRoute() {
    const route = [
        {exit: 1, room: 'W0N2'},
        {exit: 1, room: 'W0N3'},
        {exit: 1, room: 'W0N4'},
    ];
    const steps = shape.indexQuadRoute('W0N1', route);
    assert(steps.W0N1 && steps.W0N1.dir === 1 && steps.W0N1.x === 25 && steps.W0N1.y === 0
        && steps.W0N1.next === 'W0N2', 'the first hop is the north exit, got ' + JSON.stringify(steps.W0N1));
    assert(steps.W0N2 && steps.W0N2.next === 'W0N3' && steps.W0N3 && steps.W0N3.next === 'W0N4',
        'later rooms use the same route');
    assert(steps.W0N1.dir !== 7 && !steps.W1N1, 'the shared route does not leave west');
    const again = shape.indexQuadRoute('W0N1', route);
    assert(again.W0N1.x === steps.W0N1.x && again.W0N1.y === steps.W0N1.y && again.W0N1.dir === steps.W0N1.dir,
        'a second member gets the same exit tile');
}

function testInlandOffDoor() {
    const TOP = 1;
    assert(shape.inlandOffDoor(25, 49, TOP, 25) === TOP, 'the landing tile steps inland');
    assert(shape.inlandOffDoor(25, 48, TOP, 25) === 3, 'the door column steps aside');
    assert(shape.inlandOffDoor(27, 48, TOP, 25) === TOP, 'off the column, still shallow, keeps going inland');
    assert(shape.inlandOffDoor(27, 46, TOP, 25) === 0, '3 inland and off the column is clear to re-form');
}

function testReformTimeout() {
    assert(shape.quadTravelMode(14, false) === 'pack', 'a young unpack stays packed');
    assert(shape.quadTravelMode(15, false) === 'file', '15 ticks without a square travels in file');
    assert(shape.quadTravelMode(40, true) === 'pack', 'a formed square stays packed');
}

function testNoBounce() {
    assert(shape.mayLeaveTarget(true, false) === false, 'a body inside the target does not step back out');
    assert(shape.mayLeaveTarget(true, true) === true, 'a retreat may leave the target');
    assert(shape.mayLeaveTarget(false, false) === true, 'a body still outside may enter');
}

testSoloRangedQueues();
testQuadCross();
testSiegeSort();
function testDepart() {
    assert(shape.departBlock({here: 4, together: 4, age: 0, missing: false}) === '',
        'four bodies in range depart immediately');
    assert(shape.departBlock({here: 4, together: 2, age: 10, missing: false}).indexOf('spread') === 0,
        'a spread squad names the spread');
    assert(shape.departBlock({here: 4, together: 2, age: 50, missing: false}) === '',
        'all present departs when the clock ends');
    assert(shape.departBlock({here: 4, together: 4, age: 50, missing: true}) === '',
        'the clock also ends a missing-member wait');
    const exit = {x: 25, y: 0};
    const camp = {x: 20, y: 33};
    assert(shape.aheadOfExit({x: 20, y: 14}, exit, camp) === true, 'a body already north is not pulled back');
    assert(shape.aheadOfExit({x: 20, y: 40}, exit, camp) === false, 'a body south of the camp still gathers toward the exit');
}

function testWestEdge() {
    const TOP = 1;
    assert(shape.sideStall(2, 38, TOP) === true, 'x=2 beside the west wall is a stall when the exit is north');
    assert(shape.sideStall(1, 37, TOP) === true, 'x=1 is the same stall');
    assert(shape.sideStall(25, 1, TOP) === false, 'the north door is not a side stall');
    const route = [{exit: 7, room: 'W1N1'}, {exit: 1, room: 'W0N2'}];
    const steps = shape.indexQuadRoute('W0N1', route);
    assert(steps.W0N1.dir === 7, 'a west findRoute step is visible');
    assert(steps.W0N1.x === 0, 'that step is the west edge tile');
}

function testTargetHold() {
    assert(shape.targetHold(1, true, false) === 'inland', 'inside the target, a shallow body steps inland');
    assert(shape.targetHold(3, true, false) === 'hold', 'with someone still outside, the inside bodies hold off the exit');
    assert(shape.targetHold(4, false, false) === 'fight', 'once everyone is inside they fight from there');
    assert(shape.targetHold(1, true, true) === 'retreat', 'low HP is the retreat');
}

testSharedRoute();
testInlandOffDoor();
testReformTimeout();
testNoBounce();
function testDepartMoves() {
    const exit = {x: 25, y: 0};
    const from = {x: 16, y: 30};
    const dir = shape.stepTowardExit(from, exit);
    assert(dir === 1, 'depart go steps north toward the exit, got ' + dir);
    const next = {x: from.x, y: from.y - 1};
    const before = Math.max(Math.abs(from.x - exit.x), Math.abs(from.y - exit.y));
    const after = Math.max(Math.abs(next.x - exit.x), Math.abs(next.y - exit.y));
    assert(after < before, 'that step is closer to the exit');
    const again = shape.stepTowardExit(next, exit);
    assert(again === 1, 'the next tick still steps toward the exit');
    const west = shape.stepTowardExit({x: 4, y: 37}, exit);
    assert(west !== 7, 'x=4 is repathed toward the exit, not further west, got ' + west);
    const stepped = {x: 4, y: 36};
    const far = Math.max(Math.abs(4 - exit.x), Math.abs(37 - exit.y));
    const near = Math.max(Math.abs(stepped.x - exit.x), Math.abs(stepped.y - exit.y));
    assert(west === 1 && near < far, 'x=4,y=37 moves north toward 25,0');
}

testDepart();
testDepartMoves();
testWestEdge();
testTargetHold();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege squad ok');
