/*
 * Lab assignment feasibility: skip chains the empire cannot feed, cap
 * non-combat T3 targets, drop dry cooks at DRY_MAX_AGE 500, and start a
 * hub that already holds both reagents of the governor assignment.
 * Models test/reaction-plan-harness.js (pure plan) and
 * test/labs-dry-hold-harness.js / test/lab-uo-stock-flap-harness.js
 * (LabManager + rooms). Run: node test/lab-assign-feasibility-harness.js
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

function tally(assignment) {
    const counts = Object.create(null);
    const names = Object.keys(assignment);
    for (let i = 0; i < names.length; i++) {
        counts[assignment[names[i]]] = (counts[assignment[names[i]]] || 0) + 1;
    }
    return {counts, rooms: names.length};
}

function byBoost(jobs) {
    const map = Object.create(null);
    for (let i = 0; i < jobs.length; i++) map[jobs[i].boost] = jobs[i];
    return map;
}

function markFeasible(jobs, supply) {
    const map = byBoost(jobs);
    const supplyOf = (res) => supply[res] || 0;
    const memo = Object.create(null);
    for (let i = 0; i < jobs.length; i++) {
        jobs[i].feasible = plan.jobFeasible(jobs[i], supplyOf, map, memo);
    }
    return jobs;
}

function emptyRooms(n) {
    const rooms = [];
    for (let i = 0; i < n; i++) {
        const name = 'R' + (i < 10 ? '0' : '') + i;
        rooms.push({name: name, stock: {}, mineral: null, current: null});
    }
    return rooms;
}

const L_JOBS = [
    {boost: 'XLH2O', deficit: 8000, staging: false, tier: 3, reagents: ['LH2O', 'X'], mineral: 'L', rank: 1, need: 500},
    {boost: 'LH2O', deficit: 6000, staging: false, tier: 2, reagents: ['LH', 'OH'], mineral: 'L', rank: 101, need: 500},
    {boost: 'LH', deficit: 6000, staging: false, tier: 1, reagents: ['L', 'H'], mineral: 'L', rank: 102, need: 500},
    {boost: 'LO', deficit: 6000, staging: false, tier: 1, reagents: ['L', 'O'], mineral: 'L', rank: 103, need: 500},
    {boost: 'LHO2', deficit: 6000, staging: false, tier: 2, reagents: ['LO', 'OH'], mineral: 'L', rank: 104, need: 500},
    {boost: 'XLHO2', deficit: 8000, staging: false, tier: 3, reagents: ['LHO2', 'X'], mineral: 'L', rank: 2, need: 500},
];
const U_JOBS = [
    {boost: 'XUHO2', deficit: 8000, staging: false, tier: 3, reagents: ['UHO2', 'X'], mineral: 'U', rank: 3, need: 500},
    {boost: 'UHO2', deficit: 6000, staging: false, tier: 2, reagents: ['UO', 'OH'], mineral: 'U', rank: 201, need: 500},
    {boost: 'UO', deficit: 6000, staging: false, tier: 1, reagents: ['U', 'O'], mineral: 'U', rank: 202, need: 500},
    {boost: 'OH', deficit: 6000, staging: false, tier: 1, reagents: ['O', 'H'], mineral: null, rank: 203, need: 500},
];
const L_CHAIN = ['LH', 'LO', 'LH2O', 'LHO2', 'XLH2O', 'XLHO2'];

function cloneJobs() {
    return L_JOBS.concat(U_JOBS).map((j) => Object.assign({}, j, {reagents: j.reagents.slice()}));
}

// (a) assignLabTargets skips infeasible L chains when L supply is 0.
{
    const supply0 = {L: 0, U: 20000, O: 20000, H: 20000, X: 20000, OH: 20000, UO: 20000, UHO2: 20000};
    const jobs0 = markFeasible(cloneJobs(), supply0);
    for (let i = 0; i < L_CHAIN.length; i++) {
        const job = jobs0.filter((j) => j.boost === L_CHAIN[i])[0];
        assert(job && job.feasible === false, L_CHAIN[i] + ' is infeasible with L supply 0');
    }
    assert(jobs0.filter((j) => j.boost === 'UO')[0].feasible === true, 'UO is feasible without L');
    const assigned0 = plan.assignLabTargets(emptyRooms(12), jobs0);
    const spread0 = tally(assigned0);
    for (let i = 0; i < L_CHAIN.length; i++) {
        assert(!(spread0.counts[L_CHAIN[i]]), L_CHAIN[i] + ' is not assigned when L supply is 0, got '
            + JSON.stringify(spread0.counts));
    }
    const uCooks = (spread0.counts.UO || 0) + (spread0.counts.UHO2 || 0) + (spread0.counts.XUHO2 || 0)
        + (spread0.counts.OH || 0);
    assert(uCooks > 0, 'rooms get UO/UHO2/XUHO2/OH-free chains that can run, got '
        + JSON.stringify(spread0.counts));
    const onlyL = markFeasible(L_JOBS.map((j) => Object.assign({}, j, {reagents: j.reagents.slice()})), {
        L: 0, H: 20000, O: 20000, X: 20000, OH: 20000,
    });
    const none = plan.assignLabTargets(emptyRooms(8), onlyL);
    assert(Object.keys(none).length === 0,
        'a room with no feasible job gets no assignment, got ' + JSON.stringify(none));

    const supplyL = Object.assign({}, supply0, {L: 20000, LH: 20000, LO: 20000, LH2O: 20000, LHO2: 20000});
    const jobsL = markFeasible(cloneJobs(), supplyL);
    const assignedL = plan.assignLabTargets(emptyRooms(12), jobsL);
    const spreadL = tally(assignedL);
    let lCooks = 0;
    for (let i = 0; i < L_CHAIN.length; i++) lCooks += spreadL.counts[L_CHAIN[i]] || 0;
    assert(lCooks > 0, 'with L supply 20k the L chains are assigned again, got '
        + JSON.stringify(spreadL.counts));

    const staging = cloneJobs().map((j) => {
        if (L_CHAIN.indexOf(j.boost) >= 0) j.staging = true;
        return j;
    });
    markFeasible(staging, supply0);
    const assignedS = plan.assignLabTargets(emptyRooms(8), staging);
    const spreadS = tally(assignedS);
    let staged = 0;
    for (let i = 0; i < L_CHAIN.length; i++) staged += spreadS.counts[L_CHAIN[i]] || 0;
    assert(staged > 0, 'staging jobs are not filtered even with L supply 0, got '
        + JSON.stringify(spreadS.counts));

    const cyclic = [
        {boost: 'A', reagents: ['B', 'H'], need: 500},
        {boost: 'B', reagents: ['A', 'O'], need: 500},
    ];
    const cmap = byBoost(cyclic);
    assert(plan.jobFeasible(cyclic[0], () => 0, cmap) === false, 'a cyclic job with no supply is infeasible');
}

// --- integration -----------------------------------------------------------

global.CREEP_LIFE_TIME = 1500;
const SCREEPS_DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let d = 0; d < SCREEPS_DIRS.length; d++) global[SCREEPS_DIRS[d]] = d + 1;
global.TOUGH = 'tough';
global.HEAL = 'heal';
global.RANGED_ATTACK = 'ranged_attack';
global.ATTACK = 'attack';
global.MOVE = 'move';
global.WORK = 'work';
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
global.RESOURCE_ZYNTHIUM_KEANITE = 'ZK';
global.RESOURCE_UTRIUM_LEMERGITE = 'UL';
global.RESOURCE_LEMERGIUM_OXIDE = 'LO';
global.RESOURCE_LEMERGIUM_HYDRIDE = 'LH';
global.RESOURCE_LEMERGIUM_ALKALIDE = 'LHO2';
global.RESOURCE_LEMERGIUM_ACID = 'LH2O';
global.RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE = 'XLHO2';
global.RESOURCE_CATALYZED_LEMERGIUM_ACID = 'XLH2O';
global.RESOURCE_GHODIUM_ACID = 'GH2O';
global.RESOURCE_CATALYZED_GHODIUM_ACID = 'XGH2O';
global.RESOURCE_GHODIUM_ALKALIDE = 'GHO2';
global.RESOURCE_CATALYZED_GHODIUM_ALKALIDE = 'XGHO2';
global.RESOURCE_KEANIUM_ALKALIDE = 'KHO2';
global.RESOURCE_CATALYZED_KEANIUM_ALKALIDE = 'XKHO2';
global.RESOURCE_KEANIUM_ACID = 'KH2O';
global.RESOURCE_CATALYZED_KEANIUM_ACID = 'XKH2O';
global.RESOURCE_ZYNTHIUM_ALKALIDE = 'ZHO2';
global.RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE = 'XZHO2';
global.RESOURCE_ZYNTHIUM_ACID = 'ZH2O';
global.RESOURCE_CATALYZED_ZYNTHIUM_ACID = 'XZH2O';
global.RESOURCE_UTRIUM_ACID = 'UH2O';
global.RESOURCE_CATALYZED_UTRIUM_ACID = 'XUH2O';
global.RESOURCE_UTRIUM_ALKALIDE = 'UHO2';
global.RESOURCE_CATALYZED_UTRIUM_ALKALIDE = 'XUHO2';
global.RESOURCE_UTRIUM_OXIDE = 'UO';
global.RESOURCE_GHODIUM_HYDRIDE = 'GH';
global.RESOURCE_KEANIUM_OXIDE = 'KO';
global.RESOURCE_ZYNTHIUM_OXIDE = 'ZO';
global.RESOURCE_GHODIUM_OXIDE = 'GO';
global.RESOURCE_KEANIUM_BAR = 'keanium_bar';

global.LAB_WAR_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XGHO2', 'XUH2O', 'XLH2O', 'XZHO2'];
global.LAB_PEACE_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XLH2O', 'XGHO2'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BASE_COMPOUNDS = ['G', 'ZK', 'UL', 'OH'];
global.TIER_3_BOOSTS = ['XGHO2', 'XGH2O', 'XZH2O', 'XUH2O', 'XLHO2', 'XKHO2', 'XZHO2', 'XLH2O', 'XUHO2', 'XKH2O'];
global.TIER_2_BOOSTS = ['GH2O', 'GHO2', 'LHO2', 'LH2O', 'KHO2', 'KH2O', 'ZHO2', 'ZH2O', 'UH2O', 'UHO2'];
global.TIER_1_BOOSTS = ['GH', 'GO', 'LO', 'LH', 'KO', 'KH', 'ZO', 'ZH', 'UH', 'UO'];
global.BOOST_USE = {
    attack: ['XUH2O', 'UH2O', 'UH'],
    upgrade: ['XGH2O', 'GH2O', 'GH'],
    tough: ['XGHO2', 'GHO2', 'GO'],
    ranged_attack: ['XKHO2', 'KHO2', 'KO'],
    heal: ['XLHO2', 'LHO2', 'LO'],
    build: ['XLH2O', 'LH2O', 'LH'],
    move: ['XZHO2', 'ZHO2', 'ZO'],
    carry: ['XKH2O', 'KH2O', 'KH'],
    harvest: ['XUHO2', 'UHO2', 'UO'],
    dismantle: ['XZH2O', 'ZH2O', 'ZH'],
};
global.BOOST_COMPONENTS = {
    XLHO2: ['LHO2', 'X'],
    LHO2: ['LO', 'OH'],
    LO: ['L', 'O'],
    LH: ['L', 'H'],
    LH2O: ['LH', 'OH'],
    XLH2O: ['LH2O', 'X'],
    OH: ['O', 'H'],
    XKHO2: ['KHO2', 'X'],
    KHO2: ['KO', 'OH'],
    KO: ['K', 'O'],
    XKH2O: ['KH2O', 'X'],
    KH2O: ['KH', 'OH'],
    KH: ['K', 'H'],
    XGHO2: ['GHO2', 'X'],
    GHO2: ['GO', 'OH'],
    GO: ['G', 'O'],
    XGH2O: ['GH2O', 'X'],
    GH2O: ['GH', 'OH'],
    GH: ['G', 'H'],
    XZHO2: ['ZHO2', 'X'],
    ZHO2: ['ZO', 'OH'],
    ZO: ['Z', 'O'],
    XUH2O: ['UH2O', 'X'],
    UH2O: ['UH', 'OH'],
    UH: ['U', 'H'],
    XUHO2: ['UHO2', 'X'],
    UHO2: ['UO', 'OH'],
    UO: ['U', 'O'],
    XZH2O: ['ZH2O', 'X'],
    ZH2O: ['ZH', 'OH'],
    ZH: ['Z', 'H'],
    G: ['ZK', 'UL'],
    ZK: ['Z', 'K'],
    UL: ['U', 'L'],
};
global.ALL_BOOSTS = Object.keys(global.BOOST_COMPONENTS);
global.ALL_COMMODITIES = ['keanium_bar'];
global.COMPRESSED_COMMODITIES = ['keanium_bar'];
global.COMMODITIES = {
    energy: {amount: 50, cooldown: 10, components: {battery: 1}},
    keanium_bar: {amount: 100, cooldown: 20, components: {K: 500, energy: 200}},
};
global.REACTION_AMOUNT = 10000;
global.DUMP_AMOUNT = 50000;
global.LAB_REACTION_MINERAL = 5;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.TERMINAL_ENERGY_BUFFER = 15000;
global.STORAGE_ENERGY_RESERVE = 25000;
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.ORDER_SELL = 'sell';
global.FIND_STRUCTURES = 1;
global.OK = 0;
global.BOOST_AMOUNT = function (room, boost) {
    const level = (room && room.level) || 8;
    const base = level >= 8 ? 50000 : 25000;
    const double = LAB_WAR_PRIORITY.indexOf(boost) >= 0 || LAB_PEACE_PRIORITY.indexOf(boost) >= 0;
    if (double) return base * 2;
    if (TIER_3_BOOSTS.indexOf(boost) >= 0 || BASE_COMPOUNDS.indexOf(boost) >= 0) return base;
    if (TIER_2_BOOSTS.indexOf(boost) >= 0 || TIER_1_BOOSTS.indexOf(boost) >= 0) return Math.floor(base * 0.5);
    return base;
};

const logs = [];
global.log = {a(msg) { logs.push(String(msg)); }, e() {}, w() {}, i() {}, d() {}};
global.roomLink = function (name) { return name; };
global.getResourceTotal = function () { return 5000; };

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
    spawns: {},
    creeps: {},
    cpu: {limit: 100, bucket: 10000, tickLimit: 500, getUsed() { return 1; }},
    map: {
        describeExits() { return null; },
        getRoomLinearDistance() { return 2; },
        getTerrainAt() { return 'plain'; },
    },
    market: {credits: 100000, calcTransactionCost(amount) { return Math.ceil(amount / 20); }, getAllOrders() { return []; }},
    getObjectById() { return null; },
};
global.Memory = {targetRooms: {}, _banker: {marketHub: 'CORE'}};
global.MY_ROOMS = [];
global.INTEL = {};
global.HOSTILES = [];
global.roomHeap = function () { return {}; };

const gov = require(path.join(ROOT, 'default/modules/module.reactionGovernor.js'));
const LabManager = require(path.join(ROOT, 'default/modules/module.labController.js'));

function store(contents, free) {
    const data = Object.assign({}, contents);
    data.getFreeCapacity = function (resource) {
        if (resource && data._free && data._free[resource] != null) return data._free[resource];
        return free == null ? 200000 : free;
    };
    data.getUsedCapacity = function () {
        let n = 0;
        for (const key in contents) n += contents[key] || 0;
        return n;
    };
    return data;
}

function rangeTo(other) {
    const p = other.pos || other;
    return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
}

function labObj(id, x, y, mineral, amount) {
    const st = {};
    if (mineral) st[mineral] = amount || 0;
    return {
        id: id,
        mineralType: mineral || undefined,
        cooldown: 0,
        store: store(st),
        memory: {},
        pos: {x: x, y: y, getRangeTo: rangeTo},
        isActive() { return true; },
        runReaction() { return OK; },
        room: null,
    };
}

function makeRoom(name, opts) {
    const o = opts || {};
    const nLabs = o.labs == null ? 10 : o.labs;
    const labs = [];
    for (let i = 0; i < nLabs; i++) {
        labs.push(labObj(name + 'L' + i, 10 + (i % 5), 10 + Math.floor(i / 5), null, 0));
    }
    if (o.hubReagents) {
        labs[0].pos = {x: 10, y: 10, getRangeTo: rangeTo};
        labs[1].pos = {x: 10, y: 11, getRangeTo: rangeTo};
        labs[0].mineralType = o.hubReagents[0];
        labs[0].store[o.hubReagents[0]] = o.hubAmt && o.hubAmt[0] != null ? o.hubAmt[0] : 500;
        labs[1].mineralType = o.hubReagents[1];
        labs[1].store[o.hubReagents[1]] = o.hubAmt && o.hubAmt[1] != null ? o.hubAmt[1] : 500;
    }
    const room = {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        storage: {store: store(o.storage || {})},
        terminal: {store: store(o.terminal || {energy: 40000}), cooldown: 0},
        labs: labs,
        mineral: o.mineral ? {mineralType: o.mineral} : null,
        memory: Object.assign({
            _structureMemory: {},
            labHub: {x: 10, y: 10},
            forceRole: o.role || 'core',
        }, o.memory || {}),
    };
    for (let i = 0; i < labs.length; i++) {
        labs[i].room = room;
        if (!room.memory._structureMemory[labs[i].id]) {
            room.memory._structureMemory[labs[i].id] = labs[i].memory;
        }
    }
    if (o.itemNeeded) {
        labs[0].memory.itemNeeded = o.itemNeeded[0];
        labs[1].memory.itemNeeded = o.itemNeeded[1];
    }
    Game.rooms[name] = room;
    return room;
}

function manager(room, stubs) {
    const mgr = new LabManager(room);
    mgr.hub = [room.labs[0], room.labs[1]];
    mgr.primaryLabs[room.name] = [room.labs[0].id, room.labs[1].id];
    Object.assign(mgr, stubs || {});
    return mgr;
}

function setExportable(bag) {
    Game.time += 30;
    gov.clearReactionCache();
    gov.reagentSupply = function (res) { return bag[res] || 0; };
}

function combatUnchanged(res) {
    const want = Math.max(gov.setpoint(res) || 0, gov.localKeep(res) || 0);
    const got = gov.empireTarget(res);
    assert(got === want, res + ' combat setpoint is unchanged, got ' + got + ' vs ' + want);
}

// (b) non-combat T3 empireTarget and getProductionCutoff cap at 5000.
{
    assert(gov.NONCOMBAT_T3_TARGET === 5000, 'NONCOMBAT_T3_TARGET is 5000');
    const noncombat = ['XLH2O', 'XGH2O', 'XUHO2', 'XKH2O'];
    for (let i = 0; i < noncombat.length; i++) {
        const t = gov.empireTarget(noncombat[i]);
        assert(t === 5000, noncombat[i] + ' empireTarget is capped at 5000, got ' + t);
        assert(t < 100000, noncombat[i] + ' is not the old 100k BOOST_AMOUNT pile');
    }
    const combat = ['XUH2O', 'XLHO2', 'XKHO2', 'XZHO2', 'XZH2O', 'XGHO2'];
    for (let i = 0; i < combat.length; i++) combatUnchanged(combat[i]);

    Game.rooms = {};
    const room = makeRoom('CUT');
    global.MY_ROOMS = ['CUT'];
    const mgr = manager(room);
    for (let i = 0; i < noncombat.length; i++) {
        const cut = mgr.getProductionCutoff(noncombat[i]);
        assert(cut === 5000, noncombat[i] + ' getProductionCutoff is capped at 5000, got ' + cut);
    }
    for (let i = 0; i < combat.length; i++) {
        const res = combat[i];
        const cut = mgr.getProductionCutoff(res);
        const set = gov.setpoint(res) || 0;
        if (set > 0) {
            assert(cut === set, res + ' combat cutoff stays the setpoint, got ' + cut + ' vs ' + set);
        } else {
            const listed = BOOST_AMOUNT(room, res);
            assert(cut === listed, res + ' combat cutoff stays BOOST_AMOUNT when setpoint is 0, got '
                + cut + ' vs ' + listed);
        }
    }
}

// (c) OH 79690 with XLH2O gap 4.2k: no OH job, no room assigned OH.
{
    Game.rooms = {};
    gov.clearReactionCache();
    const stock = {
        energy: 40000,
        OH: 79690,
        XLH2O: 747,
        XUHO2: 0,
        U: 20000,
        O: 20000,
        H: 20000,
        X: 20000,
        L: 20000,
        UO: 2000,
        UHO2: 2000,
        LH: 43,
        LH2O: 100,
    };
    const names = [];
    for (let i = 0; i < 6; i++) {
        const name = 'OH' + i;
        const bag = i === 0 ? stock : {energy: 40000, U: 5000, O: 5000, X: 5000};
        makeRoom(name, {storage: bag, terminal: {energy: 40000, U: 5000, O: 5000, X: 5000}});
        names.push(name);
    }
    global.MY_ROOMS = names;
    Game.time += 30;
    gov.clearReactionCache();
    const data = gov.rebuild();
    const ohJob = data.jobs.filter((j) => j.boost === 'OH')[0];
    assert(!ohJob, 'OH 79690 with XLH2O gap 4.2k is not a job, got '
        + JSON.stringify(data.jobs.map((j) => j.boost)));
    const assigned = data.assignments;
    const spread = tally(assigned);
    assert(!(spread.counts.OH), 'no room is assigned OH, got ' + JSON.stringify(spread.counts));
}

// (d) DRY_MAX_AGE is 500; locked-only inputs drop, exportable inputs keep.
{
    assert(LabManager.DRY_MAX_AGE === 500, 'DRY_MAX_AGE is 500, got ' + LabManager.DRY_MAX_AGE);
    assert(LabManager.DRY_RECHECK === 100, 'DRY_RECHECK stays 100');

    Game.rooms = {};
    setExportable({});
    const locked = makeRoom('LOCK', {storage: {ZK: 1000}, memory: {
        producingBoost: 'G',
        labProductionWaiting: {boost: 'G', since: Game.time - 500, until: Game.time + 5},
    }});
    const mgrLock = manager(locked, {assignedTarget() { return 'UO'; }, productionHeldForBoost() { return false; }});
    mgrLock.setupProduction = function (hub, boost, r) { r.memory.producingBoost = boost; };
    mgrLock.getProductionCutoff = function () { return 24000; };
    mgrLock.empireStockWouldSkip = function () { return false; };
    mgrLock.dryHold(locked, locked.labs);
    assert(locked.memory.producingBoost !== 'G', 'a dry cook with exportable 0 is dropped at 500 ticks, got '
        + locked.memory.producingBoost);

    Game.rooms = {};
    setExportable({UH2O: 5000, X: 5000});
    const kept = makeRoom('KEEP', {memory: {
        producingBoost: 'XUH2O',
        labProductionWaiting: {boost: 'XUH2O', since: Game.time - 400, until: Game.time + 5},
    }});
    const mgrKeep = manager(kept, {assignedTarget() { return 'XUH2O'; }, productionHeldForBoost() { return false; }});
    mgrKeep.setupProduction = function () {};
    mgrKeep.getProductionCutoff = function () { return 24000; };
    mgrKeep.empireStockWouldSkip = function () { return false; };
    const stop = mgrKeep.dryHold(kept, kept.labs);
    assert(stop === false, 'a dry cook with exportable inputs is kept at 500 ticks');
    assert(kept.memory.producingBoost === 'XUH2O', 'exportable UH2O/X keep the XUH2O wait');
}

// (e) heal-wave: dry XLHO2 is not returned; exportable LHO2 still is.
{
    Game.rooms = {};
    logs.length = 0;
    Memory.targetRooms = {E0S0: {type: 'roomDenial', assignedRoom: 'STAGE'}};
    makeRoom('STAGE', {role: 'frontier', storage: {}, terminal: {energy: 20000}});
    const labRoom = makeRoom('HEAL', {role: 'frontier', storage: {GH2O: 3000, X: 3000}, terminal: {energy: 40000}});
    global.MY_ROOMS = ['STAGE', 'HEAL'];
    setExportable({});
    const mgrHeal = manager(labRoom);
    mgrHeal.getProductionCutoff = function (b) { return b === 'XLHO2' || b === 'LHO2' ? 8000 : 6000; };
    mgrHeal.empireStockWouldSkip = function () { return false; };
    mgrHeal.assignedTarget = function () { return null; };
    mgrHeal.nukerGhodiumPick = function () { return null; };
    mgrHeal.combatLeadShort = function () { return false; };
    const dry = mgrHeal.tryPriority(labRoom);
    assert(dry !== 'XLHO2' && dry !== 'LHO2',
        'healWaveTarget XLHO2 with LHO2/X exportable 0 does not return the dry heal, got ' + dry);

    setExportable({LHO2: 8000, X: 8000});
    delete labRoom._boostPickTick;
    const wet = mgrHeal.tryPriority(labRoom);
    assert(wet === 'XLHO2' || wet === 'LHO2',
        'with LHO2 exportable, tryPriority still returns the heal target, got ' + wet);
}

// (f) E43S23: hub already holds L+H for assigned LH, but the picker used to
// return a dry heal target and setupProduction no-op'd (empire XLHO2 at the
// cutoff). producingBoost stayed unset. After the fix, run() starts LH.
{
    Game.rooms = {};
    logs.length = 0;
    Memory.targetRooms = {E0S0: {type: 'roomDenial', assignedRoom: 'STAGE'}};
    delete Memory._boostHold;
    makeRoom('STAGE', {role: 'frontier', storage: {}, terminal: {energy: 20000}});
    makeRoom('CORE', {
        role: 'core',
        storage: {XLHO2: 120000, LH: 43},
        terminal: {energy: 40000, XLHO2: 5000},
    });
    const room = makeRoom('E43S23', {
        labs: 8,
        role: 'frontier',
        hubReagents: ['L', 'H'],
        hubAmt: [2830, 2860],
        itemNeeded: ['L', 'H'],
        storage: {L: 2658, H: 7140, LH: 0},
        terminal: {energy: 40000},
        memory: {_labAssign: 'LH', producingBoost: undefined},
    });
    global.MY_ROOMS = ['E43S23', 'STAGE', 'CORE'];
    Game.time += 30;
    gov.clearReactionCache();
    setExportable({L: 0, H: 0, LHO2: 0, X: 0, XLHO2: 0});
    const origAssigned = gov.assignedBoost;
    gov.assignedBoost = function (name) { return name === 'E43S23' ? 'LH' : origAssigned.call(gov, name); };

    const mgr = new LabManager(room);
    mgr.run(room);
    assert(room.memory.producingBoost === 'LH',
        'E43S23 run() sets producingBoost LH, got ' + room.memory.producingBoost);

    gov.assignedBoost = origAssigned;
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('lab-assign-feasibility-harness ok');
