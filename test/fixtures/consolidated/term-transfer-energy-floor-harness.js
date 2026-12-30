/*
 * Regression: a terminal must not send energy out when that would leave its
 * raw energy below its surplus target (target + balance exit).
 *
 * Bug: E37S16 sent 10k energy while sitting at 155k raw against a 150k target.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = path.join(__dirname, '../default/modules/terminal/termTransfers.js');

function makeStore(initial) {
    const store = Object.assign({}, initial);
    store.getFreeCapacity = function (resource) {
        const cap = 300000;
        if (resource) return cap - (store[resource] || 0);
        let used = 0;
        for (const k in store) {
            if (typeof store[k] === 'number') used += store[k];
        }
        return cap - used;
    };
    store.getUsedCapacity = function (resource) {
        if (resource) return store[resource] || 0;
        let used = 0;
        for (const k in store) {
            if (typeof store[k] === 'number') used += store[k];
        }
        return used;
    };
    return store;
}

function load(opts) {
    const o = opts || {};
    const sends = [];
    const room = {
        name: 'E37S16',
        memory: {},
        terminal: null,
    };
    room.terminal = {
        room: room,
        store: makeStore({energy: o.energy != null ? o.energy : 155000}),
        pos: {roomName: 'E37S16'},
        send: function (resource, amount, to) {
            sends.push({resource: resource, amount: amount, to: to});
            return 0;
        },
    };
    const destRoom = {
        name: 'E37S17',
        memory: {},
        terminal: null,
    };
    destRoom.terminal = {
        room: destRoom,
        store: makeStore({energy: 0}),
        pos: {roomName: 'E37S17'},
        send: function () { return 0; },
    };

    const spend = o.spend || {raw: 155000, target: 150000, grade: 2, donate: true, want: false};
    const balanceExit = o.balanceExit != null ? o.balanceExit : 0;

    const stubs = {
        termState: {usedTerminals: {}},
        termKeep: {
            getRoomKeepAmount: function () { return 0; },
            getPressureProtectAmount: function () { return 0; },
            getOperationalProtectAmount: function () { return 0; },
            getRoomOperationalNeed: function () { return 0; },
            isHubRoom: function () { return false; },
            boostSet: function () { return null; },
            compressedSet: function () { return null; },
            warehouseAmount: function (r, res) { return (r.terminal.store[res] || 0); },
            isCombatT3Boost: function () { return false; },
            combatExportFloor: function () { return 0; },
            combatDefenseReserve: function () { return 0; },
            isCombatBufferRoom: function () { return false; },
        },
        termCache: {getDerivedCommodityAmount: function () { return 0; }},
        'module.factoryController': {
            factoryBatteryInboundNeed: function () { return 0; },
            roomNeedsBatteryInbound: function () { return false; },
            needsBatteryUnpack: function () { return false; },
            rawEnergyTarget: function () { return 0; },
            terminalBatterySendAmount: function (a) { return a; },
            FACTORY_BATTERY_MAX: 1000,
        },
        'module.colonyProfile': {
            getColonyRole: function () { return 'core'; },
            isCoreRoom: function () { return false; },
            isLaunchRoom: function () { return false; },
            pickFunnelRoom: function () { return null; },
            isFunnelRoom: function () { return false; },
        },
        spawnFlow: {
            ENERGY_ACCRUAL_FLOOR: 0,
            liquidSpend: function () { return spend; },
        },
        'tools.profiler': {registerObject: function () {}},
        temple: {
            isTempleRoom: function () { return false; },
            TEMPLE_ENERGY_TARGET: 20000,
        },
        termNodes: {
            resolveDest: function (from, to) { return to; },
            canSend: function () { return true; },
        },
        termNetwork: {
            canEmpireSell: function () { return true; },
            buildEquivalenceMap: function () { return {}; },
        },
        termBudget: {
            canAffordSend: function () { return true; },
            mineralFeeAllowed: function () { return true; },
            recordSendCost: function () {},
        },
        'module.energyGovernor': {
            balanceExit: function () { return balanceExit; },
            feeCapFor: function () { return 1; },
            chooseEnergyCargo: function () { return null; },
            batteryUnpackYield: function () { return 1; },
            cargoScore: function () { return 0; },
            discretionarySpendAllowed: function () { return true; },
            roomInEnergyRecovery: function () { return false; },
        },
        'module.energyLedger': {noteSendFee: function () {}},
        'module.grafana': {noteAllyDecline: function () {}},
        'module.season': {planThoriumTransfers: function () {}},
        siegeReserve: {
            reservedElsewhere: function () { return false; },
            remoteCombatShort: function () { return false; },
            combatDestShort: function () { return false; },
        },
    };

    const sandbox = {
        console: console,
        Game: {
            time: 1000,
            rooms: {E37S16: room, E37S17: destRoom},
            market: {calcTransactionCost: function (amount) { return Math.ceil(amount * 0.1); }},
            cpu: {getUsed: function () { return 1; }, limit: 20, bucket: 10000},
            map: {getRoomLinearDistance: function () { return 1; }},
        },
        Memory: {},
        log: {i: function () {}, w: function () {}, a: function () {}},
        roomLink: function (n) { return n; },
        OK: 0,
        RESOURCE_ENERGY: 'energy',
        RESOURCE_BATTERY: 'battery',
        RESOURCE_OPS: 'ops',
        MY_ROOMS: ['E37S16', 'E37S17'],
        MY_ROOM_SET: new Set(['E37S16', 'E37S17']),
        MY_USERNAME: 'me',
        FRIENDLIES: [],
        HOSTILES: [],
        INTEL: {},
        ALLY_HELP_REQUESTS: null,
        LOAN_CHECK: false,
        IS_SEASON: false,
        STORAGE_CAPACITY: 1000000,
        TERMINAL_CAPACITY: 300000,
        TERMINAL_ENERGY_BUFFER: 5000,
        REACTION_AMOUNT: 5000,
        BASE_MINERALS: ['H', 'O', 'U', 'L', 'K', 'Z', 'X'],
        RESOURCE_GHODIUM: 'G',
        module: {exports: {}},
        exports: {},
        require: function (name) {
            if (stubs[name]) return stubs[name];
            throw new Error('unexpected require: ' + name);
        },
    };
    sandbox.global = sandbox;

    const code = fs.readFileSync(SRC, 'utf8');
    vm.runInNewContext(code, sandbox, {filename: SRC});
    return {mod: sandbox.module.exports, sends: sends, room: room, destRoom: destRoom};
}

function testBlockedBelowFloor() {
    const ctx = load({energy: 155000, spend: {raw: 155000, target: 150000, grade: 2, donate: true, want: false}});
    const ok = ctx.mod.executeTransfer(ctx.room.terminal, {
        from: 'E37S16',
        to: 'E37S17',
        resource: 'energy',
        amount: 10000,
        kind: 'energy',
    });
    assert.strictEqual(ok, false, 'a send that would leave raw energy below the surplus floor is refused');
    assert.strictEqual(ctx.sends.length, 0, 'no energy leaves the terminal below the floor');
}

function testAllowedAboveFloor() {
    const ctx = load({energy: 200000, spend: {raw: 200000, target: 150000, grade: 2, donate: true, want: false}});
    const ok = ctx.mod.executeTransfer(ctx.room.terminal, {
        from: 'E37S16',
        to: 'E37S17',
        resource: 'energy',
        amount: 10000,
        kind: 'energy',
    });
    assert.strictEqual(ok, true, 'a donor well above the floor still sends');
    assert.strictEqual(ctx.sends.length, 1, 'one send is issued');
    assert.strictEqual(ctx.sends[0].amount, 10000, 'the full planned amount is sent');
}

testBlockedBelowFloor();
testAllowedAboveFloor();
console.log('term-transfer-energy-floor-harness: ok');
