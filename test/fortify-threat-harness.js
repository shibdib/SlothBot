'use strict';
// Regression: FORTIFY fires only when a hostile can damage an owned rampart now
// (ATTACK/WORK within range 1, RANGED_ATTACK within range 3).

const path = require('path');
const Module = require('module');

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('ok - ' + name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + name + ': ' + e.message);
    }
}
function assert(cond, msg) {
    if (!cond) throw new Error(msg);
}

Object.assign(global, {
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    WORK: 'work',
    OK: 0,
    ERR_NOT_IN_RANGE: -9,
    ERR_NOT_ENOUGH_RESOURCES: -6,
    ERR_FULL: -8,
    RESOURCE_OPS: 'ops',
    RESOURCE_ENERGY: 'energy',
    RESOURCE_POWER: 'power',
    PWR_GENERATE_OPS: 1,
    PWR_OPERATE_SPAWN: 2,
    PWR_OPERATE_POWER: 3,
    PWR_OPERATE_EXTENSION: 4,
    PWR_OPERATE_TOWER: 5,
    PWR_FORTIFY: 6,
    PWR_REGEN_SOURCE: 7,
    PWR_OPERATE_LAB: 8,
    PWR_OPERATE_TERMINAL: 9,
    PWR_OPERATE_FACTORY: 10,
    PWR_OPERATE_STORAGE: 11,
    PWR_REGEN_MINERAL: 12,
    POWER_INFO: {6: {ops: 5, range: 3, level: [10, 20, 30, 40, 50]}},
    MY_ROOMS: [],
    Game: {time: 100, powerCreeps: {}, rooms: {}, map: {getRoomLinearDistance: () => 0}},
    Memory: {},
    log: {a() {}, d() {}, e() {}},
    RoomPosition: function (x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    },
    _: {size: (o) => (o ? Object.keys(o).length : 0)},
});

const stubs = {
    powerSpec: {
        SPECIALTY_ECO: 'eco',
        SPECIALTY_LAB: 'lab',
        SPECIALTY_FACTORY: 'factory',
        SPECIALTY_GENERALIST: 'generalist',
        isEcoCover: () => false,
        getSparePowerLevels: () => 0,
        getLowestMyOperator: () => ({}),
        needMoreEcoOperators: () => false,
        needMoreLabOperators: () => false,
        getStationCoverage: () => ({process: [], launch: []}),
        isStationCoverageRoom: () => false,
        isProcessCandidate: () => false,
        getPowerProcessRoomNames: () => [],
        hasPowerOperator: () => false,
        SPAWN_READY_LEVEL: 1,
    },
    powerPlan: {
        shouldDepositOps: () => false,
        opsDepositAmount: () => 0,
        shouldGenerateOps: () => false,
        threatDefense: () => false,
        operateTowerFires: () => false,
        operateSpawnFires: () => false,
        operatePowerFires: () => false,
        operatorHoldsRampart: () => false,
        opsWithdrawAmount: () => 0,
        operateStorageFires: () => false,
        operateTerminalFires: () => false,
        operateFactoryFires: () => false,
        operateLabFires: () => false,
    },
};
const realLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if (request === 'termKeep') throw new Error('termKeep not stubbed');
    return realLoad.apply(this, arguments);
};

const operator = require(path.join(__dirname, '..', 'default', 'roles', 'powerRole.operator.js'));

function pos(x, y, roomName) {
    return {
        x: x,
        y: y,
        roomName: roomName || 'W1N1',
        getRangeTo(o) {
            const p = o.pos || o;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        },
    };
}

function rampart(x, y, hits) {
    return {
        my: true,
        structureType: 'rampart',
        hits: hits || 1000,
        pos: pos(x, y),
        safeIsMy: () => true,
        effects: [],
    };
}

function hostile(x, y, parts) {
    return {pos: pos(x, y), hasActiveBodyparts: (t) => parts.indexOf(t) !== -1};
}

function makeRoom(ramparts, hostiles) {
    return {
        name: 'W1N1',
        controller: {my: true, isPowerEnabled: true, level: 8},
        ramparts: ramparts,
        hostileCreeps: hostiles,
        impassibleStructures: [],
        spawns: [],
        extensions: [],
    };
}

function makeOperator(room, opts) {
    opts = opts || {};
    const powers = {};
    powers[PWR_FORTIFY] = {level: 1, cooldown: opts.cooldown || 0};
    return {
        name: 'op1',
        id: 'op1',
        level: 25,
        ticksToLive: 1000,
        hits: 1000,
        hitsMax: 1000,
        ops: opts.ops === undefined ? 100 : opts.ops,
        room: room,
        pos: pos(20, 20, room.name),
        memory: {specialty: 'eco'},
        powers: powers,
        store: {
            getCapacity: () => 100,
            getUsedCapacity: () => 0,
            getFreeCapacity: () => 100,
        },
        calls: {use: [], move: 0, idle: []},
        say() {},
        usePower(power, target) {
            this.calls.use.push({power: power, target: target});
            return OK;
        },
        shibMove() {
            this.calls.move++;
        },
        idleFor(n) {
            this.calls.idle.push(n);
            return true;
        },
        stepOffPowerSpawn: () => false,
        borderCheck: () => false,
    };
}

function runOperator(room, opts) {
    const op = makeOperator(room, opts);
    operator.role(op);
    return op;
}

function fortifyCasts(op) {
    return op.calls.use.filter((c) => c.power === PWR_FORTIFY);
}

check('no hostiles: no cast and no movement', () => {
    const r = rampart(10, 10);
    const op = runOperator(makeRoom([r], []));
    assert(fortifyCasts(op).length === 0, 'cast with no hostiles');
    assert(op.calls.move === 0, 'moved with no hostiles');
});

check('melee hostile at range 5 does not trigger a cast', () => {
    const r = rampart(10, 10);
    const op = runOperator(makeRoom([r], [hostile(15, 10, ['attack'])]));
    assert(fortifyCasts(op).length === 0, 'cast on rampart no hostile can damage');
    assert(op.calls.move === 0, 'moved toward rampart no hostile can damage');
});

check('healer-only hostile adjacent to rampart does not trigger a cast', () => {
    const r = rampart(10, 10);
    const op = runOperator(makeRoom([r], [hostile(11, 10, ['heal'])]));
    assert(fortifyCasts(op).length === 0, 'cast for a healer');
});

check('melee hostile adjacent casts on the attacked rampart', () => {
    const a = rampart(10, 10);
    const b = rampart(30, 30);
    const op = runOperator(makeRoom([a, b], [hostile(11, 10, ['attack'])]));
    const casts = fortifyCasts(op);
    assert(casts.length === 1, 'expected one cast, got ' + casts.length);
    assert(casts[0].target === a, 'cast on the wrong rampart');
});

check('ranged-only hostile at range 3 casts on the rampart', () => {
    const r = rampart(10, 10);
    const op = runOperator(makeRoom([r], [hostile(13, 10, ['ranged_attack'])]));
    const casts = fortifyCasts(op);
    assert(casts.length === 1, 'expected one cast, got ' + casts.length);
    assert(casts[0].target === r, 'cast on the wrong rampart');
});

check('ranged-only hostile at range 4 does not cast', () => {
    const r = rampart(10, 10);
    const op = runOperator(makeRoom([r], [hostile(14, 10, ['ranged_attack'])]));
    assert(fortifyCasts(op).length === 0, 'cast beyond ranged reach');
});

check('cooldown blocks the cast', () => {
    const r = rampart(10, 10);
    const op = runOperator(makeRoom([r], [hostile(11, 10, ['attack'])]), {cooldown: 5});
    assert(fortifyCasts(op).length === 0, 'cast while on cooldown');
});

check('no ops blocks the cast', () => {
    const r = rampart(10, 10);
    const op = runOperator(makeRoom([r], [hostile(11, 10, ['attack'])]), {ops: 0});
    assert(fortifyCasts(op).length === 0, 'cast without ops');
});

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exitCode = 1;
} else {
    console.log('all fortify threat checks passed');
}
