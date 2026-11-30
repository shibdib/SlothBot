/*
 * Nuke blast targets and rampart pressure. Does not need the Screeps VM.
 * Run: node test/rampart-pressure-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const breachFile = path.join(ROOT, 'default/modules/module.breachEvac.js');
const realRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'module.breachEvac') return realRequire.call(this, breachFile);
    return realRequire.apply(this, arguments);
};

global.Game = {time: 1000};
global.SAFE_RAMPART_HITS = 10000;
global.STRUCTURE_RAMPART = 'rampart';
global.ROOM_HEAP = {};
global.roomHeap = function (roomName) {
    return global.ROOM_HEAP[roomName] || (global.ROOM_HEAP[roomName] = {});
};

const flow = require(path.join(ROOT, 'default/modules/spawning/spawnFlow.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function pos(x, y) {
    return {
        x, y,
        getRangeTo(other) {
            const p = other && other.pos ? other.pos : other;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        }
    };
}

function nuke(x, y, land) {
    return {pos: pos(x, y), timeToLand: land == null ? 0 : land};
}

function rampart(id, x, y, hits) {
    return {id, hits, hitsMax: 300000000, structureType: 'rampart', pos: pos(x, y)};
}

global.Game.time = 1000;
const bare = {memory: {}, controller: {level: 8, my: true}, level: 8};
flow.clearNukeRepair(bare);
assert(flow.nukeHitsAt(bare, pos(10, 10), 0) === 0, 'no nuke means no blast target');

const one = {
    memory: {nuke: 0},
    controller: {level: 8, my: true},
    _spawnEnergyState: 2,
    _usableEnergyTick: 1000,
    _usableEnergyState: 2
};
flow.noteNukeRepair(one, [nuke(10, 10, 0)]);
assert(flow.nukeHitsAt(one, pos(10, 10), 0) === 10000000, 'impact tile is 10M');
assert(flow.nukeHitsAt(one, pos(12, 12), 0) === 5000000, 'range 2 is 5M');
assert(flow.nukeHitsAt(one, pos(13, 10), 0) === 0, 'range 3 is outside the blast');

global.Game.time = 1001;
const stacked = {memory: {nuke: 0}};
flow.noteNukeRepair(stacked, [nuke(10, 10, 0), nuke(10, 10, 0)]);
assert(flow.nukeHitsAt(stacked, pos(10, 10), 0) === 20100000, 'two impacts add 100k over 20M');
assert(flow.nukeHitsAt(stacked, pos(10, 10), 30000000) === 20300000, 'stacked margin uses 1% of current hits when that is larger');
assert(flow.nukeHitsAt(stacked, pos(10, 12), 0) === 10100000, 'two splashes add the same stacked margin');

global.Game.time = 1002;
const later = {memory: {nuke: 1000}};
flow.noteNukeRepair(later, [nuke(5, 5, 1000)]);
assert(flow.nukeHitsAt(later, pos(5, 5), 0) === 10003000, 'decay until impact is added on top of 10M');

global.Game.time = 1006;
const staggered = {memory: {nuke: 1000}};
flow.noteNukeRepair(staggered, [nuke(10, 10, 1000), nuke(10, 10, 5000)]);
assert(staggered._nukeEta === 1000, 'waller timing follows the sooner nuke');
assert(flow.nukeHitsAt(staggered, pos(10, 10), 0) === 20115000, 'stacked hits include decay until the later nuke');

global.Game.time = 1003;
const roomCap = {
    name: 'E1N1',
    memory: {nuke: 5000},
    controller: {my: true, level: 8, safeMode: 0},
    level: 8,
    barriers: {length: 10},
    ramparts: [rampart('a', 8, 8, 1000000)],
    _spawnEnergyState: 2,
    _usableEnergyTick: 1003,
    _usableEnergyState: 2,
    _stockEnergyTick: 1003,
    _stockEnergy: 200000,
    _rawEnergyTick: 1003,
    _rawEnergy: 200000,
    _barrierReserveTick: 1003,
    _barrierReserve: 180000
};
flow.noteNukeRepair(roomCap, [nuke(8, 8, 5000)]);
assert(flow.barrierHitsTarget(roomCap, false) === 10000000, 'the room-wide cap is the 10M RCL8 baseline');
assert(flow.barrierHitsFor(roomCap, false, pos(8, 8), 1000000) === 10015000, 'the blast tile rises above the room cap');
assert(flow.barrierHitsFor(roomCap, false, pos(20, 20), 1000000) === 10000000, 'a tile outside the blast keeps the 10M room cap');

const statusRoom = {
    memory: {nuke: 8000},
    ramparts: [
        rampart('short', 8, 8, 1000000),
        rampart('safe', 30, 30, 1000)
    ]
};
global.Game.time = 1004;
flow.noteNukeRepair(statusRoom, [nuke(8, 8, 8000)]);
const status = flow.nukeDefenseStatus(statusRoom);
assert(status.short === 1 && status.eta === 8000, 'only the blast rampart counts as short');
assert(flow.wallerNukePlan(0, 8000, 2) === null, 'no short tiles means no extra wallers');
assert(flow.wallerNukePlan(1, 40000, 2) === null, 'a nuke past 30k ticks does not hire wallers yet');
const mid = flow.wallerNukePlan(status.short, status.eta, 2);
assert(mid && mid.count === 2 && mid.band === 'soon', 'inside 10k ticks a stocked room wants two wallers soon');
const hungry = flow.wallerNukePlan(3, 2000, 0);
assert(hungry && hungry.count === 1, 'a hungry room still gets one waller');
const close = flow.wallerNukePlan(4, 2000, 2);
assert(close && close.count === 3 && close.band === 'soon', 'inside 5k ticks a stocked room wants three');
const midBand = flow.wallerNukePlan(2, 20000, 2);
assert(midBand && midBand.count === 2 && midBand.band === 'mid', 'between 10k and 30k the spawn priority is the middle band');

const picked = flow.widestNukeGap(statusRoom, statusRoom.ramparts);
assert(picked && picked.id === 'short', 'the waller is pointed at the larger shortfall');

function towerAt(x, y) {
    return {pos: pos(x, y), isActive() { return true; }};
}

const quiet = rampart('quiet', 20, 20, 200000);
const dug = rampart('dug', 22, 22, 200000);
const weak = rampart('weak', 40, 40, 200000);
const paper = rampart('paper', 21, 21, 4000);
const pressured = {
    name: 'E2N2',
    memory: {_rp: {dug: [80000, 1004, 0]}},
    towers: [towerAt(20, 20)],
    exitTiles: [pos(48, 40)]
};
assert(flow.pressureAdjustedHits(pressured, quiet) === 200000, 'a quiet rampart keeps its hits');
assert(flow.pressureAdjustedHits(pressured, dug) === 120000, 'damage under the cap makes the dug rampart look thinner');
const weakScore = flow.pressureAdjustedHits(pressured, weak);
assert(weakScore < 200000, 'weak tower coverage lowers the repair score');
assert(flow.tileNearExit(pressured, pos(46, 40)), 'a tile next to an exit counts');
assert(!flow.tileNearExit(pressured, pos(20, 20)), 'the bunker center is not an exit tile');
const exitRamp = rampart('exit', 46, 40, 200000);
const exitScore = flow.pressureAdjustedHits(pressured, exitRamp);
assert(exitScore <= weakScore - 25000 || exitScore < 200000 - 25000, 'an exit tile is boosted on top of coverage');
assert(flow.pressureAdjustedHits(pressured, paper) === 4000, 'a rampart under the safe floor ignores the bonuses');
assert(flow.lowestAdjusted(pressured, [quiet, dug, paper]).id === 'paper', 'paper hits still beat a dug thick rampart');
assert(flow.lowestAdjusted(pressured, [quiet, dug]).id === 'dug', 'among safe ramparts the dug one is first');

const pressureRoom = {
    name: 'E3N3',
    memory: {},
    hostileCreeps: [{id: 'bad'}],
    ramparts: [rampart('wall', 15, 15, 200000), rampart('other', 16, 16, 3000000)]
};
global.Game.time = 2000;
assert(flow.noteRampartPressure(pressureRoom).length === 0, 'the first sample only stores hits');
pressureRoom.ramparts[0].hits = 140000;
global.Game.time = 2010;
const crossed = flow.noteRampartPressure(pressureRoom);
assert(crossed.length === 1 && crossed[0].id === 'wall', 'losing more than 50k queues that rampart');
assert(pressureRoom.memory._rp.wall[0] === 60000, 'the lost hits are stored on the rampart');
pressureRoom.ramparts[0].hits = 135000;
global.Game.time = 2020;
assert(flow.noteRampartPressure(pressureRoom).length === 1, 'an unplaced rampart is queued again so the site can retry');
pressureRoom.ramparts[1].hits = 2999700;
global.Game.time = 2030;
assert(flow.noteRampartPressure(pressureRoom).length === 0, 'a 300 hit decay drop is ignored');
pressureRoom.ramparts[1].hits = 500000;
global.Game.time = 2040;
assert(flow.noteRampartPressure(pressureRoom).length === 0, 'a million-hit drop is treated as a nuke, not a dig');
assert(!pressureRoom.memory._rp.other, 'the nuke-sized drop is not stored');
flow.markPressurePlaced(pressureRoom, 'wall');
global.Game.time = 2050;
pressureRoom.ramparts[0].hits = 100000;
assert(flow.noteRampartPressure(pressureRoom).length === 0, 'a placed rampart is not queued again');

pressureRoom.hostileCreeps = [];
global.Game.time = 2060;
flow.noteRampartPressure(pressureRoom);
assert(!global.roomHeap('E3N3')._rpHits, 'the hit snapshot is dropped when the hostiles leave');

pressureRoom.hostileCreeps = [{id: 'bad'}];
global.Game.time = 2070;
flow.noteRampartPressure(pressureRoom);
assert(global.roomHeap('E3N3')._rpHits, 'hostiles store a fresh baseline');
const heldHits = global.roomHeap('E3N3')._rpHits.wall;
pressureRoom.hostileCreeps = [];
pressureRoom.ramparts[0].hits = heldHits - 5000;
global.Game.time = 2080;
assert(flow.noteRampartPressure(pressureRoom, 3).length === 0, 'decay does not record a dig');
assert(global.roomHeap('E3N3')._rpHits, 'a decaying threat keeps the hit snapshot');
assert(global.roomHeap('E3N3')._rpHits.wall === pressureRoom.ramparts[0].hits, 'the baseline follows decay instead of storing it');
global.Game.time = 2090;
flow.noteRampartPressure(pressureRoom, 0);
assert(!global.roomHeap('E3N3')._rpHits, 'the snapshot drops once the threat line is 0');

const anchor = {x: 30, y: 20};
const direct = flow.innerRampartTile(10, 20, anchor.x, anchor.y, function () { return false; });
assert(direct && direct.x === 11 && direct.y === 20, 'the inner tile steps toward storage');
const around = flow.innerRampartTile(10, 20, anchor.x, anchor.y, function (x, y) { return x === 11 && y === 20; });
assert(around && around.x === 11 && around.y !== 20, 'a blocked step uses the next inward tile');
const edge = flow.innerRampartTile(1, 25, 25, 25, function () { return false; });
assert(edge && edge.x >= 1 && edge.x <= 48, 'the inner tile is not on the room edge');
assert(flow.innerRampartTile(25, 25, 25, 25, function () { return false; }) === null, 'a rampart on the anchor has no inner step');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('rampart pressure harness ok');
