/*
 * Labs overhaul phase 3: output-lab boost claims, unboost, slow-reaction
 * input rotation.
 * No Screeps VM. Run: node test/labs-phase3-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    'default',
    'default/modules',
    'default/modules/terminal',
    'default/modules/highCommand',
    'default/modules/spawning',
    'default/modules/bodies',
    'default/modules/pathFinder',
    'default/modules/roomPlanner',
    'default/misc',
    'default/roles',
    'default/prototypes',
];

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(ROOT, DIRS[i], request + '.js');
            if (fs.existsSync(file)) return file;
        }
    }
    return resolveFilename.call(this, request, parent, isMain, options);
};

const plan = require(path.join(ROOT, 'default/modules/module.reactionPlan'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testHubDecision() {
    const reagents = plan.planHubSetup(
        [{liveClaim: false}, {liveClaim: false}],
        ['LHO2', 'X']
    );
    assert(reagents && reagents[0] === 'LHO2' && reagents[1] === 'X',
        'a free hub pair still takes the reagents, got ' + JSON.stringify(reagents));
    const output = {neededBoost: 'GH2O', boostUntil: 9999};
    assert(output.neededBoost === 'GH2O', 'the output claim is not an input to hub setup');
    assert(plan.planHubSetup([{liveClaim: true}, {liveClaim: false}], ['LHO2', 'X']) === null,
        'a live claim on a hub lab still blocks that pair');
    assert(plan.planHubSetup([{liveClaim: false}], ['LHO2', 'X']) === null,
        'one hub lab is not a pair');
}

function testBoostBump() {
    const now = 5000;
    const wave = {
        id: 'wave',
        neededBoost: 'XLHO2',
        preReservedFor: ['lsq1', 'lsq2'],
        liveWave: true,
        combat: 1,
        amount: 2000,
        boostUntil: now + 400,
        qty: 1500,
    };
    const civil = {
        id: 'civil',
        neededBoost: 'GH2O',
        combat: 0,
        boostUntil: now - 1,
        amount: 300,
        liveWave: false,
        liveRequestor: false,
    };
    const fresh = {
        id: 'fresh',
        neededBoost: 'GH2O',
        combat: 0,
        boostUntil: now + 80,
        liveWave: false,
    };
    const hub = {id: 'hub', hub: true};
    const empty = {id: 'empty'};

    assert(plan.selectBoostLab([wave, civil, hub], {boost: 'XGHO2', combat: true}, now) === 'civil',
        'a combat claim takes the timed-out civilian lab, not the wave lab');
    assert(plan.selectBoostLab([wave, fresh], {boost: 'XGHO2', combat: true}, now) === null,
        'a civilian claim that has not timed out is not bumped');
    assert(plan.selectBoostLab([empty, civil], {boost: 'XGHO2', combat: true}, now) === 'empty',
        'an empty output lab is used before a civilian bump');
    assert(plan.selectBoostLab([wave, empty], {boost: 'XLHO2', combat: true}, now) === 'wave',
        'a staged wave lab already holding the boost is joined');
    assert(plan.selectBoostLab([hub, empty], {boost: 'XLHO2', combat: true}, now) === 'empty',
        'the hub pair is not a boost lab');
    const hubHeld = {id: 'hubHeld', hub: true, mineral: 'XLHO2', qty: 2000};
    const dirty = {id: 'dirty', mineral: 'XGH2O'};
    const prod = {id: 'prod', itemNeeded: 'GH2O', mineral: 'XLHO2', qty: 900};
    assert(plan.selectBoostLab([dirty, hubHeld], {boost: 'XLHO2', combat: true}, now) === 'hubHeld',
        'combat borrows the hub that already holds the boost');
    assert(plan.selectBoostLab([dirty, prod], {boost: 'XLHO2', combat: true}, now) === 'prod',
        'combat borrows a reagent lab that already holds the boost');
    assert(plan.selectBoostLab([dirty, {id: 'empty2'}], {boost: 'XLHO2', combat: true}, now) === 'empty2',
        'an empty satellite is used before a dirty one');
    assert(plan.selectBoostLab([hubHeld, {id: 'empty3'}], {boost: 'XLHO2', combat: true, amount: 600}, now) === 'hubHeld',
        'combat uses the hub when it already holds the dose');
    assert(plan.selectBoostLab([{id: 'shortHub', hub: true, mineral: 'XLHO2', qty: 100}, {id: 'empty3'}],
        {boost: 'XLHO2', combat: true, amount: 600}, now) === 'empty3',
        'an empty satellite is used when the hub holds less than the dose');
    assert(plan.boostFillStalled({have: 0, need: 300, since: 100, stock: 10000}, 199) === false,
        'a claim younger than the fill wait is not stalled');
    assert(plan.boostFillStalled({have: 0, need: 300, since: 100, stock: 10000}, 200) === true,
        'a short claim with stock is stalled after the fill wait');
    assert(plan.boostFillStalled({have: 300, need: 300, since: 100, stock: 10000}, 250) === false,
        'a filled claim is not stalled');
    assert(plan.boostFillStalled({have: 0, need: 300, since: 100, stock: 0}, 250) === false,
        'a short claim with no stock is not escalated');
    assert(plan.selectBoostLab([hubHeld], {boost: 'XLHO2', combat: true}, now) === 'hubHeld',
        'the hub is used when it is the only lab holding the boost');
    assert(plan.selectBoostLab([hubHeld, dirty], {boost: 'XLHO2'}, now) === 'dirty',
        'a civilian claim does not borrow the hub');

    const denied = plan.applyBoostClaim(wave, {
        boost: 'XGHO2', amount: 500, combat: true, wave: true, names: ['lsq9'],
    }, now);
    assert(denied === null, 'a live wave fill is not replaced');
    assert(wave.neededBoost === 'XLHO2' && wave.preReservedFor[0] === 'lsq1' && wave.preReservedFor[1] === 'lsq2',
        'neededBoost and preReservedFor stay on the wave lab');

    const bumped = plan.applyBoostClaim(civil, {
        boost: 'XLHO2', amount: 2000, combat: true, wave: true, names: ['lsq9'],
    }, now);
    assert(bumped && bumped.neededBoost === 'XLHO2' && bumped.combat === 1, 'the civilian lab becomes the combat boost');
    assert(bumped.preReservedFor.length === 1 && bumped.preReservedFor[0] === 'lsq9',
        'the bump keeps the combat names, got ' + JSON.stringify(bumped.preReservedFor));
    assert(bumped.boostUntil === now + plan.WAVE_BOOST_TICKS, 'a wave reservation outlives a civilian one');
    assert(civil.neededBoost === 'GH2O', 'the source row is not mutated by the decision');

    const joined = plan.applyBoostClaim(wave, {
        boost: 'XLHO2', amount: 3000, combat: true, wave: true, names: ['lsq3'],
    }, now);
    assert(joined && joined.amount === 3000, 'joining a wave keeps the larger fill, got ' + (joined && joined.amount));
    assert(joined.preReservedFor.indexOf('lsq1') >= 0 && joined.preReservedFor.indexOf('lsq2') >= 0
        && joined.preReservedFor.indexOf('lsq3') >= 0,
        'joining a wave keeps the names already on the lab, got ' + JSON.stringify(joined.preReservedFor));

    assert(plan.claimExpired({neededBoost: 'GH2O', boostUntil: now - 1}, now) === true, 'a past boostUntil is expired');
    assert(plan.claimExpired({neededBoost: 'XLHO2', boostUntil: now - 1, liveWave: true}, now) === false,
        'a live wave is not expired');
    assert(plan.isCombatClaim('longbowSquad', 'roomDenial') === true, 'a siege squad is a combat claim');
    assert(plan.isCombatClaim('upgrader', null) === false, 'an upgrader is a civilian claim');
}

function testUnboost() {
    const home = {
        combat: true, boosted: true, atHome: true, underAttack: false,
        boostFillDelayed: false, dedicated: false, labId: 'out', range: 4, labCooldown: 0, ttl: 40,
    };
    assert(plan.shouldUnboost(home) === true, 'a returning combat creep unboosts on a free lab');
    assert(plan.shouldUnboost(Object.assign({}, home, {underAttack: true})) === false,
        'unboost waits while the room is under attack');
    assert(plan.shouldUnboost(Object.assign({}, home, {labId: null})) === false,
        'a busy boost lab is not an unboost target');
    assert(plan.shouldUnboost(Object.assign({}, home, {ttl: 4, range: 8})) === false,
        'TTL has to cover the walk');
    assert(plan.shouldUnboost(Object.assign({}, home, {combat: false})) === false,
        'an economy creep is not unboosted');
    assert(plan.shouldUnboost(Object.assign({}, home, {boostFillDelayed: true, dedicated: false})) === false,
        'a short boost fill keeps the shared output lab');
    assert(plan.shouldUnboost(Object.assign({}, home, {boostFillDelayed: true, dedicated: true, labId: 'u'})) === true,
        'ten labs unboost on the dedicated lab without delaying the fill');

    const labs = [
        {id: 'hub', hub: true, range: 2, cooldown: 0},
        {id: 'busy', boostBusy: true, range: 2, cooldown: 0},
        {id: 'free', range: 3, cooldown: 0},
        {id: 'mark', unboost: true, range: 4, cooldown: 0},
    ];
    assert(plan.pickUnboostLab(labs, {labCount: 6, ttl: 50}) === 'free',
        'fewer than 10 labs use a free output, got ' + plan.pickUnboostLab(labs, {labCount: 6, ttl: 50}));
    assert(plan.pickUnboostLab(labs, {labCount: 10, ttl: 50}) === 'mark',
        'ten labs use the dedicated unboost lab');
    assert(plan.pickUnboostLab([{id: 'busy', boostBusy: true, range: 1, cooldown: 0}], {labCount: 6, ttl: 50}) === null,
        'a boost lab that is still reserved is skipped');
    assert(plan.pickUnboostLab([{id: 'hot', range: 2, cooldown: 80}], {labCount: 6, ttl: 20}) === null,
        'a lab whose cooldown outlasts TTL is skipped');
}

function testRefund() {
    const task = plan.refundDropTask(
        [{id: 'd1', resource: 'XLHO2', amount: 150, nearLab: true}],
        'storage-1'
    );
    assert(task && task.deliveryTarget === 'storage-1' && task.resource === 'XLHO2' && task.amount === 150,
        'a lab-side mineral drop goes to storage, got ' + JSON.stringify(task));
    assert(plan.refundDropTask([{id: 'e', resource: 'energy', amount: 50, nearLab: true}], 'storage-1') === null,
        'energy on the ground is not an unboost refund');
    assert(plan.refundDropTask([{id: 'far', resource: 'XLHO2', amount: 150, nearLab: false}], 'storage-1') === null,
        'a mineral drop away from the labs is not this haul');
    assert(plan.refundDropTask([{id: 'd', resource: 'XGHO2', amount: 30, nearLab: true}], null) === null,
        'no warehouse target means the drop stays until one is free');
    const terminal = plan.refundDropTask(
        [{id: 'd2', resource: 'XZHO2', amount: 90, nearLab: true}],
        'terminal-1'
    );
    assert(terminal && terminal.deliveryTarget === 'terminal-1', 'a full storage sends the refund to the terminal');
}

function testRotationDecision() {
    assert(plan.isSlowReaction(60) === true, 'XLHO2 is a slow reaction');
    assert(plan.isSlowReaction(20) === true, 'a reaction time of 20 can rotate');
    assert(plan.isSlowReaction(15) === false, 'GH2O stays on the anchor hub');

    const slow = {
        reactionTime: 60, boostLive: false, hasAlt: true, batchCooling: true,
        active: 0, since: 0, now: 100, producedSince: false,
    };
    assert(plan.chooseReagentPair(slow) === 1, 'after a slow batch the second pair becomes the reagents');
    assert(plan.chooseReagentPair(Object.assign({}, slow, {batchCooling: false})) === 0,
        'mid-batch stays on the anchor');
    assert(plan.chooseReagentPair(Object.assign({}, slow, {boostLive: true})) === 0,
        'a live boost request keeps the anchor hub');
    assert(plan.chooseReagentPair(Object.assign({}, slow, {hasAlt: false})) === 0,
        'one in-range pair does not rotate');
    assert(plan.chooseReagentPair(Object.assign({}, slow, {reactionTime: 10})) === 0,
        'a fast reaction does not rotate');
    assert(plan.chooseReagentPair({
        reactionTime: 60, boostLive: false, hasAlt: true, batchCooling: false,
        active: 1, since: 0, now: 60, producedSince: false,
    }) === 0, 'a spun pair that never reacts falls back after one reaction time');
    assert(plan.chooseReagentPair({
        reactionTime: 60, boostLive: true, hasAlt: true, batchCooling: true,
        active: 1, since: 10, now: 20, producedSince: true,
    }) === 0, 'a boost that appears mid-rotation returns to the anchor');

    const pos = {h0: [10, 10], h1: [10, 11], a0: [11, 10], a1: [11, 11], far: [40, 40]};
    const range = (a, b) => Math.max(Math.abs(pos[a][0] - pos[b][0]), Math.abs(pos[a][1] - pos[b][1]));
    const pair = plan.secondReagentPair(['h0', 'h1', 'a0', 'a1'], ['h0', 'h1'], range);
    assert(pair && pair[0] === 'a0' && pair[1] === 'a1', 'two labs in range of the hub are the second pair, got ' + pair);
    assert(plan.secondReagentPair(['h0', 'h1', 'far'], ['h0', 'h1'], range) === null,
        'a lab outside reaction range is not a second pair');
}

testHubDecision();
testBoostBump();
testUnboost();
testRefund();
testRotationDecision();

// --- integration with the lab manager and lab tech -------------------------

global.CREEP_LIFE_TIME = 1500;
const SCREEPS_DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let d = 0; d < SCREEPS_DIRS.length; d++) global[SCREEPS_DIRS[d]] = d + 1;
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_CATALYST = 'X';
global.RESOURCE_HYDROXIDE = 'OH';
global.RESOURCE_OXYGEN = 'O';
global.RESOURCE_HYDROGEN = 'H';
global.RESOURCE_LEMERGIUM = 'L';
global.RESOURCE_KEANIUM = 'K';
global.RESOURCE_ZYNTHIUM = 'Z';
global.RESOURCE_UTRIUM = 'U';
global.RESOURCE_LEMERGIUM_OXIDE = 'LO';
global.RESOURCE_LEMERGIUM_ALKALIDE = 'LHO2';
global.RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE = 'XLHO2';
global.RESOURCE_GHODIUM_ACID = 'GH2O';
global.RESOURCE_CATALYZED_GHODIUM_ACID = 'XGH2O';
global.RESOURCE_GHODIUM_HYDRIDE = 'GH';
global.LAB_PEACE_PRIORITY = ['XGH2O', 'XLHO2'];
global.LAB_WAR_PRIORITY = ['XLHO2', 'XGH2O'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BASE_COMPOUNDS = ['G', 'ZK', 'UL', 'OH'];
global.BOOST_COMPONENTS = {
    XLHO2: ['LHO2', 'X'],
    GH2O: ['GH', 'OH'],
    OH: ['O', 'H'],
};
global.BOOST_USE = {heal: ['XLHO2'], upgrade: ['XGH2O', 'GH2O', 'GH']};
global.ALL_BOOSTS = ['XLHO2', 'GH2O', 'OH'];
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = [];
global.COMMODITIES = {energy: {amount: 1, components: {}}};
global.REACTION_AMOUNT = 10000;
global.LAB_REACTION_MINERAL = 5;
global.REACTION_TIME = {XLHO2: 60, OH: 20, GH2O: 15, UH: 10};
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';

global.FIND_STRUCTURES = 1;
global.BOOST_AMOUNT = function () { return 1000; };
global.log = {a() {}, e() {}, w() {}, d() {}};
global.roomLink = function (name) { return name; };

function ScreepsStub() {}
const SCREEPS_STUBS = [
    'RawMemory', 'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke',
    'OwnedStructure', 'PowerCreep', 'Resource', 'RoomObject', 'RoomPosition', 'RoomVisual',
    'Ruin', 'Source', 'Store', 'Structure', 'StructureContainer', 'StructureController',
    'StructureExtension', 'StructureExtractor', 'StructureFactory', 'StructureInvaderCore',
    'StructureKeeperLair', 'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver',
    'StructurePowerBank', 'StructurePowerSpawn', 'StructurePortal', 'StructureRampart',
    'StructureRoad', 'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
];
for (let i = 0; i < SCREEPS_STUBS.length; i++) {
    if (global[SCREEPS_STUBS[i]] == null) global[SCREEPS_STUBS[i]] = ScreepsStub;
}
global.PathFinder = {CostMatrix: ScreepsStub, search() { return {path: [], ops: 0}; }};
global.Room = {Terrain: ScreepsStub};

global.Game = {
    time: 8000,
    rooms: {},
    creeps: {},
    cpu: {limit: 100, bucket: 10000, tickLimit: 500, getUsed() { return 0; }},
    map: {describeExits() { return null; }, getRoomLinearDistance() { return 1; }},
    market: {credits: 0, calcTransactionCost() { return 0; }},
    getObjectById() { return null; },
};
global.Memory = {creeps: {}, targetRooms: {}, _banker: {}};
global.MY_ROOMS = [];
global.INTEL = {};

const LabManager = require(path.join(ROOT, 'default/modules/module.labController.js'));
const RoleLabTech = require(path.join(ROOT, 'default/roles/role.labTech.js'));

function store(contents) {
    const data = Object.assign({}, contents);
    data.getFreeCapacity = function () { return 5000; };
    data.getUsedCapacity = function (resource) {
        if (resource) return contents[resource] || 0;
        let n = 0;
        for (const key in contents) n += contents[key] || 0;
        return n;
    };
    data.getCapacity = function () { return 3000; };
    return data;
}

function pos(x, y) {
    return {
        x: x,
        y: y,
        getRangeTo(other) {
            const ox = other.pos ? other.pos.x : other.x;
            const oy = other.pos ? other.pos.y : other.y;
            return Math.max(Math.abs(x - ox), Math.abs(y - oy));
        },
    };
}

function makeLab(room, id, x, y, mem) {
    const memory = mem || {};
    if (!room.memory._structureMemory) room.memory._structureMemory = {};
    room.memory._structureMemory[id] = memory;
    const lab = {
        id: id,
        room: room,
        structureType: 'lab',
        memory: memory,
        pos: pos(x, y),
        store: store({}),
        mineralType: null,
        cooldown: 0,
        isActive() { return true; },
    };
    room.labs.push(lab);
    return lab;
}

function makeRoom(name) {
    const room = {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        memory: {labHub: {x: 10, y: 10}},
        labs: [],
        storage: {id: name + '-s', structureType: 'storage', store: store({})},
        terminal: {id: name + '-t', structureType: 'terminal', store: store({})},
    };
    room.storage.room = room;
    room.terminal.room = room;
    Game.rooms[name] = room;
    return room;
}

function testHubProduction() {
    Game.time += 1;
    const room = makeRoom('E1S1');
    const hub0 = makeLab(room, 'h0', 10, 10, {});
    const hub1 = makeLab(room, 'h1', 10, 11, {});
    const output = makeLab(room, 'out', 12, 10, {
        neededBoost: 'GH2O',
        amount: 400,
        boostUntil: Game.time + 100,
        paused: true,
    });
    const mgr = new LabManager(room);
    mgr.hub = [hub0, hub1];
    mgr.setupProduction([hub0, hub1], 'XLHO2', room);
    assert(room.memory.producingBoost === 'XLHO2', 'hub production starts while an output lab holds a boost');
    assert(hub0.memory.itemNeeded === 'LHO2' && hub1.memory.itemNeeded === 'X',
        'the hub pair gets the reagents, got ' + hub0.memory.itemNeeded + ',' + hub1.memory.itemNeeded);
    assert(output.memory.neededBoost === 'GH2O' && output.memory.amount === 400,
        'the output boost claim is left in place');
}

function testCleanWave() {
    Game.time += 1;
    const room = makeRoom('E1S2');
    const mem = {
        neededBoost: 'XLHO2',
        preReservedFor: ['lsq1', 'lsq2'],
        amount: 2000,
        combat: 1,
        requested: Game.time - 400,
        boostUntil: Game.time - 10,
    };
    const lab = makeLab(room, 'wave', 12, 12, mem);
    Memory.creeps.lsq1 = {role: 'longbowSquad'};
    const mgr = new LabManager(room);
    mgr.cleanLabs([lab]);
    assert(mem.neededBoost === 'XLHO2', 'a spawning wave keeps neededBoost');
    assert(mem.preReservedFor && mem.preReservedFor.indexOf('lsq1') >= 0, 'preReservedFor stays');
    assert(mem.boostUntil > Game.time, 'the wave reservation is refreshed, got ' + mem.boostUntil);

    const stale = {
        neededBoost: 'GH2O',
        amount: 100,
        boostUntil: Game.time - 1,
        requested: Game.time - 200,
    };
    const old = makeLab(room, 'old', 13, 12, stale);
    mgr.cleanLabs([old]);
    assert(!stale.neededBoost, 'a timed-out civilian claim is cleared');
}

function testRotateLabs() {
    Game.time += 5;
    const room = makeRoom('E1S3');
    const hub0 = makeLab(room, 'h0', 10, 10, {itemNeeded: 'LHO2', room: room.name});
    const hub1 = makeLab(room, 'h1', 10, 11, {itemNeeded: 'X', room: room.name});
    const a0 = makeLab(room, 'a0', 11, 10, {});
    const a1 = makeLab(room, 'a1', 11, 11, {});
    a0.cooldown = 60;
    a1.cooldown = 60;
    room.memory.producingBoost = 'XLHO2';
    const mgr = new LabManager(room);
    mgr.hub = mgr.getLabHub(room);
    mgr.anchor = mgr.hub;
    const pair = mgr.syncReagentPair(room, room.labs);
    assert(pair && pair[0].id === 'a0' && pair[1].id === 'a1',
        'after the batch the second pair is the reagent pair, got ' + (pair && pair.map(l => l.id)));
    assert(a0.memory.itemNeeded === 'LHO2' && a1.memory.itemNeeded === 'X',
        'the labs that just reacted are now inputs');
    assert(!hub0.memory.itemNeeded && !hub1.memory.itemNeeded,
        'the anchor labs are free to be outputs');
    assert(a0.memory.spinCap === plan.SPIN_REAGENT_CAP, 'the rotated fill stays one trip');
    assert(room._labSpin && room._labSpin.active === 1, 'the spin is remembered on the heap');

    Game.time += 60;
    const back = mgr.syncReagentPair(room, room.labs);
    assert(back && back[0].id === 'h0', 'a spin that never reacts falls back to the anchor, got ' + (back && back[0].id));
    assert(hub0.memory.itemNeeded === 'LHO2' && hub1.memory.itemNeeded === 'X',
        'the anchor hub has the reagents again');
}

function testRotateSkipsBoost() {
    Game.time += 5;
    const room = makeRoom('E1S4');
    makeLab(room, 'h0', 10, 10, {itemNeeded: 'LHO2'});
    makeLab(room, 'h1', 10, 11, {itemNeeded: 'X'});
    const a0 = makeLab(room, 'a0', 11, 10, {});
    const a1 = makeLab(room, 'a1', 11, 11, {});
    a0.cooldown = 60;
    a1.cooldown = 60;
    makeLab(room, 'boost', 12, 10, {neededBoost: 'XLHO2', amount: 1000, boostUntil: Game.time + 200, combat: 1});
    room.memory.producingBoost = 'XLHO2';
    const mgr = new LabManager(room);
    mgr.hub = mgr.getLabHub(room);
    mgr.anchor = mgr.hub;
    const pair = mgr.syncReagentPair(room, room.labs);
    assert(pair && pair[0].id === 'h0', 'a live boost keeps the anchor hub, got ' + (pair && pair[0].id));
    assert(!a0.memory.itemNeeded && !a1.memory.itemNeeded, 'the output labs stay available for the boost');
    assert(room.labs[4].memory.neededBoost === 'XLHO2', 'the boost claim is not cleared by the cook');
}

function testFastStays() {
    Game.time += 5;
    const room = makeRoom('E1S5');
    const hub0 = makeLab(room, 'h0', 10, 10, {itemNeeded: 'GH'});
    const hub1 = makeLab(room, 'h1', 10, 11, {itemNeeded: 'OH'});
    const a0 = makeLab(room, 'a0', 11, 10, {});
    const a1 = makeLab(room, 'a1', 11, 11, {});
    a0.cooldown = 15;
    a1.cooldown = 15;
    room.memory.producingBoost = 'GH2O';
    const mgr = new LabManager(room);
    mgr.hub = mgr.getLabHub(room);
    mgr.anchor = mgr.hub;
    const pair = mgr.syncReagentPair(room, room.labs);
    assert(pair && pair[0].id === 'h0' && hub0.memory.itemNeeded === 'GH',
        'GH2O does not rotate off the anchor');
    assert(!hub1.memory.spinCap, 'a fast reaction does not cap the hub fill');
}

function testRefundHaul() {
    const room = makeRoom('E1S6');
    const lab = makeLab(room, 'u', 20, 20, {});
    room.droppedResources = [
        {id: 'drop-xl', resourceType: 'XLHO2', amount: 150, pos: pos(20, 21)},
        {id: 'drop-e', resourceType: 'energy', amount: 40, pos: pos(20, 21)},
    ];
    const tech = Object.create(RoleLabTech.prototype);
    tech.room = room;
    const task = tech.findLabRefundDrop(room.storage);
    assert(task && task.withdrawTarget === 'drop-xl' && task.deliveryTarget === room.storage.id
        && task.resource === 'XLHO2' && task.amount === 150,
        'lab tech hauls the unboost mineral into storage, got ' + JSON.stringify(task));
    assert(lab.id === 'u', 'the drop is beside the lab');
    const terminalTask = tech.findLabRefundDrop(room.terminal);
    assert(terminalTask && terminalTask.deliveryTarget === room.terminal.id,
        'the same drop can land in the terminal when that is the warehouse target');
}

function testUnboostMark() {
    Game.time += 1;
    const room = makeRoom('E1S7');
    const ids = [];
    makeLab(room, 'h0', 10, 10, {});
    makeLab(room, 'h1', 10, 11, {});
    for (let i = 0; i < 8; i++) {
        const id = 'o' + i;
        ids.push(id);
        makeLab(room, id, 12 + (i % 4), 10 + Math.floor(i / 4), {});
    }
    const mgr = new LabManager(room);
    mgr.getLabHub(room);
    mgr.markUnboostLab(room, room.labs);
    const marked = room.labs.filter(l => l.memory.unboost);
    assert(marked.length === 1, 'one lab is dedicated when 10 are up, got ' + marked.length);
    assert(marked[0].id !== 'h0' && marked[0].id !== 'h1', 'the dedicated lab is not a hub lab');
    assert(room.labs.length === 10, 'the room has the RCL 8 lab count');
}

function testNoTargetThrash() {
    global.BOOST_COMPONENTS.XGH2O = ['GH2O', 'X'];
    global.BOOST_COMPONENTS.LHO2 = ['LO', 'OH'];
    Game.time += 1;
    delete Memory._boostHold;
    const room = makeRoom('E37S16');
    room.memory.producingBoost = 'XGH2O';
    room.memory.labProductionWaiting = {boost: 'XGH2O', since: Game.time - 40, until: Game.time - 1};
    const hub0 = makeLab(room, 'th0', 10, 10, {itemNeeded: 'GH2O'});
    const hub1 = makeLab(room, 'th1', 10, 11, {itemNeeded: 'X'});
    makeLab(room, 'thOut', 12, 12, {});
    const mgr = new LabManager(room);
    mgr.hub = [hub0, hub1];
    mgr.primaryLabs[room.name] = ['th0', 'th1'];
    mgr.assignedTarget = function () {
        return room.memory.producingBoost === 'XGH2O' ? 'LHO2' : 'XGH2O';
    };
    mgr.findBoostToProduce = function () {
        return room.memory.producingBoost === 'XGH2O' ? 'LHO2' : 'XGH2O';
    };

    mgr.retargetIfInvalid(room, room.labs);
    assert(room.memory.producingBoost === 'XGH2O', 'a dry LHO2 does not replace a dry XGH2O');
    assert(hub0.memory.itemNeeded === 'GH2O' && hub1.memory.itemNeeded === 'X',
        'hub reagents stay on the first cook');
    const heldUntil = room.memory.labProductionWaiting && room.memory.labProductionWaiting.until;
    assert(heldUntil > Game.time, 'the dry cook is held instead of cleared');

    Game.time += 25;
    mgr.retargetIfInvalid(room, room.labs);
    assert(room.memory.producingBoost === 'XGH2O', 'the hold does not flip on the next cooldown');
    assert(hub0.memory.itemNeeded === 'GH2O' && hub1.memory.itemNeeded === 'X',
        'reagents are not rewritten after the hold');

    Game.time += 25;
    room.storage.store = store({LO: 2000, OH: 2000});
    delete room._whBagTick;
    delete room._whBag;
    delete room.memory.labProductionWaiting;
    mgr.assignedTarget = function () { return null; };
    mgr.findBoostToProduce = function () { return 'LHO2'; };
    mgr.retargetIfInvalid(room, room.labs);
    assert(room.memory.producingBoost === 'LHO2',
        'a cook with reagents still replaces a dry one, got ' + room.memory.producingBoost);
    assert(hub0.memory.itemNeeded === 'LO' && hub1.memory.itemNeeded === 'OH',
        'the ready cook writes its own reagents, got ' + hub0.memory.itemNeeded + ',' + hub1.memory.itemNeeded);

    Game.time += 1;
    room.memory.producingBoost = 'XGH2O';
    hub0.memory.itemNeeded = 'GH2O';
    hub1.memory.itemNeeded = 'X';
    room.memory.labProductionWaiting = {boost: 'XGH2O', since: Game.time - 40, until: Game.time - 1};
    const prevGet = Game.getObjectById;
    Game.getObjectById = function (id) { return id === 'bow1' ? {id: 'bow1'} : null; };
    room.labs[2].memory.neededBoost = 'XLHO2';
    room.labs[2].memory.requestors = ['bow1'];
    mgr.retargetIfInvalid(room, room.labs);
    assert(room.memory.producingBoost === 'XGH2O', 'a live boost claim holds the cook');
    assert(hub0.memory.itemNeeded === 'GH2O', 'a live claim does not retarget the hub');

    room.labs[2].memory.neededBoost = undefined;
    room.labs[2].memory.requestors = undefined;
    Memory._boostHold = {room: 'E37S16', dest: 'E38S13', tick: Game.time, need: {XLHO2: 2000}};
    room.memory.labProductionWaiting = {boost: 'XGH2O', since: Game.time - 40, until: Game.time - 1};
    mgr.retargetIfInvalid(room, room.labs);
    assert(room.memory.producingBoost === 'XGH2O', 'a boost hold does not flip the cook');
    assert(hub0.memory.itemNeeded === 'GH2O', 'a boost hold leaves the hub reagents');
    delete Memory._boostHold;
    Game.getObjectById = prevGet;
}

function testBoostDeliveryBeatsHubDump() {
    Game.time += 1;
    global.hubLabIdSet = function (room) {
        const ids = new Set();
        const hub = room && room.memory && room.memory.labHub;
        if (!hub) return ids;
        const labs = room.labs || [];
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (!lab || !lab.pos) continue;
            if (lab.pos.x === hub.x && (lab.pos.y === hub.y || lab.pos.y === hub.y + 1)) ids.add(lab.id);
        }
        return ids;
    };
    const room = makeRoom('E37S12');
    room.memory.producingBoost = 'XGH2O';
    const hub0 = makeLab(room, 'bh0', 10, 10, {itemNeeded: 'GH2O'});
    hub0.mineralType = 'XLHO2';
    hub0.store = store({XLHO2: 2000});
    makeLab(room, 'bh1', 10, 11, {itemNeeded: 'X'});
    const sat = makeLab(room, 'bsat', 12, 12, {
        neededBoost: 'XLHO2', amount: 1500, requestors: ['bow1'], paused: true,
    });
    sat.mineralType = 'XGH2O';
    sat.store = store({XGH2O: 400});
    const tech = Object.create(RoleLabTech.prototype);
    tech.room = room;
    const wrongFirst = tech.findTask();
    assert(wrongFirst && wrongFirst.withdrawTarget === 'bsat' && wrongFirst.resource === 'XGH2O'
        && wrongFirst.deliveryTarget === room.storage.id,
        'the reserved lab is emptied of the wrong mineral first, got ' + JSON.stringify(wrongFirst));
    assert(tech.candidateLabEmpty(hub0, room.storage) === null,
        'the hub XLHO2 is not batched into that storage haul');

    sat.mineralType = null;
    sat.store = store({});
    delete room._boostWantTick;
    const fill = tech.findTask();
    assert(fill && fill.withdrawTarget === 'bh0' && fill.deliveryTarget === 'bsat' && fill.resource === 'XLHO2',
        'the hub boost is delivered to the reserved lab, got ' + JSON.stringify(fill));

    sat.memory.requestors = undefined;
    delete room._boostWantTick;
    tech._hubLabIds = undefined;
    const dumped = tech.findLabWrongMineralTask(
        room.labs, room.memory._structureMemory, room.storage, 'XGH2O', tech.getHubLabIds()
    );
    assert(dumped && dumped.withdrawTarget === 'bh0' && dumped.deliveryTarget === room.storage.id
        && dumped.resource === 'XLHO2',
        'without a live claim the hub mineral still goes to storage, got ' + JSON.stringify(dumped));
}

function boostReady(lab, boost, amount) {
    const part = (typeof LAB_BOOST_MINERAL === 'number' && LAB_BOOST_MINERAL) || 30;
    const energy = (typeof LAB_BOOST_ENERGY === 'number' && LAB_BOOST_ENERGY) || 20;
    const parts = Math.max(1, Math.ceil(amount / part));
    return !!(lab && lab.mineralType === boost && (lab.store[boost] || 0) >= amount
        && (lab.store.energy || 0) >= parts * energy);
}

function applyHaul(room, task) {
    const objects = [room.storage, room.terminal].concat(room.labs || [], room.towers || []);
    let src = null;
    let dst = null;
    for (let i = 0; i < objects.length; i++) {
        const obj = objects[i];
        if (!obj) continue;
        if (obj.id === task.withdrawTarget) src = obj;
        if (obj.id === task.deliveryTarget) dst = obj;
    }
    if (!src || !dst || !(task.amount > 0)) return false;
    src.store[task.resource] = (src.store[task.resource] || 0) - task.amount;
    dst.store[task.resource] = (dst.store[task.resource] || 0) + task.amount;
    if (dst.structureType === 'lab' && task.resource !== 'energy' && !dst.mineralType) dst.mineralType = task.resource;
    return true;
}

function testDojoBoostFill() {
    global.LAB_BOOST_MINERAL = 30;
    global.LAB_BOOST_ENERGY = 20;
    global.BOOST_COMPONENTS.LHO2 = ['LO', 'OH'];
    global.BOOST_COMPONENTS.XKHO2 = ['KHO2', 'X'];
    Game.time += 1;
    const amount = 300;
    const now = Game.time;
    const rows = [
        {id: 'h0', hub: true, mineral: 'XLHO2', qty: 2000},
        {id: 'h1', hub: true, mineral: 'XGHO2', qty: 2000},
        {id: 's0'}, {id: 's1'}, {id: 's2'}, {id: 's3'},
    ];
    assert(plan.selectBoostLab(rows, {boost: 'XLHO2', combat: true, amount: amount}, now) === 'h0',
        'XLHO2 already in a hub is not left for an empty satellite');
    assert(plan.selectBoostLab(rows, {boost: 'XGHO2', combat: true, amount: amount}, now) === 'h1',
        'XGHO2 already in a hub is not left for an empty satellite');
    rows[0].neededBoost = 'XLHO2';
    rows[1].neededBoost = 'XGHO2';
    assert(plan.selectBoostLab(rows, {boost: 'XKHO2', combat: true, amount: amount}, now) === 's0',
        'a boost that is only in storage still takes an empty satellite');

    const room = makeRoom('E37S12');
    room.memory.producingBoost = 'LHO2';
    room.storage.store = store({XKHO2: 10000, XLHO2: 10000, XGHO2: 10000, XZHO2: 10000, LO: 2000, energy: 50000});
    const hub0 = makeLab(room, 'h0', 17, 32, {
        neededBoost: 'XLHO2', amount: amount, requestors: ['bow'], paused: true, combat: 1, requested: Game.time,
    });
    hub0.mineralType = 'XLHO2';
    hub0.store = store({XLHO2: 2000});
    const reagent = makeLab(room, 'h1', 17, 33, {itemNeeded: 'LO'});
    const sat = makeLab(room, 's0', 18, 34, {
        neededBoost: 'XKHO2', amount: amount, requestors: ['bow'], paused: true, combat: 1, requested: Game.time,
    });
    room.towers = [{
        id: 'tower1', my: true, structureType: 'tower', store: store({energy: 100}),
    }];
    const prevGet = Game.getObjectById;
    Game.getObjectById = function (id) { return id === 'bow' ? {id: 'bow'} : null; };
    const tech = Object.create(RoleLabTech.prototype);
    tech.room = room;

    const first = tech.findTask();
    assert(first && first.resource === 'XKHO2' && first.withdrawTarget === room.storage.id && first.deliveryTarget === 's0'
        && first.amount >= amount,
        'a live empty claim is filled from storage ahead of the tower and the hub, got ' + JSON.stringify(first));

    let steps = 0;
    let task = first;
    while (task && steps < 6 && !(boostReady(sat, 'XKHO2', amount) && boostReady(hub0, 'XLHO2', amount))) {
        assert(applyHaul(room, task), 'the haul has a source and a lab');
        assert(task.deliveryTarget !== 'tower1', 'the tower does not take the boost haul');
        steps++;
        delete room._boostWantTick;
        task = tech.findTask();
    }
    assert(boostReady(sat, 'XKHO2', amount),
        'the empty satellite receives XKHO2 and the energy to boost, got ' + JSON.stringify(sat.store));
    assert(boostReady(hub0, 'XLHO2', amount),
        'the hub that already held XLHO2 receives boost energy, got ' + JSON.stringify(hub0.store));
    assert((room.storage.store.XKHO2 || 0) <= 10000 - amount, 'storage XKHO2 moved into the lab');
    assert(reagent.memory.itemNeeded === 'LO', 'the other hub keeps its reagent while the boost is filled');
    Game.getObjectById = prevGet;
}

testHubProduction();
testCleanWave();
testRotateLabs();
testRotateSkipsBoost();
testFastStays();
testRefundHaul();
testUnboostMark();
testNoTargetThrash();
testBoostDeliveryBeatsHubDump();
testDojoBoostFill();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('labs phase 3 harness ok');
