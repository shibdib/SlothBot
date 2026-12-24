/*
 * Regression: a terminal must not send raw energy below its surplus floor
 * (operating target plus balance exit). Run with: node test/terminal-energy-floor-harness.js
 */
const path = require('path');
const Module = require('module');

const passed = [];
function assert(cond, msg) {
    if (!cond) throw new Error(msg);
    passed.push(msg);
}

const state = {usedTerminals: Object.create(null), ledger: {plannedTransfers: []}};

const stubs = {
    termState: state,
    termKeep: {
        getRoomKeepAmount: () => 0,
        getPressureProtectAmount: () => 0,
        getOperationalProtectAmount: () => 0,
        getRoomOperationalNeed: () => 0,
        isHubRoom: () => false,
        boostSet: () => null,
        compressedSet: () => null,
        warehouseAmount: (room, res) => (room.terminal && room.terminal.store[res]) || 0,
        isCombatT3Boost: () => false,
        combatExportFloor: () => 0,
        combatDefenseReserve: () => 0,
        isCombatBufferRoom: () => false,
    },
    termCache: {getDerivedCommodityAmount: () => 0},
    'module.factoryController': {},
    'module.colonyProfile': {
        getColonyRole: () => 'core',
        isCoreRoom: () => false,
        isLaunchRoom: () => false,
        pickFunnelRoom: () => null,
        isFunnelRoom: () => false,
    },
    spawnFlow: {
        ENERGY_ACCRUAL_FLOOR: 0,
        liquidSpend: (room) => room._spend,
    },
    'tools.profiler': {registerObject() {}},
    termNodes: {
        canSend: () => true,
        resolveDest: (from, to) => to,
    },
    termBudget: {
        canAffordSend: () => true,
        mineralFeeAllowed: () => true,
        recordSendCost() {},
    },
    'module.energyGovernor': {
        balanceExit: () => 5000,
        feeCapFor: () => 0.25,
    },
};

// Keep the hook installed: termTransfers requires some modules lazily
// inside executeTransfer, and those lookups must also resolve to stubs.
const originalLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};

global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_OPS = 'ops';
global.OK = 0;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.TERMINAL_ENERGY_BUFFER = 20000;
global.MY_ROOMS = ['E37S16', 'E37S15'];
global.log = {a() {}, w() {}, i() {}};
global.roomLink = (name) => name;
global.Memory = {rooms: {}};

const transfers = require(path.join(__dirname, '../default/modules/terminal/termTransfers.js'));

function makeEnvironment(raw, terminalEnergy) {
    const sent = [];
    const src = {
        name: 'E37S16',
        memory: {},
        _spend: {grade: 2, target: 150000, raw: raw, want: false, donate: false},
    };
    const dest = {
        name: 'E37S15',
        memory: {},
        _spend: {grade: 0, target: 150000, raw: 0, want: true, donate: false},
    };
    src.terminal = {
        pos: {roomName: 'E37S16'},
        room: src,
        store: {
            energy: terminalEnergy,
            getFreeCapacity: () => 0,
            getUsedCapacity: () => terminalEnergy,
        },
        send(resource, amount, to) {
            sent.push({resource, amount, to});
            return OK;
        },
    };
    dest.terminal = {
        store: {
            energy: 0,
            getFreeCapacity: () => 300000,
            getUsedCapacity: () => 0,
        },
    };
    const game = {
        time: 1000,
        rooms: {E37S16: src, E37S15: dest},
        map: {getRoomLinearDistance: () => 1},
        market: {calcTransactionCost: (amount) => Math.ceil(amount * 0.0328)},
    };
    return {game, src, sent};
}

function runPlannedEnergy(raw, terminalEnergy) {
    const env = makeEnvironment(raw, terminalEnergy);
    global.Game = env.game;
    state.usedTerminals = Object.create(null);
    state.ledger = {
        plannedTransfers: [{
            from: 'E37S16',
            to: 'E37S15',
            resource: RESOURCE_ENERGY,
            amount: 10000,
            kind: 'resource',
            score: 1,
        }],
    };
    transfers.executePlannedTransfers(env.src.terminal);
    return env.sent;
}

function testNoSendBelowFloor() {
    // Raw 155k with a 150k target and 5k exit: the floor is 155k, so spare is 0.
    const sent = runPlannedEnergy(155000, 155000);
    assert(sent.length === 0, 'donor at the floor does not send energy');
}

function testSendAboveFloor() {
    // Raw 400k is well above the 155k floor, so the 10k send goes out.
    const sent = runPlannedEnergy(400000, 50000);
    assert(sent.length === 1, 'donor well above the floor still sends');
    assert(sent[0] && sent[0].amount === 10000, 'donor well above the floor sends the planned 10k');
    assert(sent[0] && sent[0].to === 'E37S15', 'send targets the planned dest');
}

testNoSendBelowFloor();
testSendAboveFloor();

console.log('PASS ' + passed.length + ' assertions');
