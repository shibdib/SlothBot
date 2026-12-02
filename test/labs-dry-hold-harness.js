/*
 * Dry lab holds: a cook waiting for reagents that are not in the room is
 * re-judged every DRY_RECHECK ticks (not every terminal cooldown), dropped
 * when its inputs exist nowhere or never arrive (DRY_MAX_AGE), and the room
 * takes its governor assignment instead. Boost-claimed labs are never touched.
 * The "largest gap" fallback only commits to a recipe whose inputs exist.
 * No Screeps VM. Run: node test/labs-dry-hold-harness.js
 */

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
global.RESOURCE_GHODIUM_MELT = 'ghodium_melt';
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
global.RESOURCE_LEMERGIUM_ALKALIDE = 'LHO2';
global.RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE = 'XLHO2';
global.RESOURCE_GHODIUM_ACID = 'GH2O';
global.RESOURCE_CATALYZED_GHODIUM_ACID = 'XGH2O';
global.RESOURCE_GHODIUM_ALKALIDE = 'GHO2';
global.RESOURCE_CATALYZED_GHODIUM_ALKALIDE = 'XGHO2';
global.RESOURCE_KEANIUM_ALKALIDE = 'KHO2';
global.RESOURCE_CATALYZED_KEANIUM_ALKALIDE = 'XKHO2';
global.RESOURCE_ZYNTHIUM_ALKALIDE = 'ZHO2';
global.RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE = 'XZHO2';
global.RESOURCE_ZYNTHIUM_ACID = 'ZH2O';
global.RESOURCE_CATALYZED_ZYNTHIUM_ACID = 'XZH2O';
global.RESOURCE_UTRIUM_ACID = 'UH2O';
global.RESOURCE_CATALYZED_UTRIUM_ACID = 'XUH2O';
global.RESOURCE_GHODIUM_HYDRIDE = 'GH';
global.RESOURCE_KEANIUM_OXIDE = 'KO';
global.RESOURCE_ZYNTHIUM_OXIDE = 'ZO';
global.RESOURCE_GHODIUM_OXIDE = 'GO';
global.RESOURCE_KEANIUM_BAR = 'keanium_bar';

global.LAB_WAR_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XGHO2', 'XUH2O', 'XZHO2', 'XZH2O'];
global.LAB_PEACE_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XGHO2', 'XZHO2'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BASE_COMPOUNDS = ['G', 'ZK', 'UL', 'OH'];
global.TIER_3_BOOSTS = ['XGHO2', 'XGH2O', 'XZH2O', 'XUH2O', 'XLHO2', 'XKHO2', 'XZHO2'];
global.BOOST_USE = {
    attack: ['XUH2O', 'UH2O', 'UH'],
    upgrade: ['XGH2O', 'GH2O', 'GH'],
    tough: ['XGHO2', 'GHO2', 'GO'],
    ranged_attack: ['XKHO2', 'KHO2', 'KO'],
    heal: ['XLHO2', 'LHO2', 'LO'],
    move: ['XZHO2', 'ZHO2', 'ZO'],
    dismantle: ['XZH2O', 'ZH2O', 'ZH'],
};
global.BOOST_COMPONENTS = {
    XLHO2: ['LHO2', 'X'],
    LHO2: ['LO', 'OH'],
    LO: ['L', 'O'],
    OH: ['O', 'H'],
    XKHO2: ['KHO2', 'X'],
    KHO2: ['KO', 'OH'],
    KO: ['K', 'O'],
    XGHO2: ['GHO2', 'X'],
    GHO2: ['GO', 'OH'],
    GO: ['G', 'O'],
    XZHO2: ['ZHO2', 'X'],
    ZHO2: ['ZO', 'OH'],
    ZO: ['Z', 'O'],
    XUH2O: ['UH2O', 'X'],
    UH2O: ['UH', 'OH'],
    UH: ['U', 'H'],
    XZH2O: ['ZH2O', 'X'],
    ZH2O: ['ZH', 'OH'],
    ZH: ['Z', 'H'],
    XGH2O: ['GH2O', 'X'],
    GH2O: ['GH', 'OH'],
    GH: ['G', 'H'],
    G: ['ZK', 'UL'],
    ZK: ['Z', 'K'],
    UL: ['U', 'L'],
};
global.ALL_BOOSTS = ['XLHO2', 'LHO2', 'LO', 'OH', 'XGH2O', 'GH2O', 'XGHO2', 'GHO2', 'XKHO2', 'KHO2', 'XZHO2', 'ZHO2', 'XZH2O', 'XUH2O', 'G'];
global.ALL_COMMODITIES = ['keanium_bar', 'ghodium_melt', 'condensate'];
global.COMPRESSED_COMMODITIES = ['keanium_bar', 'ghodium_melt'];
global.BASE_COMMODITIES = ['condensate'];
global.COMMODITIES = {
    energy: {amount: 50, cooldown: 10, components: {battery: 1}},
    battery: {amount: 50, cooldown: 10, components: {energy: 600}},
    keanium_bar: {amount: 100, cooldown: 20, components: {K: 500, energy: 200}},
    ghodium_melt: {amount: 100, cooldown: 20, components: {G: 500, energy: 200}},
    condensate: {amount: 20, cooldown: 8, components: {K: 100, energy: 20}},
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
global.ORDER_BUY = 'buy';
global.ORDER_SELL = 'sell';
global.FIND_STRUCTURES = 1;
global.SELL_BOOSTS = true;
global.BOOST_AMOUNT = function (room) {
    const level = (room && room.level) || 8;
    return (level >= 8 ? 50000 : 25000) * 2;
};

const logs = [];
global.log = {
    a(msg) { logs.push(String(msg)); },
    e() {},
    w() {},
    i() {},
    d() {},
};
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

const deals = [];
global.Game = {
    time: 5000,
    rooms: {},
    spawns: {},
    creeps: {},
    cpu: {limit: 100, bucket: 10000, tickLimit: 500, getUsed() { return 1; }},
    map: {
        describeExits() { return null; },
        getRoomLinearDistance() { return 2; },
        getTerrainAt() { return 'plain'; },
    },
    market: {
        credits: 100000,
        calcTransactionCost(amount) { return Math.ceil(amount / 20); },
        deal(id, amount) {
            deals.push({id: id, amount: amount});
            return 0;
        },
        getAllOrders() { return []; },
    },
    getObjectById() { return null; },
};
global.Memory = {targetRooms: {}, _banker: {marketHub: 'CORE'}};
global.MY_ROOMS = [];
global.INTEL = {};
global.HOSTILES = [];
global.roomHeap = function () { return {}; };

const keep = require(path.join(ROOT, 'default/modules/terminal/termKeep.js'));
const gov = require(path.join(ROOT, 'default/modules/module.reactionGovernor.js'));
const siege = require(path.join(ROOT, 'default/modules/siegeReserve.js'));
const LabManager = require(path.join(ROOT, 'default/modules/module.labController.js'));
const FactoryControl = require(path.join(ROOT, 'default/modules/module.factoryController.js'));
const TerminalControl = require(path.join(ROOT, 'default/modules/terminal/termClass.js'));
const termState = require(path.join(ROOT, 'default/modules/terminal/termState.js'));
require(path.join(ROOT, 'default/modules/terminal/termInventory.js'));
require(path.join(ROOT, 'default/modules/terminal/termDeals.js'));

TerminalControl.prototype.getEnergyValue = function () { return 0.1; };
TerminalControl.prototype.sellPriceFloor = function () { return 0; };
TerminalControl.prototype.getCreditTrend = function () { return 1; };

const COMBAT = ['XLHO2', 'XGHO2', 'XKHO2', 'XUH2O', 'XZHO2', 'XZH2O'];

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

function labObj(id, mineral, amount, cooldown) {
    const st = {};
    if (mineral) st[mineral] = amount || 0;
    return {id: id, mineralType: mineral || undefined, cooldown: cooldown || 0, store: st, memory: {}, pos: {x: 1, y: 1, getRangeTo() { return 1; }}, isActive() { return true; }};
}

function makeRoom(name, opts) {
    const o = opts || {};
    const labs = [];
    for (let i = 0; i < 10; i++) labs.push(labObj(name + 'L' + i, null, 0, 0));
    if (o.hubReagents) {
        labs[0].mineralType = o.hubReagents[0]; labs[0].store[o.hubReagents[0]] = 500;
        labs[1].mineralType = o.hubReagents[1]; labs[1].store[o.hubReagents[1]] = 500;
    }
    const room = {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        storage: {store: store(o.storage || {})},
        terminal: {store: store(o.terminal || {})},
        labs: labs,
        memory: Object.assign({_structureMemory: {}}, o.memory || {}),
    };
    Game.rooms[name] = room;
    return room;
}

function manager(room, stubs) {
    const mgr = new LabManager(room);
    mgr.hub = [room.labs[0], room.labs[1]];
    mgr.primaryLabs[room.name] = [room.labs[0].id, room.labs[1].id];
    mgr.calls = {setup: [], reach: 0};
    const realReach = mgr.inputsReachable.bind(mgr);
    mgr.inputsReachable = function (r, b) { mgr.calls.reach++; return realReach(r, b); };
    mgr.setupProduction = function (hub, boost, r) {
        mgr.calls.setup.push(boost);
        r.memory.producingBoost = boost;
    };
    mgr.getProductionCutoff = function () { return 24000; };
    mgr.empireStockWouldSkip = function () { return false; };
    Object.assign(mgr, stubs || {});
    return mgr;
}

function setEmpire(bag, exportable) {
    // empireAmount() caches for 25 ticks; reset by moving time well past it.
    Game.time += 100;
    LabManager.prototype.empireAmount = function (res) { return bag[res] || 0; };
    // Reachability now uses exportable supply, not empire warehouse totals.
    const exp = exportable || bag;
    gov.reagentSupply = function (res) { return exp[res] || 0; };
}

// 1. Old dry G hold: UL is "in the empire" (1,771) but never arrived in ~143k
//    ticks -> dropped, governor assignment XLHO2 (inputs elsewhere) taken.
{
    logs.length = 0;
    Game.rooms = {};
    MY_ROOMS = ['E31S16'];
    setEmpire({UL: 1771, ZK: 377000, LHO2: 22883, X: 43136}, {UL: 0, LHO2: 22883, X: 43136});
    const room = makeRoom('E31S16', {storage: {ZK: 3265}, memory: {
        producingBoost: 'G',
        labProductionWaiting: {boost: 'G', since: Game.time - 143000, until: Game.time + 5},
    }});
    const mgr = manager(room, {assignedTarget() { return 'XLHO2'; }, productionHeldForBoost() { return false; }});
    const stop = mgr.dryHold(room, room.labs);
    assert(stop === true, 'a judged dry hold ends the lab pass');
    assert(mgr.calls.setup[0] === 'XLHO2', 'the room takes its assignment XLHO2, got ' + JSON.stringify(mgr.calls.setup));
    assert(room.memory._labDead && room.memory._labDead.G > Game.time, 'G is remembered as dead in this room');
    assert(mgr.isDeadRecipe(room, 'G') === true, 'G is skipped while its reagents are not on hand');
    assert(logs.some(l => /dropped dry G/.test(l)), 'the drop is logged');
    assert(room.memory.labProductionWaiting === undefined || room.memory.labProductionWaiting.boost !== 'G', 'the G wait is cleared');
}

// 2. Fresh dry hold with reachable inputs: does not hold the pass (G2 lets
//    the caller retarget), keeps the recipe, then sleeps until checkAt.
{
    Game.rooms = {};
    MY_ROOMS = ['E48S23'];
    setEmpire({UH2O: 4206, X: 2024});
    const room = makeRoom('E48S23', {memory: {
        producingBoost: 'XUH2O',
        labProductionWaiting: {boost: 'XUH2O', since: Game.time - 50, until: Game.time + 5},
    }});
    const mgr = manager(room, {assignedTarget() { return 'XUH2O'; }, productionHeldForBoost() { return false; }});
    assert(mgr.dryHold(room, room.labs) === false, 'a fresh reachable wait lets the caller retarget');
    assert(mgr.calls.setup.length === 0 && room.memory.producingBoost === 'XUH2O', 'a reachable fresh wait keeps its recipe');
    const w = room.memory.labProductionWaiting;
    assert(w.checkAt === Game.time + LabManager.DRY_RECHECK, 'next judgement is DRY_RECHECK ticks out');
    assert(w.until >= w.checkAt, 'the hold stays visible to inputsStillViable until the next check');
    const reachBefore = mgr.calls.reach;
    Game.time += 10;
    assert(mgr.dryHold(room, room.labs) === true, 'between checks the room sleeps');
    assert(mgr.calls.reach === reachBefore, 'no re-plan between checks');
    // Reagents land in the hub -> normal path runs at once.
    room.labs[0].mineralType = 'UH2O'; room.labs[0].store.UH2O = 500;
    room.labs[1].mineralType = 'X'; room.labs[1].store.X = 500;
    room.memory._structureMemory[room.labs[0].id] = {itemNeeded: 'UH2O'};
    room.memory._structureMemory[room.labs[1].id] = {itemNeeded: 'X'};
    assert(mgr.dryHold(room, room.labs) === false, 'a hub that can react is never held');
}

// 3. Inputs exist nowhere (GH 117, nobody cooking GH): dropped even when young.
{
    Game.rooms = {};
    MY_ROOMS = ['E39S16'];
    setEmpire({GH: 117, OH: 39000, UH2O: 15527, X: 43136});
    const room = makeRoom('E39S16', {storage: {OH: 8480}, memory: {
        producingBoost: 'GH2O',
        labProductionWaiting: {boost: 'GH2O', since: Game.time - 200, until: Game.time + 5},
    }});
    const mgr = manager(room, {assignedTarget() { return 'XUH2O'; }, productionHeldForBoost() { return false; }});
    mgr.dryHold(room, room.labs);
    assert(mgr.calls.setup[0] === 'XUH2O', 'unreachable GH drops GH2O for XUH2O, got ' + JSON.stringify(mgr.calls.setup));
    assert(logs.some(l => /GH2O.*inputs GH exist nowhere/.test(l)), 'the missing input is named in the log');
}

// 3b. A room cooking the missing input keeps the wait reachable.
{
    Game.rooms = {};
    MY_ROOMS = ['E39S16', 'E48S22'];
    setEmpire({GH: 0, OH: 39000});
    makeRoom('E48S22', {memory: {producingBoost: 'GH'}});
    const room = makeRoom('E39S16', {storage: {OH: 8480}, memory: {
        producingBoost: 'GH2O',
        labProductionWaiting: {boost: 'GH2O', since: Game.time - 200, until: Game.time + 5},
    }});
    const mgr = manager(room, {assignedTarget() { return 'XUH2O'; }, productionHeldForBoost() { return false; }});
    mgr.dryHold(room, room.labs);
    assert(mgr.calls.setup.length === 0 && room.memory.producingBoost === 'GH2O', 'GH being cooked elsewhere keeps the GH2O wait');
}

// 4. Labs reserved for boosting / a staged wave hold: never touched.
{
    Game.rooms = {};
    MY_ROOMS = ['E44S23'];
    setEmpire({});
    const room = makeRoom('E44S23', {memory: {
        producingBoost: 'GH2O',
        labProductionWaiting: {boost: 'GH2O', since: Game.time - 99999, until: Game.time + 5},
    }});
    const mgr = manager(room, {assignedTarget() { return 'LH2O'; }, productionHeldForBoost() { return true; }});
    assert(mgr.dryHold(room, room.labs) === true, 'a boost-held room is still a held pass');
    assert(mgr.calls.setup.length === 0 && room.memory.producingBoost === 'GH2O', 'a boost claim keeps the cook and its labs');
    assert(!room.memory._labDead, 'nothing is marked dead under a boost claim');
}

// 5. Fallback: the largest gap with no inputs anywhere is skipped.
{
    Game.rooms = {};
    MY_ROOMS = ['E48S28'];
    setEmpire({UL: 0, ZK: 377000, LHO2: 22883, X: 43136});
    const room = makeRoom('E48S28', {storage: {ZK: 5400}});
    const mgr = new LabManager(room);
    mgr.tryPriority = function () { return null; };
    mgr.priorityGoalStocks = function () { return {}; };
    mgr.empireHoldsEnough = function () { return false; };
    mgr.getProductionCutoff = function (b) { return b === 'G' ? 50000 : 24000; };
    const pick = mgr.findBoostToProduce(room);
    assert(pick !== 'G', 'G (no UL anywhere) is not the fallback commit, got ' + pick);
    assert(pick && mgr.inputsReachable(room, pick), 'the fallback commit has reachable inputs, got ' + pick);
}

// 6. stats(): empire uptime and stuck waits for seg30.
{
    Game.rooms = {};
    MY_ROOMS = ['A1', 'B1'];
    const a = makeRoom('A1', {memory: {producingBoost: 'G', labProductionWaiting: {boost: 'G', since: Game.time - 5000}}});
    const b = makeRoom('B1', {memory: {producingBoost: 'OH'}});
    for (let i = 2; i < 9; i++) b.labs[i].cooldown = 10;
    const st = LabManager.stats();
    assert(st.active === 7 && st.idle === 13, 'active/idle labs, got ' + st.active + '/' + st.idle);
    assert(st.cookingRooms === 1 && st.dryRooms === 1, 'one cooking and one dry room');
    assert(st.stuckWaits === 1 && st.oldestWaitTicks === 5000, 'stuck wait counted with its age, got ' + JSON.stringify(st));
    assert(typeof st.deadDrops === 'number' && st.deadDrops >= 2, 'drops are counted');
    void a;
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('labs-dry-hold-harness ok');
