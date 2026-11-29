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
const {
    SEARCH_FAIL_BACKOFF, economySearchHeld, noteEconomySearchFail,
    clearEconomySearchFail, economySearchFailUntil, shouldTravelerRepath,
    dropUnreachableWorkDest, workDestSkipped, isEconomyPathMover,
} = pathMove;

function hauler(id) {
    return {id: id || 'h1', name: id || 'h1', memory: {role: 'hauler'}};
}

function roleCreep(role, extra) {
    return {id: role, name: role, memory: Object.assign({role: role}, extra || {})};
}

function tick(n) { Game.time = n; }

const origin = new RoomPosition(10, 10, 'W1N1');
const target = new RoomPosition(20, 20, 'W1N1');

check(SEARCH_FAIL_BACKOFF.join(',') === '4,8,16,32',
    'one backoff ladder (the #236 4/8/16/32), got ' + SEARCH_FAIL_BACKOFF.join(','));

tick(8000);
const eco = hauler('eco1');
check(isEconomyPathMover(eco) === true, 'a hauler is an economy mover');
check(economySearchHeld(eco, origin, target) === false, 'a fresh economy creep is not on backoff');

noteEconomySearchFail(eco, origin, target, false);
check(economySearchFailUntil(eco) === 8000 + 4, 'a failed forced repath uses the first 4-tick hold');
check(economySearchHeld(eco, origin, target) === true, 'held on the fail tick (until is inclusive)');
tick(8003);
check(economySearchHeld(eco, origin, target) === true, 'held through tick 8003');
tick(8004);
check(economySearchHeld(eco, origin, target) === true, 'held on until tick 8004');
tick(8005);
check(economySearchHeld(eco, origin, target) === false, 'search again after 4 ticks');

tick(8005);
noteEconomySearchFail(eco, origin, target, false);
check(economySearchFailUntil(eco) === 8005 + 8, 'a repeated fail (same dest, including same-path) waits 8');
tick(8013);
check(economySearchHeld(eco, origin, target) === true, 'second hold still on until tick');
tick(8014);
check(economySearchHeld(eco, origin, target) === false, 'second hold expires after 8 ticks');

tick(8014);
noteEconomySearchFail(eco, origin, target, false);
check(economySearchFailUntil(eco) === 8014 + 16, 'third wait is 16');
clearEconomySearchFail(eco);
check(economySearchHeld(eco, origin, target) === false, 'a new path / clear ends the hold');

tick(9100);
const jammed = hauler('jam');
let t = 9100;
for (let n = 0; n < 5; n++) {
    tick(t);
    noteEconomySearchFail(jammed, origin, target, false);
    const wait = SEARCH_FAIL_BACKOFF[Math.min(n + 1, SEARCH_FAIL_BACKOFF.length) - 1];
    check(economySearchFailUntil(jammed) === t + wait, 'wait ' + wait + ' at step ' + n);
    tick(t + wait);
    check(economySearchHeld(jammed, origin, target) === true, 'held on until tick for delay ' + wait);
    tick(t + wait + 1);
    check(economySearchHeld(jammed, origin, target) === false, 'allowed after delay ' + wait);
    if (n >= 3) check(wait === 32, 'delay capped at 32, got ' + wait);
    t = t + wait + 1;
}

tick(10000);
const bow = roleCreep('longbow', {military: true});
noteEconomySearchFail(bow, origin, target, false);
check(economySearchHeld(bow, origin, target) === false, 'longbow is not throttled after a failed repath');
const def = roleCreep('defender');
noteEconomySearchFail(def, origin, target, false);
check(economySearchHeld(def, origin, target) === false, 'defender is not throttled after a failed repath');
const squad = roleCreep('hauler', {grouped: true});
noteEconomySearchFail(squad, origin, target, false);
check(economySearchHeld(squad, origin, target) === false, 'a grouped squad member is not throttled');
const leader = roleCreep('longbowSquad', {squadMembers: ['a']});
noteEconomySearchFail(leader, origin, target, false);
check(economySearchHeld(leader, origin, target) === false, 'a squad leader is not throttled');

check(shouldTravelerRepath(3, 0, hauler('t'), {}) === true, 'economy traveler repath still fires when stuck');
check(shouldTravelerRepath(3, 0, roleCreep('longbow'), {}) === true, 'solo longbow keeps traveler repath');
check(shouldTravelerRepath(3, 0, roleCreep('hauler', {grouped: true}), {}) === false, 'grouped creeps still skip traveler repath');

tick(11000);
const destCreep = hauler('drop');
destCreep.memory.energyDestination = 'e1';
for (let i = 0; i < 3; i++) noteEconomySearchFail(destCreep, origin, target, false);
check(destCreep.memory.energyDestination === 'e1' && !workDestSkipped('e1'),
    'forced-repath holds do not drop energyDestination after 3 misses');
clearEconomySearchFail(destCreep);
destCreep.memory.energyDestination = 'e1';
for (let i = 0; i < 3; i++) noteEconomySearchFail(destCreep, origin, target);
check(destCreep.memory.energyDestination === undefined, 'maze-ops misses still drop energy dest after 3');
check(workDestSkipped('e1') === true, 'dropped energy dest is skipped for a bit');

const moveSrc = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathMove.js'), 'utf8');
check(moveSrc.includes('&& !economySearchHeld(creep, origin, target)'),
    'traveler still gates on economySearchHeld (one backoff, not a second table)');
check(moveSrc.includes('if (economySearchHeld(creep, origin, target || heading))'),
    'repathAroundCreeps also gates on the same hold');
check(moveSrc.includes('options.useCache = false') && moveSrc.includes('options._forcedRepath = true'),
    'a traveler forced repath still sets useCache:false');
check(moveSrc.includes('_forcedRepath: true, _prevPath: prevPath'),
    'repathAroundCreeps still searches with useCache:false and keeps the previous path');
check(moveSrc.includes('noteEconomySearchFail(creep, origin, target, false)'),
    'shibPath records a failed or identical forced repath on the shared backoff');
check(!moveSrc.includes('forcedRepathBackoff') && !moveSrc.includes('function skipForcedRepath'),
    'the second forcedRepathBackoff table is gone');
check(/COMBAT_ROLES\.includes\(mem\.role\)/.test(moveSrc)
    && moveSrc.includes('isEconomyPathMover(creep)'),
    'backoff uses the economy/military split (longbow, defenders, squads stay hot)');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('repath-backoff-harness ok');
