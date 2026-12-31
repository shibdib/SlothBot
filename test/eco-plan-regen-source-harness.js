'use strict';

// Regression: an eco operator at level 10/11 with spare GPL and earlier
// plan skills capped must pick PWR_REGEN_SOURCE on its next upgrade, ahead
// of PWR_OPERATE_POWER and PWR_FORTIFY.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = path.join(__dirname, '..', 'default', 'roles', 'powerRole.operator.js');
const code = fs.readFileSync(SRC, 'utf8');

const POWER_NAMES = [
    'PWR_GENERATE_OPS', 'PWR_OPERATE_SPAWN', 'PWR_OPERATE_POWER', 'PWR_OPERATE_EXTENSION',
    'PWR_OPERATE_TOWER', 'PWR_FORTIFY', 'PWR_REGEN_SOURCE', 'PWR_OPERATE_LAB',
    'PWR_OPERATE_FACTORY', 'PWR_OPERATE_TERMINAL', 'PWR_OPERATE_STORAGE', 'PWR_REGEN_MINERAL',
];

function buildPowerInfo() {
    const info = {};
    for (const name of POWER_NAMES) {
        info[name] = {level: [1, 2, 3, 4, 5], ops: 100, range: 3};
    }
    return info;
}

function buildConstants() {
    const c = {
        OK: 0, ERR_NOT_ENOUGH_RESOURCES: -6, ERR_FULL: -8, ERR_NOT_IN_RANGE: -9,
        RESOURCE_OPS: 'ops', RESOURCE_POWER: 'power', RESOURCE_ENERGY: 'energy',
        ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', WORK: 'work',
        STRUCTURE_TOWER: 'tower', STRUCTURE_SPAWN: 'spawn', STRUCTURE_POWER_SPAWN: 'powerSpawn',
    };
    for (const name of POWER_NAMES) c[name] = name;
    return c;
}

function buildStubs() {
    const noop = () => false;
    return {
        powerSpec: {
            SPECIALTY_ECO: 'eco',
            SPECIALTY_LAB: 'lab',
            SPECIALTY_FACTORY: 'factory',
            SPECIALTY_GENERALIST: 'generalist',
            isEcoCover: noop,
            getSparePowerLevels: () => 1,
            getLowestMyOperator: () => ({id: null}),
            needMoreEcoOperators: noop,
            needMoreLabOperators: noop,
            getStationCoverage: () => ({process: [], launch: []}),
            isStationCoverageRoom: noop,
            isProcessCandidate: noop,
            getPowerProcessRoomNames: () => [],
            hasPowerOperator: noop,
            SPAWN_READY_LEVEL: 1,
        },
        powerPlan: {
            shouldDepositOps: noop,
            opsDepositAmount: () => 0,
            shouldGenerateOps: noop,
            threatDefense: noop,
            operateTowerFires: noop,
            operateSpawnFires: noop,
            operatePowerFires: noop,
            operatorHoldsRampart: noop,
            opsWithdrawAmount: () => 0,
            operateStorageFires: noop,
            operateTerminalFires: noop,
            operateFactoryFires: noop,
            operateLabFires: noop,
        },
        termKeep: {warehouseAmount: () => 0},
    };
}

function skills(levels) {
    const powers = {};
    for (const name in levels) powers[name] = {level: levels[name], cooldown: 0};
    return powers;
}

// Earlier plan skills at cap, PWR_OPERATE_POWER / PWR_FORTIFY / PWR_REGEN_SOURCE unleveled.
function preRegenPowers() {
    return skills({
        PWR_GENERATE_OPS: 5,
        PWR_OPERATE_SPAWN: 5,
        PWR_OPERATE_POWER: 0,
        PWR_OPERATE_EXTENSION: 5,
        PWR_OPERATE_TOWER: 1,
        PWR_FORTIFY: 0,
        PWR_REGEN_SOURCE: 0,
    });
}

function makeOperator(level) {
    return {
        name: 'op' + level,
        id: 'op' + level,
        level,
        ops: 0,
        ticksToLive: 1000,
        hits: 1000,
        hitsMax: 1000,
        memory: {specialty: 'eco'},
        powers: preRegenPowers(),
        room: {name: 'W1N1', controller: {my: true, isPowerEnabled: true}},
        store: {getCapacity: () => 100, getFreeCapacity: () => 100},
        upgrades: [],
        upgrade(power) {
            this.upgrades.push(power);
            return 0;
        },
        idleFor() {},
        stepOffPowerSpawn: () => false,
        borderCheck: () => false,
        shibMove() {},
        say() {},
    };
}

function runNextUpgrade(level) {
    const module = {exports: {}};
    const stubs = buildStubs();
    const sandbox = Object.assign(buildConstants(), {
        module,
        exports: module.exports,
        require(name) {
            if (!(name in stubs)) throw new Error('unexpected require: ' + name);
            return stubs[name];
        },
        console: {log() {}, error() {}},
        Game: {time: 1, rooms: {}, powerCreeps: {}, map: {getRoomLinearDistance: () => 1}},
        Memory: {},
        MY_ROOMS: [],
        INTEL: {},
        POWER_INFO: buildPowerInfo(),
        log: {a() {}},
        RoomPosition: function () {},
        _: {size: (o) => (o ? Object.keys(o).length : 0)},
    });
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, {filename: SRC});

    const creep = makeOperator(level);
    sandbox.module.exports.role(creep);
    return creep.upgrades;
}

for (const level of [10, 11]) {
    const upgrades = runNextUpgrade(level);
    assert.deepStrictEqual(
        upgrades,
        ['PWR_REGEN_SOURCE'],
        'level ' + level + ' operator should upgrade PWR_REGEN_SOURCE next, got ' + JSON.stringify(upgrades)
    );
    console.log('ok   level ' + level + ' eco operator upgrades PWR_REGEN_SOURCE next');
}
