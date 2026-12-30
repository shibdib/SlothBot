/*
 * Regression: eco operators must take PWR_REGEN_SOURCE as soon as the
 * creep reaches level 10, ahead of OPERATE_POWER and FORTIFY.
 *
 * Uses the real Screeps power constants and the real POWER_INFO level
 * requirements. Every operator state has power levels that sum to the
 * creep level, so only states reachable in game are exercised.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PWR = {
    PWR_GENERATE_OPS: 1,
    PWR_OPERATE_SPAWN: 2,
    PWR_OPERATE_TOWER: 3,
    PWR_OPERATE_STORAGE: 4,
    PWR_OPERATE_LAB: 5,
    PWR_OPERATE_EXTENSION: 6,
    PWR_OPERATE_OBSERVER: 7,
    PWR_OPERATE_TERMINAL: 8,
    PWR_DISRUPT_SPAWN: 9,
    PWR_DISRUPT_TOWER: 10,
    PWR_DISRUPT_SOURCE: 11,
    PWR_SHIELD: 12,
    PWR_REGEN_SOURCE: 13,
    PWR_REGEN_MINERAL: 14,
    PWR_DISRUPT_TERMINAL: 15,
    PWR_OPERATE_POWER: 16,
    PWR_FORTIFY: 17,
    PWR_OPERATE_CONTROLLER: 18,
    PWR_OPERATE_FACTORY: 19,
};

const LOW = [0, 2, 7, 14, 22];
const HIGH = [10, 11, 12, 14, 22];

// Real POWER_INFO `level` arrays: creep level needed for power level 1..5.
const POWER_INFO = {};
POWER_INFO[PWR.PWR_GENERATE_OPS] = {level: LOW, ops: 0, range: 0};
POWER_INFO[PWR.PWR_OPERATE_SPAWN] = {level: LOW, ops: 100, range: 3};
POWER_INFO[PWR.PWR_OPERATE_TOWER] = {level: HIGH, ops: 10, range: 3};
POWER_INFO[PWR.PWR_OPERATE_STORAGE] = {level: LOW, ops: 100, range: 3};
POWER_INFO[PWR.PWR_OPERATE_LAB] = {level: LOW, ops: 10, range: 3};
POWER_INFO[PWR.PWR_OPERATE_EXTENSION] = {level: LOW, ops: 2, range: 3};
POWER_INFO[PWR.PWR_OPERATE_OBSERVER] = {level: HIGH, ops: 10, range: 3};
POWER_INFO[PWR.PWR_OPERATE_TERMINAL] = {level: LOW, ops: 100, range: 3};
POWER_INFO[PWR.PWR_DISRUPT_SPAWN] = {level: LOW, ops: 10, range: 20};
POWER_INFO[PWR.PWR_DISRUPT_TOWER] = {level: HIGH, ops: 10, range: 50};
POWER_INFO[PWR.PWR_DISRUPT_SOURCE] = {level: HIGH, ops: 100, range: 3};
POWER_INFO[PWR.PWR_SHIELD] = {level: LOW, ops: 100, range: 0};
POWER_INFO[PWR.PWR_REGEN_SOURCE] = {level: HIGH, ops: 0, range: 3};
POWER_INFO[PWR.PWR_REGEN_MINERAL] = {level: HIGH, ops: 0, range: 3};
POWER_INFO[PWR.PWR_DISRUPT_TERMINAL] = {level: HIGH, ops: 50, range: 50};
POWER_INFO[PWR.PWR_OPERATE_POWER] = {level: HIGH, ops: 200, range: 3};
POWER_INFO[PWR.PWR_FORTIFY] = {level: LOW, ops: 5, range: 3};
POWER_INFO[PWR.PWR_OPERATE_CONTROLLER] = {level: HIGH, ops: 200, range: 3};
POWER_INFO[PWR.PWR_OPERATE_FACTORY] = {level: LOW, ops: 100, range: 3};

let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function loadOperator() {
    const file = path.join(__dirname, '..', 'default', 'roles', 'powerRole.operator.js');
    const code = fs.readFileSync(file, 'utf8');
    const stubs = {
        powerSpec: {
            SPECIALTY_ECO: 'eco',
            SPECIALTY_LAB: 'lab',
            SPECIALTY_FACTORY: 'factory',
            SPECIALTY_GENERALIST: 'generalist',
            isEcoCover: () => false,
            getSparePowerLevels: () => 5,
            getLowestMyOperator: () => ({}),
            needMoreEcoOperators: () => false,
            needMoreLabOperators: () => false,
            getStationCoverage: () => ({process: [], launch: []}),
            isStationCoverageRoom: () => false,
            isProcessCandidate: () => false,
            getPowerProcessRoomNames: () => [],
            hasPowerOperator: () => false,
            SPAWN_READY_LEVEL: 3,
        },
        powerPlan: {},
    };
    const module = {exports: {}};
    const sandbox = Object.assign({}, PWR, {
        module,
        exports: module.exports,
        require(name) {
            if (!(name in stubs)) throw new Error('unexpected require: ' + name);
            return stubs[name];
        },
        console: {log() {}, error() {}},
        log: {a() {}, e() {}, d() {}},
        Game: {time: 1, powerCreeps: {}},
        Memory: {},
        POWER_INFO,
        OK: 0,
        ERR_NOT_ENOUGH_RESOURCES: -6,
        ERR_FULL: -8,
        MY_ROOMS: [],
    });
    vm.runInNewContext(code, sandbox, {filename: file});
    return module.exports;
}

function makeOperator(level, levels) {
    const powers = {};
    let sum = 0;
    for (const key in levels) {
        powers[PWR[key]] = {level: levels[key], cooldown: 0};
        sum += levels[key];
    }
    if (sum !== level) throw new Error('fixture power levels (' + sum + ') must equal creep level ' + level);
    const calls = [];
    return {
        name: 'op' + level,
        id: 'op' + level,
        level,
        powers,
        memory: {specialty: 'eco'},
        calls,
        upgrade(power) {
            calls.push(power);
            return 0;
        },
    };
}

const operator = loadOperator();

// Level 10: earlier plan skills at their pre-Regen caps, no Regen Source.
const op10 = makeOperator(10, {
    PWR_GENERATE_OPS: 3,
    PWR_OPERATE_SPAWN: 3,
    PWR_OPERATE_EXTENSION: 3,
    PWR_FORTIFY: 1,
});
operator.upgradePowers(op10);
assert(op10.calls.length === 1, 'level 10 operator upgrades exactly one power');
assert(op10.calls[0] === PWR.PWR_REGEN_SOURCE,
    'level 10 operator without Regen Source upgrades REGEN_SOURCE, got ' + op10.calls[0]);

// Level 11: already took OPERATE_POWER 1 before Regen, still no Regen Source.
const op11 = makeOperator(11, {
    PWR_GENERATE_OPS: 3,
    PWR_OPERATE_SPAWN: 3,
    PWR_OPERATE_EXTENSION: 3,
    PWR_FORTIFY: 1,
    PWR_OPERATE_POWER: 1,
});
operator.upgradePowers(op11);
assert(op11.calls.length === 1, 'level 11 operator upgrades exactly one power');
assert(op11.calls[0] === PWR.PWR_REGEN_SOURCE,
    'level 11 operator without Regen Source upgrades REGEN_SOURCE, got ' + op11.calls[0]);

// Below level 10 Regen Source is not eligible: skip it, take a later eligible power.
const low = makeOperator(3, {
    PWR_GENERATE_OPS: 2,
    PWR_OPERATE_SPAWN: 1,
});
operator.upgradePowers(low);
assert(low.calls.length === 1, 'level 3 operator still upgrades one power');
assert(low.calls[0] !== PWR.PWR_REGEN_SOURCE, 'level 3 operator never requests REGEN_SOURCE');
assert(low.calls[0] === PWR.PWR_OPERATE_SPAWN,
    'level 3 operator skips ineligible Regen and upgrades OPERATE_SPAWN, got ' + low.calls[0]);

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('eco-plan-regen-source-real-levels-harness: ok');
