'use strict';
/**
 * Native prototype wraps stay off until a profile actually starts.
 * enable() + wrap() on a quiet tick must not wrap Creep methods.
 * wrap() while Memory.profiler is set must wrap, and results stay identical.
 *
 * Run: node test/profiler-lazy-wrap-harness.js
 */

const path = require('path');

function stubCtor(name) {
    const Fn = function () {};
    Fn.displayName = name;
    return Fn;
}

global.Game = {
    time: 1000,
    cpu: {getUsed: () => 0},
    rooms: {},
    map: {},
    market: {},
};
global.Memory = {};
global.PathFinder = {CostMatrix: stubCtor('CostMatrix')};
global.RawMemory = {};
global.ConstructionSite = stubCtor('ConstructionSite');
global.Creep = stubCtor('Creep');
global.Deposit = stubCtor('Deposit');
global.Flag = stubCtor('Flag');
global.Mineral = stubCtor('Mineral');
global.Nuke = stubCtor('Nuke');
global.OwnedStructure = stubCtor('OwnedStructure');
global.PowerCreep = stubCtor('PowerCreep');
global.Resource = stubCtor('Resource');
global.Room = stubCtor('Room');
global.Room.Terrain = stubCtor('Terrain');
global.RoomObject = stubCtor('RoomObject');
global.RoomPosition = stubCtor('RoomPosition');
global.RoomVisual = stubCtor('RoomVisual');
global.Ruin = stubCtor('Ruin');
global.Source = stubCtor('Source');
global.Store = stubCtor('Store');
global.Structure = stubCtor('Structure');
global.StructureContainer = stubCtor('StructureContainer');
global.StructureController = stubCtor('StructureController');
global.StructureExtension = stubCtor('StructureExtension');
global.StructureExtractor = stubCtor('StructureExtractor');
global.StructureFactory = stubCtor('StructureFactory');
global.StructureInvaderCore = stubCtor('StructureInvaderCore');
global.StructureKeeperLair = stubCtor('StructureKeeperLair');
global.StructureLab = stubCtor('StructureLab');
global.StructureLink = stubCtor('StructureLink');
global.StructureNuker = stubCtor('StructureNuker');
global.StructureObserver = stubCtor('StructureObserver');
global.StructurePowerBank = stubCtor('StructurePowerBank');
global.StructurePowerSpawn = stubCtor('StructurePowerSpawn');
global.StructurePortal = stubCtor('StructurePortal');
global.StructureRampart = stubCtor('StructureRampart');
global.StructureRoad = stubCtor('StructureRoad');
global.StructureSpawn = stubCtor('StructureSpawn');
global.StructureStorage = stubCtor('StructureStorage');
global.StructureTerminal = stubCtor('StructureTerminal');
global.StructureTower = stubCtor('StructureTower');
global.StructureWall = stubCtor('StructureWall');
global.Tombstone = stubCtor('Tombstone');

Creep.prototype.doThing = function (n) { return (n || 0) + 1; };

const profiler = require(path.join(__dirname, '..', 'default', 'misc', 'tools.profiler.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

profiler.enable();
assert(!Creep.prototype.doThing.profilerWrapped, 'enable() does not wrap native prototypes');

profiler.wrap(function () {
    return Creep.prototype.doThing.call({}, 2);
});
assert(!Creep.prototype.doThing.profilerWrapped, 'quiet wrap() does not wrap native prototypes');
assert(typeof Game.profiler === 'object' && Game.profiler.profile, 'Game.profiler is installed');
const firstApi = Game.profiler;
profiler.wrap(function () {});
assert(Game.profiler === firstApi, 'Game.profiler object is reused across quiet ticks');

const quietResult = Creep.prototype.doThing.call({}, 4);
assert(quietResult === 5, 'unwrapped doThing still returns n+1, got ' + quietResult);

Memory.profiler = {enabledTick: Game.time, type: 'profile', disableTick: Game.time + 5};
profiler.wrap(function () {
    return Creep.prototype.doThing.call({}, 8);
});
assert(!!Creep.prototype.doThing.profilerWrapped, 'profiling wrap() hooks native prototypes');

const wrappedResult = Creep.prototype.doThing.call({}, 8);
assert(wrappedResult === 9, 'wrapped doThing still returns n+1, got ' + wrappedResult);

const afterHook = Game.profiler;
profiler.wrap(function () {});
assert(Game.profiler === afterHook, 'Game.profiler object is reused while profiling');

if (failed) {
    console.error('profiler-lazy-wrap-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('profiler-lazy-wrap-harness: all assertions passed');
