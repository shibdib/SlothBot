'use strict';
/*
 * Forced useCache:false repaths back off for economy creeps after a failed
 * or identical search. Military (squads, longbow, defenders) is not throttled.
 * Run: node test/repath-backoff-harness.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

function CostMatrix() {
    this._bits = new Uint8Array(2500);
}
CostMatrix.prototype.get = function (x, y) {
    return this._bits[y * 50 + x];
};
CostMatrix.prototype.set = function (x, y, cost) {
    this._bits[y * 50 + x] = cost;
    return this;
};
CostMatrix.prototype.clone = function () {
    const copy = new CostMatrix();
    copy._bits = new Uint8Array(this._bits);
    return copy;
};

global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.TERRAIN_MASK_WALL = 1;
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.OBSTACLE_OBJECT_TYPES = ['constructedWall'];
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.OK = 0;
global.ERR_TIRED = -11;
global.ERR_BUSY = -4;
global.COMBAT_ROLES = ['attacker', 'defender', 'longbow', 'longbowSquad', 'siegeDuo'];
global.CREEP_LIFE_TIME = 1500;
global.FRIENDLIES = [];
global.INTEL = {};
global.MY_ROOMS = [];
global.Memory = {};
global.RawMemory = {};
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};
global.PathFinder = {CostMatrix: CostMatrix, search: function () { return {path: [], incomplete: true}; }};
global.Creep = function Creep() {};
[
    'ConstructionSite', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'PowerCreep', 'Resource', 'Room', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});
global.Room = function Room() {};
global.Room.Terrain = function Terrain() {};
global.Game = {
    time: 5000,
    cpu: {getUsed() { return 1; }, tickLimit: 500, limit: 292, bucket: 10000},
    map: {
        describeExits() { return {}; },
        getRoomTerrain() { return {get() { return 0; }}; },
        getRoomLinearDistance() { return 0; },
    },
    rooms: {},
    getObjectById() { return null; },
};

const cache = Object.create(null);
function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}
function localRequire(name) {
    if (cache[name]) return cache[name].exports;
    const file = resolve(name);
    const module = {exports: {}};
    cache[name] = module;
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, localRequire, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function check(cond, msg) {
    if (cond) console.log('PASS ' + msg);
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathMove = localRequire('pathMove');
const pathState = localRequire('pathState');
const {
    skipForcedRepath, markForcedRepath, settleForcedRepath, resetForcedRepathBackoff,
    FORCED_REPATH_MIN, FORCED_REPATH_CAP, shouldTravelerRepath,
} = pathMove;

function hauler(id) {
    return {id: id || 'h1', name: id || 'h1', memory: {role: 'hauler'}};
}

function roleCreep(role, extra) {
    return {id: role, name: role, memory: Object.assign({role: role}, extra || {})};
}

function tick(n) {
    Game.time = n;
    pathState.notePath('tickKeepalive');
}

resetForcedRepathBackoff();
tick(8000);
const h = hauler('eco1');
check(skipForcedRepath(h) === false, 'a fresh economy creep is not on backoff');
markForcedRepath(h, '333');
check(pathState.PATH_TICKS.forcedRepaths === 1, 'markForcedRepath counts a forced repath');
settleForcedRepath(h, '', true);
check(skipForcedRepath(h) === true, 'a failed forced repath backs off the same tick');
check(pathState.PATH_TICKS.repathBackoffSkips === 1, 'the skip is counted');

tick(8001);
check(skipForcedRepath(h) === true, 'backoff still holds the next tick (min 2)');
tick(8002);
check(skipForcedRepath(h) === false, 'backoff expires after 2 ticks');

markForcedRepath(h, '333');
settleForcedRepath(h, '333', false);
check(skipForcedRepath(h) === true, 'the same path also backs off');
tick(8003);
check(skipForcedRepath(h) === true, 'second backoff is 4 ticks, still held at +1');
tick(8004);
check(skipForcedRepath(h) === true, 'second backoff still held at +2');
tick(8005);
check(skipForcedRepath(h) === true, 'second backoff still held at +3');
tick(8006);
check(skipForcedRepath(h) === false, 'second backoff expires after 4 ticks');

markForcedRepath(h, '333');
settleForcedRepath(h, '555', false);
check(skipForcedRepath(h) === false, 'a new path resets backoff');

resetForcedRepathBackoff();
tick(9100);
const jammed = hauler('jam');
let wait = FORCED_REPATH_MIN;
for (let n = 0; n < 5; n++) {
    markForcedRepath(jammed, '1');
    settleForcedRepath(jammed, '1', false);
    tick(Game.time + wait - 1);
    check(skipForcedRepath(jammed) === true, 'held through delay ' + wait);
    tick(Game.time + 1);
    check(skipForcedRepath(jammed) === false, 'allowed after delay ' + wait);
    const next = wait >= FORCED_REPATH_CAP ? FORCED_REPATH_CAP : wait * 2;
    if (n >= 3) check(wait === FORCED_REPATH_CAP, 'delay capped at ' + FORCED_REPATH_CAP + ', got ' + wait);
    wait = next;
}

resetForcedRepathBackoff();
tick(10000);
const bow = roleCreep('longbow', {military: true});
markForcedRepath(bow, '12');
settleForcedRepath(bow, '', true);
check(skipForcedRepath(bow) === false, 'longbow is not throttled after a failed repath');
const def = roleCreep('defender');
markForcedRepath(def, '12');
settleForcedRepath(def, '12', false);
check(skipForcedRepath(def) === false, 'defender is not throttled after the same path');
const squad = roleCreep('hauler', {grouped: true});
markForcedRepath(squad, '12');
settleForcedRepath(squad, '', true);
check(skipForcedRepath(squad) === false, 'a grouped squad member is not throttled');
const leader = roleCreep('longbowSquad', {squadMembers: ['a']});
markForcedRepath(leader, '12');
settleForcedRepath(leader, '', true);
check(skipForcedRepath(leader) === false, 'a squad leader is not throttled');

check(shouldTravelerRepath(3, 0, hauler('t'), {}) === true, 'economy traveler repath still fires when stuck');
check(shouldTravelerRepath(3, 0, roleCreep('longbow'), {}) === true, 'solo longbow keeps traveler repath');
check(shouldTravelerRepath(3, 0, roleCreep('hauler', {grouped: true}), {}) === false, 'grouped creeps still skip traveler repath');

const moveSrc = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathMove.js'), 'utf8');
check(moveSrc.includes('skipForcedRepath(creep)'), 'traveler / around-creeps gates call skipForcedRepath');
check(moveSrc.includes('options.useCache = false') && moveSrc.includes('options._forcedRepath = true'),
    'a traveler forced repath still sets useCache:false');
check(moveSrc.includes('{ignoreCreeps: false, useCache: false, _forcedRepath: true}'),
    'repathAroundCreeps still searches with useCache:false');
check(moveSrc.includes('settleForcedRepath(creep'), 'shibPath settles forced repaths');
check(/COMBAT_ROLES\.includes\(mem\.role\)/.test(moveSrc)
    && moveSrc.includes('isEconomyPathMover(creep)'),
    'backoff uses the economy/military split (longbow, defenders, squads stay hot)');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('repath-backoff-harness ok');
