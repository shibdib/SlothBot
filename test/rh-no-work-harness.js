/*
 * rhnwrk harness: remoteHauler bodies carry no WORK, hauler road repair is
 * gone, and remote builders keep road/container maintenance covered.
 *
 * Run: node test/rh-no-work-harness.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// Screeps globals used by the modules under test.
global.WORK = 'work';
global.CARRY = 'carry';
global.MOVE = 'move';
global.CLAIM = 'claim';
global.RESOURCE_ENERGY = 'energy';
global.BODYPART_COST = {work: 100, carry: 50, move: 50, claim: 600};
global.CARRY_CAPACITY = 50;
global.CREEP_LIFE_TIME = 1500;
global.CREEP_CLAIM_LIFE_TIME = 600;
global.CONTAINER_CAPACITY = 2000;
global.HARVEST_POWER = 2;
global.ENERGY_REGEN_TIME = 300;
global.SOURCE_ENERGY_CAPACITY = 3000;
global.SOURCE_ENERGY_KEEPER_CAPACITY = 4000;
global.SOURCE_ENERGY_NEUTRAL_CAPACITY = 1500;
global.MY_USERNAME = 'me';
global.CONTROLLER_STRUCTURES = {};
global.INTEL = {};
global.ROOM_REMOTE_TARGETS = {};
global.Game = {time: 1000, rooms: {}, creeps: {}, map: {}};

// Hauler body sizing knobs (mutated per test).
let padBuilt = true;
let minCarry = 2;

const stubs = {
    pathRoute: {
        routeWithinClaimTTL: () => true,
        travelRouteHops: () => {},
    },
    bodyHelpers: {
        isSkRoom: () => false,
        routeHasBuiltRoads: () => false,
        maxBodyNonMoveParts: () => 20,
        remoteSourcePadBuilt: () => padBuilt,
        remoteHaulerMinCarry: () => minCarry,
    },
    remoteMining: {
        reserverClaimFloor: () => 1,
        skGuardBlocksWork: () => false,
        remoteCombatBlocksMining: () => false,
        getMiningRouteRooms: () => [],
    },
    spawnFlow: {usableEnergyState: () => 3},
    harvestCpu: {
        transferCarryParts: () => 4,
        bufferWorkCap: () => 0,
        burstWorkParts: () => 1,
    },
    remoteBudget: {yieldPerCpu: () => 0},
    planTemplates: {},
    planDoc: {},
    planUtils: {
        roomHasUnbuiltSourcePad: () => false,
        isRemoteRoadRoomEligible: () => true,
        setRoadsBuiltFlag: () => {},
        getRoadsBuiltFlag: () => false,
        resolveSourceContainer: () => null,
        getPosKey: (p) => p.x + 'x' + p.y,
        isRoadSatisfied: () => true,
        isRoadPlaceable: () => true,
        roomConstructionSiteBudget: () => 0,
        isExtraClaimRoom: () => false,
    },
};

const originalLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};

const {build} = require(path.join(ROOT, 'default', 'modules', 'bodies', 'bodyRemote.js'));
const planGeomRoads = require(path.join(ROOT, 'default', 'modules', 'roomPlanner', 'planGeomRoads.js'));

function haulerGen(level, harvestAmount) {
    return {
        room: {name: 'W1N1', level: level},
        energyAmount: 2000,
        trend: 0,
        flowScale: () => 1,
        creepInfo: {
            destination: 'W1N2',
            assignment: 'src1',
            other: {remoteRoom: 'W1N2', source: 'src1', harvestAmount: harvestAmount || 0},
        },
    };
}

const failures = [];
function test(name, fn) {
    try {
        fn();
        console.log('ok - ' + name);
    } catch (e) {
        failures.push(name);
        console.log('FAIL - ' + name + ': ' + e.message);
    }
}

// (a) remoteHauler bodies: always 0 WORK.
test('(a) RCL7+ pad built, not top-up: work is 0 and carry is sized', () => {
    padBuilt = true;
    minCarry = 2;
    const body = build('remoteHauler', haulerGen(7, 0));
    assert.ok(body, 'body generated');
    assert.strictEqual(body.work, 0);
    assert.ok(body.carry >= 1, 'carry present');
});

test('(a) pre-RCL7 pad built, not top-up: work is 0', () => {
    padBuilt = true;
    minCarry = 2;
    const body = build('remoteHauler', haulerGen(5, 0));
    assert.strictEqual(body.work, 0);
});

test('(a) no pad built (drop scoop): work is 0', () => {
    padBuilt = false;
    minCarry = 2;
    const body = build('remoteHauler', haulerGen(7, 0));
    assert.strictEqual(body.work, 0);
    padBuilt = true;
});

test('(a) top-up case (explicit 1 CARRY below minCarry): work is 0', () => {
    padBuilt = true;
    minCarry = 2;
    const body = build('remoteHauler', haulerGen(7, 50));
    assert.strictEqual(body.work, 0);
});

// (b) hauler road maintenance is gone.
test('(b) role.remoteHauler.js has no repairRouteRoad, checkForRoad, or repair call', () => {
    const src = readSrc('default/roles/role.remoteHauler.js');
    assert.ok(!src.includes('repairRouteRoad'), 'repairRouteRoad still referenced');
    assert.ok(!src.includes('checkForRoad'), 'checkForRoad still referenced');
    assert.ok(!/\.repair\(/.test(src), 'creep.repair still called from hauler');
});

// (c) builders stay needed when roads or containers decay (not only unbuilt).
const colony = 'W1N1';
const remoteBuiltRoom = (name) => ({
    name: name,
    constructionSites: [],
    roads: [],
    containers: [],
});

test('(c) decaying road in a visible remote keeps builders needed', () => {
    const room = remoteBuiltRoom('W2N1');
    room.roads = [{hits: 100, hitsMax: 5000}];
    assert.strictEqual(planGeomRoads.remoteRoomNeedsRoadWork(room, colony, {type: 'remote'}), true);
});

test('(c) decaying container in a visible remote keeps builders needed', () => {
    const room = remoteBuiltRoom('W2N2');
    room.containers = [{hits: 1000, hitsMax: 250000}];
    assert.strictEqual(planGeomRoads.remoteRoomNeedsRoadWork(room, colony, {type: 'remote'}), true);
});

test('(c) built room out of vision opens a periodic verify window', () => {
    global.ROOM_REMOTE_TARGETS[colony] = [{room: 'W3N1', source: 'srcA', score: 1}];
    global.INTEL['W3N1'] = {roadsBuilt: true};
    Game.time = 1000;
    assert.strictEqual(planGeomRoads.roomNeedsRoadWorkByName('W3N1', colony), true, 'window opens');
    Game.time = 1600;
    assert.strictEqual(planGeomRoads.roomNeedsRoadWorkByName('W3N1', colony), false, 'window closed');
    Game.time = 3000;
    assert.strictEqual(planGeomRoads.roomNeedsRoadWorkByName('W3N1', colony), true, 'window reopens');
});

test('(c) role.remoteBuilder.js repairs decayed roads and containers', () => {
    const src = readSrc('default/roles/role.remoteBuilder.js');
    assert.ok(src.includes('repairDecayingStructure(room)'), 'doWork does not call decay repair');
    assert.ok(src.includes('this.creep.repair(target)'), 'decay helper does not repair');
});

// (d) no military / squad / tick-skip changes in this pass.
test('(d) military bodies and SK spawn queue are unchanged', () => {
    const body = readSrc('default/modules/bodies/bodyRemote.js');
    assert.ok(body.includes('claimAttacker(gen)'), 'claimAttacker removed');
    const spawn = readSrc('default/modules/spawning/spawnRemote.js');
    assert.ok(spawn.includes("role: 'SKAttacker'"), 'SKAttacker queue removed');
});

console.log(failures.length
    ? `\n${failures.length} failing: ${failures.join(', ')}`
    : '\nall rhnwrk asserts passed');
if (failures.length) process.exitCode = 1;
