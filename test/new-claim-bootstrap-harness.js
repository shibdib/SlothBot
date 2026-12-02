/*
 * New-claim bootstrap gate. Reproduces E43S9 (shardX, Nov 2026): RCL2, one
 * spawn at 92 energy, two 1-WORK drones, three container sites (controller
 * pad 529/5000) and one extension site, three paper remotes.
 * A bootstrapping room must not place or build containers/roads/links and
 * must not hold remotes; spawn/extension/tower/rampart work is untouched.
 * No Screeps VM. Run: node test/new-claim-bootstrap-harness.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const placed = [];
const removed = [];
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'pathRoute') return {findRoute: function () { return null; }};
    if (id === 'remoteMining') return {getMiningRouteRooms: function () { return []; }};
    if (id === 'bodyHelpers') return origRequire.call(this, path.join(ROOT, 'default/modules/bodies/bodyHelpers.js'));
    if (id === 'planDoc') return origRequire.call(this, path.join(ROOT, 'default/modules/roomPlanner/planDoc.js'));
    if (id === 'planFlag') return {isPlannerShadow: function () { return false; }};
    if (id === 'planUtils') {
        return {
            globalConstructionSiteLimit: () => 100,
            maxConstructionSitesPerRoom: () => 5,
            countGlobalConstructionSites: () => 0,
            countRoomConstructionSites: (name) => (Game.rooms[name] ? Game.rooms[name].constructionSites.length : 0),
            countRoomConstructionSitesOfType: () => 0,
            globalConstructionSiteBudget: () => 100,
            roomConstructionSiteBudget: () => 5,
            canPlaceConstructionSite: () => true,
            tryCreateConstructionSite: (pos, type) => { placed.push(type); return OK; },
            invalidateRoomConstructionSiteCache: () => {},
        };
    }
    return path.isAbsolute(id) || id.startsWith('.') ? origRequire.apply(this, arguments) : {};
};

Object.assign(global, {
    OK: 0, ERR_FULL: -8, ERR_INVALID_TARGET: -10, ERR_RCL_NOT_ENOUGH: -14,
    WORK: 'work', CARRY: 'carry', MOVE: 'move', RESOURCE_ENERGY: 'energy',
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension', STRUCTURE_CONTAINER: 'container',
    STRUCTURE_ROAD: 'road', STRUCTURE_LINK: 'link', STRUCTURE_TOWER: 'tower', STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_WALL: 'constructedWall', STRUCTURE_STORAGE: 'storage', STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_LAB: 'lab', STRUCTURE_FACTORY: 'factory', STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_EXTRACTOR: 'extractor', SPAWN_ENERGY_CAPACITY: 300,
    CONTROLLER_STRUCTURES: {extension: {0: 0, 1: 0, 2: 5, 3: 10, 4: 20}},
    Memory: {rooms: {}},
    Game: {time: 8644300, rooms: {}},
});
global._ = {some: (l, f) => !!(l && l.some(f))};

const bh = require(path.join(ROOT, 'default/modules/bodies/bodyHelpers.js'));
const budget = require(path.join(ROOT, 'default/modules/roomPlanner/planSiteBudget.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    } else {
        console.log('ok   ' + msg);
    }
}

function drone(name, work) {
    return {name, spawning: false, memory: {role: 'drone'}, getActiveBodyparts: (t) => (t === 'work' ? work : 1)};
}
function site(type, progress, x, y) {
    return {
        id: type + x + y, my: true, structureType: type, progress, progressTotal: 5000, pos: {x, y},
        remove() { removed.push(this.id); return OK; },
    };
}
function e43s9(opts) {
    const o = opts || {};
    const mem = Memory.rooms.E43S9 = Memory.rooms.E43S9 || {};
    const room = {
        name: 'E43S9',
        memory: mem,
        controller: {my: true, level: o.level || 2},
        storage: o.storage,
        spawns: o.noSpawn ? [] : [{name: 'Spawn1'}],
        sources: [{id: 's1'}, {id: 's2'}],
        myCreeps: o.creeps || [drone('dro1705', 1), drone('dro1619', 1)],
        constructionSites: o.sites || [
            site('extension', 1034, 10, 39), site('container', 529, 11, 20),
            site('container', 0, 9, 28), site('container', 0, 10, 6),
        ],
    };
    Game.rooms.E43S9 = room;
    return room;
}
function tick() { Game.time++; }

// 1. The live E43S9 state is bootstrapping.
let room = e43s9();
assert(bh.roomBootstrapping(room) === true, 'E43S9 live state (2 WORK, 2 sources) is bootstrapping');
assert(room.memory.bootstrap === Game.time, 'room.memory.bootstrap stamps the enter tick');
assert(bh.roomMissingUpgradePad(room) === false, 'missing controller pad is not critical while bootstrapping');
assert(bh.bootstrapDefersStructure(room, 'container') === true, 'container deferred');
assert(bh.bootstrapDefersStructure(room, 'road') === true, 'road deferred');
assert(bh.bootstrapDefersStructure(room, 'extension') === false, 'extension still built');
assert(bh.bootstrapDefersStructure(room, 'spawn') === false, 'spawn still built');
assert(bh.bootstrapDefersStructure(room, 'tower') === false, 'tower still built');

// 2. Placement: container denied with BOOTSTRAP_GATE, extension placed.
placed.length = 0;
let res = budget.tryPlace(room, 'controller', {x: 11, y: 21}, 'container');
assert(!res.ok && res.code === 'BOOTSTRAP_GATE', 'controller container placement gated: ' + res.code);
res = budget.tryPlace(room, 'sources', {x: 9, y: 28}, 'container');
assert(!res.ok && res.code === 'BOOTSTRAP_GATE', 'source container placement gated');
res = budget.tryPlace(room, 'roads', {x: 5, y: 5}, 'road');
assert(!res.ok && res.code === 'BOOTSTRAP_GATE', 'road placement gated');
assert(placed.length === 0, 'no container/road createConstructionSite call');
res = budget.tryPlace(room, 'extensions', {x: 3, y: 39}, 'extension');
assert(res.ok && placed[0] === 'extension', 'extension placement still allowed');

// 3. Full room (5 sites): an extension frees a zero-progress container site.
tick();
removed.length = 0;
room = e43s9({sites: [
    site('extension', 1034, 10, 39), site('container', 529, 11, 20), site('container', 0, 9, 28),
    site('container', 0, 10, 6), site('extension', 0, 2, 39),
]});
budget.tryPlace(room, 'extensions', {x: 4, y: 40}, 'extension');
assert(removed.length === 1 && removed[0] !== 'container52911' && removed[0].indexOf('container') === 0,
    'full room frees one zero-progress container site (kept the 529 one): ' + removed.join(','));

// 4. Hysteresis: stays on until the full drain line (10 WORK), then clears.
tick();
room = e43s9({creeps: [drone('a', 3), drone('b', 3), drone('c', 2)]});
assert(bh.roomBootstrapping(room) === true, '8 WORK after entering stays bootstrapping');
tick();
room = e43s9({creeps: [drone('a', 5), drone('b', 5)]});
assert(bh.roomBootstrapping(room) === false, '10 WORK leaves bootstrap');
assert(room.memory.bootstrap === undefined, 'room.memory.bootstrap cleared');
tick();
room = e43s9({creeps: [drone('a', 3), drone('b', 3)]});
assert(bh.roomBootstrapping(room) === false, '6 WORK after leaving does not re-enter (half line is 5)');
tick();
room = e43s9({creeps: [drone('a', 2), drone('b', 2)]});
assert(bh.roomBootstrapping(room) === true, '4 WORK (die-off) re-enters bootstrap');
tick();
const military = drone('lsq', 0);
military.memory.military = true;
military.getActiveBodyparts = () => 20;
room = e43s9({creeps: [drone('a', 1), military]});
assert(bh.roomBootstrapping(room) === true, 'military creeps do not count as workforce');

// 5. Scope: no spawn always bootstraps; RCL4 / own storage never does.
tick();
delete Memory.rooms.E43S9.bootstrap;
room = e43s9({noSpawn: true, level: 1, creeps: [drone('a', 10), drone('b', 10)]});
assert(bh.roomBootstrapping(room) === true, 'no spawn = bootstrapping regardless of WORK');
tick();
room = e43s9({level: 4, creeps: []});
assert(bh.roomBootstrapping(room) === false, 'RCL4 room is out of scope');
tick();
room = e43s9({level: 3, storage: {my: true}, creeps: []});
assert(bh.roomBootstrapping(room) === false, 'own storage is out of scope');
assert(bh.roomBootstrapping({controller: {my: false, level: 0}, memory: {}}) === false, 'unowned room is out of scope');

// 6. Wiring: every consumer goes through the one rule.
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
const creepSrc = read('default/prototypes/prototype.creep.js');
const bucket = creepSrc.slice(creepSrc.indexOf('function collectConstructionBuckets'), creepSrc.indexOf('return {byType, misc, roads, barriers};'));
assert(/bootstrapDefersStructure\(room, s\.structureType\)\) continue;/.test(bucket), 'builder site buckets skip deferred types');
const droneSrc = read('default/roles/role.drone.js');
const flags = droneSrc.slice(droneSrc.indexOf('function droneRoomFlags'), droneSrc.indexOf('const harvestSitters = assignHarvestSitters(room);'));
assert(/bootstrapDefersStructure\(room, t\)\) continue;/.test(flags), 'drone hasBuilderWork ignores deferred sites');
const remoteSrc = read('default/modules/spawning/spawnRemote.js');
const queue = remoteSrc.slice(remoteSrc.indexOf('function remoteCreepQueue'));
assert(queue.indexOf('roomBootstrapping(room)') > 0
    && queue.indexOf('dropRemoteFromColony') < queue.indexOf('assignNeighborRemotes(room)')
    && /if \(!bootstrap\) assignNeighborRemotes\(room\);/.test(queue), 'remote queue drops paper remotes and skips neighbor claims');
const ready = remoteSrc.slice(remoteSrc.indexOf('function roomReadyForRemotes'), remoteSrc.indexOf('function roomExitValues'));
assert(/roomBootstrapping\(room\)\) return false;/.test(ready), 'roomReadyForRemotes is false while bootstrapping');
const rmSrc = read('default/modules/spawning/remoteMining.js');
const hard = rmSrc.slice(rmSrc.indexOf('function colonyRemoteHardBlocked'), rmSrc.indexOf('function colonyHasSpareRemoteCapacity'));
assert(/roomBootstrapping\(room\)\) return true;/.test(hard), 'shared exits go to a staffed neighbor');

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exit(1);
}
console.log('new-claim-bootstrap-harness: all checks passed');
