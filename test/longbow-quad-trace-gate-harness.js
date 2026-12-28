'use strict';
/*
 * Regression: grouped/committed longbowSquad with Memory.dojoDebug off
 * - rebinds no move wrappers after its first tick
 * - does no quad-trace bookkeeping outside the trace window
 * - calls healSquad at most once per tick
 * - does not require('siegeSquad') per call on hot paths
 */
const path = require('path');
const Module = require('module');

let failures = 0;
function check(label, fn) {
    try { fn(); console.log('ok   - ' + label); }
    catch (e) { failures++; console.log('FAIL - ' + label + ' :: ' + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function assertEqual(a, b, msg) { if (a !== b) throw new Error((msg || '') + ' expected ' + b + ' got ' + a); }

global.CREEP_LIFE_TIME = 1500;
global.OK = 0;
global.ERR_INVALID_ARGS = -10;
global.FIND_MY_CREEPS = 'myCreeps';
global.FIND_HOSTILE_CREEPS = 'hostileCreeps';
global.HEAL = 'heal';
global.RANGED_ATTACK = 'ranged_attack';
global.ATTACK = 'attack';
global.WORK = 'work';
global.TOUGH = 'tough';
global.MOVE = 'move';
global.CARRY = 'carry';
global.TOP = 1; global.TOP_RIGHT = 2; global.RIGHT = 3; global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5; global.BOTTOM_LEFT = 6; global.LEFT = 7; global.TOP_LEFT = 8;
global.FRIENDLIES = [];
global.MY_USERNAME = 'me';
global.INTEL = {};
global._ = {
    min: (list, fn) => { let best = null; let bv = Infinity; (list || []).forEach(x => { const v = fn ? fn(x) : x; if (v < bv) { bv = v; best = x; } }); return best; },
    max: (list, fn) => { let best = null; let bv = -Infinity; (list || []).forEach(x => { const v = fn ? fn(x) : x; if (v > bv) { bv = v; best = x; } }); return best; },
    filter: (list, fn) => (list || []).filter(fn),
    some: (list, fn) => (list || []).some(fn),
    find: (list, fn) => (list || []).find(fn),
    any: (list, fn) => (list || []).some(fn),
    contains: (list, v) => (list || []).indexOf(v) !== -1,
    sum: (list, fn) => (list || []).reduce((a, b) => a + (fn ? fn(b) : b), 0),
    map: (list, fn) => (list || []).map(fn),
    forEach: (list, fn) => (list || []).forEach(fn),
    uniq: (list) => Array.from(new Set(list || [])),
};

global.Game = {
    time: 1000,
    creeps: {},
    rooms: {},
    getObjectById: () => null,
    map: {
        getRoomLinearDistance: () => 99,
        describeExits: () => ({}),
        findRoute: () => null,
        getRoomTerrain: () => ({get: () => 0}),
    },
};
global.Memory = {dojoDebug: false, targetRooms: {}, auxiliaryTargets: {}};

let traceCalls = 0;
let siegeRequireCount = 0;

const siegeSquadStub = {
    boostsPending: () => false,
    trackJam: () => 0,
    jamDue: () => false,
    squadCommitted: (mem) => !!(mem && (mem.initialFormUp || (mem.misc && mem.misc.sealed))),
    waveBoostOpen: () => false,
    boostParkRange: () => 2,
    posChanged: (a, b) => !!(a && b && (a.x !== b.x || a.y !== b.y || a.room !== b.room)),
    oscillateFault: () => null,
    pushQuadTrace: (trace) => trace || [],
    winningMove: () => false,
    engineIntent: () => false,
    tileNoteHasCreep: () => false,
    tileNoteBlocked: () => false,
    dojoFault: () => null,
    movePriority: () => 0,
    squadMoveDecision: () => ({apply: true, later: false, rank: 0}),
    sharedWaveCache: {},
    waveCandidates: () => [],
    isWaveRole: () => false,
    shapeReady: () => false,
    weaponsBesideHealer: () => false,
    fullT3Breach: () => false,
    bodyTiers: () => ({}),
    mayBreachTile: () => true,
    firstLaunchOk: () => true,
    retreatLatch: () => true,
    survivorRecycle: () => false,
    indexQuadRoute: () => ({}),
    quadExitTile: () => null,
};

const genericValue = new Proxy(function () { return false; }, {
    get: (t, p) => {
        if (p === Symbol.toPrimitive) return () => '';
        if (p === 'then') return undefined;
        return genericValue;
    },
    apply: () => false,
    construct: () => ({}),
});

const stubs = {
    'tools.profiler': {registerFN: (fn) => fn, registerClass: () => {}},
    'module.pathFinder': {
        QUAD_FOLLOWER_OFFSETS: [[{dx: 0, dy: 1}, {dx: 1, dy: 0}, {dx: 1, dy: 1}], [{dx: 0, dy: -1}, {dx: -1, dy: 0}, {dx: -1, dy: -1}], [{dx: -1, dy: 0}, {dx: 0, dy: 1}, {dx: -1, dy: 1}], [{dx: 1, dy: 0}, {dx: 0, dy: -1}, {dx: 1, dy: -1}]],
        followerOffsets: () => [],
        formationRange: (a, b) => { const t = b && b.pos ? b.pos : b; const s = a && a.pos ? a.pos : a; if (!t || !s || t.x == null || s.x == null) return 99; return Math.max(Math.abs(t.x - s.x), Math.abs(t.y - s.y)); },
        exitDirectionTo: () => 0,
        posAfterMove: (pos) => pos,
        offsetPos: (pos, dx, dy) => ({x: pos.x + dx, y: pos.y + dy, roomName: pos.roomName}),
        wouldEnterDest: () => false,
        tileBlocked: () => false,
        inlandOffExit: () => 0,
        onExitTile: () => false,
        minAttackTowerDamage: () => 0,
        quadSquare: () => false,
        planPackedRotation: () => null,
        massAttackAim: () => null,
        planRevertSteps: () => null,
        planPadSteps: () => null,
    },
    'pathTraffic': {isBumperCandidate: () => false, yieldOccupant: () => false, vacatePos: () => false},
    'bodySiegeBoosts': {
        squadCanTankTowerDumps: () => true,
        squadSurvivesIncoming: () => true,
        getSiegeTowerDamage: () => 0,
        creepDamageAt: () => 0,
        afterRampart: (d) => d,
        unfoldedLostHits: () => 0,
        hostileThreats: () => [],
        closeBlocked: () => null,
    },
    'spawnIdleMilitary': {run: () => {}, park: () => false},
    'spawnState': {contestDestLive: () => false, noteContestRecycle: () => {}},
    'militaryBudget': {orphanAction: () => 'keep'},
    'pathUtils': {getShibSquadMove: () => null, clearShibSquadMove: () => {}, getShibMove: () => null},
    'pathAttackIntel': {observeAttackRoom: () => {}, predictTowerTarget: () => null, towerDamageShare: () => 1},
    'siegeLog': {
        rememberCreep: () => {}, noteLaunch: () => {}, noteWork: () => {}, noteIdle: () => {},
        noteDamage: () => {}, sumDamage: () => 0, noteFormed: () => {}, boostCode: () => '', noteArrival: () => {},
    },
    'role.longbowSquad.trace': {
        dbgTrack: {},
        trackDbg: (creep) => {
            traceCalls++;
            return {intents: 0, sites: [], moved: false, hadMove: false, labWait: false, ends: [], tick: global.Game.time};
        },
    },
    'siegeSquad': siegeSquadStub,
    'module.boostClaim': {
        boostStillOpen: () => false,
        requiredComplete: () => true,
        boostGaps: () => [],
        boostComplete: () => {},
        stallAction: () => 'wait',
        formCommit: () => 'commit',
        skipBoostRecycle: () => false,
    },
    'squadEngine': {
        run: () => {}, intentDisagrees: () => false, edgeExitStep: () => false,
        PHASE_DWELL: 5, chooseIntent: () => undefined, pullbackPark: () => null,
        exitToward: () => 0, doorBand: () => false, squadTouchedExit: () => false,
    },
    'defenderModel': {forRoom: () => null, ready: () => false, observe: () => {}, assignDamage: () => null, scaleThreats: (m, l) => l, planSideSlip: () => null, planFireFace: () => null},
    'siegeTile': {remember: () => null, retreatStep: () => null, stepOrder: () => 'work', healTarget: () => 0},
    'siegePick': {safeHoldOrder: () => ({hold: false, until: 0})},
    'hcTargets': {recordSiegeWave: () => {}},
    'playerIntel': {knownBooster: () => false},
    'offensiveGate': {militaryRenewAllowed: () => false},
    'dojoDebug': {dbg: () => {}, assertDojo: () => {}},
    'pathRoute': {routeDistance: () => Infinity},
    'squadHeal': {squadHealAction: () => null},
    'role.longbowSquad.dojo': {},
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'siegeSquad') siegeRequireCount++;
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if (parent && parent.filename && parent.filename.indexOf('role.longbowSquad') !== -1) return genericValue;
    return originalLoad.apply(this, arguments);
};

let Role;
try {
    Role = require(path.join(__dirname, '../default/roles/role.longbowSquad.js'));
} catch (e) {
    console.log('FAIL - load role.longbowSquad :: ' + (e && e.stack || e));
    process.exit(1);
}

function makeCreep() {
    const pos = {
        x: 10, y: 10, roomName: 'W1N1',
        getRangeTo: function (other) {
            const t = other && other.pos ? other.pos : other;
            if (!t || t.x == null) return 99;
            return Math.max(Math.abs(t.x - this.x), Math.abs(t.y - this.y));
        },
        findInRange: () => [],
        isNearTo: function (other) {
            const t = other && other.pos ? other.pos : other;
            return !!(t && Math.max(Math.abs(t.x - this.x), Math.abs(t.y - this.y)) <= 1);
        },
        getDirectionTo: () => 1,
        checkForRampart: () => null,
        lookFor: () => [],
    };
    const room = {
        name: 'W1N1', spawns: [], labs: [], hostileCreeps: [], hostileStructures: [],
        myCreeps: [], creeps: [], towers: [],
        getTerrain: () => ({get: () => 0}),
        findExitTo: () => 0,
        find: () => [],
        visual: null,
    };
    const creep = {
        id: 'creep1', name: 'Test1', spawning: false, fatigue: 0,
        pos: pos, room: room,
        memory: {
            role: 'longbowSquad', leader: true, grouped: true, squadMembers: [],
            misc: {waitFor: 4, sealed: true, formColony: 'W1N1'},
            destination: 'W2N1', initialFormUp: true,
        },
        body: [{type: 'heal', hits: 100}, {type: 'ranged_attack', hits: 100}],
        hits: 1000, hitsMax: 1000, ticksToLive: 1000,
        move: function () { return 0; },
        moveTo: function () { return 0; },
        moveByPath: function () { return 0; },
        shibMove: function () { return 0; },
        shibSquadMovement: function () { return 0; },
        cancelOrder: function () { return 0; },
        pull: function () { return 0; },
        hasActiveBodyparts: (t) => t === 'heal',
        getActiveBodyparts: () => 1,
        heal: function () { return 0; },
        rangedHeal: function () { return 0; },
        rangedAttack: function () { return 0; },
        healInRange: function () { this._healInRangeCalls = (this._healInRangeCalls || 0) + 1; },
        fightFromRampart: () => false,
        formSquad: () => {},
        tryToBoost: () => false,
        say: () => {},
    };
    return creep;
}

function makeRole(creep) {
    const role = Object.create(Role.prototype);
    role.creep = creep;
    role.room = creep.room;
    role.squad = null;
    return role;
}

check('armQuadTrace binds wrappers once per creep object', () => {
    global.Game.time = 5000;
    global.Memory.dojoDebug = false;
    const creep = makeCreep();
    makeRole(creep).armQuadTrace(creep);
    const first = {
        move: creep.move, moveTo: creep.moveTo, moveByPath: creep.moveByPath,
        shibMove: creep.shibMove, shibSquadMovement: creep.shibSquadMovement,
        cancelOrder: creep.cancelOrder, pull: creep.pull,
    };
    global.Game.time = 5001;
    makeRole(creep).armQuadTrace(creep);
    global.Game.time = 5002;
    makeRole(creep).armQuadTrace(creep);
    assertEqual(creep.move, first.move, 'move rebound');
    assertEqual(creep.moveTo, first.moveTo, 'moveTo rebound');
    assertEqual(creep.moveByPath, first.moveByPath, 'moveByPath rebound');
    assertEqual(creep.shibMove, first.shibMove, 'shibMove rebound');
    assertEqual(creep.shibSquadMovement, first.shibSquadMovement, 'shibSquadMovement rebound');
    assertEqual(creep.cancelOrder, first.cancelOrder, 'cancelOrder rebound');
    assertEqual(creep.pull, first.pull, 'pull rebound');
    assert(creep._quadWrapped === true, '_quadWrapped not set');
});

check('rememberSiegePos does no trace bookkeeping outside window (debug off)', () => {
    global.Memory.dojoDebug = false;
    global.Game.time = 2000;
    const creep = makeCreep();
    creep.memory.misc.commitTick = 1000;
    const role = makeRole(creep);
    traceCalls = 0;
    role.rememberSiegePos();
    assertEqual(traceCalls, 0, 'trackDbg called outside trace window');
});

check('rememberSiegePos still traces inside window / with debug on', () => {
    global.Memory.dojoDebug = false;
    global.Game.time = 2100;
    const creep = makeCreep();
    creep.memory.misc.commitTick = 2090;
    traceCalls = 0;
    makeRole(creep).rememberSiegePos();
    assertEqual(traceCalls, 1, 'trackDbg not called inside trace window');
    global.Memory.dojoDebug = true;
    const creep2 = makeCreep();
    creep2.id = 'creep2'; creep2.name = 'Test2';
    creep2.memory.misc.waitFor = 1;
    traceCalls = 0;
    makeRole(creep2).rememberSiegePos();
    assertEqual(traceCalls, 1, 'trackDbg not called with dojoDebug on');
    global.Memory.dojoDebug = false;
});

check('recordQuadMove does no bookkeeping outside window (debug off, uncommitted)', () => {
    global.Memory.dojoDebug = false;
    global.Game.time = 3000;
    const creep = makeCreep();
    creep.memory.initialFormUp = false;
    creep.memory.misc.sealed = false;
    creep.memory.misc.waitFor = 4;
    creep.memory.misc.commitTick = undefined;
    const role = makeRole(creep);
    let windowCalls = 0;
    role.inQuadTraceWindow = () => { windowCalls++; return false; };
    traceCalls = 0;
    role.recordQuadMove(creep, 'move', 1, 0, false);
    assertEqual(windowCalls, 0, 'inQuadTraceWindow called outside window');
    assertEqual(traceCalls, 0, 'trackDbg called outside window');
});

check('inQuadTraceWindow stays open in dest after commit+100', () => {
    global.Memory.dojoDebug = false;
    global.Game.time = 1029;
    const creep = makeCreep();
    creep.memory.destination = 'W0N4';
    creep.pos.roomName = 'W0N4';
    creep.memory.misc.commitTick = 770;
    const role = makeRole(creep);
    role.isSquadCommitted = () => true;
    role.quadLeader = () => creep;
    assert(role.inQuadTraceWindow(creep), 'dest-room trace window still open 259 ticks after commit');
});

check('recordQuadMove still traces inside window', () => {
    global.Memory.dojoDebug = false;
    global.Game.time = 3100;
    const creep = makeCreep();
    creep.memory.misc.commitTick = 3095;
    const role = makeRole(creep);
    role.inQuadTraceWindow = () => true;
    traceCalls = 0;
    role.recordQuadMove(creep, 'move', 1, 0, false);
    assert(traceCalls >= 1, 'trackDbg not called inside window, calls=' + traceCalls);
});

check('unjamSpawnApron uses cached siegeSquad (no per-call require)', () => {
    global.Game.time = 3200;
    const creep = makeCreep();
    const role = makeRole(creep);
    siegeRequireCount = 0;
    role.unjamSpawnApron();
    role.unjamSpawnApron();
    role.unjamSpawnApron();
    assert(siegeRequireCount <= 1, 'siegeSquad required ' + siegeRequireCount + ' times in 3 calls');
});

check('healSquad runs at most once per tick', () => {
    global.Memory.dojoDebug = false;
    global.Game.time = 4000;
    const creep = makeCreep();
    const role = makeRole(creep);
    role.squadMateHeal = () => false;
    role.predictedTowerTarget = () => null;
    role.shouldPreHeal = () => false;
    role.healSquad(creep);
    role.healSquad(creep);
    assertEqual(creep._healInRangeCalls || 0, 1, 'healInRange calls');
});

check('performRoleActions heals at most once per tick (finally only)', () => {
    global.Memory.dojoDebug = false;
    global.Game.time = 4100;
    const creep = makeCreep();
    creep.memory.grouped = false;
    creep.memory.leader = false;
    creep.memory.idleMil = false;
    creep.memory.recycleAsk = undefined;
    const role = makeRole(creep);
    role.rememberSiegePos = () => {};
    role.unjamSpawnApron = () => false;
    role.isSquadCommitted = () => false;
    role.vacateBoostPad = () => false;
    role.shouldAttemptBoost = () => false;
    role.housekeeping = () => false;
    role.handleSolo = () => {};
    role.noteSiege = () => {};
    role.squadMateHeal = () => false;
    role.predictedTowerTarget = () => null;
    role.shouldPreHeal = () => false;
    role.performRoleActions();
    role.performRoleActions();
    assertEqual(creep._healInRangeCalls || 0, 1, 'healInRange calls after 2 performRoleActions in one tick');
});

if (failures) {
    console.log(failures + ' failure(s)');
    process.exit(1);
}
console.log('all checks passed');
