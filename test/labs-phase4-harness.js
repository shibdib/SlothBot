/*
 * Labs overhaul phase 4: feedstock stays unsold while a launch or staging
 * room is short, factories skip minerals a reaction or hold still needs,
 * and nuker ghodium is cooked before a melt or an optional T3.
 * No Screeps VM. Run: node test/labs-phase4-harness.js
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

function testPureFeedstock() {
    const components = {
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
        G: ['ZK', 'UL'],
        ZK: ['Z', 'K'],
        UL: ['U', 'L'],
        XZHO2: ['ZHO2', 'X'],
        ZHO2: ['ZO', 'OH'],
        ZO: ['Z', 'O'],
    };
    const roots = ['XLHO2', 'XKHO2', 'XGHO2', 'XZHO2'];
    const short = [{
        role: 'launch',
        underWave: false,
        short: {XKHO2: 1},
    }];
    assert(plan.feedstockHeld('K', short, components, roots) === true,
        'a launch room short of ranged holds K');
    assert(plan.feedstockHeld('KO', short, components, roots) === true,
        'the ranged intermediate is held with K');
    assert(plan.feedstockHeld('X', short, components, roots) === true,
        'catalyst is held while ranged is short');
    assert(plan.feedstockHeld('G', short, components, roots) === false,
        'ghodium is not held for a ranged-only gap');
    assert(plan.feedstockHeld('XKHO2', short, components, roots) === false,
        'the T3 product itself is not feedstock');

    const wave = [{role: 'staging', underWave: true, short: null}];
    assert(plan.feedstockHeld('G', wave, components, roots) === true,
        'a room in a wave holds tough feedstock');
    assert(plan.feedstockHeld('Z', wave, components, roots) === true,
        'a room in a wave holds move feedstock');
    assert(plan.feedstockHeld('L', wave, components, roots) === true,
        'a room in a wave holds heal feedstock');

    const quiet = [{role: 'launch', underWave: false, short: null}];
    assert(plan.feedstockHeld('X', quiet, components, roots) === false,
        'a stocked launch room does not hold feedstock');
    const core = [{role: 'core', underWave: false, short: {XKHO2: 1}}];
    assert(plan.feedstockHeld('K', core, components, roots) === false,
        'a core that is short does not hold empire feedstock');
}

function testPureNukerAndFactory() {
    assert(plan.NUKER_G_BATCH === 1000, 'the nuker floor is one 1000 batch');
    const need = {unfilled: 5000, onHand: 0, batch: 1000, energyOk: true, mineralOk: true, combatOpen: false, ghodium: 'G'};
    assert(plan.nukerGhodiumShort(need) === true, 'an empty nuker is under the floor');
    assert(plan.nukerGhodiumTarget(need) === 'G', 'the floor asks for G before a melt');
    assert(plan.nukerGhodiumTarget(Object.assign({}, need, {combatOpen: true})) === null,
        'an open combat chain keeps the lab');
    assert(plan.nukerGhodiumTarget(Object.assign({}, need, {energyOk: false})) === null,
        'a tight energy budget does not start G');
    assert(plan.nukerGhodiumTarget(Object.assign({}, need, {mineralOk: false})) === null,
        'missing G reagents do not start the cook');
    assert(plan.nukerGhodiumShort(Object.assign({}, need, {onHand: 1000})) === false,
        'a 1000 loose pile covers the floor');
    assert(plan.nukerGhodiumShort({unfilled: 0, onHand: 0}) === false,
        'a full nuker does not ask for G');
    assert(plan.nukerGhodiumMeltBlocked({unfilled: 20000, onHand: 15000}) === true,
        'melt keeps enough G to fill the nuker');
    assert(plan.nukerGhodiumMeltBlocked({unfilled: 0, onHand: 15000}) === false,
        'a full nuker does not block a surplus melt');
    assert(plan.nukerGhodiumShort({unfilled: 20000, onHand: 15000, batch: 1000}) === false,
        'the cook stops once the 1000 floor is on hand');
    assert(plan.factoryConsumesReserved({K: 500, energy: 200}, {K: 1}) === true,
        'a bar recipe is reserved when K is needed');
    assert(plan.factoryConsumesReserved({K: 500, energy: 200}, {L: 1}) === false,
        'a recipe whose mineral is free is not reserved');
    assert(plan.factoryConsumesReserved({energy: 600}, {energy: 1}) === false,
        'energy is not treated as feedstock');
}

testPureFeedstock();
testPureNukerAndFactory();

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

function combatBag(extra, ranged) {
    const bag = Object.assign({}, extra || {});
    for (let i = 0; i < COMBAT.length; i++) {
        const name = COMBAT[i];
        if (bag[name] == null) bag[name] = name === 'XKHO2' ? (ranged == null ? 5000 : ranged) : 5000;
    }
    return bag;
}

function makeRoom(name, role, opts) {
    const o = opts || {};
    const room = {
        name: name,
        level: o.level == null ? 8 : o.level,
        controller: {my: true, level: o.level == null ? 8 : o.level},
        memory: {forceRole: role},
        labs: o.labs || [],
        mineral: o.mineral ? {mineralType: o.mineral} : null,
        energyInfo: o.energyInfo || {spareIncome: 40, trend: 1, flowStressed: false, flowSpare: 40},
        storage: {id: name + '-s', structureType: 'storage', store: store(o.storage || {}, o.storageFree)},
        terminal: {
            id: name + '-t',
            structureType: 'terminal',
            cooldown: 0,
            room: null,
            store: store(o.terminal || {}, o.terminalFree),
        },
    };
    room.storage.room = room;
    room.terminal.room = room;
    room.terminal.pos = {roomName: name};
    if (o.factory) {
        room.factory = {
            id: name + '-f',
            level: 0,
            room: room,
            memory: {},
            store: store(o.factoryStore || {}),
            isActive() { return true; },
            produce() { return 0; },
        };
    }
    if (o.nukerFree != null) {
        const pile = store({G: o.nukerG || 0, energy: 0});
        pile._free = {G: o.nukerFree, energy: 0};
        room.nuker = {store: pile, cooldown: 0};
    }
    Game.rooms[name] = room;
    return room;
}

function pairLabs(room) {
    room.labs = [
        {id: room.name + '-a', memory: {}, store: store({}), isActive() { return true; }},
        {id: room.name + '-b', memory: {}, store: store({}), isActive() { return true; }},
    ];
}

function reset() {
    Game.time += 60;
    Game.rooms = {};
    global.MY_ROOMS = [];
    Memory.targetRooms = {};
    Memory.auxiliaryTargets = {};
    Memory._banker = {marketHub: 'CORE'};
    delete Memory._boostHold;
    delete Memory._energyGov;
    delete Memory._energyRecovery;
    global.HOSTILES = [];
    deals.length = 0;
    logs.length = 0;
    gov.clearReactionCache();
    termState.ledger = null;
    termState.globalOrdersCache.tick = -1;
    termState.globalOrdersCache.orders = [];
    termState.globalOrdersCache.index = null;
}

function ledgerFor(supply) {
    termState.ledger = {
        tick: Game.time,
        supply: supply,
        effectiveSupply: supply,
        demand: {},
        equivalence: {},
        urgent: {},
    };
}

function testSaleHold() {
    reset();
    global.getResourceTotal = function () { return 5000; };
    const launch = makeRoom('LAUNCH', 'launch', {
        storage: combatBag({energy: 400000}, 0),
        terminal: {energy: 20000},
    });
    const core = makeRoom('CORE', 'core', {
        storage: {XKHO2: 8000, energy: 400000},
        terminal: {K: 20000, X: 5000, G: 5000, energy: 40000},
    });
    global.MY_ROOMS = ['LAUNCH', 'CORE'];
    assert((keep.warehouseAmount(launch, 'XKHO2') || 0) === 0, 'the launch room is short of ranged');
    assert((keep.warehouseEmpireAmount('XKHO2') || 0) >= 2000, 'empire ranged is still at least one wave');
    assert(siege.holdHealFeed('X', 5000) === false, 'the empire heal gate is already open');
    assert(siege.blockHealFeedSale('K') === true, 'K stays unsold while the launch room is short of ranged');
    assert(siege.blockHealFeedSale('KO') === true, 'KO stays unsold with the ranged chain');
    assert(siege.blockHealFeedSale('X') === true, 'catalyst stays unsold while ranged is short');
    assert(siege.blockHealFeedSale('G') === false, 'ghodium can sell when only ranged is short');

    ledgerFor({K: 20000, X: 5000, G: 5000, XKHO2: 8000});
    const seller = new TerminalControl(core);
    assert(seller.computeSellableAmount(core.terminal, 'K') === 0,
        'a listed mineral sale respects the feedstock hold');
    deals.length = 0;
    termState.globalOrdersCache.tick = Game.time;
    termState.globalOrdersCache.orders = [
        {id: 'buy-k', type: 'buy', resourceType: 'K', price: 10, remainingAmount: 5000, roomName: 'W0N0'},
        {id: 'sell-k', type: 'sell', resourceType: 'K', price: 1, remainingAmount: 5000, roomName: 'W1N1'},
    ];
    termState.globalOrdersCache.index = null;
    seller.dealFinder(core.terminal, termState.globalOrdersCache.orders);
    assert(deals.length === 0, 'dealFinder does not sell feedstock a short launch room still needs, got ' + JSON.stringify(deals));

    Game.time += 60;
    gov.clearReactionCache();
    launch.storage.store = store(combatBag({energy: 400000}, 5000));
    delete launch._whBag;
    delete launch._whBagTick;
    assert(siege.blockHealFeedSale('K') === false, 'feedstock sells again once the launch room holds a wave');
    assert(siege.blockHealFeedSale('X') === false, 'catalyst sells again once no wave is short');

    Game.time += 60;
    Memory.targetRooms = {E0S0: {type: 'roomDenial', assignedRoom: 'STAGING'}};
    makeRoom('STAGING', 'frontier', {
        storage: combatBag({energy: 200000}, 5000),
        terminal: {energy: 20000},
    });
    global.MY_ROOMS = ['LAUNCH', 'CORE', 'STAGING'];
    assert(siege.blockHealFeedSale('G') === true, 'a staging room in a wave holds G even when its stock covers a wave');
    assert(siege.blockHealFeedSale('Z') === true, 'a staging room in a wave holds move feedstock');
    assert(siege.blockHealFeedSale('LO') === true, 'a staging room in a wave holds the heal intermediate');
}

function testPipelineSale() {
    reset();
    global.getResourceTotal = function () { return 8000; };
    makeRoom('LAUNCH', 'launch', {
        storage: combatBag({energy: 400000}, 5000),
        terminal: {energy: 20000},
    });
    const core = makeRoom('CORE', 'core', {
        storage: {energy: 400000},
        terminal: {U: 30000, energy: 40000},
    });
    pairLabs(core);
    global.MY_ROOMS = ['LAUNCH', 'CORE'];
    ledgerFor({U: 30000});
    const seller = new TerminalControl(core);
    const open = seller.computeSellableAmount(core.terminal, 'U');
    core.labs[0].memory.itemNeeded = 'U';
    delete core._keepAmt;
    const held = seller.computeSellableAmount(core.terminal, 'U');
    assert(seller.empireLabPipelineReserve('U') > 0, 'the lab pipeline reserve sees the input the lab asked for');
    assert(held < open, 'the mineral sale keeps the pipeline reserve back, got ' + held + ' vs ' + open);
}

function testFactoryReserve() {
    reset();
    const room = makeRoom('FACT', 'core', {
        storage: {K: 20000, G: 20000, energy: 600000},
        terminal: {energy: 50000},
        factory: true,
        energyInfo: {spareIncome: 40, trend: 1, flowStressed: false, flowSpare: 40},
    });
    room.memory.commodityProduction = 'condensate';
    room.memory.producingBoost = 'XKHO2';
    global.MY_ROOMS = ['FACT'];
    const factory = new FactoryControl();
    assert(factory.isValidProductionTarget('keanium_bar', room, 0) === false,
        'bar compression skips K a live ranged reaction still needs');
    assert(factory.isValidProductionTarget('condensate', room, 0) === false,
        'the commodity recipe skips K while that reaction is live');
    assert(room.memory.commodityProduction === 'condensate', 'the commodity assignment stays put');

    delete room.memory.producingBoost;
    Game.time += 60;
    gov.clearReactionCache();
    assert(factory.isValidProductionTarget('keanium_bar', room, 0) === true,
        'the bar runs once the live reaction no longer needs K');
    assert(factory.isValidProductionTarget('condensate', room, 0) === true,
        'the commodity room resumes once the reaction demand is gone');

    Game.time += 60;
    gov.clearReactionCache();
    Memory._boostHold = {room: 'FACT', dest: 'E0S0', tick: Game.time, need: {XKHO2: 1000}};
    assert(factory.isValidProductionTarget('keanium_bar', room, 0) === false,
        'compression skips K while a boost hold is still short of ranged');
    assert(factory.isValidProductionTarget('condensate', room, 0) === false,
        'the commodity waits while the hold still needs K');
    delete Memory._boostHold;
    Game.time += 60;
    gov.clearReactionCache();
    assert(factory.isValidProductionTarget('condensate', room, 0) === true,
        'the commodity resumes once the hold is satisfied');

    room.storage.store.G = 15000;
    room.nuker = {store: store({G: 0, energy: 0}), cooldown: 0};
    room.nuker.store._free = {G: 20000, energy: 0};
    room.nuker.store.getFreeCapacity = function (resource) {
        return room.nuker.store._free[resource] || 0;
    };
    Game.time += 60;
    gov.clearReactionCache();
    delete room._whBag;
    delete room._whBagTick;
    assert(siege.nukerGhodiumMeltBlocked() === true, 'the factory sees G still owed to the nuker');
    assert(factory.isValidProductionTarget('ghodium_melt', room, 0) === false,
        'ghodium melt waits while loose G would not fill the nuker');
    room.nuker.store._free.G = 0;
    Game.time += 60;
    gov.clearReactionCache();
    delete room._whBag;
    delete room._whBagTick;
    assert(factory.isValidProductionTarget('ghodium_melt', room, 0) === true,
        'ghodium melt runs once the nuker is full and no reaction needs G');
    room.memory.producingBoost = 'XGHO2';
    Game.time += 60;
    gov.clearReactionCache();
    assert(factory.isValidProductionTarget('ghodium_melt', room, 0) === false,
        'melt also waits while a live tough reaction still needs G');
}

function testNukerFloor() {
    reset();
    global.getResourceTotal = function () { return 40000; };
    const stock = combatBag({energy: 600000, ZK: 2000, UL: 2000, G: 0, LHO2: 5000}, 40000);
    const room = makeRoom('LAB', 'core', {
        storage: stock,
        terminal: {energy: 40000},
        nukerFree: 5000,
    });
    pairLabs(room);
    global.MY_ROOMS = ['LAB'];
    const mgr = new LabManager(room);
    const picked = mgr.tryPriority(room);
    assert(picked === 'G', 'nuker G is chosen ahead of an optional T3, got ' + picked);

    Game.time += 60;
    gov.clearReactionCache();
    room.storage.store.G = 8000;
    room.storage.store.X = 5000;
    room.storage.store.H = 5000;
    room.storage.store.O = 5000;
    room.storage.store.GH2O = 2000;
    room.nuker.store._free.G = 0;
    delete room._whBag;
    delete room._whBagTick;
    const filled = mgr.tryPriority(room);
    assert(filled !== 'G', 'a full nuker does not keep the G floor, got ' + filled);
    assert(filled === 'XGH2O' || filled === 'GH2O' || filled === 'GH' || filled === 'OH',
        'the optional upgrade chain runs once the nuker is full, got ' + filled);

    Game.time += 60;
    gov.clearReactionCache();
    room.storage.store.XGH2O = 120000;
    room.storage.store.XLHO2 = 0;
    room.storage.store.G = 0;
    room.storage.store.X = 5000;
    room.storage.store.LHO2 = 5000;
    room.nuker.store._free.G = 5000;
    delete room._whBag;
    delete room._whBagTick;
    const combat = mgr.tryPriority(room);
    assert(combat !== 'G', 'a short combat chain keeps the lab off the nuker floor, got ' + combat);
}

testSaleHold();
testPipelineSale();
testFactoryReserve();
testNukerFloor();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('labs phase 4 ok');
