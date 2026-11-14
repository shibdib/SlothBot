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
function testWestEdge() {
    const route = [{exit: 7, room: 'W1N1'}, {exit: 1, room: 'W0N2'}];
    const steps = shape.indexQuadRoute('W0N1', route);
    assert(steps.W0N1.dir === 7, 'a west findRoute step is visible');
    assert(steps.W0N1.x === 0, 'that step is the west edge tile');
}

function testHomeExitLast() {
    const exit = {x: 25, y: 0};
    const pos = {x: 20, y: 32};
    const blocks = [{x: 20, y: 31, kind: 'structure'}];
    const into = shape.homeExitStep(pos, exit, [{x: 20, y: 31}], blocks);
    assert(into === null, 'homeExit does not step into the structure north of the leader');
    const around = [{x: 21, y: 31}];
    const step = shape.homeExitStep(pos, exit, around, blocks);
    assert(step && step.dir === 2 && step.x === 21 && step.y === 31,
        'the complete path steps around the structure, got ' + JSON.stringify(step));
    const before = Math.max(Math.abs(pos.x - exit.x), Math.abs(pos.y - exit.y));
    const after = Math.max(Math.abs(step.x - exit.x), Math.abs(step.y - exit.y));
    assert(after < before, 'that step is closer to the shared exit');
    const prior = [
        {path: 'shibMove', via: 'shibMove', x: 25, y: 0, rc: 0, fat: 0},
    ];
    const moves = shape.sealHomeMoves(prior, {
        committed: true, allHome: true, pos: pos, exit: exit, path: around, blocks: blocks,
    });
    const last = moves[moves.length - 1];
    assert(last.path === 'homeExit' && last.dir === 2 && last.x === 21 && last.y === 31,
        'the last move is the open path tile, got ' + JSON.stringify(last));
    const stuck = shape.sealHomeMoves(prior, {
        committed: true, allHome: true, pos: pos, exit: exit, path: [{x: 20, y: 31}], blocks: blocks,
    });
    assert(stuck.length === 1 && stuck[0].path === 'shibMove', 'a blocked direction is not issued');
    const targets = shape.fileHomeTargets([
        {name: 'L', x: 20, y: 32},
        {name: 'a', x: 19, y: 34},
        {name: 'b', x: 21, y: 35},
        {name: 'c', x: 18, y: 33},
    ], exit, true);
    assert(targets.L.x === 25 && targets.L.y === 0 && targets.a.x === 25 && targets.c.y === 0,
        'file at home sends every body to the shared exit, got ' + JSON.stringify(targets));
    const camp = shape.fileHomeTargets([{name: 'a', x: 19, y: 34}], exit, false);
    assert(!camp.a, 'before file, this helper does not retarget the gather');
    const bag = [];
    for (let i = 0; i < 405; i++) shape.pushQuadTrace(bag, {t: i}, 400);
    assert(bag.length === 400 && bag[0].t === 5 && bag[399].t === 404, 'the move trace stays a 400 ring');
}

testSharedRoute();
testInlandOffDoor();
testReformTimeout();
testNoBounce();
function testMoveGuards() {
    assert(shape.rawDirOpen([{kind: 'wall'}]) === false, 'a wall tile is not a raw step');
    assert(shape.rawDirOpen([{kind: 'structure'}]) === false, 'a structure tile is not a raw step');
    assert(shape.rawDirOpen([{kind: 'creep', moving: false}]) === false, 'a stationary creep blocks the step');
    assert(shape.rawDirOpen([{kind: 'plain'}]) === true, 'plain ground is a step');
    assert(shape.rawDirOpen([{kind: 'creep', moving: true}]) === true, 'a creep that is leaving the tile does not block');
    assert(shape.splitWaitDone(39, 40) === false, 'the squad still waits for a straggler at 39 ticks');
    assert(shape.splitWaitDone(40, 40) === true, 'after 40 ticks the bodies already across continue');
    assert(shape.chokeNeedsFile(1) === true, 'a one-tile exit files the quad');
    assert(shape.chokeNeedsFile(2) === false, 'a two-tile exit stays packed');
    assert(shape.posChanged({x: 1, y: 31, room: 'W0N1'}, {x: 1, y: 31, room: 'W0N2'}) === true,
        'a room change counts as movement');
    assert(shape.posChanged({x: 1, y: 31, room: 'W0N1'}, {x: 1, y: 31, room: 'W0N1'}) === false,
        'the same tile is not movement');
    assert(shape.retreatLatch(true, true, 0, true) === true, 'a retreat stays on while the squad is still in the target');
    assert(shape.retreatLatch(true, false, 10, true) === true, 'leaving the target does not re-enter on the next tick');
    assert(shape.retreatLatch(true, false, 30, true) === false, 'a recovered squad may re-enter after the latch');
    assert(shape.dojoFault({kind: 'dir-wall', blocks: [{kind: 'wall'}]}) === 'dir-wall', 'a wall step is an assertion');
    assert(shape.dojoFault({kind: 'move-stuck', rc: 0, fatigue: 0, swap: true, issued: true, moved: false, streak: 1}) === '',
        'one tick blocked by a squadmate who is leaving is traffic, not a stall');
    assert(shape.dojoFault({kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false, streak: 3}) === 'move-stuck',
        'three OK moves that do not change position are a stall');
    assert(shape.dojoFault({kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false, blocked: true, creepBlock: false, streak: 1}) === 'move-stuck',
        'a step into blocked terrain is a stall on the first tick');
    assert(shape.clusterLoose([{x: 27, y: 48}, {x: 27, y: 47}, {x: 28, y: 47}, {x: 27, y: 46}]) === true,
        'a T just inside the door is a tight cluster and should travel');
    assert(shape.dojoFault({kind: 'gap', rooms: 3, ticks: 1}) === 'squad-far', 'three rooms from the leader is an assertion');
    assert(shape.dojoFault({kind: 'gap', rooms: 2, ticks: 51}) === 'squad-lag', 'two rooms for 51 ticks is an assertion');
    assert(shape.dojoFault({kind: 'still', committed: true, ticks: 25}) === 'squad-still', '25 ticks without a step is an assertion');
    assert(shape.dojoFault({kind: 'flip', transitions: 5}) === 'phase-flip', 'five retreat/enter flips is an assertion');
    const wrapped = [{via: 'move', nested: true}, {via: 'shibMove', nested: false}];
    assert(shape.engineIntentCount(wrapped) === 1, 'a shibMove and its inner move are one engine intent');
    const squadWrapped = [{via: 'move', nested: true}, {via: 'shibSquadMovement', nested: false}];
    assert(shape.engineIntentCount(squadWrapped) === 1, 'a squad step and its inner move are one engine intent');
    const twice = [{via: 'move', nested: false}, {via: 'move', nested: false}];
    assert(shape.engineIntentCount(twice) === 2, 'two bare moves are two engine intents');
    const tired = [{via: 'move', nested: false, rc: -11}, {via: 'move', nested: false, rc: 0}];
    assert(shape.engineIntentCount(tired) === 1, 'ERR_TIRED then OK is one engine intent');
    assert(shape.dojoFault({kind: 'dir-wall', blocks: [{kind: 'wall'}], edgeExit: true}) === '',
        'an exit step that samples as wall is not dir-wall');
    assert(shape.dojoFault({kind: 'multi', count: shape.engineIntentCount(wrapped)}) === '',
        'the wrapped inner move is not a multi-move');
    assert(shape.dojoFault({kind: 'multi', count: shape.engineIntentCount(twice)}) === 'multi-move',
        'two engine-level moves in one tick are an assertion');
    assert(shape.dojoFault({kind: 'path', incomplete: true, squadDest: true}) === 'path-incomplete',
        'an incomplete path to the squad destination is an assertion');
    assert(shape.dojoFault({kind: 'recycle', boosted: true, opLive: true, recycled: true}) === 'boost-recycle',
        'recycling a boosted creep on a live op is an assertion');
    assert(shape.dojoFault({kind: 'transit', ticks: 100}) === 'transit-stall', '100 ticks without closing on the target is an assertion');
    assert(shape.survivorRecycle(2, false, false) === true, 'two survivors outside home and the target go home');
    assert(shape.survivorRecycle(2, false, true) === false, 'a pair still in the target is not pulled home by this rule');
}

testWestEdge();
testHomeExitLast();
testMoveGuards();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege squad ok');
