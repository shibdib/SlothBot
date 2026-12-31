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
    assert(role.indexOf('catchUpRoute') === -1, 'committed travel does not solo-path a straggler');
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
    assert(shape.dojoFault({kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false, streak: 3, labWait: true}) === '',
        'a lab wait is a chosen hold, not a stall');
    assert(shape.dojoFault({kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false, streak: 3, hold: true}) === '',
        'an explicit hold is not a stall');
    assert(shape.dojoFault({kind: 'move-stuck', rc: 0, fatigue: 0, swap: false, issued: true, moved: false, streak: 3, labWait: true, boostOpen: false}) === 'move-stuck',
        'a finished body holding a stand is a stall, not a lab wait');
    assert(shape.boostParkRange(false) === 2 && shape.boostParkRange(true) === 1,
        'wait off the stand until the lab is ready, then step on');
    assert(shape.boostClearRange() === 3 && shape.onBoostPad(2) === true && shape.onBoostPad(3) === false,
        'a finished body must leave the Chebyshev-2 wait ring');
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
    const dropped = [{via: 'move', nested: false, rc: 0}, {via: 'move', nested: false, rc: 0, later: 1}];
    assert(shape.engineIntentCount(dropped) === 1,
        'a later=1 call the wrapper dropped is not a second intent');
    assert(shape.engineIntent('move', false, 0, 1) === false,
        'engineIntent itself ignores a dropped later call');
    assert(shape.engineIssueBlocked({
        waveOpen: false, committed: false, waitFor: 4, live: 3,
    }) === true, 'an incomplete waitFor wave is not an engine write');
    assert(shape.engineIssueBlocked({
        waveOpen: false, committed: true, waitFor: 4, live: 3,
    }) === false, 'a committed remnant below waitFor is still the engine');
    assert(shape.dojoFault({kind: 'path', incomplete: true, squadDest: true}) === 'path-incomplete',
        'an incomplete path to the squad destination is an assertion');
    assert(shape.dojoFault({kind: 'recycle', boosted: true, opLive: true, recycled: true}) === 'boost-recycle',
        'recycling a boosted creep on a live op is an assertion');
    assert(shape.dojoFault({kind: 'transit', ticks: 100}) === 'transit-stall', '100 ticks without closing on the target is an assertion');
    const clock = {};
    shape.watchBaseline(clock, 'reform', false, false, 0, 10);
    shape.watchBaseline(clock, 'reform', false, false, 0, 400);
    assert(clock.progressTick === 10, 'forming keeps the baseline while it is still the same phase');
    shape.watchBaseline(clock, 'travel', true, false, 0, 401);
    assert(clock.progressTick === 401 && clock.stillTick === 401, 'forming to transit resets the stall clock');
    shape.watchBaseline(clock, 'travel', true, false, 12, 500);
    assert(clock.stillTick === 500 && clock.progressTick === 500, 'fatigue is not a stall');
    const hold = shape.squadMoveDecision(0, shape.movePriority(true, 'hold', 0));
    const pack = shape.squadMoveDecision(hold.rank, shape.movePriority(true, 'pack', 1));
    const again = shape.squadMoveDecision(pack.rank, shape.movePriority(false, '', 1));
    const reform = shape.squadMoveDecision(0, shape.movePriority(true, 'reform', 6));
    const rolled = shape.squadMoveDecision(reform.rank, shape.movePriority(true, 'pack', 1));
    assert(shape.oscillateFault([
        {x: 18, y: 36, room: 'W0N1'},
        {x: 19, y: 35, room: 'W0N1'},
        {x: 18, y: 36, room: 'W0N1'},
    ]) === '', 'one rotate reversal is not an oscillation');
    assert(shape.oscillateFault([
        {x: 24, y: 20, room: 'W0N3'},
        {x: 25, y: 20, room: 'W0N3'},
        {x: 24, y: 20, room: 'W0N3'},
        {x: 25, y: 21, room: 'W0N3'},
    ], {formed: true, centroidMoved: true}) === '', 'a formed square whose centroid moves does not oscillate');
    assert(shape.oscillateFault([
        {x: 18, y: 36, room: 'W0N1'},
        {x: 19, y: 35, room: 'W0N1'},
        {x: 18, y: 36, room: 'W0N1'},
        {x: 19, y: 35, room: 'W0N1'},
    ]) === 'oscillate', 'two full cycles on the same two tiles is an oscillation');
    assert(shape.dojoFault({kind: 'oscillate', caller: 'stepOffBoostLab'}) === 'oscillate',
        'oscillation is its own assertion');
    assert(shape.squadOwnsBody({grouped: true, boostAttempt: true}) === true, 'a grouped body belongs to the squad once boosting is finished');
    assert(shape.squadOwnsBody({
        grouped: true,
        boosts: {requestedBoosts: {XZHO2: {boost: 'XZHO2'}}},
    }) === false, 'a member still owed a boost is not owned by the squad');
    const labWalk = shape.squadMoveDecision(0, shape.movePriority(false, 'creep', 0));
    assert(labWalk.apply && !labWalk.later, 'the lab walk is kept while the squad has not claimed the body');
    assert(shape.boostsPending({boostAttempt: true, neededBoosts: {XZHO2: 1}}) === false, 'boostAttempt means the labs are done');
    assert(shape.squadOwnsBody({grouped: true, boostAttempt: true}, [
        {boosts: {requestedBoosts: {XZHO2: {boost: 'XZHO2'}}}},
    ]) === false, 'an open claim on any wave-mate keeps a finished body unowned');
    assert(shape.waveBoostOpen([
        {boostAttempt: true},
        {boosts: {requestedBoosts: {XLHO2: {boost: 'XLHO2'}}}},
    ]) === true, 'one open claim opens the whole wave');
    assert(shape.creepBlocksStand({id: 'a'}, 'b') === true, 'a creep that has not moved blocks the lab stand');
    assert(shape.creepBlocksStand({id: 'a', _movedThisTick: true}, 'b') === false, 'a creep already stepping off does not block the stand');
    assert(shape.creepBlocksStand({id: 'b'}, 'b') === false, 'a body does not block its own stand');
    const occupied = shape.labStand({x: 18, y: 34}, {x: 19, y: 32}, function (x, y) {
        return (x === 18 && y === 34) || (x === 19 && y === 33);
    }, 1);
    assert(occupied && !(occupied.x === 19 && occupied.y === 33),
        'boost travel does not stand on a tile an unmoved creep still holds, ' + JSON.stringify(occupied));
    const packed = shape.labStand({x: 18, y: 34}, {x: 20, y: 34}, function () { return true; }, 1);
    assert(!packed, 'no stand when every adjacent tile is occupied — do not issue a doomed move');
    const boosting = [
        {name: 'a', leader: true, pending: true},
        {name: 'b', pending: false},
        {name: 'c', pending: true},
        {name: 'd', pending: true},
    ];
    assert(shape.pickWaveLeader(boosting) === 'b', 'a finished body leads while mates are still boosting');
    boosting[0].pending = false;
    assert(shape.pickWaveLeader(boosting) === 'a', 'a finished leader is kept on the next bind');
    const stand = shape.labStand({x: 18, y: 34}, {x: 19, y: 32}, function (x, y) {
        return x === 18 && y === 34;
    }, 1);
    assert(stand && !(stand.x === 18 && stand.y === 34)
        && Math.max(Math.abs(stand.x - 18), Math.abs(stand.y - 34)) === 1,
        'boost travel stands beside the lab, not on it, ' + JSON.stringify(stand));
    assert(!hold.apply && hold.rank === 1 && pack.apply && !pack.later,
        'a hold does not own the move, so the exit roll still steps');
    assert(!again.apply && again.later, 'a later non-squad shibMove is marked later and dropped');
    assert(rolled.apply && rolled.rank === 3, 'pack replaces a reform step that ran first');
    const engine = require('../default/modules/squadEngine.js');
    const swamp = engine.openCost(function (x, y) {
        if (x >= 10 && x <= 13 && y >= 20 && y <= 23) return 5;
        if (y === 18) return 3;
        return 'plain';
    });
    const heavy = engine.plan({
        members: [
            {name: 'H0', x: 10, y: 20, room: 'W0N1', leader: true},
            {name: 'H1', x: 11, y: 20, room: 'W0N1'},
            {name: 'H2', x: 10, y: 22, room: 'W0N1'},
            {name: 'H3', x: 12, y: 21, room: 'W0N1'},
        ],
        time: 3,
        sq: {phase: 'travel', since: 1, shape: 'pack'},
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        colony: 'W0N1',
        hubs: [{x: 11, y: 21}],
        costAt: swamp,
        facing: 0,
    });
    const heavyAnchor = heavy.sq && heavy.sq.reform;
    assert(heavyAnchor && (heavyAnchor.ax < 9 || heavyAnchor.ax > 12 || heavyAnchor.ay < 19 || heavyAnchor.ay > 22),
        'a heavy form-up does not sit the 2x2 on swamp or the spawn hub, ' + JSON.stringify(heavyAnchor));
    const sticky = engine.plan({
        members: [
            {name: 'A', x: 22, y: 29, room: 'W0N1', leader: true},
            {name: 'B', x: 30, y: 30, room: 'W0N1'},
            {name: 'C', x: 31, y: 31, room: 'W0N1'},
            {name: 'D', x: 32, y: 32, room: 'W0N1'},
        ],
        time: 9,
        sq: {
            phase: 'reform', since: 1, shape: 'pack', why: 'pack',
            reform: {
                ax: 22, ay: 29,
                assign: {A: {x: 22, y: 29}, B: {x: 23, y: 29}, C: {x: 22, y: 30}, D: {x: 23, y: 30}},
            },
        },
        committed: true,
        dest: 'W0N4',
        goalRoom: 'W0N4',
        colony: 'W0N1',
        costAt: engine.openCost(null),
        facing: 0,
    });
    const stuck = sticky.sq && sticky.sq.reform;
    assert(stuck && stuck.ax === 22 && stuck.ay === 29,
        'a saved anchor stays once a member is seated, ' + JSON.stringify(stuck));
    testColonyTraffic(engine);
    assert(shape.survivorRecycle(2, false, false) === true, 'two survivors outside home and the target go home');
    assert(shape.survivorRecycle(2, false, true) === false, 'a pair still in the target is not pulled home by this rule');
    const quad = {destination: 'W0N3', operation: 'roomDenial', initialFormUp: true,
        misc: {waitFor: 2, committedSize: 4, sealed: true, loadout: 'ranged'}};
    const homeMate = {destination: 'W0N3', operation: 'roomDenial', initialFormUp: true,
        misc: {waitFor: 4, committedSize: 4, sealed: true, loadout: 'ranged'}};
    assert(shape.isCommitMate(quad, homeMate) === true,
        'a waitFor:2 leftover still matches its waitFor:4 commit mate');
    assert(shape.shouldDisband(2, 4, true, true) === true,
        'a dest leftover with a home-walking mate disbands');
    assert(shape.shouldDisband(2, 4, true, false) === false,
        'a dest pair with no mate left stays to chip');
    assert(shape.shouldDisband(2, 4, false, false) === true,
        'a corridor remnant of a quad goes home');
    assert(shape.shouldDisband(2, 2, false, false) === false,
        'a spawned duo does not disband on committedSize 2');
    assert(shape.shouldDisband(4, 4, false, true) === false,
        'a full commit never disbands, even with a leftover remnantHome latch');
    assert(shape.shouldDisband(4, 4, false, false) === false,
        'a full commit in staging is not a remnant');
}

function testColonyTraffic(engine) {
    engine.resetHeap();
    global.OK = 0;
    global.FIND_CREEPS = 2;
    global.FIND_STRUCTURES = 1;
    global.FIND_MY_SPAWNS = 3;
    global.LOOK_CREEPS = 'creep';
    global.TERRAIN_MASK_WALL = 1;
    global.TERRAIN_MASK_SWAMP = 2;
    const heavy = [];
    for (let i = 0; i < 10; i++) heavy.push({type: 'tough', hits: 100});
    for (let i = 0; i < 20; i++) heavy.push({type: 'ranged_attack', hits: 100});
    for (let i = 0; i < 10; i++) heavy.push({type: 'move', hits: 100});
    for (let i = 0; i < 10; i++) heavy.push({type: 'heal', hits: 100});
    const spots = [
        {n: 'H0', x: 10, y: 20, leader: true},
        {n: 'H1', x: 11, y: 20},
        {n: 'H2', x: 10, y: 22},
        {n: 'H3', x: 12, y: 21},
    ];
    const squad = [];
    for (let i = 0; i < spots.length; i++) {
        const s = spots[i];
        squad.push({
            id: s.n, name: s.n, my: true, hits: 5000, hitsMax: 5000, fatigue: 0, spawning: false,
            body: heavy.slice(),
            memory: {
                leader: !!s.leader, role: 'longbowSquad', destination: 'W0N4', colony: 'W0N1',
                sq: {}, misc: {formColony: 'W0N1', sealed: true},
            },
            pos: {x: s.x, y: s.y, roomName: 'W0N1'},
            room: null,
            move: function (dir) { this._dir = dir; return 0; },
        });
    }
    const hauler = {
        id: 'haul', name: 'haul', my: true, spawning: false, fatigue: 0,
        memory: {role: 'hauler'},
        pos: {x: 40, y: 40, roomName: 'W0N1'},
        move: function (dir) { this._dir = dir; return 0; },
    };
    const creeps = squad.concat([hauler]);
    const structures = [{pos: {x: 11, y: 21}, structureType: 'spawn', my: true}];
    for (let x = 8; x <= 16; x++) structures.push({pos: {x: x, y: 18}, structureType: 'road'});
    const room = {
        name: 'W0N1',
        find: function (kind) {
            if (kind === global.FIND_MY_SPAWNS) return [{pos: {x: 11, y: 21}, structureType: 'spawn', my: true}];
            if (kind === global.FIND_STRUCTURES) return structures;
            if (kind === global.FIND_CREEPS) return creeps;
            return [];
        },
        lookForAt: function (type, x, y) {
            if (type !== global.LOOK_CREEPS && type !== 'creep') return [];
            const out = [];
            for (let i = 0; i < creeps.length; i++) {
                if (creeps[i].pos.x === x && creeps[i].pos.y === y) out.push(creeps[i]);
            }
            return out;
        },
        getTerrain: function () {
            return {get: function (x, y) {
                if (x >= 10 && x <= 13 && y >= 20 && y <= 23) return 2;
                return 0;
            }};
        },
    };
    for (let i = 0; i < squad.length; i++) squad[i].room = room;
    hauler.room = room;
    global.Game = {
        time: 20,
        rooms: {W0N1: room},
        map: {getRoomTerrain: function () { return room.getTerrain(); }},
        getObjectById: function () { return null; },
    };
    global.Memory = {};
    const role = {
        creep: squad[0],
        squadForWave: function () { return squad; },
        isSquadCommitted: function () { return true; },
    };
    engine.run(role);
    const formed = squad[0].memory.sq && squad[0].memory.sq.reform;
    assert(formed, 'heavy bodies form a 2x2 in the colony, ' + JSON.stringify(squad[0].memory.sq));
    if (!formed) return;
    const tiles = [[0, 0], [1, 0], [0, 1], [1, 1]];
    let swamp = false;
    let hub = false;
    let road = false;
    for (let i = 0; i < tiles.length; i++) {
        const x = formed.ax + tiles[i][0];
        const y = formed.ay + tiles[i][1];
        if (x >= 10 && x <= 13 && y >= 20 && y <= 23) swamp = true;
        if (y === 18) road = true;
        if (Math.max(Math.abs(x - 11), Math.abs(y - 21)) <= 2) hub = true;
    }
    assert(!swamp && !hub && !road,
        'the colony anchor stays off swamp, the spawn, and the hub road, ' + JSON.stringify(formed));
    const seat = formed.assign.H0;
    const blocked = formed.assign.H1;
    squad[0].pos.x = seat.x;
    squad[0].pos.y = seat.y;
    hauler.pos.x = blocked.x;
    hauler.pos.y = blocked.y;
    global.Game.time = 21;
    engine.run(role);
    assert(hauler._dir, 'a hauler standing on a forming slot is asked to move, dir ' + hauler._dir
        + ' slot ' + JSON.stringify(blocked) + ' hub ' + (squad[0].memory.sq && squad[0].memory.sq.hubBlock)
        + ' at ' + hauler.pos.x + ',' + hauler.pos.y);
    global.Game.time = 22;
    engine.run(role);
    assert(!squad[0].memory.sq.reform,
        'two ticks of colony traffic drops the anchor so the squad can re-form');
}

function testBoostWave() {
    const lab = {x: 18, y: 34};
    const pad = shape.labPad(lab, {x: 19, y: 35});
    assert(pad && Math.max(Math.abs(pad.x - lab.x), Math.abs(pad.y - lab.y)) === 2,
        'a mate who needs the lab gets the parked body off the pad, ' + JSON.stringify(pad));
    assert(Math.max(Math.abs(pad.x - 19), Math.abs(pad.y - 35)) === 1, 'that step is one tile');
    const hold = shape.squadMoveDecision(0, shape.movePriority(true, 'hold', 0));
    const off = shape.squadMoveDecision(hold.rank, shape.movePriority(true, 'pad', 4));
    assert(off.apply && off.rank === 3, 'the squad owner issues the step-off ahead of a forming hold');
    assert(shape.winningMove(1) === false && shape.winningMove(0) === true, 'a dropped move is not the winning intent');
    assert(shape.dojoFault({kind: 'blocked-pad'}) === 'blocked-pad', 'failing to leave the pad is its own fault');
    const engine = require('../default/modules/squadEngine.js');
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const members = [
        {name: 'A', x: pad.x, y: pad.y, room: 'W0N1', leader: true},
        {name: 'B', x: 20, y: 32, room: 'W0N1'},
        {name: 'C', x: 22, y: 30, room: 'W0N1'},
        {name: 'D', x: 23, y: 31, room: 'W0N1'},
    ];
    let sq = {phase: 'travel', since: 1, shape: 'pack'};
    let formed = false;
    for (let t = 1; t <= 16; t++) {
        const planned = engine.plan({
            members: members, time: t, sq: sq,
            committed: true, dest: 'W0N1', goalRoom: 'W0N1', colony: 'W0N1',
            costAt: engine.openCost(null), facing: 0,
        });
        sq = planned.sq;
        for (let i = 0; i < members.length; i++) {
            const step = planned.intents[members[i].name];
            const dir = step && step.dir || 0;
            if (!dir) continue;
            members[i].x += DX[dir];
            members[i].y += DY[dir];
        }
        if (engine.isSquare(members)) {
            formed = true;
            break;
        }
    }
    assert(formed, 'once the pads are clear the four finish forming, ' + members.map(function (m) {
        return m.name + '@' + m.x + ',' + m.y;
    }).join(' '));
}

function testBoostParkStays() {
    const engine = require('../default/modules/squadEngine.js');
    const DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
    const DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
    const lab = {x: 18, y: 34};
    const members = [
        {name: 'P', x: 18, y: 36, room: 'W0N1', leader: true},
        {name: 'B', x: 22, y: 30, room: 'W0N1'},
        {name: 'C', x: 23, y: 30, room: 'W0N1'},
        {name: 'D', x: 22, y: 31, room: 'W0N1'},
    ];
    const mem = {grouped: true, leader: true, initialFormUp: true, misc: {sealed: true}, boostAttempt: true};
    assert(shape.squadOwnsBody(mem) === true, 'commit makes the squad the only mover');
    let sq = {phase: 'travel', since: 1, shape: 'pack'};
    let onSlot = -1;
    let slot = null;
    for (let t = 1; t <= 12; t++) {
        const planned = engine.plan({
            members: members, time: t, sq: sq,
            committed: true, dest: 'W0N1', goalRoom: 'W0N1', colony: 'W0N1',
            costAt: engine.openCost(null), facing: 0,
        });
        sq = planned.sq;
        const parked = members[0];
        const nearLab = Math.max(Math.abs(parked.x - lab.x), Math.abs(parked.y - lab.y)) === 1;
        if (nearLab) {
            assert(shape.squadOwnsBody(mem) === true, 'adjacent to the lab after commit does not restore the park move');
        }
        const step = planned.intents.P;
        const dir = step && step.dir || 0;
        if (dir) {
            parked.x += DX[dir];
            parked.y += DY[dir];
        }
        for (let i = 1; i < members.length; i++) {
            const other = planned.intents[members[i].name];
            const d = other && other.dir || 0;
            if (!d) continue;
            members[i].x += DX[d];
            members[i].y += DY[d];
        }
        const assign = planned.sq && planned.sq.reform && planned.sq.reform.assign;
        const mine = assign && assign.P;
        if (mine && parked.x === mine.x && parked.y === mine.y && onSlot < 0) {
            onSlot = t;
            slot = mine;
        }
        if (onSlot > 0 && t > onSlot) {
            assert(parked.x === slot.x && parked.y === slot.y,
                'tick ' + t + ' the boosted body left its slot for the lab pad');
        }
        if (onSlot > 0 && t >= onSlot + 3) break;
    }
    assert(onSlot > 0, 'the boosted body reaches its slot, last pos ' + members[0].x + ',' + members[0].y);
    assert(members[0].x !== 18 || members[0].y !== 36, 'it does not finish on the post-boost pad');
}

testWestEdge();
testHomeExitLast();
testMoveGuards();
testBoostParkStays();
testBoostWave();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('siege squad ok');
