'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('ok ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + e.message);
    }
}
function eq(actual, expected, msg) {
    if (actual !== expected) {
        throw new Error((msg || 'not equal') + ': expected ' + expected + ', got ' + actual);
    }
}

const homeDefense = require(path.join(__dirname, '..', 'default', 'modules', 'module.homeDefense.js'));
const militaryBudget = require(path.join(__dirname, '..', 'default', 'modules', 'militaryBudget.js'));

function baseView(over) {
    return Object.assign({
        armed: true, threatLevel: 2, ttl: 1000, distance: 1,
        hostilePower: 10, hostileDps: 10, hostileHeal: 0,
        parts: {attack: 0, ranged: 1, heal: 0, work: 0},
        soloPower: 300, player: false, boosted: false,
        existingPower: 0, existingCreeps: 0,
    }, over || {});
}

function makeGame(extra) {
    return Object.assign({
        time: 100,
        rooms: {},
        creeps: {},
        map: {getRoomLinearDistance: () => 1, describeExits: () => ({})},
    }, extra || {});
}

function loadSpawnMisc(game, opts) {
    const o = opts || {};
    const calls = {queue: [], clear: []};
    const stubs = {
        militaryBudget: Object.assign({}, militaryBudget, {
            opCounts: o.opCounts || (() => ({forming: 0, committed: 0})),
            blocked: () => false,
            noteWave: () => {},
        }),
        spawnQueue: {
            queueCreepIfNeeded: (arg) => { calls.queue.push(arg); },
            clearRoomRoleQueue: () => {},
            clearOpQueueRole: (role, dest, op) => { calls.clear.push({role, dest, op}); },
        },
    };
    const code = fs.readFileSync(
        path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnMisc.js'), 'utf8');
    const sandbox = {
        module: {exports: {}},
        exports: {},
        require(name) {
            if (name === 'module.homeDefense') return homeDefense;
            if (name === 'militaryBudget') return stubs.militaryBudget;
            if (name === 'spawnState') return {};
            if (name === 'spawnFlow') return {getFlowContext: () => ({trendOk: true}), spawnEnergyState: () => 2};
            if (name === 'spawnCounts') {
                return {getCreepCount: () => 0, getBodyAbilityPower: () => ({attack: 300, effectiveHeal: 0, defense: 0})};
            }
            if (name === 'spawnQueue') return stubs.spawnQueue;
            if (name === 'bodyHelpers') {
                return {roomHasStableWorkingSet: () => true, roomInSpawnRecovery: () => false, roomSpawnStarved: () => false};
            }
            throw new Error('unexpected require: ' + name);
        },
        console: {log() {}, error() {}},
        Game: game,
        Memory: {},
        INTEL: o.intel || {},
        PRIORITIES: {borderPatrol: 10, remoteHarvester: 20, hauler: 5, mineralHarvester: 15, priority: 1, secondary: 2, high: 3, medium: 4},
        WORK: 'work', RANGED_ATTACK: 'ranged_attack', HEAL: 'heal', MOVE: 'move',
        STRUCTURE_CONTAINER: 'container',
        log: {a() {}, e() {}, d() {}, w() {}, i() {}},
    };
    sandbox.exports = sandbox.module.exports;
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, {filename: 'spawnMisc.js'});
    return {exports: sandbox.module.exports, calls, sandbox};
}

check('small player threat is a solo, not a minimum squad', () => {
    const plan = homeDefense.remoteResponsePlan(baseView({player: true}));
    eq(plan.queue, 'solo', 'queue');
});

check('weak healer backing a weak attacker still fits a solo', () => {
    const plan = homeDefense.remoteResponsePlan(baseView({
        player: true, hostilePower: 16, hostileDps: 10, hostileHeal: 12,
        parts: {attack: 0, ranged: 1, heal: 1, work: 0},
    }));
    eq(plan.queue, 'solo', 'queue');
});

check('sustained healed wave is not a solo', () => {
    const plan = homeDefense.remoteResponsePlan(baseView({
        hostilePower: 98, hostileDps: 50, hostileHeal: 48,
        parts: {attack: 0, ranged: 5, heal: 4, work: 0},
    }));
    eq(plan.queue, 'squad', 'queue');
});

check('quad only when a duo cannot hold the wave', () => {
    eq(homeDefense.remoteResponsePlan(baseView({
        hostilePower: 600, hostileDps: 600, parts: {attack: 0, ranged: 20, heal: 0, work: 0},
    })).queue, 'quad', 'large threat');
    eq(homeDefense.remoteResponsePlan(baseView({
        hostilePower: 300, hostileDps: 300, parts: {attack: 0, ranged: 10, heal: 0, work: 0},
    })).queue, 'squad', 'medium threat');
});

check('tower coverage in an owned room suppresses the spawn', () => {
    const plan = homeDefense.remoteResponsePlan(baseView({towerPower: 600}));
    eq(plan.queue, 'none', 'queue');
    eq(plan.reason, 'towers', 'reason');
});

check('towers do not suppress an edge dancer', () => {
    const plan = homeDefense.remoteResponsePlan(baseView({towerPower: 600, edge: true}));
    eq(plan.queue, 'solo', 'queue');
});

check('towers do not suppress a boosted body alone', () => {
    const plan = homeDefense.remoteResponsePlan(baseView({towerPower: 600, boosted: true}));
    eq(plan.queue, 'solo', 'queue');
});

check('a healer out-healing the towers negates tower help', () => {
    const plan = homeDefense.remoteResponsePlan(baseView({
        towerPower: 100, hostilePower: 260, hostileDps: 200, hostileHeal: 120,
        parts: {attack: 0, ranged: 10, heal: 10, work: 0},
    }));
    eq(plan.queue, 'squad', 'queue');
});

check('gated quad downgrade releases the forming wave', () => {
    const gated = militaryBudget.borderDecision({needSquad: true, wantQuad: true, gated: true, forming: 2, committed: 0});
    eq(gated.queue, 'squad', 'gated queue');
    eq(gated.waitFor, 2, 'gated waitFor');
    eq(gated.release, true, 'gated release');
    const ungated = militaryBudget.borderDecision({needSquad: true, wantQuad: true, gated: false, forming: 2, committed: 0});
    eq(ungated.waitFor, 4, 'ungated waitFor');
    eq(ungated.release, false, 'ungated release');
    const solo = militaryBudget.borderDecision({needSquad: false, wantQuad: false, gated: false, forming: 2, committed: 0});
    eq(solo.queue, 'solo', 'solo queue');
    eq(solo.release, true, 'solo release');
});

check('stamped boosted threat is boost-adjusted for ranged and heal', () => {
    const game = makeGame();
    const loaded = loadSpawnMisc(game);
    const view = loaded.exports.remoteThreatView({name: 'W0N0'}, 'W1N0', {
        threatLevel: 3, invaderTTL: game.time + 1000, hostilePower: 0,
        hostileParts: {attack: 0, ranged: 10, heal: 5, work: 0}, hostileBoosted: true,
    });
    eq(view.hostileDps, 200, 'boosted ranged dps');
    eq(view.hostileHeal, 120, 'boosted heal');
    eq(view.boosted, true, 'boosted flag');
});

check('live owned room reports tower power and edge, and towers size the plan', () => {
    const hostile = {
        owner: {username: 'Invader'},
        body: [{type: 'ranged_attack', hits: 100}],
        pos: {x: 28, y: 25}, ticksToLive: 1000, combatPower: 10,
    };
    const tower = {pos: {x: 25, y: 25}, store: {energy: 1000}};
    const vis = {controller: {my: true, level: 8}, towers: [tower], hostileCreeps: [hostile]};
    const game = makeGame({rooms: {W1N0: vis}});
    const loaded = loadSpawnMisc(game);
    const intel = {threatLevel: 2, invaderTTL: 1100, hostilePower: 0};
    const view = loaded.exports.remoteThreatView({name: 'W0N0'}, 'W1N0', intel);
    eq(view.towerPower, 600, 'tower power at range 3');
    eq(view.edge, false, 'not edge');
    const plan = homeDefense.remoteResponsePlan(Object.assign({}, view, {soloPower: 300}));
    eq(plan.queue, 'none', 'plan queue with towers');
    eq(plan.reason, 'towers', 'plan reason with towers');
    vis.hostileCreeps = [Object.assign({}, hostile, {pos: {x: 0, y: 25}})];
    const edgeView = loaded.exports.remoteThreatView({name: 'W0N0'}, 'W1N0', intel);
    eq(edgeView.edge, true, 'edge flagged');
});

check('solo downgrade releases forming squad without double-spawning a solo', () => {
    const dest = 'W1N0';
    const forming = (id) => ({
        id, my: true, combatPower: 0,
        memory: {role: 'longbowSquad', operation: 'borderPatrol', destination: dest, misc: {waitFor: 4}},
    });
    const game = makeGame({creeps: {a: forming('a'), b: forming('b')}});
    const intel = {};
    intel[dest] = {
        threatLevel: 2, invaderTTL: 1100, hostilePower: 10,
        hostileParts: {attack: 0, ranged: 1, heal: 0, work: 0}, hostileBoosted: false,
    };
    const loaded = loadSpawnMisc(game, {intel, opCounts: () => ({forming: 2, committed: 0})});
    loaded.exports.queueBorderPatrol({name: 'W0N0'}, dest, false);
    eq(game.creeps.a.memory.misc.waitFor, 1, 'released to solo wait');
    eq(game.creeps.b.memory.misc.waitFor, 1, 'released to solo wait');
    const soloQueues = loaded.calls.queue.filter((q) => q.role === 'longbow');
    eq(soloQueues.length, 0, 'no duplicate solo queued while forming squad released');
});

function ownedRoomUnderAttack(towerEnergy, positions, creeps) {
    const hostileCreeps = positions.map((pos) => ({
        owner: {username: 'Invader'},
        body: [{type: 'ranged_attack', hits: 100}],
        pos, ticksToLive: 1000, combatPower: 10,
    }));
    const towers = [{pos: {x: 5, y: 5}, store: {energy: towerEnergy}}];
    const vis = {controller: {my: true, level: 8}, towers, hostileCreeps};
    return makeGame({rooms: {W1N0: vis}, creeps: creeps || {}});
}

check('empty towers do not suppress the defender', () => {
    const game = ownedRoomUnderAttack(0, [{x: 6, y: 5}]);
    const loaded = loadSpawnMisc(game, {intel: {W1N0: {threatLevel: 2}}});
    loaded.exports.queueBorderPatrol({name: 'W0N0'}, 'W1N0', false);
    eq(loaded.calls.queue.length, 1, 'queued');
    eq(loaded.calls.queue[0].role, 'longbow', 'role');
});

check('spread hostiles are sized by the least covered one', () => {
    const game = ownedRoomUnderAttack(1000, [{x: 6, y: 5}, {x: 45, y: 45}]);
    const loaded = loadSpawnMisc(game);
    const view = loaded.exports.remoteThreatView({name: 'W0N0'}, 'W1N0', {threatLevel: 2});
    eq(view.towerPower, 150, 'tower power');
});

check('a partial out-heal is not left to the towers', () => {
    const plan = homeDefense.remoteResponsePlan(baseView({
        towerPower: 600, hostilePower: 300, hostileDps: 300, hostileHeal: 500,
        parts: {attack: 0, ranged: 30, heal: 42, work: 0},
    }));
    eq(plan.queue, 'quad', 'queue');
});

check('tower suppression releases forming creeps but not committed ones', () => {
    const creep = (misc) => ({
        my: true, combatPower: 0,
        memory: {role: 'longbowSquad', operation: 'borderPatrol', destination: 'W1N0', misc},
    });
    const creeps = {
        a: creep({waitFor: 4}),
        b: creep({waitFor: 4}),
        c: creep({waitFor: 4, sealed: true}),
    };
    const game = ownedRoomUnderAttack(1000, [{x: 6, y: 5}], creeps);
    const loaded = loadSpawnMisc(game, {
        intel: {W1N0: {threatLevel: 2}},
        opCounts: () => ({forming: 2, committed: 1}),
    });
    loaded.exports.queueBorderPatrol({name: 'W0N0'}, 'W1N0', true);
    eq(loaded.calls.queue.length, 0, 'nothing queued');
    eq(creeps.a.memory.misc.waitFor, 1, 'forming released');
    eq(creeps.b.memory.misc.waitFor, 1, 'forming released');
    eq(creeps.c.memory.misc.waitFor, 4, 'committed untouched');
});

if (failed) process.exit(1);
