/*
 * rhnwrk harness: remote haulers carry no WORK, builders keep road/container
 * decay covered (including a sweep of invisible finished remotes), and a
 * parked remote harvester spends empty-source ticks on the pad / nearby
 * roads instead of idling with no valid work target.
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

// Preload the full standard Screeps constants; the overrides below only pin
// values this harness depends on.
Object.assign(global, require('./screeps-constants'));

global.WORK = 'work';
global.CARRY = 'carry';
global.MOVE = 'move';
global.CLAIM = 'claim';
global.RESOURCE_ENERGY = 'energy';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_CONTAINER = 'container';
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
global.Memory = {};
global._ = {
    uniq: (arr) => Array.from(new Set(arr)),
    sortBy: (arr) => arr.slice(),
    find: (arr, fn) => (arr || []).find(fn),
};
global.Game = {time: 1000, rooms: {}, creeps: {}, map: {}};

let padBuilt = true;
let minCarry = 2;
let skRoom = false;
let onRoads = false;

const stubs = {
    pathRoute: {
        routeWithinClaimTTL: () => true,
        travelRouteHops: () => {},
    },
    bodyHelpers: {
        isSkRoom: () => skRoom,
        routeHasBuiltRoads: () => onRoads,
        maxBodyNonMoveParts: () => 25,
        remoteSourcePadBuilt: () => padBuilt,
        remoteHaulerMinCarry: () => minCarry,
        remoteHaulerBodyCarry(room, sourceId, remoteRoom, harvestAmount, opts) {
            const o = opts || {};
            const roads = o.onRoads != null ? !!o.onRoads : onRoads;
            const pad = o.padBuilt != null ? !!o.padBuilt : padBuilt;
            const keeper = skRoom || !!o.skRoom || !!o.keeper;
            const minParts = minCarry;
            const amount = harvestAmount || 0;
            const explicit = amount > 0 ? Math.ceil(amount / CARRY_CAPACITY) : 0;
            const topUp = pad && explicit > 0 && explicit < minParts;
            let desired = explicit > 0
                ? (topUp ? Math.max(2, explicit) : Math.max(minParts, explicit))
                : minParts;
            const energy = o.energyAmount > 0 ? o.energyAmount : 2000;
            const moveCost = roads ? 25 : 50;
            let carry = Math.floor(energy / (50 + moveCost)) || 1;
            carry = Math.min(carry, desired);
            if (o.maxCarry > 0) carry = Math.min(carry, o.maxCarry);
            carry = Math.min(carry, 25);
            if (!pad && !keeper) carry = Math.min(carry, minParts);
            if (!topUp) carry = Math.max(minParts, carry);
            return carry;
        },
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

const {build, remoteHaulerBodyCarry} = require(path.join(ROOT, 'default', 'modules', 'bodies', 'bodyRemote.js'));
const planGeomRoads = require(path.join(ROOT, 'default', 'modules', 'roomPlanner', 'planGeomRoads.js'));

const rhSrc = readSrc('default/roles/role.remoteHarvester.js');
const helperStart = rhSrc.indexOf('const PAD_REPAIR_RATIO');
const helperEnd = rhSrc.indexOf('\nfunction padBuilderActive');
assert.ok(helperStart >= 0 && helperEnd > helperStart, 'harvester idle-work helpers not found');
const padIdle = new Function(
    rhSrc.slice(helperStart, helperEnd) +
    '; return {PAD_REPAIR_RATIO, REPAIR_RANGE, hitsBelowRatio, pickPadIdleWork, decayingRoadInRange};'
)();

function haulerGen(level, harvestAmount, energyAmount) {
    return {
        room: {name: 'W1N1', level: level, energyCapacityAvailable: energyAmount || 2000},
        energyAmount: energyAmount || 2000,
        trend: 0,
        flowScale: () => 1,
        creepInfo: {
            destination: 'W1N2',
            assignment: 'src1',
            other: {
                remoteRoom: 'W1N2',
                source: 'src1',
                harvestAmount: harvestAmount || 0,
                skRoom: skRoom ? 'W1N2' : undefined,
            },
        },
    };
}

function pos(x, y) {
    return {
        x: x,
        y: y,
        getRangeTo(p) {
            const t = p.pos || p;
            return Math.max(Math.abs(x - t.x), Math.abs(y - t.y));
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

function haulerBody(level, harvestAmount, energyAmount) {
    return build('remoteHauler', haulerGen(level, harvestAmount, energyAmount));
}

// (a) remoteHauler bodies: always 0 WORK.
test('(a) RCL7+ pad built, not top-up: work is 0 and carry is sized', () => {
    padBuilt = true;
    minCarry = 2;
    const body = haulerBody(7, 0);
    assert.ok(body, 'body generated');
    assert.strictEqual(body.work, 0);
    assert.ok(body.carry >= 1, 'carry present');
});

test('(a) pre-RCL7 pad built, not top-up: work is 0', () => {
    padBuilt = true;
    minCarry = 2;
    const body = haulerBody(5, 0);
    assert.strictEqual(body.work, 0);
});

test('(a) no pad built (drop scoop): work is 0', () => {
    padBuilt = false;
    minCarry = 2;
    const body = haulerBody(7, 0);
    assert.strictEqual(body.work, 0);
    padBuilt = true;
});

test('(a) keeper room with no container still spawns the requested carry, not the 4-CARRY scoop', () => {
    padBuilt = false;
    skRoom = true;
    minCarry = 4;
    const body = haulerBody(8, 1200);
    assert.strictEqual(body.work, 0);
    assert.ok(body.carry >= 16, 'keeper no-pad hauler is full-size, got ' + body.carry);
    padBuilt = true;
    skRoom = false;
    minCarry = 2;
});

test('(a) queued carry equals spawned carry: container-less normal is 4 off-road / 6 on roads', () => {
    padBuilt = false;
    skRoom = false;
    minCarry = 4;
    onRoads = false;
    const room = {name: 'W1N1', level: 8, energyCapacityAvailable: 12900};
    const countedOff = remoteHaulerBodyCarry({
        roomLevel: 8, harvestAmount: 1200,
        energyAmount: 12900, padBuilt: false, onRoads: false,
    }).carry;
    const bodyOff = haulerBody(8, 1200, 12900);
    assert.strictEqual(countedOff, 4, 'off-road no-pad counts 4, got ' + countedOff);
    assert.strictEqual(bodyOff.carry, countedOff, 'spawned off-road carry matches queue');
    minCarry = 6;
    onRoads = true;
    const countedRoad = remoteHaulerBodyCarry({
        roomLevel: 8, harvestAmount: 1200,
        energyAmount: 12900, padBuilt: false, onRoads: true,
    }).carry;
    const bodyRoad = haulerBody(8, 1200, 12900);
    assert.strictEqual(countedRoad, 6, 'on-road no-pad counts 6, got ' + countedRoad);
    assert.strictEqual(bodyRoad.carry, countedRoad, 'spawned on-road carry matches queue');
    padBuilt = true;
    minCarry = 2;
    onRoads = false;
});

test('(a) queued carry equals spawned carry: keeper pool with harvestAmount 1200 is 24', () => {
    padBuilt = false;
    skRoom = true;
    minCarry = 4;
    onRoads = false;
    const room = {name: 'W1N1', level: 8, energyCapacityAvailable: 12900};
    const counted = remoteHaulerBodyCarry({
        roomLevel: 8, harvestAmount: 1200,
        energyAmount: 12900, padBuilt: false, onRoads: false, keeper: true,
    }).carry;
    const body = haulerBody(8, 1200, 12900);
    assert.strictEqual(counted, 24, 'keeper no-pad counts 24, got ' + counted);
    assert.strictEqual(body.carry, counted, 'spawned keeper carry matches queue');
    padBuilt = true;
    skRoom = false;
    minCarry = 2;
});

test('(a) top-up case (explicit 1 CARRY below minCarry): work is 0', () => {
    padBuilt = true;
    minCarry = 2;
    const body = haulerBody(7, 50);
    assert.strictEqual(body.work, 0);
});

// (b) hauler road maintenance is gone.
test('(b) role.remoteHauler.js has no repairRouteRoad or repair call (road repair is the builder/harvester job)', () => {
    const src = readSrc('default/roles/role.remoteHauler.js');
    assert.ok(!src.includes('repairRouteRoad'), 'repairRouteRoad still referenced');
    // checkForRoad alone is a position query (the idle-yield step-off in #218), not maintenance.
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
    assert.ok(src.includes('intel.roadSweepUntil = undefined'), 'complete rooms do not close the sweep');
});

// (d) harvester empty-source WORK: pad + nearby roads, no over-repair.
test('(d) repair container below 75%, not a healthy pad', () => {
    const damaged = {hits: 100000, hitsMax: 250000};
    const healthy = {hits: 200000, hitsMax: 250000};
    assert.strictEqual(padIdle.pickPadIdleWork(50, damaged, null, null), 'repair-container');
    assert.strictEqual(padIdle.pickPadIdleWork(50, healthy, null, null), 'sleep');
    assert.ok(!padIdle.hitsBelowRatio(healthy, padIdle.PAD_REPAIR_RATIO), '80% pad is treated as damaged');
    assert.strictEqual(padIdle.PAD_REPAIR_RATIO, 0.75);
});

test('(d) damaged pad with no carry picks up a drop instead of idling', () => {
    const damaged = {hits: 100000, hitsMax: 250000};
    assert.strictEqual(padIdle.pickPadIdleWork(0, damaged, null, {amount: 40}), 'pickup');
});

test('(d) missing pad site: build, or pickup, or wait for energy', () => {
    const site = {progressTotal: 5000};
    assert.strictEqual(padIdle.pickPadIdleWork(50, site, null, null), 'build-container');
    assert.strictEqual(padIdle.pickPadIdleWork(0, site, null, {amount: 20}), 'pickup');
    assert.strictEqual(padIdle.pickPadIdleWork(0, site, null, null), 'wait-energy');
});

test('(d) healthy pad + decaying road in range uses empty-source WORK', () => {
    const healthy = {hits: 200000, hitsMax: 250000};
    const road = {hits: 1000, hitsMax: 5000};
    assert.strictEqual(padIdle.pickPadIdleWork(50, healthy, road, null), 'repair-road');
    assert.strictEqual(padIdle.pickPadIdleWork(0, healthy, road, null), 'sleep');
});

test('(d) no container at all is a short idle, not a full regen sleep', () => {
    assert.strictEqual(padIdle.pickPadIdleWork(0, null, null, null), 'short-idle');
});

test('(d) decayingRoadInRange picks the worst road within 3, ignores 80% roads', () => {
    const creep = {
        pos: pos(10, 10),
        room: {
            roads: [
                {hits: 4000, hitsMax: 5000, pos: pos(10, 11)},
                {hits: 500, hitsMax: 5000, pos: pos(11, 10)},
                {hits: 100, hitsMax: 5000, pos: pos(20, 20)},
            ],
        },
    };
    const picked = padIdle.decayingRoadInRange(creep, padIdle.REPAIR_RANGE, padIdle.PAD_REPAIR_RATIO);
    assert.ok(picked, 'in-range decaying road not found');
    assert.strictEqual(picked.hits, 500);
});

test('(d) decayingRoadInRange filters room.roads by range and never calls findInRange', () => {
    let calls = 0;
    const p = pos(10, 10);
    p.findInRange = () => {
        calls++;
        return [];
    };
    const near = {hits: 500, hitsMax: 5000, structureType: STRUCTURE_ROAD, pos: pos(11, 10)};
    const worst = {hits: 200, hitsMax: 5000, structureType: STRUCTURE_ROAD, pos: pos(13, 13)};
    const healthy = {hits: 4500, hitsMax: 5000, structureType: STRUCTURE_ROAD, pos: pos(10, 11)};
    const far = {hits: 100, hitsMax: 5000, structureType: STRUCTURE_ROAD, pos: pos(30, 30)};
    const creep = {pos: p, room: {roads: [near, far, healthy, worst]}};
    const picked = padIdle.decayingRoadInRange(creep, padIdle.REPAIR_RANGE, padIdle.PAD_REPAIR_RATIO);
    assert.strictEqual(calls, 0, 'findInRange (FIND_STRUCTURES) used although room.roads exists');
    assert.strictEqual(picked, worst, 'lowest-ratio in-range road below 0.75 not returned');
    assert.notStrictEqual(picked, far);
});

test('(d) decayingRoadInRange: 200 structures + 8 roads, only in-range room.roads examined', () => {
    let finds = 0;
    let areas = 0;
    const p = pos(25, 25);
    p.findInRange = (type) => {
        if (type === FIND_STRUCTURES) finds++;
        return [];
    };
    p.lookForAtArea = () => {
        areas++;
        return [];
    };
    const structures = [];
    const types = [STRUCTURE_EXTENSION, STRUCTURE_WALL, STRUCTURE_RAMPART, STRUCTURE_TOWER];
    for (let i = 0; i < 200; i++) {
        structures.push({structureType: types[i % types.length], hits: 1, hitsMax: 1000,
            pos: pos(i % 50, Math.floor(i / 50))});
    }
    const outReads = {n: 0};
    const road = (x, y, hits, counter) => {
        const r = {structureType: STRUCTURE_ROAD, hitsMax: 5000, pos: pos(x, y)};
        Object.defineProperty(r, 'hits', {
            enumerable: true,
            get() { if (counter) counter.n++; return hits; },
        });
        return r;
    };
    const worst = road(27, 27, 300);
    const roads = [
        road(26, 25, 3000), worst, road(24, 24, 4500), road(25, 22, 1000),
        road(10, 10, 50, outReads), road(40, 40, 50, outReads),
        road(29, 25, 50, outReads), road(25, 21, 50, outReads),
    ];
    const creep = {pos: p, room: {roads, structures, lookForAtArea: () => { areas++; return []; }}};
    const picked = padIdle.decayingRoadInRange(creep, padIdle.REPAIR_RANGE, padIdle.PAD_REPAIR_RATIO);
    assert.strictEqual(finds, 0, 'FIND_STRUCTURES used although room.roads exists');
    assert.strictEqual(areas, 0, 'lookForAtArea used although room.roads exists');
    assert.strictEqual(outReads.n, 0, 'hits read on out-of-range roads');
    assert.strictEqual(picked, worst, 'lowest-ratio in-range road below 0.75 not returned');
});

test('(d) onSourceEmpty wires pickPadIdleWork; harvest still runs while the source has energy', () => {
    assert.ok(rhSrc.includes('pickPadIdleWork(carry, this.container, road, dropped)'),
        'onSourceEmpty does not call pickPadIdleWork');
    assert.ok(rhSrc.includes('hitsBelowRatio(this.container, PAD_REPAIR_RATIO)'),
        'handleContainer still repairs to hitsMax');
    assert.ok(rhSrc.includes('if (this.handleContainer()) return true;\n            this.onSourceEmpty()'),
        'empty-source stationaryHarvest still stacks container work with idle work');
    assert.ok(rhSrc.includes('this.creep.harvest(this.source)'),
        'harvestSource lost its harvest call');
    assert.ok(rhSrc.includes('Harvest every tick the source has energy so overflow drops for haulers'),
        'carry-full / missing-pad path no longer harvests');
    assert.ok(!rhSrc.includes('tryPlaceNextRemoteRoad'),
        'harvesters started placing remote road sites');
    assert.ok(rhSrc.includes('ensureSourceContainerSite(this.source, this.room)'),
        'harvesters no longer place the source container site');
});

// (e) road geometry is cached on fingerprint, not recomputed every tick.
test('(e) getRemoteRoadPlan reuses the fingerprint cache and skips existing roads', () => {
    const geom = readSrc('default/modules/roomPlanner/planGeomRoads.js');
    assert.ok(geom.includes('if (cached && cached.fingerprint === fingerprint)'),
        'remote plan cache lost its fingerprint reuse');
    assert.ok(geom.includes('Existing roads/sites are excluded'),
        'geometry fingerprint comment about excluding live roads is gone');
    assert.ok(geom.includes('REMOTE_PLAN_CACHE[cacheKey] = {tick: Game.time, fingerprint, plan}'),
        'remote plan is not stored on the fingerprint cache');
});

// (f) no military / squad / tick-skip changes in this pass.
test('(f) military bodies and SK spawn queue are unchanged', () => {
    const body = readSrc('default/modules/bodies/bodyRemote.js');
    assert.ok(body.includes('claimAttacker(gen)'), 'claimAttacker removed');
    const spawn = readSrc('default/modules/spawning/spawnRemote.js');
    assert.ok(spawn.includes("role: 'SKAttacker'"), 'SKAttacker queue removed');
    assert.ok(!rhSrc.includes('Game.time % ') || rhSrc.includes('Game.time % 50'),
        'harvester tick-skip pattern changed unexpectedly');
});

console.log(failures.length
    ? `\n${failures.length} failing: ${failures.join(', ')}`
    : '\nall rhnwrk asserts passed');
if (failures.length) process.exitCode = 1;
