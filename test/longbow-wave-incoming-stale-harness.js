'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let failed = 0;
function check(cond, msg) {
    if (cond) console.log('PASS ' + msg);
    else { failed++; console.error('FAIL ' + msg); }
}
require('./screeps-globals');
function RoomPosition(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
function dummyCtor() {}
const noop = function () { return undefined; };
const proxyStub = new Proxy(function () {}, {
    get: function (target, prop) {
        if (prop === 'tickBag') return function () { return {}; };
        if (typeof prop === 'symbol') return undefined;
        return noop;
    },
    apply: function () { return {}; }
});
const _stub = {
    size: function (o) { return o ? Object.keys(o).length : 0; },
    filter: function () { return []; },
    map: function () { return []; },
    any: function () { return false; },
    contains: function () { return false; },
    sum: function () { return 0; },
    find: function () { return undefined; },
    forEach: function (arr, fn) { if (arr && fn) arr.forEach(fn); }
};
function makeSandbox(Game, Memory, requireStub, extra) {
    const sandbox = {
        console: {log: function () {}, error: function () {}, warn: function () {}},
        Game: Game,
        Memory: Memory,
        require: requireStub,
        _: _stub,
        log: {a: noop, e: noop, d: noop, w: noop, i: noop},
        INTEL: {},
        MY_ROOMS: [],
        MY_USERNAME: 'me',
        COMBAT_ROLES: ['longbowSquad', 'longbow', 'quad', 'rush', 'melee', 'ranged', 'healer', 'tank', 'kiter', 'siege'],
        ERR_NO_PATH: -2,
        ERR_INVALID_TARGET: -7,
        ERR_NOT_FOUND: -5,
        OK: 0,
        RoomPosition: RoomPosition,
        PathFinder: {search: function () { return {path: [], incomplete: false}; }},
        RoomVisual: dummyCtor,
        Creep: dummyCtor,
        PowerCreep: dummyCtor,
        Room: dummyCtor,
        Structure: dummyCtor,
        OwnedStructure: dummyCtor,
        ConstructionSite: dummyCtor,
        Source: dummyCtor,
        Mineral: dummyCtor,
        Flag: dummyCtor,
        Nuke: dummyCtor,
        Tombstone: dummyCtor,
        Ruin: dummyCtor,
        StructureSpawn: dummyCtor,
        StructureTower: dummyCtor,
        StructureExtension: dummyCtor,
        StructureRoad: dummyCtor,
        StructureWall: dummyCtor,
        StructureRampart: dummyCtor,
        StructureController: dummyCtor,
        StructureStorage: dummyCtor,
        StructureTerminal: dummyCtor,
        StructureLab: dummyCtor,
        StructureExtractor: dummyCtor,
        StructureObserver: dummyCtor,
        StructurePowerSpawn: dummyCtor,
        StructureLink: dummyCtor,
        StructureFactory: dummyCtor,
        StructureNuker: dummyCtor
    };
    if (extra) Object.assign(sandbox, extra);
    sandbox.global = sandbox;
    return sandbox;
}
function loadFile(filePath, sandbox) {
    const code = fs.readFileSync(filePath, 'utf8');
    const mod = {exports: {}};
    sandbox.module = mod;
    sandbox.exports = mod.exports;
    vm.runInNewContext(code, sandbox, {filename: filePath});
    return mod;
}
function testPrototype() {
    const Game = {
        time: 10000, creeps: {}, rooms: {},
        map: {
            getRoomLinearDistance: function (a, b) { return a === b ? 0 : 1; },
            findRoute: function (a, b) { return a === b ? [] : [{room: a}, {room: b}]; }
        },
        getObjectById: function () { return null; },
        cpu: {getUsed: function () { return 0; }}
    };
    const Memory = {creeps: {}, rooms: {}};
    function Creep() {}
    const sandbox = makeSandbox(Game, Memory, function () { return proxyStub; }, {Creep: Creep});
    loadFile(path.join(__dirname, '..', 'default', 'prototypes', 'prototype.creep.js'), sandbox);
    check(typeof Creep.prototype.waveStillIncoming === 'function', 'prototype.waveStillIncoming loaded');
    if (typeof Creep.prototype.waveStillIncoming !== 'function') return;
    function makeCreep(id, roomName, misc) {
        const c = Object.create(Creep.prototype);
        c.id = id; c.name = id; c.my = true;
        c.room = {name: roomName};
        c.memory = {role: 'longbowSquad', destination: 'W2N2', operation: 'siege', misc: misc};
        c.spawning = false; c.ticksToLive = 1000;
        return c;
    }
    const leader = makeCreep('leader', 'W1N1', {waitFor: 2, formColony: 'W1N1'});
    Game.creeps = {leader: leader};
    const mate = makeCreep('mate', 'W0N0', {waitFor: 2, formColony: 'W1N1', formWalkTick: Game.time - 1000, formWalkDist: 1});
    Game.creeps.mate = mate;
    check(leader.waveStillIncoming(true) === false, 'waveStillIncoming ignores stale out-of-room mate');
    mate.memory.misc.formWalkTick = Game.time;
    check(leader.waveStillIncoming(true) === true, 'waveStillIncoming counts fresh out-of-room mate');
    delete mate.memory.misc.formWalkTick;
    check(leader.waveStillIncoming(true) === true, 'waveStillIncoming counts newly seen unstamped mate');
    Game.time += 201;
    check(leader.waveStillIncoming(true) === false, 'waveStillIncoming expires unstamped mate after the window');
    mate.spawning = true;
    check(leader.waveStillIncoming(true) === true, 'waveStillIncoming counts spawning mate');
    mate.spawning = false;
    mate.memory.misc.formWalkTick = Game.time;
    mate.memory.recycleAsk = true;
    check(leader.waveStillIncoming(true) === false, 'waveStillIncoming ignores recycleAsk mate');
    delete mate.memory.recycleAsk;
    mate.memory.misc.formWalkTick = Game.time - 1000;
    mate.memory.boosts = {requestedBoosts: {XZH2O: {amount: 30}}, labs: {}};
    check(leader.waveStillIncoming(true) === true, 'waveStillIncoming counts boost-pending mate with stale progress');
    delete mate.memory.boosts;
    mate.memory.neededBoosts = {moveBoost: 'XZHO2', moveFactor: 4};
    check(leader.waveStillIncoming(true) === true, 'waveStillIncoming counts lab-waiting mate with stale progress');
    delete mate.memory.neededBoosts;
    mate.memory.hasBoosted = ['XZH2O'];
    check(leader.waveStillIncoming(true) === true, 'waveStillIncoming counts boosted mate with stale progress');
}
function testRole() {
    const Game = {
        time: 20000, creeps: {}, rooms: {},
        map: {
            getRoomLinearDistance: function (a, b) { return a === b ? 0 : 2; },
            findRoute: function (a, b) { return [{room: a}, {room: b}]; }
        },
        getObjectById: function () { return null; },
        cpu: {getUsed: function () { return 0; }}
    };
    const Memory = {creeps: {}, rooms: {}};
    const stubs = {
        'module.pathFinder': {
            QUAD_FOLLOWER_OFFSETS: [], followerOffsets: function () { return []; },
            formationRange: function () { return 0; }, exitDirectionTo: function () { return 0; },
            posAfterMove: function () { return null; }, offsetPos: function () { return null; },
            wouldEnterDest: function () { return false; }, tileBlocked: function () { return false; },
            inlandOffExit: function () { return null; }, onExitTile: function () { return false; },
            minAttackTowerDamage: function () { return 0; }, quadSquare: function () { return null; },
            planPackedRotation: function () { return null; }, massAttackAim: function () { return null; },
            planRevertSteps: function () { return null; }, planPadSteps: function () { return null; }
        },
        'pathTraffic': {isBumperCandidate: function () { return false; }, yieldOccupant: function () { return null; }, vacatePos: function () { return false; }},
        'bodySiegeBoosts': {
            squadCanTankTowerDumps: function () { return false; }, squadSurvivesIncoming: function () { return false; },
            getSiegeTowerDamage: function () { return 0; }, creepDamageAt: function () { return 0; },
            afterRampart: function () { return null; }, unfoldedLostHits: function () { return 0; },
            hostileThreats: function () { return []; }, closeBlocked: function () { return false; }
        },
        'spawnIdleMilitary': {},
        'spawnState': {},
        'militaryBudget': {},
        'pathUtils': {getShibSquadMove: function () { return null; }, clearShibSquadMove: function () {}},
        'pathAttackIntel': {},
        'siegeLog': {},
        'role.longbowSquad.trace': {trackDbg: function () {}},
        'tools.profiler': {registerObject: function () {}, registerClass: function () {}}
    };
    const sandbox = makeSandbox(Game, Memory, function (name) {
        if (name in stubs) return stubs[name];
        return proxyStub;
    });
    const mod = loadFile(path.join(__dirname, '..', 'default', 'roles', 'role.longbowSquad.js'), sandbox);
    const RoleClass = mod.exports.RoleLongbowSquad || mod.exports.default || mod.exports;
    check(typeof RoleClass === 'function', 'role.longbowSquad exports a class');
    if (typeof RoleClass !== 'function') return;
    const role = Object.create(RoleClass.prototype);
    let moveCalls = [];
    function makeWalkCreep() {
        return {
            name: 'walker', room: {name: 'W0N0'},
            memory: {misc: {waitFor: 2, formColony: 'W1N1'}},
            moveTo: function (target) { moveCalls.push(target); return 0; }
        };
    }
    Game.map.findRoute = function (a, b) { return [{room: a}, {room: b}]; };
    Game.map.getRoomLinearDistance = function (a, b) { return a === b ? 0 : 2; };
    moveCalls = [];
    let creep = makeWalkCreep();
    let result = role.walkTowardForming(creep, 'W1N1');
    check(result === true && moveCalls.length === 1 && moveCalls[0].roomName === 'W1N1', 'walkTowardForming travels toward formColony');
    check(creep.memory.misc.formWalkTick === Game.time, 'walkTowardForming stamps fresh progress evidence');
    check(!creep.memory.recycleAsk, 'walkTowardForming does not flag recycleAsk when route exists');
    Game.map.findRoute = function () { return -2; };
    moveCalls = [];
    creep = makeWalkCreep();
    role.walkTowardForming(creep, 'W1N1');
    check(creep.memory.recycleAsk === true, 'walkTowardForming flags recycleAsk when no route to formColony');
    check(moveCalls.length === 0, 'walkTowardForming does not moveTo when no route');
    // Mixed metrics: the first call has no route, so linear distance (3) is used.
    // Then a detour route of 8 hops appears, and the walker advances one room per tick.
    // Without the metric reset, the stale linear baseline reads as a stall.
    Game.map.getRoomLinearDistance = function () { return 3; };
    Game.map.findRoute = null;
    const detour = {
        name: 'detour', room: {name: 'W8N1'},
        memory: {misc: {waitFor: 2, formColony: 'W1N1'}},
        moveTo: function () { return 0; }
    };
    role.walkTowardForming(detour, 'W1N1');
    Game.map.findRoute = function (a) { return new Array(Number(a.charAt(1))).fill({room: a}); };
    Game.time += 1000;
    for (let hops = 8; hops >= 2; hops--) {
        detour.room.name = 'W' + hops + 'N1';
        role.walkTowardForming(detour, 'W1N1');
        Game.time++;
    }
    check(!detour.memory.recycleAsk, 'walkTowardForming does not recycle a detour walker when the metric changes from linear to route');
    role.isSquadCommitted = function () { return false; };
    role.cancelledDestAtHome = function () { return false; };
    role.waveAssembled = function () { return false; };
    role.formingGiveUp = function () { return false; };
    role.creepBoostOpen = function () { return false; };
    let recycleCalls = 0;
    role.recycleForming = function () { recycleCalls++; };
    role.bindWaveHere = function () {};
    Game.map.findRoute = function (a, b) { return [{room: a}, {room: b}]; };
    Game.map.getRoomLinearDistance = function (a, b) { return a === b ? 0 : 1; };
    moveCalls = [];
    creep = {
        name: 'holder', room: {name: 'W0N0'},
        memory: {operation: 'siege', destination: 'W2N2', misc: {waitFor: 2, formColony: 'W1N1'}, recycleAsk: true},
        moveTo: function (target) { moveCalls.push(target); return 0; }
    };
    let held = role.holdForWave(creep);
    check(held === true && recycleCalls === 1, 'holdForWave releases recycleAsk member outside formColony via recycleForming');
    check(moveCalls.length === 0, 'holdForWave does not travel when recycleAsk already set');
    recycleCalls = 0; moveCalls = [];
    creep.memory.recycleAsk = false;
    held = role.holdForWave(creep);
    check(held === true && moveCalls.length === 1 && recycleCalls === 0, 'holdForWave travels toward formColony when outside and not aborted');
}
function testSpawnIdle() {
    const Game = {
        time: 30000, creeps: {}, rooms: {},
        map: {
            findRoute: function (a, b) { return [{room: a}, {room: b}]; },
            getRoomLinearDistance: function (a, b) { return a === b ? 0 : 1; }
        },
        cpu: {getUsed: function () { return 0; }}
    };
    const Memory = {_idleMil: ['idle1']};
    const adaptStub = {
        POOL_CAP: 10, IDLE_HOLD: 1000,
        canPark: function (view) { return view.ttl > 0; },
        pickClaim: function (candidates) { return candidates[0] || null; }
    };
    const stubs = {
        'hcCombatAdapt': adaptStub,
        'militaryBudget': {parkedStep: function () { return {}; }},
        'module.boostLifecycle': {open: function () {}}
    };
    const sandbox = makeSandbox(Game, Memory, function (name) {
        if (name in stubs) return stubs[name];
        return proxyStub;
    });
    const mod = loadFile(path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnIdleMilitary.js'), sandbox);
    const api = mod.exports;
    check(typeof api.claim === 'function' && typeof api.park === 'function', 'spawnIdleMilitary loaded');
    if (typeof api.claim !== 'function') return;
    function makeIdle(name, roomName, ttl) {
        return {
            name: name, my: true,
            memory: {role: 'longbowSquad', idleMil: Game.time, recycleAsk: true, misc: {waitFor: 99}},
            room: {name: roomName}, spawning: false, ticksToLive: ttl,
            body: [{type: 'move', hits: 10}], pos: {x: 25, y: 25},
            ungroupFromSquad: function () {}, clearBoostLabs: function () {}
        };
    }
    const queued = {role: 'longbowSquad', military: true, operation: 'siege', destination: 'W2N2', misc: {waitFor: 2}};
    Game.map.findRoute = function (a, b) { return [{room: a}, {room: b}]; };
    Game.map.getRoomLinearDistance = function (a, b) { return a === b ? 0 : 1; };
    Memory._idleMil = ['idle1']; Game.creeps = {};
    let idle = makeIdle('idle1', 'W0N0', 1000);
    Game.creeps.idle1 = idle;
    let claimed = api.claim({name: 'W1N1'}, queued, idle.body);
    check(claimed === idle, 'spawnIdleMilitary.claim picks idle body with route to form room');
    check(!idle.memory.recycleAsk, 'assignClaim clears stale recycleAsk on claimed body');
    check(idle.memory.misc && idle.memory.misc.formColony === 'W1N1', 'assignClaim sets formColony on claimed body');
    check(idle.memory.misc && idle.memory.misc.formWalkTick === Game.time, 'assignClaim stamps fresh formWalkTick at claim time');
    check(idle.memory.colony === 'W1N1', 'assignClaim sets colony to form room');
    Memory._idleMil = ['idle2']; Game.creeps = {};
    idle = makeIdle('idle2', 'W0N0', 1000);
    Game.creeps.idle2 = idle;
    Game.map.findRoute = function () { return -2; };
    claimed = api.claim({name: 'W1N1'}, queued, idle.body);
    check(claimed === null, 'claim does not pick body with no route to form room');
    Memory._idleMil = ['idle3']; Game.creeps = {};
    idle = makeIdle('idle3', 'W0N0', 10);
    Game.creeps.idle3 = idle;
    Game.map.findRoute = function (a, b) { return [{room: a}, {room: b}]; };
    Game.map.getRoomLinearDistance = function (a, b) { return a === b ? 0 : 3; };
    claimed = api.claim({name: 'W1N1'}, queued, idle.body);
    check(claimed === null, 'claim does not pick body that cannot reach form room before TTL expiry');
    Memory._idleMil = [];
    idle = makeIdle('idle4', 'W1N1', 1000);
    idle.memory.idleMil = undefined;
    let parked = api.park(idle);
    check(parked === true && !idle.memory.recycleAsk, 'park clears recycleAsk');
}
try {
    testPrototype();
    testRole();
    testSpawnIdle();
} catch (e) {
    failed++;
    console.error('FAIL harness threw: ' + (e && e.stack || e));
}
if (failed) {
    console.error(failed + ' check(s) failed');
    process.exit(1);
}
console.log('All checks passed');
