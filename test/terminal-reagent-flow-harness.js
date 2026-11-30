/*
 * Terminal reagent flow: base-mineral and self-mineral keeps, the core/hub
 * compound shelf with its open-lab-need override, and mined-mineral
 * procurement. Plain Node, no Screeps VM.
 * Run: node test/terminal-reagent-flow-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const TERM = path.join(__dirname, '..', 'default', 'modules', 'terminal');

// Ambient Screeps globals read by the terminal modules.
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_POWER = 'power';
global.RESOURCE_GHODIUM = 'G';
global.REACTION_AMOUNT = 10000;
global.BOOST_AMOUNT = () => 25000;
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.ALL_BOOSTS = ['UH2O', 'GH', 'GH2O', 'XGH2O', 'XLHO2', 'LHO2'];
global.ALL_COMMODITIES = ['cell'];
global.COMPRESSED_COMMODITIES = [];
global.COMMODITIES = {cell: {amount: 20, components: {L: 20, energy: 100}}};
global.BOOST_USE = {
    attack: ['XUH2O', 'UH2O', 'UH'],
    upgrade: ['XGH2O', 'GH2O', 'GH'],
    heal: ['XLHO2', 'LHO2', 'LO'],
};
global.TERMINAL_CAPACITY = 300000;
global.STORAGE_CAPACITY = 1000000;
global.Game = {time: 1000, rooms: {}};
global.Memory = {_banker: {marketHub: 'NONE'}};
global.MY_ROOMS = [];

// Fixture state read by the stubbed network module.
const S = {supply: {}, demand: {}};

const colony = {
    isCoreRoom(ref) {
        const room = typeof ref === 'string' ? Game.rooms[ref] : ref;
        return !!(room && room.memory && room.memory.core);
    },
    isLaunchRoom(room) {
        return !!(room && room.memory && room.memory.launch);
    },
    getColonyRole(ref) {
        return colony.isCoreRoom(ref) ? 'core' : 'frontier';
    },
    rawEnergyTarget() {
        return 0;
    },
    pickFunnelRoom() {
        return null;
    },
    isFunnelRoom() {
        return false;
    },
    getColonyProfile() {
        return null;
    },
};

const stubs = {
    'module.colonyProfile': colony,
    'module.factoryController': {},
    'module.reactionGovernor': {
        setpoint: () => 0,
        intermediateInDemand: () => false,
        intermediateReserve: () => 0,
        isCombatResource: () => false,
        combatSellKeep: () => 0,
    },
    'module.reactionPlan': {
        localCombatKeep: (stock) => Math.max(3000, Math.min(10000, stock)),
    },
    siegeReserve: {
        keepAmount: () => 0,
        stagingStockNeed: () => 0,
        keepFor: () => null,
        roomIsStaging: () => false,
        reservedElsewhere: () => false,
        remoteCombatShort: () => false,
        combatDestShort: () => false,
        waveNeed: () => ({XLHO2: 2000}),
    },
    spawnFlow: {
        ENERGY_ACCRUAL_FLOOR: 0,
        liquidSpend: () => ({grade: 2, raw: 0, target: 0, want: false, donate: false}),
    },
    termCache: {
        getDerivedCommodityAmount: () => 0,
        ordersFor: () => [],
    },
    termState: {lastRun: {}, usedTerminals: {}},
    termNetwork: {
        getEffectiveSupply: (r) => S.supply[r] || 0,
        getEmpireDemand: (r) => S.demand[r] || 0,
        buildEquivalenceMap: () => ({}),
    },
    'tools.profiler': {registerObject() {}, registerClass() {}},
};

// Load the real terminal modules; their bare-name requires resolve to the
// stubs above or to the real modules loaded here.
const realLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return realLoad.apply(this, arguments);
};

const keep = require(path.join(TERM, 'termKeep.js'));
const math = require(path.join(TERM, 'termMarketMath.js'));
stubs.termKeep = keep;
stubs.termMarketMath = math;
const transfers = require(path.join(TERM, 'termTransfers.js'));
stubs.termTransfers = transfers;
const market = require(path.join(TERM, 'termMarket.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function reset() {
    Game.rooms = {};
    S.supply = {};
    S.demand = {};
    Memory._banker = {marketHub: 'NONE'};
}

function newTick(n) {
    Game.time += n;
}

function makeRoom(name, opts) {
    const o = opts || {};
    const level = o.level || 8;
    const room = {
        name: name,
        level: level,
        controller: {level: level, my: true},
        memory: Object.assign({}, o.memory),
        labs: (o.labs || []).map((mem, i) => ({
            id: name + '-lab' + i,
            memory: Object.assign({}, mem),
            store: {},
        })),
        terminal: {store: Object.assign({}, o.terminal)},
        mineral: o.mineral,
        extractor: o.extractor,
    };
    if (o.storage) room.storage = {store: Object.assign({}, o.storage)};
    Game.rooms[name] = room;
    return room;
}

// (a) Sole-source room: its own mineral keeps 5k, not 20k, so it exports.
function caseSoleSourceLemergium() {
    reset();
    const mine = makeRoom('E31S16', {
        memory: {commodityProduction: 'cell'},
        mineral: {mineralType: 'L', mineralAmount: 17700},
        extractor: {},
        terminal: {L: 16900},
    });
    global.MY_ROOMS = ['E31S16'];
    newTick(1);
    const kept = keep.getRoomKeepAmount(mine, 'L');
    assert(kept === 5000, 'sole-source L keep is 5000, got ' + kept);
    const sendable = transfers.getTerminalExportable(mine, 'L');
    assert(sendable === 5000, 'sole-source L exports up to the send cap above 5k, got ' + sendable);
    mine.terminal.store.L = 4000;
    newTick(1);
    assert(transfers.getTerminalExportable(mine, 'L') === 0, '4k of sole-source L exports nothing');
}

// (b) Base-mineral keep is one fill (3k) for hub/core/using rooms.
function caseBaseMineralKeep() {
    reset();
    const core = makeRoom('E41S23', {memory: {core: true}, terminal: {H: 9000}});
    const user = makeRoom('E42S26', {labs: [{itemNeeded: 'O'}], terminal: {}});
    const idle = makeRoom('E43S22', {terminal: {}});
    global.MY_ROOMS = ['E41S23', 'E42S26', 'E43S22'];
    newTick(1);
    assert(keep.getRoomKeepAmount(core, 'H') === 3000, 'core base-mineral keep is 3000, got ' + keep.getRoomKeepAmount(core, 'H'));
    assert(keep.getRoomKeepAmount(user, 'O') === 3000, 'lab room base-mineral keep is 3000, got ' + keep.getRoomKeepAmount(user, 'O'));
    assert(keep.getRoomKeepAmount(idle, 'H') === 0, 'a room that uses no base mineral keeps none');
    assert(keep.getRoomOperationalNeed(user, 'O') === 3000, 'a lab itemNeeded base mineral needs one fill (3000)');
    assert(keep.getRoomOperationalNeed(idle, 'H') === 0, 'an idle room has no operational need');
}

// (c) Core compound shelf releases only when another room has an open lab need.
function caseCoreShelf() {
    reset();
    const core = makeRoom('E41S23', {memory: {core: true}, terminal: {UH2O: 4900}});
    const other = makeRoom('E44S21', {terminal: {}});
    global.MY_ROOMS = ['E41S23', 'E44S21'];
    newTick(100);

    // Nobody else is waiting: the core keeps the shelf and exports nothing.
    assert(keep.getRoomKeepAmount(core, 'UH2O') === 25000, 'no open need keeps the BOOST_AMOUNT shelf');
    assert(transfers.getTerminalExportable(core, 'UH2O') === 0, 'no open need exports nothing from the core');

    // Another room opens a lab for UH2O. The open-need map is cached for 20
    // ticks, so a 5-tick-old map still reports the shelf.
    other.labs.push({id: 'E44S21-lab0', memory: {itemNeeded: 'UH2O'}, store: {}});
    newTick(5);
    assert(keep.getRoomKeepAmount(core, 'UH2O') === 25000, 'open-need map is cached inside the 20-tick TTL');

    // At 20 ticks the map rebuilds and the open need appears.
    newTick(15);
    assert(keep.getRoomKeepAmount(core, 'UH2O') === 0, 'an open need elsewhere drops the core keep to the operational floor');
    assert(transfers.getTerminalExportable(core, 'UH2O') === 4900, 'the core exports its 4.9k UH2O once the need is open');

    // The asking room is excluded from its own need: a core that is itself
    // waiting on a lab keeps the shelf.
    newTick(100);
    other.labs = [];
    core.labs.push({id: 'E41S23-lab0', memory: {itemNeeded: 'UH2O'}, store: {}});
    core.terminal.store.UH2O = 2000;
    newTick(1);
    assert(keep.getRoomKeepAmount(core, 'UH2O') === 25000, 'a room is not its own open need, so it keeps the shelf');
}

// (c2) Upgrader compound in a core room keeps the 3k working stock, not 25k.
function caseUpgradeWorkingStock() {
    reset();
    const core = makeRoom('E41S23', {memory: {core: true}, terminal: {GH: 4900, energy: 5000}});
    makeRoom('E44S21', {labs: [{itemNeeded: 'GH'}], terminal: {}});
    global.MY_ROOMS = ['E41S23', 'E44S21'];
    newTick(100);
    assert(keep.getRoomKeepAmount(core, 'GH') === 3000,
        'a core GH pile keeps the 3k upgrader working stock, got ' + keep.getRoomKeepAmount(core, 'GH'));
    assert(transfers.getTerminalExportable(core, 'GH') === 1900,
        'the core exports GH above the working stock, got ' + transfers.getTerminalExportable(core, 'GH'));
}

// (d) Mined-mineral procurement: buy only when empire supply is short.
function caseProcurement() {
    reset();
    makeRoom('E31S16', {
        memory: {commodityProduction: 'cell'},
        mineral: {mineralType: 'L', mineralAmount: 17700},
        extractor: {},
        terminal: {L: 16900},
    });
    global.MY_ROOMS = ['E31S16'];
    const entry = {deficit: 10000};
    assert(market.MINED_SHORTAGE_RATIO === 0.25, 'MINED_SHORTAGE_RATIO is 0.25');

    S.supply.L = 22000;
    S.demand.L = 160000;
    assert(market.shouldProcureResource('L', entry) === true,
        'a mined mineral is bought while empire supply is short of demand');

    S.supply.L = 250000;
    assert(market.shouldProcureResource('L', entry) === false,
        'a mined mineral with a 90k surplus (over 25% of demand) is not bought');

    assert(market.shouldProcureResource('H', entry) === true,
        'an unmined base mineral is bought as before');
    assert(market.shouldProcureResource('GH', entry) === false,
        'boosts are never bought');
}

// (e) Regression: combat T3 keep and neededBoost operational need are unchanged.
function caseRegressions() {
    reset();
    const launch = makeRoom('E37S16', {memory: {launch: true}, terminal: {}});
    const lab = makeRoom('E38S12', {labs: [{neededBoost: 'LHO2', amount: 2000}], terminal: {}});
    global.MY_ROOMS = ['E37S16', 'E38S12'];
    newTick(1);
    const combat = keep.getRoomKeepAmount(launch, 'XLHO2');
    assert(combat === 4000, 'launch combat T3 keep is unchanged at 4000, got ' + combat);
    const boost = keep.getRoomOperationalNeed(lab, 'LHO2');
    assert(boost === 2000, 'neededBoost operational need is unchanged at 2000, got ' + boost);
}

// (f) Non-emergency mineral fees need terminal, storage, and combined floors.
function caseMineralFeeFloors() {
    reset();
    const budgetMod = require(path.join(TERM, 'termBudget.js'));
    const govPath = path.join(__dirname, '..', 'default', 'modules', 'module.energyGovernor.js');
    stubs['module.energyGovernor'] = require(govPath);
    try {
        const masked = makeRoom('E7S7', {storage: {energy: 8662}, terminal: {energy: 23424}});
        assert(budgetMod.mineralFeeAllowed(23424, 1800, {room: masked}) === false,
            'a 1800 fee is refused when storage is 8662 and terminal is 23424');
        assert(budgetMod.mineralFeeAllowed(23424, 1800, {storageEnergy: 8662, liquid: 32086}) === false,
            'the same fee is refused when the numbers are passed directly');
        const healthy = makeRoom('E7S8', {storage: {energy: 100000}, terminal: {energy: 30000}});
        assert(budgetMod.mineralFeeAllowed(30000, 1800, {room: healthy}) === true,
            'a 1800 fee is allowed when storage and combined floors are healthy');
        assert(budgetMod.mineralFeeAllowed(23424, 1800, {room: masked, emergency: true}) === true,
            'an emergency fee is still allowed');
        assert(budgetMod.mineralFeeAllowed(15000, 500, {}) === false,
            'a terminal on the buffer is still refused with no room');
    } finally {
        delete stubs['module.energyGovernor'];
    }
}

// (g) After A sends R to B, B->A of R is blocked for every kind but a tagged emergency.
function caseReverseSendBlock() {
    reset();
    global.MY_ROOMS = ['E5S5', 'E6S5'];
    newTick(1);
    const kinds = ['urgent', 'pressure', 'hub', 'resource'];
    for (let i = 0; i < kinds.length; i++) {
        const res = 'RX' + i;
        transfers.markTerminalsUsed('E5S5', 'E6S5', res, kinds[i]);
        for (let j = 0; j < kinds.length; j++) {
            const back = {from: 'E6S5', to: 'E5S5', resource: res, kind: kinds[j], amount: 1000};
            assert(transfers.transferReverseBlocked(back) === true,
                'B->A of ' + res + ' is blocked for kind ' + kinds[j] + ' after an A->B ' + kinds[i] + ' send');
        }
        assert(transfers.transferReverseBlocked(
            {from: 'E6S5', to: 'E5S5', resource: res, kind: 'urgent', emergency: true, amount: 1000}) === false,
        'a tagged emergency may reverse ' + res);
        assert(transfers.transferReverseBlocked(
            {from: 'E5S5', to: 'E6S5', resource: res, kind: kinds[i], amount: 1000}) === false,
        'the same direction as the first send is not a reverse');
    }
}

function run(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + name + ': ' + e.message);
    }
}

run('sole-source L keeps 5k and exports above it', caseSoleSourceLemergium);
run('base-mineral keep is one fill (3k)', caseBaseMineralKeep);
run('core compound shelf releases on open lab need', caseCoreShelf);
run('core upgrader compound keeps working stock', caseUpgradeWorkingStock);
run('mined mineral procurement follows shortage', caseProcurement);
run('combat T3 and neededBoost regressions', caseRegressions);
run('mineral fee gate needs storage and combined floors', caseMineralFeeFloors);
run('reverse sends are blocked for every kind but emergencies', caseReverseSendBlock);

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('terminal-reagent-flow-harness ok');
