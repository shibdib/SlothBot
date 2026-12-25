/*
 * Regression: pressure relief and hub feed never target a core or hub whose
 * storage has under 20% free. Also checks the planner CPU/bucket gate.
 * Run: node test\terminal-warehouse-headroom-harness.js
 */
const Module = require('module');
const path = require('path');

const failures = [];
function assert(cond, msg) {
    if (!cond) failures.push(msg);
}

const STORAGE_CAP = 1000000;
const TERMINAL_CAP = 300000;
const RES = 'X';

function makeStore(contents, freeCap) {
    const store = {};
    for (const k of Object.keys(contents)) store[k] = contents[k];
    Object.defineProperty(store, 'getFreeCapacity', {value: () => freeCap});
    Object.defineProperty(store, 'getUsedCapacity', {value: () => 0});
    return store;
}

function makeRoom(name, o) {
    const room = {
        name,
        memory: {},
        controller: {level: 8},
        level: 8,
        isCore: !!o.core,
        isHub: !!o.hub,
        storage: {store: makeStore(o.storeContents || {}, o.storageFree)},
        terminal: {store: makeStore(o.termContents || {}, o.termFree)},
    };
    room.terminal.room = room;
    room.terminal.pos = {roomName: name};
    return room;
}

const stubs = {
    termState: {usedTerminals: Object.create(null)},
    termKeep: {
        getRoomKeepAmount: (room, res) => ((room.isCore || room.isHub) && res === RES ? 5000 : 0),
        getPressureProtectAmount: () => 0,
        getOperationalProtectAmount: () => 0,
        getRoomOperationalNeed: () => 0,
        isHubRoom: room => !!room.isHub,
        boostSet: () => new Set(),
        compressedSet: () => new Set(),
        warehouseAmount: (room, res) => room.storage.store[res] || 0,
        isCombatT3Boost: () => false,
        combatExportFloor: () => 0,
        combatDefenseReserve: () => 0,
        isCombatBufferRoom: () => false,
    },
    termCache: {getDerivedCommodityAmount: () => 0},
    'module.factoryController': {
        factoryBatteryInboundNeed: () => 0,
        roomNeedsBatteryInbound: () => false,
        needsBatteryUnpack: () => false,
        terminalBatterySendAmount: () => 0,
        rawEnergyTarget: () => 0,
        FACTORY_BATTERY_MAX: 1,
    },
    'module.colonyProfile': {
        getColonyRole: () => 'outpost',
        isCoreRoom: room => !!room.isCore,
        isLaunchRoom: () => false,
        pickFunnelRoom: () => null,
        isFunnelRoom: () => false,
    },
    spawnFlow: {
        ENERGY_ACCRUAL_FLOOR: 0,
        liquidSpend: () => ({grade: 2, raw: 0, target: 0, donate: false, want: false}),
    },
    'tools.profiler': {registerObject() {}},
    termNodes: {resolveDest: (from, to) => to, canSend: () => true},
    termNetwork: {canEmpireSell: () => true, buildEquivalenceMap: () => ({})},
    termBudget: {
        mineralFeeAllowed: () => true,
        canAffordSend: () => true,
        recordSendCost() {},
    },
    siegeReserve: {
        reservedElsewhere: () => false,
        remoteCombatShort: () => false,
        combatDestShort: () => false,
    },
    'module.energyGovernor': {
        feeCapFor: () => 0.5,
        discretionarySpendAllowed: () => false,
        roomInEnergyRecovery: () => false,
        balanceExit: () => 0,
        chooseEnergyCargo: () => null,
        batteryUnpackYield: () => 1,
        cargoScore: () => 0,
    },
    'module.grafana': {noteAllyDecline() {}},
};

const originalLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};

global.STORAGE_CAPACITY = STORAGE_CAP;
global.TERMINAL_CAPACITY = TERMINAL_CAP;
global.REACTION_AMOUNT = 5000;
global.TERMINAL_ENERGY_BUFFER = 15000;
global.BASE_MINERALS = [];
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_GHODIUM = 'G';
global.OK = 0;
global.log = {a() {}, w() {}, i() {}};
global.roomLink = name => name;
global.Memory = {rooms: {}};

const {planTransfers} = require(path.join(__dirname, '../default/modules/terminal/termTransfers.js'));

function setGame(time, rooms) {
    global.Game = {
        time,
        rooms,
        map: {getRoomLinearDistance: () => 1},
        market: {calcTransactionCost: () => 0},
        cpu: {getUsed: () => 1, limit: 20, bucket: 10000},
    };
    global.MY_ROOMS = Object.keys(rooms);
}

function scenario(coreFree, hubFree) {
    return {
        SRC: makeRoom('SRC', {
            storeContents: {X: 30000},
            storageFree: 0,
            termContents: {X: 20000, energy: 50000},
            termFree: TERMINAL_CAP - 70000,
        }),
        CORE: makeRoom('CORE', {core: true, storageFree: coreFree, termFree: 200000}),
        HUB: makeRoom('HUB', {hub: true, storageFree: hubFree, termFree: 200000}),
    };
}

function restrictedSends(transfers) {
    return transfers.filter(t => (t.kind === 'pressure' || t.kind === 'hub') && (t.to === 'CORE' || t.to === 'HUB'));
}

// Storage under 20% free (10%): core and hub must receive nothing from pressure or hub feed.
setGame(100, scenario(100000, 100000));
const lowHeadroom = planTransfers({marketHub: 'HUB'});
assert(restrictedSends(lowHeadroom).length === 0,
    'pressure/hub sends must not target a core or hub with storage under 20% free');

// Storage with headroom (50% free): the same core is a valid pressure sink (control).
setGame(101, scenario(500000, 500000));
const headroom = planTransfers({marketHub: 'HUB'});
assert(headroom.some(t => t.kind === 'pressure' && t.to === 'CORE'),
    'control: a core with storage headroom should receive pressure relief');

// CPU/bucket gate: below the steady floor the planner plans nothing.
setGame(102, scenario(500000, 500000));
global.Game.cpu.bucket = 6551;
assert(planTransfers({marketHub: 'HUB'}).length === 0,
    'planner must not run when the bucket is below the steady floor');

if (failures.length) {
    for (const f of failures) console.error('FAIL: ' + f);
    process.exitCode = 1;
} else {
    console.log('ok terminal-warehouse-headroom');
}
