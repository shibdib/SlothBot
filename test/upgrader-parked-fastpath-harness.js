'use strict';
// Regression: a parked inPosition upgrader beside a live controller feed must
// take the fast path and must not call stand re-derivation or bootstrap checks.
// Protected body (TTL > 500, more than 4 WORK) so housekeeping skips bootstrap.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const failures = [];
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failures.push(msg);
        console.error('FAIL ' + msg);
    }
}

const MOVE = 'move';
const WORK = 'work';
const CARRY = 'carry';
const RESOURCE_ENERGY = 'energy';
const OK = 0;
const ERR_NOT_ENOUGH_RESOURCES = -6;
const ERR_NOT_IN_RANGE = -9;
const STRUCTURE_EXTENSION = 'extension';

const NAME = 'Upg1';

function hashName(name) {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h + name.charCodeAt(i) * (i + 1)) | 0;
    return h >>> 0;
}

// Pick a tick where standRecheckDue() is false for NAME.
let TIME = 1000;
while ((TIME + hashName(NAME)) % 100 === 0) TIME++;

class Pos {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    getRangeTo(o) {
        return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y));
    }
    isNearTo(o) {
        return this.getRangeTo(o) <= 1;
    }
    isEqualTo(o) {
        return this.x === o.x && this.y === o.y && this.roomName === o.roomName;
    }
    checkForCreep() { return null; }
    checkForWall() { return false; }
    checkForObstacleStructure() { return false; }
}

const calls = [];

const parts = {[WORK]: 5, [CARRY]: 1, [MOVE]: 0};
const creep = {
    id: 'c1',
    name: NAME,
    spawning: false,
    ticksToLive: 1000,
    memory: {role: 'upgrader', inPosition: true, other: {stationary: true}},
    pos: new Pos(10, 10, 'W1N1'),
    store: {
        energy: 50,
        getFreeCapacity() { return 50 - this.energy; },
    },
    body: [],
    hasActiveBodyparts(p) { return (parts[p] || 0) > 0; },
    getActiveBodyparts(p) { return parts[p] || 0; },
    upgradeController() { calls.push('upgradeController'); return OK; },
    withdraw() { calls.push('withdraw'); return OK; },
    transfer() { return OK; },
    shibMove() { calls.push('shibMove'); },
    recycleCreep() { calls.push('recycleCreep'); },
    suicide() { calls.push('suicide'); },
    idleFor() { calls.push('idleFor'); },
    build() { return OK; },
    harvest() { return OK; },
    tryToBoost() { return false; },
};

const link = {id: 'L1', x: 11, y: 10, roomName: 'W1N1', store: {energy: 800}};
const controller = {id: 'ctrl', x: 12, y: 10, roomName: 'W1N1', level: 3, my: true, user: 'me'};

const room = {
    name: 'W1N1',
    controller,
    storage: null,
    memory: {},
    myCreeps: [creep],
    energyAvailable: 300,
    energyCapacityAvailable: 300,
    rawEnergy: 0,
};
Object.defineProperty(room, 'constructionSites', {
    get() {
        calls.push('nearestExtensionSite');
        return [];
    },
});

creep.room = room;

const stubs = {
    'tools.profiler': {registerClass() {}},
    // Real temple policy module: it is pure, so the stub stays honest. role.upgrader.js requires it by the bare id 'temple'.
    temple: require('../default/modules/temple.js'),
    bodyEconomic: {
        planUpgraderNeed: () => ({count: 1, maxWork: 5}),
        funnelSpendHeld: () => false,
        bootstrapEconomy: () => { calls.push('bootstrapEconomy'); return false; },
        bootstrapExtensionSitesQueued: () => false,
    },
    bodyHelpers: {
        liveControllerLink: () => link,
        roomExpectsUpgradePad: () => true,
    },
    planUtils: {
        pickLinkUpgradeStand: () => { calls.push('findUpgradePosition'); return null; },
        pickContainerUpgradeStand: () => { calls.push('findUpgradePosition'); return null; },
        linkUpgradeStandPenalty: () => { calls.push('cachedLinkUpgradeStandPenalty'); return 0; },
    },
    pathUtils: {clearTrailerTowState() {}},
};

const src = fs.readFileSync(path.join(__dirname, '../default/roles/role.upgrader.js'), 'utf8');
const sandbox = {
    module: {exports: {}},
    exports: {},
    require(name) {
        if (!(name in stubs)) throw new Error('unexpected require: ' + name);
        return stubs[name];
    },
    console: {log() {}, error() {}},
    Game: {time: TIME},
    Memory: {},
    RoomPosition: Pos,
    MOVE, WORK, CARRY, RESOURCE_ENERGY, OK, ERR_NOT_ENOUGH_RESOURCES, ERR_NOT_IN_RANGE,
    STRUCTURE_EXTENSION,
    resolveControllerContainer: () => null,
};
sandbox.global = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, {filename: 'role.upgrader.js'});
const RoleUpgrader = sandbox.module.exports;

new RoleUpgrader(creep);

// bootstrapEconomy is deliberately not forbidden here: since the Dec 28 surplus-cull
// change, housekeeping -> shouldRetire consults bootstrapEconomy on every tick for
// bodies with 200..1450 TTL so bootstrap rooms never cull their upgraders. The
// parked fast path itself must still skip stand re-derivation and site scans.
const forbidden = ['findUpgradePosition', 'cachedLinkUpgradeStandPenalty', 'nearestExtensionSite'];
for (const name of forbidden) {
    check(!calls.includes(name), 'parked tick does not call ' + name);
}
check(stubs.temple.isTempleRoom(room) === false, 'parked fast-path room is an ordinary colony, not a temple');
check(calls.includes('upgradeController'), 'parked tick still upgrades');
check(calls.includes('withdraw'), 'parked tick still refills from the feed');
check(creep.memory.other.stationary === true, 'parked tick keeps stationary set');
check(creep.memory.other.dryTicks === 0, 'parked tick resets dryTicks');

if (failures.length) {
    console.error(failures.length + ' check(s) failed');
    process.exitCode = 1;
} else {
    console.log('all upgrader parked fast-path checks passed');
}
