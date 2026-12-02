/*
 * An idling creep must wake when danger shows up: an armed hostile, a live
 * source keeper, or damage taken since the idle began. Idle must still
 * engage in a quiet room.
 * Run: node test/idle-wake-harness.js
 */

'use strict';

require('./screeps-resolve');

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const STUB_IDS = ['pathTow', 'module.lowPower', 'pathUtils', 'pathTraffic', 'pathFormation',
    'pathMatrix', 'remoteMining', 'spawnFlow', 'bodySiegeBoosts', 'spawnHub'];

function noopModule() {
    return new Proxy({}, {get: (t, k) => (k in t ? t[k] : () => undefined)});
}

const stubs = {};
STUB_IDS.forEach(id => { stubs[id] = noopModule(); });
stubs.pathTraffic.findYieldDirection = function () { return 0; };
stubs.pathTraffic.markMoveBlocked = function () {};
stubs.idleReuse = {
    noteIdle: function () {},
    expireIdle: function () {},
    clearIdle: function () {},
    noteRecycling: function () {},
};
stubs.siegeSquad = {
    squadOwnsBody: function () { return false; },
    boostsPending: function () { return false; },
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.OK = 0;
global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.MOVE = 'move';
global.CARRY = 'carry';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'rangedAttack';
global.CLAIM = 'claim';
global.HEAL = 'heal';
global.Game = {time: 1000, rooms: {}};
global.MY_ROOMS = [];
global.log = {d() {}, e() {}, w() {}};
global.INTEL = {};
global.ICONS = {wait23: 'w', wait21: 'w', wait19: 'w', wait17: 'w', wait13: 'w', wait11: 'w', wait7: 'w', wait10: 'w', wait3: 'w', wait1: 'w'};
global._ = {sample: function (arr) { return arr[0]; }};
global.Creep = function Creep() {};
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};

const heaps = {};
global.creepHeap = function (name) {
    if (!heaps[name]) heaps[name] = {};
    return heaps[name];
};

require(path.join(ROOT, 'default/prototypes/prototype.creep.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeCreep(name, role, roomName) {
    const creep = new Creep();
    creep.name = name;
    creep.memory = {role: role, onContainer: 1};
    creep.ticksToLive = 1000;
    creep.className = undefined;
    creep.hits = 100;
    creep.hitsMax = 100;
    creep.body = [{type: MOVE, hits: 100}];
    creep.hasActiveBodyparts = function (part) { return part === MOVE; };
    creep.pos = {
        x: 12, y: 10, roomName: roomName,
        isExit: function () { return false; },
        getRangeTo: function () { return 2; },
        lookForNearby: function () { return []; },
        checkForRampart: function () { return false; },
        checkForRoad: function () { return false; },
        checkForContainer: function () { return false; },
    };
    creep.room = {
        name: roomName,
        hostileCreeps: [],
        creeps: [],
        controller: {my: false},
        sources: [],
    };
    creep.say = function () {};
    creep.parkOffBunkerTraffic = function () { return false; };
    creep.move = function () {};
    return creep;
}

function sleep(creep, now, ticks) {
    const heap = creepHeap(creep.name);
    Game.time = now;
    heap.idle = now + ticks;
    heap.idleSet = true;
    heap.idleHits = creep.hits;
}

const START = 5000;
const OFFSETS = [1, 2, 3, 7, 13, 25, 50, 99, 150, 298, 299];
const ROLES = ['remoteHarvester', 'SKAttacker'];
let serial = 0;

// Armed hostile at t+k: idle reads truthy before, and the role runs (idle 0)
// on the injection tick.
for (let r = 0; r < ROLES.length; r++) {
    for (let i = 0; i < OFFSETS.length; i++) {
        const k = OFFSETS[i];
        const creep = makeCreep('hostile' + (serial++), ROLES[r], 'E24N14');
        sleep(creep, START, 300);
        Game.time = START + k - 1;
        assert(creep.idle === START + 300,
            ROLES[r] + ' keeps idling in a quiet room at k=' + k + ', got ' + creep.idle);
        Game.time = START + k;
        creep.room.hostileCreeps = [{
            owner: {username: 'Invader'},
            hasActiveBodyparts: function () { return true; },
        }];
        assert(creep.idle === 0, ROLES[r] + ' wakes when an armed hostile appears at k=' + k);
    }
}

// Live keeper that is only in room.creeps (not hostileCreeps) wakes too.
for (let r = 0; r < ROLES.length; r++) {
    for (let i = 0; i < OFFSETS.length; i++) {
        const k = OFFSETS[i];
        const creep = makeCreep('keeper' + (serial++), ROLES[r], 'E24N14');
        sleep(creep, START, 300);
        Game.time = START + k - 1;
        assert(creep.idle === START + 300, ROLES[r] + ' idles before the keeper spawns, k=' + k);
        Game.time = START + k;
        creep.room.creeps = [{owner: {username: 'Source Keeper'}}];
        assert(creep.idle === 0, ROLES[r] + ' wakes on a live source keeper at k=' + k);
    }
}

// Hits drop since the idle began wakes the role, with no hostile visible.
for (let r = 0; r < ROLES.length; r++) {
    const creep = makeCreep('hit' + (serial++), ROLES[r], 'E24N14');
    Game.time = START;
    creep.idleFor(300);
    creepHeap(creep.name).idleSet = true;
    assert(creepHeap(creep.name).idleHits === 100, ROLES[r] + ' idleFor records the start hits');
    Game.time = START + 1;
    assert(creep.idle === START + 300, ROLES[r] + ' idles at full hits');
    Game.time = START + 2;
    creep.hits = 60;
    assert(creep.idle === 0, ROLES[r] + ' wakes once hits drop below the idle-start hits');
}

// Quiet room, no damage: the idle stays engaged for the whole timer.
const quiet = makeCreep('quiet' + (serial++), 'remoteHarvester', 'E24N14');
sleep(quiet, START, 300);
for (let k = 1; k < 300; k += 37) {
    Game.time = START + k;
    assert(quiet.idle === START + 300, 'a quiet undamaged creep keeps idling at k=' + k);
}

// A room object with no creep list must not throw.
const bare = makeCreep('bare' + (serial++), 'remoteHarvester', 'E24N14');
delete bare.room.creeps;
sleep(bare, START, 300);
Game.time = START + 1;
let threw = false;
try {
    bare.idle;
} catch (e) {
    threw = true;
}
assert(!threw, 'a room without a creep list does not throw in the idle read');

// trySkIdle maxTicks cap and spook precedence.
const skThreat = require(path.join(ROOT, 'default/modules/skThreat.js'));
{
    skThreat.reset();
    Game.time = 41000;
    const plainRoom = {name: 'E24N14', memory: {}, hostileCreeps: [], creeps: [], sources: [], myCreeps: [], keeperLairs: []};
    const src = {id: 'regen-src', ticksToRegeneration: 300};

    const capped = makeCreep('cap' + (serial++), 'remoteHauler', 'E24N14');
    capped.room = plainRoom;
    capped.idleFor = function (n) { this.idleTicks = n; return true; };
    assert(skThreat.trySkIdle(capped, src, 8) === true, 'trySkIdle with maxTicks 8 idles on a long regen');
    assert(capped.idleTicks <= 8 && capped.idleTicks === 8, 'trySkIdle with maxTicks 8 caps the idle at 8, got ' + capped.idleTicks);

    const uncapped = makeCreep('nocap' + (serial++), 'remoteHarvester', 'E24N14');
    uncapped.room = plainRoom;
    uncapped.idleFor = function (n) { this.idleTicks = n; return true; };
    assert(skThreat.trySkIdle(uncapped, src) === true, 'trySkIdle without maxTicks idles');
    assert(uncapped.idleTicks === 300, 'trySkIdle without maxTicks keeps the regen bound, got ' + uncapped.idleTicks);

    skThreat.reset();
    Game.time = 41001;
    const lair = {
        id: 'L-spook',
        ticksToSpawn: 20,
        pos: {
            x: 10, y: 10,
            inRangeTo(pos, max) { return Math.max(Math.abs(this.x - pos.x), Math.abs(this.y - pos.y)) <= max; },
        },
    };
    const skRoom = {
        name: 'E24N16',
        memory: {sk: true},
        hostileCreeps: [],
        creeps: [],
        sources: [],
        keeperLairs: [lair],
        myCreeps: [{id: 'g-spook', memory: {role: 'SKAttacker', destination: 'E24N16', arrived: true}, pos: {x: 10, y: 11}}],
    };
    const spookCreep = makeCreep('spook' + (serial++), 'remoteHauler', 'E24N16');
    spookCreep.room = skRoom;
    spookCreep.idleFor = function (n) { this.idleTicks = n; return true; };
    assert(skThreat.trySkIdle(spookCreep, src, 8) === true, 'trySkIdle still idles next to a lair with a guard');
    assert(spookCreep.idleTicks === 6, 'a smaller spook bound (20-13-1=6) still wins over maxTicks, got ' + spookCreep.idleTicks);
}

// sourceSafeTile cache must not hand one origin's tile to another origin.
{
    const stubsPathState = {
        MATRIX_CACHE: Object.create(null),
        ROOM_BASE_MATRIX_CACHE: Object.create(null),
        notePath() {},
    };
    stubs['tools.profiler'] = {registerFN: (fn) => fn, registerClass() {}};
    stubs.pathState = stubsPathState;
    stubs.skThreat = skThreat;
    const pm = require(path.join(ROOT, 'default/modules/pathFinder/pathMatrix.js'));
    skThreat.reset();
    Game.time = 42000;
    Game.map = {getRoomTerrain() { return {get() { return 0; }}; }};
    const safeRoom = {name: 'E24N24', memory: {}, hostileCreeps: [], creeps: [], sources: [], myCreeps: [], keeperLairs: []};
    const ta = pm.sourceSafeTile(safeRoom, {x: 10, y: 10}, undefined);
    const tb = pm.sourceSafeTile(safeRoom, {x: 30, y: 30}, undefined);
    assert(ta && ta.x === 10 && ta.y === 10, 'sourceSafeTile returns the tile for origin A');
    assert(tb && tb.x === 30 && tb.y === 30, 'sourceSafeTile does not reuse origin A tile for origin B');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('idle-wake-harness: PASS');
process.exit(0);
